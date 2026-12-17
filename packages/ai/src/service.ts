import { randomUUID } from "node:crypto";
import type { Logger } from "@ai-os/logger";
import { AiError, isAiError } from "./errors.js";
import type { AiProvider } from "./provider.js";
import { AiProviderRegistry } from "./registry.js";
import { computeRetryDelayMs, createDelay } from "./runtime/retry.js";
import { AttemptGuardAbortError, createAttemptGuard, type AttemptGuard } from "./runtime/stream.js";
import { messagesToInputText, normalizeUsage } from "./runtime/usage.js";
import type {
  AiCallMetadata,
  AiCallOptions,
  AiFinishReason,
  AiMessage,
  AiModel,
  AiProviderHealth,
  AiProviderInfo,
  AiProviderStreamEvent,
  AiProviderUsage,
  AiRequest,
  AiResponse,
  AiRole,
  AiService,
  AiStreamEvent,
  AiTokenUsage,
} from "./types.js";

const DEFAULT_STOP_TIMEOUT_MS = 5_000;
const CLOSE_ITERATOR_TIMEOUT_MS = 100;
const VALID_FINISH_REASONS: ReadonlySet<string> = new Set([
  "stop",
  "length",
  "content_filter",
  "unknown",
]);

type RuntimeState = "idle" | "starting" | "started" | "stopping" | "stopped" | "failed";

export interface AiRuntimeOptions {
  readonly providers: readonly AiProvider[];
  readonly logger?: Logger;
  readonly configured?: boolean;
  readonly timeoutMs?: number;
  readonly streamIdleTimeoutMs?: number;
  readonly maxRetries?: number;
  readonly stopTimeoutMs?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly retryJitterMs?: number;
}

export interface AiRuntime {
  readonly service: AiService;
  start(): Promise<void>;
  stop(): Promise<void>;
  healthCheck(): Promise<AiProviderHealth>;
}

interface ActiveEntry {
  readonly requestId: string;
  readonly kind: "complete" | "stream";
  readonly abort: () => void;
  readonly done: Promise<void>;
}

interface ResolvedRequest {
  readonly provider: AiProvider;
  readonly model: AiModel;
  readonly request: AiRequest;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRole(value: unknown): value is AiRole {
  return value === "system" || value === "user" || value === "assistant";
}

function isFinishReason(value: unknown): value is AiFinishReason {
  return typeof value === "string" && VALID_FINISH_REASONS.has(value);
}

function invalidResponseMessage(message: string): AiError {
  return new AiError({ code: "INVALID_RESPONSE", message });
}

function validateCompletion(value: unknown): {
  readonly id?: string;
  readonly content: string;
  readonly finishReason: AiFinishReason;
  readonly usage?: unknown;
} {
  if (!isRecord(value)) {
    throw invalidResponseMessage("AI provider returned an invalid completion");
  }
  if (typeof value.content !== "string") {
    throw invalidResponseMessage("AI provider returned invalid completion content");
  }
  if (!isFinishReason(value.finishReason)) {
    throw invalidResponseMessage("AI provider returned an invalid finish reason");
  }
  if (value.id !== undefined && typeof value.id !== "string") {
    throw invalidResponseMessage("AI provider returned an invalid completion id");
  }
  return {
    ...(typeof value.id === "string" ? { id: value.id } : {}),
    content: value.content,
    finishReason: value.finishReason,
    ...("usage" in value && value.usage !== undefined ? { usage: value.usage } : {}),
  };
}

function parseProviderStreamEvent(value: unknown): AiProviderStreamEvent {
  if (!isRecord(value) || typeof value.type !== "string") {
    throw invalidResponseMessage("AI provider returned an invalid stream event");
  }
  if (value.type === "connected") {
    return { type: "connected" };
  }
  if (value.type === "delta") {
    if (typeof value.text !== "string") {
      throw invalidResponseMessage("AI provider returned an invalid stream delta");
    }
    return { type: "delta", text: value.text };
  }
  if (value.type === "finish") {
    if (!isFinishReason(value.finishReason)) {
      throw invalidResponseMessage("AI provider returned an invalid stream finish reason");
    }
    return {
      type: "finish",
      finishReason: value.finishReason,
      ...("usage" in value && value.usage !== undefined
        ? { usage: value.usage as AiProviderUsage }
        : {}),
    };
  }
  throw invalidResponseMessage("AI provider returned an unknown stream event");
}

async function closeIterator(iterator: AsyncIterator<AiProviderStreamEvent>): Promise<void> {
  if (typeof iterator.return !== "function") {
    return;
  }
  const delay = createDelay(CLOSE_ITERATOR_TIMEOUT_MS);
  try {
    await Promise.race([Promise.resolve(iterator.return()).catch(() => undefined), delay.promise]);
  } catch {
    // Resource cleanup failures must not mask the original stream outcome.
  } finally {
    delay.cancel();
  }
}

function isSignalAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export function createAiRuntime(options: AiRuntimeOptions): AiRuntime {
  const runtime = new AiRuntimeController(options);
  return {
    service: runtime.service,
    start: () => runtime.start(),
    stop: () => runtime.stop(),
    healthCheck: () => runtime.healthCheck(),
  };
}

class AiRuntimeController {
  readonly service: AiService;
  private readonly registry: AiProviderRegistry;
  private readonly logger?: Logger;
  private readonly timeoutMs: number;
  private readonly streamIdleTimeoutMs: number;
  private readonly maxRetries: number;
  private readonly stopTimeoutMs: number;
  private readonly retryBaseDelayMs?: number;
  private readonly retryMaxDelayMs?: number;
  private readonly retryJitterMs?: number;
  private readonly configured: boolean;
  private readonly stopController = new AbortController();
  private readonly active = new Set<ActiveEntry>();
  private state: RuntimeState = "idle";
  private stopPromise?: Promise<void>;
  private startSettled?: Promise<void>;
  private stopTimedOutWaitingForStart = false;

  constructor(options: AiRuntimeOptions) {
    this.logger = options.logger;
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.streamIdleTimeoutMs = options.streamIdleTimeoutMs ?? 30_000;
    this.maxRetries = Math.max(0, Math.floor(options.maxRetries ?? 2));
    this.stopTimeoutMs = Math.max(1, Math.floor(options.stopTimeoutMs ?? DEFAULT_STOP_TIMEOUT_MS));
    this.retryBaseDelayMs = options.retryBaseDelayMs;
    this.retryMaxDelayMs = options.retryMaxDelayMs;
    this.retryJitterMs = options.retryJitterMs;
    this.registry = new AiProviderRegistry(options.providers);
    this.configured = options.configured ?? options.providers.length > 0;

    const service: AiService = {
      listProviders: (): readonly AiProviderInfo[] => this.registry.listProviders(),
      listModels: (providerId?: string): readonly AiModel[] => this.registry.listModels(providerId),
      complete: (request: AiRequest, callOptions?: AiCallOptions): Promise<AiResponse> =>
        this.complete(request, callOptions),
      stream: (request: AiRequest, callOptions?: AiCallOptions): AsyncIterable<AiStreamEvent> =>
        this.stream(request, callOptions),
    };
    this.service = Object.freeze(service);
  }

  async start(): Promise<void> {
    if (this.state !== "idle") {
      throw new Error(`AI runtime cannot start in state "${this.state}"`);
    }
    this.state = "starting";
    let resolveStartSettled!: () => void;
    const startSettled = new Promise<void>((resolve) => {
      resolveStartSettled = resolve;
    });
    this.startSettled = startSettled;
    const startedProviders: AiProvider[] = [];
    const abortedMessage = "AI runtime start aborted because stop was requested";

    try {
      for (const provider of this.registry.providersList) {
        if (this.isStopRequested()) {
          throw new Error(abortedMessage);
        }
        startedProviders.push(provider);
        await provider.start?.();
        if (this.isStopRequested()) {
          throw new Error(abortedMessage);
        }
      }
      if (this.isStopRequested()) {
        throw new Error(abortedMessage);
      }
      this.state = "started";
    } catch (error) {
      if (this.isStopRequested()) {
        // stop() owns provider shutdown and waits for this start attempt to settle.
        if (this.stopTimedOutWaitingForStart) {
          await this.stopPromise?.catch(() => undefined);
          for (const provider of [...startedProviders].reverse()) {
            try {
              await provider.stop?.();
            } catch (stopError) {
              this.logger?.warn(
                { err: stopError, provider: provider.id },
                "AI provider stop failed after delayed start",
              );
            }
          }
        }
        throw error;
      }
      for (const provider of [...startedProviders].reverse()) {
        try {
          await provider.stop?.();
        } catch (stopError) {
          this.logger?.warn(
            { err: stopError, provider: provider.id },
            "AI provider stop failed during start rollback",
          );
        }
      }
      if (this.state === "starting") {
        this.state = "failed";
      }
      throw error;
    } finally {
      this.startSettled = undefined;
      resolveStartSettled();
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise !== undefined) {
      return this.stopPromise;
    }
    if (this.state === "idle") {
      this.state = "stopped";
      this.stopPromise = Promise.resolve();
      return this.stopPromise;
    }
    if (this.state === "failed" || this.state === "stopped") {
      this.stopPromise = Promise.resolve();
      return this.stopPromise;
    }
    const startSettled = this.state === "starting" ? this.startSettled : undefined;
    this.state = "stopping";
    this.stopPromise = this.performStop(startSettled);
    return this.stopPromise;
  }

  async healthCheck(): Promise<AiProviderHealth> {
    if (!this.configured || this.registry.listModels().length === 0) {
      return { status: "degraded", details: { reason: "not_configured" } };
    }
    if (this.state !== "started") {
      return { status: "degraded", details: { reason: "not_started" } };
    }

    const providers: Record<string, "ok" | "degraded"> = {};
    let degraded = false;

    for (const provider of this.registry.providersList) {
      let status: "ok" | "degraded" = "ok";
      if (provider.healthCheck !== undefined) {
        try {
          const result = await provider.healthCheck();
          status = result.status === "ok" ? "ok" : "degraded";
        } catch (error) {
          status = "degraded";
          this.logger?.warn(
            { err: error, provider: provider.id },
            "AI provider health check failed",
          );
        }
      }
      providers[provider.id] = status;
      if (status !== "ok") {
        degraded = true;
      }
    }

    return degraded
      ? { status: "degraded", details: { providers } }
      : { status: "ok", details: { providers } };
  }

  private async performStop(startSettled?: Promise<void>): Promise<void> {
    try {
      this.stopController.abort();
      if (startSettled !== undefined) {
        const delay = createDelay(this.stopTimeoutMs);
        let startupTimedOut = false;
        try {
          const outcome = await Promise.race([
            startSettled.then(() => "settled" as const),
            delay.promise.then(() => "timeout" as const),
          ]);
          startupTimedOut = outcome === "timeout";
        } finally {
          delay.cancel();
        }
        if (startupTimedOut) {
          this.stopTimedOutWaitingForStart = true;
          this.logger?.warn(
            { timeoutMs: this.stopTimeoutMs },
            "AI runtime stop timed out waiting for provider startup",
          );
        }
      }
      const activeEntries = [...this.active];
      for (const entry of activeEntries) {
        entry.abort();
      }

      if (activeEntries.length > 0) {
        const delay = createDelay(this.stopTimeoutMs);
        try {
          const outcome = await Promise.race([
            Promise.all(activeEntries.map((entry) => entry.done)).then(() => "done" as const),
            delay.promise.then(() => "timeout" as const),
          ]);
          if (outcome === "timeout") {
            this.logger?.warn(
              {
                pending: this.active.size,
                pendingRequests: [...this.active].map((entry) => ({
                  requestId: entry.requestId,
                  kind: entry.kind,
                })),
                timeoutMs: this.stopTimeoutMs,
              },
              "AI runtime stop timed out waiting for active requests",
            );
          }
        } finally {
          delay.cancel();
        }
      }

      for (const provider of this.registry.providersList) {
        const stop = provider.stop;
        if (stop === undefined) {
          continue;
        }
        const delay = createDelay(this.stopTimeoutMs);
        try {
          const outcome = await Promise.race([
            Promise.resolve()
              .then(() => stop.call(provider))
              .then(() => "done" as const),
            delay.promise.then(() => "timeout" as const),
          ]);
          if (outcome === "timeout") {
            this.logger?.warn(
              { provider: provider.id, timeoutMs: this.stopTimeoutMs },
              "AI provider stop timed out",
            );
          }
        } catch (error) {
          this.logger?.warn({ err: error, provider: provider.id }, "AI provider stop failed");
        } finally {
          delay.cancel();
        }
      }
    } finally {
      this.state = "stopped";
    }
  }

  private async complete(request: AiRequest, options: AiCallOptions = {}): Promise<AiResponse> {
    const requestId = this.resolveRequestId(options.requestId);
    const startedAt = Date.now();
    const failUnavailable = (message: string): AiError =>
      new AiError({
        code: "PROVIDER_UNAVAILABLE",
        message,
        metadata: { requestId, durationMs: 0, attempts: 0 },
        retryable: false,
      });

    if (this.state !== "started") {
      throw failUnavailable("AI service is not running");
    }

    const prepared = this.prepareRequest(request, requestId, startedAt, false);
    const inputText = messagesToInputText(prepared.request.messages);
    let activeGuard: AttemptGuard | undefined;
    const tracker = this.trackActive(requestId, "complete", () => activeGuard?.abort());
    let attempts = 0;

    try {
      for (let attempt = 1; attempt <= this.maxRetries + 1; attempt += 1) {
        const metaNow = (): Partial<AiCallMetadata> =>
          this.metadata(requestId, prepared.model, startedAt, attempts);

        if (this.isStopRequested()) {
          throw new AiError({
            code: "PROVIDER_UNAVAILABLE",
            message: "AI service is stopping",
            metadata: metaNow(),
            retryable: false,
          });
        }
        if (isSignalAborted(options.signal)) {
          throw new AiError({
            code: "ABORTED",
            message: "AI request was aborted",
            metadata: metaNow(),
          });
        }

        attempts = attempt;
        const guard = createAttemptGuard({
          signals: [options.signal, this.stopController.signal],
          firstTimeoutMs: this.timeoutMs,
          idleTimeoutMs: this.timeoutMs,
        });
        activeGuard = guard;
        guard.armFirst();

        try {
          const completion = await guard.race(
            prepared.provider.complete(prepared.request, prepared.model, {
              requestId,
              signal: guard.signal,
            }),
          );
          const validated = validateCompletion(completion);
          const usage: AiTokenUsage = normalizeUsage(validated.usage, inputText, validated.content);
          return {
            ...(validated.id !== undefined ? { id: validated.id } : {}),
            model: prepared.model.ref,
            content: validated.content,
            finishReason: validated.finishReason,
            usage,
            metadata: this.metadata(requestId, prepared.model, startedAt, attempts),
          };
        } catch (error) {
          guard.abort();
          const aiError = this.mapError(error, {
            metadata: metaNow(),
            timedOut: guard.timedOut,
            callerSignal: options.signal,
            defaultMessage: "AI request failed",
          });

          if (this.canRetry(aiError, attempt, options.signal)) {
            await this.waitForRetry(
              this.retryDelay(attempt, aiError.retryAfterMs),
              options.signal,
              () => metaNow(),
            );
            continue;
          }
          throw aiError;
        } finally {
          guard.abort();
          guard.dispose();
          activeGuard = undefined;
        }
      }

      throw new AiError({
        code: "UNKNOWN",
        message: "AI request failed without an error",
        metadata: this.metadata(requestId, prepared.model, startedAt, attempts),
      });
    } catch (error) {
      if (isAiError(error)) {
        throw error;
      }
      throw this.mapError(error, {
        metadata: this.metadata(requestId, prepared.model, startedAt, attempts),
        timedOut: false,
        callerSignal: options.signal,
        defaultMessage: "AI request failed",
      });
    } finally {
      tracker.markDone();
    }
  }

  private stream(request: AiRequest, options: AiCallOptions = {}): AsyncIterable<AiStreamEvent> {
    const requestId = this.resolveRequestId(options.requestId);
    const startedAt = Date.now();

    if (this.state !== "started") {
      throw new AiError({
        code: "PROVIDER_UNAVAILABLE",
        message: "AI service is not running",
        metadata: { requestId, durationMs: 0, attempts: 0 },
        retryable: false,
      });
    }

    const prepared = this.prepareRequest(request, requestId, startedAt, true);
    return this.createStreamIterable(prepared, requestId, startedAt, options);
  }

  private async *createStreamIterable(
    prepared: ResolvedRequest,
    requestId: string,
    startedAt: number,
    options: AiCallOptions,
  ): AsyncGenerator<AiStreamEvent, void, void> {
    const inputText = messagesToInputText(prepared.request.messages);
    const sessionController = new AbortController();
    const tracker = this.trackActive(requestId, "stream", () => sessionController.abort());
    let attempts = 0;
    let startEmitted = false;
    let deltaEmitted = false;

    try {
      for (let attempt = 1; attempt <= this.maxRetries + 1; attempt += 1) {
        const metaNow = (): Partial<AiCallMetadata> =>
          this.metadata(requestId, prepared.model, startedAt, attempts);

        if (this.isStopRequested() || sessionController.signal.aborted) {
          throw new AiError({
            code: "PROVIDER_UNAVAILABLE",
            message: "AI service is stopping",
            metadata: metaNow(),
            retryable: false,
          });
        }
        if (isSignalAborted(options.signal)) {
          throw new AiError({
            code: "ABORTED",
            message: "AI stream was aborted",
            metadata: metaNow(),
          });
        }

        attempts = attempt;
        const guard = createAttemptGuard({
          signals: [options.signal, sessionController.signal, this.stopController.signal],
          firstTimeoutMs: this.timeoutMs,
          idleTimeoutMs: this.streamIdleTimeoutMs,
        });
        guard.armFirst();

        let iterator: AsyncIterator<AiProviderStreamEvent> | undefined;
        let attemptError: unknown;

        try {
          const iterable = prepared.provider.stream(prepared.request, prepared.model, {
            requestId,
            signal: guard.signal,
          });
          iterator = iterable[Symbol.asyncIterator]();
          let finishReason: AiFinishReason | undefined;
          let finalUsage: unknown;
          let collectedText = "";

          while (true) {
            const next = await guard.race(iterator.next());
            if (next.done === true) {
              if (finishReason === undefined) {
                throw invalidResponseMessage("AI stream ended without a finish event");
              }
              break;
            }
            const event = parseProviderStreamEvent(next.value);

            if (event.type === "connected") {
              if (!startEmitted) {
                startEmitted = true;
                yield { type: "start", requestId, model: prepared.model.ref };
              }
              guard.armIdle();
              continue;
            }

            if (event.type === "delta") {
              if (!startEmitted) {
                startEmitted = true;
                yield { type: "start", requestId, model: prepared.model.ref };
              }
              deltaEmitted = true;
              if (event.text.length > 0) {
                collectedText += event.text;
                yield { type: "delta", text: event.text };
              }
              guard.armIdle();
              continue;
            }

            if (event.type === "finish") {
              if (!startEmitted) {
                startEmitted = true;
                yield { type: "start", requestId, model: prepared.model.ref };
              }
              finishReason = event.finishReason;
              finalUsage = event.usage;
              guard.clearTimer();
              break;
            }

            throw invalidResponseMessage("AI provider returned an unknown stream event");
          }

          const usage = normalizeUsage(finalUsage, inputText, collectedText);
          const metadata = this.metadata(requestId, prepared.model, startedAt, attempts);
          yield { type: "usage", usage };
          yield {
            type: "done",
            finishReason: finishReason ?? "unknown",
            usage,
            metadata,
          };
          return;
        } catch (error) {
          attemptError = error;
        } finally {
          guard.abort();
          guard.dispose();
          if (iterator !== undefined) {
            await closeIterator(iterator);
          }
        }

        const aiError = this.mapError(attemptError, {
          metadata: metaNow(),
          timedOut: guard.timedOut,
          callerSignal: options.signal,
          defaultMessage: "AI stream failed",
        });

        const canRetry =
          aiError.retryable &&
          !deltaEmitted &&
          attempt <= this.maxRetries &&
          !this.isStopRequested() &&
          !sessionController.signal.aborted &&
          !isSignalAborted(options.signal);

        if (canRetry) {
          await this.waitForRetry(
            this.retryDelay(attempt, aiError.retryAfterMs),
            options.signal,
            () => metaNow(),
            sessionController.signal,
          );
          continue;
        }
        throw aiError;
      }

      throw new AiError({
        code: "UNKNOWN",
        message: "AI stream failed without an error",
        metadata: this.metadata(requestId, prepared.model, startedAt, attempts),
      });
    } finally {
      tracker.markDone();
    }
  }

  private prepareRequest(
    request: unknown,
    requestId: string,
    startedAt: number,
    requireStreaming: boolean,
  ): ResolvedRequest {
    const meta = (): Partial<AiCallMetadata> => ({
      requestId,
      durationMs: Math.max(0, Date.now() - startedAt),
      attempts: 0,
    });
    const invalid = (message: string): AiError =>
      new AiError({ code: "INVALID_REQUEST", message, metadata: meta() });

    if (!this.configured || this.registry.listModels().length === 0) {
      throw new AiError({
        code: "CONFIG",
        message: "AI provider is not configured",
        metadata: meta(),
      });
    }

    if (!isRecord(request)) {
      throw invalid("AI request must be an object");
    }
    const modelRef = request.model;
    if (typeof modelRef !== "string" || modelRef.trim().length === 0) {
      throw invalid("AI request model must be a non-empty string");
    }
    const rawMessages = request.messages;
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      throw invalid("AI request messages must be a non-empty array");
    }

    const messages: AiMessage[] = [];
    for (const rawMessage of rawMessages) {
      if (
        !isRecord(rawMessage) ||
        !isRole(rawMessage.role) ||
        typeof rawMessage.content !== "string"
      ) {
        throw invalid("AI request contains an invalid message");
      }
      messages.push({ role: rawMessage.role, content: rawMessage.content });
    }

    const rawTemperature = request.temperature;
    if (rawTemperature !== undefined) {
      if (
        typeof rawTemperature !== "number" ||
        !Number.isFinite(rawTemperature) ||
        rawTemperature < 0
      ) {
        throw invalid("AI request temperature must be a non-negative finite number");
      }
    }

    const rawMaxOutputTokens = request.maxOutputTokens;
    if (rawMaxOutputTokens !== undefined) {
      if (
        typeof rawMaxOutputTokens !== "number" ||
        !Number.isInteger(rawMaxOutputTokens) ||
        rawMaxOutputTokens <= 0
      ) {
        throw invalid("AI request maxOutputTokens must be a positive integer");
      }
    }

    const resolved = this.registry.resolveModel(modelRef);
    if (resolved === undefined) {
      throw invalid(`Unknown AI model "${modelRef}"`);
    }
    const { provider, model } = resolved;

    if (messages.some((message) => message.role === "system") && !model.capabilities.systemPrompt) {
      throw invalid(`Model "${model.ref}" does not support system messages`);
    }
    if (rawTemperature !== undefined && !model.capabilities.temperature) {
      throw invalid(`Model "${model.ref}" does not support temperature`);
    }
    if (rawMaxOutputTokens !== undefined) {
      if (model.maxOutputTokens === undefined) {
        throw invalid(`Model "${model.ref}" does not declare a maxOutputTokens limit`);
      }
      if (rawMaxOutputTokens > model.maxOutputTokens) {
        throw invalid(`maxOutputTokens exceeds model "${model.ref}" limit`);
      }
    }
    if (requireStreaming && !model.capabilities.streaming) {
      throw invalid(`Model "${model.ref}" does not support streaming`);
    }

    const normalizedRequest: AiRequest = {
      model: model.ref,
      messages,
      ...(rawTemperature !== undefined ? { temperature: rawTemperature } : {}),
      ...(rawMaxOutputTokens !== undefined ? { maxOutputTokens: rawMaxOutputTokens } : {}),
    };

    return { provider, model, request: normalizedRequest };
  }

  private metadata(
    requestId: string,
    model: AiModel,
    startedAt: number,
    attempts: number,
  ): AiCallMetadata {
    return {
      providerId: model.providerId,
      modelId: model.modelId,
      requestId,
      durationMs: Math.max(0, Date.now() - startedAt),
      attempts,
    };
  }

  private mapError(
    error: unknown,
    context: {
      readonly metadata: Partial<AiCallMetadata>;
      readonly timedOut: boolean;
      readonly callerSignal?: AbortSignal;
      readonly defaultMessage: string;
    },
  ): AiError {
    if (context.timedOut) {
      return new AiError({
        code: "TIMEOUT",
        message: context.defaultMessage.includes("stream")
          ? "AI stream timed out"
          : "AI request timed out",
        metadata: context.metadata,
        cause: error,
      });
    }
    if (this.isStopRequested()) {
      return new AiError({
        code: "PROVIDER_UNAVAILABLE",
        message: "AI service is stopping",
        metadata: context.metadata,
        retryable: false,
        cause: error,
      });
    }
    if (isSignalAborted(context.callerSignal)) {
      return new AiError({
        code: "ABORTED",
        message: context.defaultMessage.includes("stream")
          ? "AI stream was aborted"
          : "AI request was aborted",
        metadata: context.metadata,
        cause: error,
      });
    }
    if (error instanceof AttemptGuardAbortError) {
      return new AiError({
        code: "ABORTED",
        message: context.defaultMessage.includes("stream")
          ? "AI stream was aborted"
          : "AI request was aborted",
        metadata: context.metadata,
        cause: error,
      });
    }
    if (isAiError(error)) {
      return new AiError({
        code: error.code,
        message: error.message,
        retryable: error.retryable,
        metadata: { ...error.metadata, ...context.metadata },
        ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
        ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
        ...(error.cause !== undefined ? { cause: error.cause } : {}),
      });
    }
    return new AiError({
      code: "UNKNOWN",
      message: context.defaultMessage,
      metadata: context.metadata,
      cause: error,
    });
  }

  private canRetry(error: AiError, attempt: number, callerSignal?: AbortSignal): boolean {
    return (
      error.retryable &&
      attempt <= this.maxRetries &&
      !this.isStopRequested() &&
      callerSignal?.aborted !== true
    );
  }

  private retryDelay(failedAttempt: number, retryAfterMs: number | undefined): number {
    return computeRetryDelayMs(failedAttempt, {
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(this.retryBaseDelayMs !== undefined ? { baseDelayMs: this.retryBaseDelayMs } : {}),
      ...(this.retryMaxDelayMs !== undefined ? { maxDelayMs: this.retryMaxDelayMs } : {}),
      ...(this.retryJitterMs !== undefined ? { jitterMs: this.retryJitterMs } : {}),
    });
  }

  private async waitForRetry(
    delayMs: number,
    callerSignal: AbortSignal | undefined,
    createMetadata: () => Partial<AiCallMetadata>,
    extraSignal?: AbortSignal,
  ): Promise<void> {
    const makeAbortError = (): AiError => {
      if (this.isStopRequested() || extraSignal?.aborted === true) {
        return new AiError({
          code: "PROVIDER_UNAVAILABLE",
          message: "AI service is stopping",
          metadata: createMetadata(),
          retryable: false,
        });
      }
      return new AiError({
        code: "ABORTED",
        message: "AI request was aborted",
        metadata: createMetadata(),
      });
    };

    return new Promise<void>((resolve, reject) => {
      const delay = createDelay(delayMs);
      const removers: Array<() => void> = [];
      let settled = false;

      const cleanup = (): void => {
        delay.cancel();
        for (const remove of removers) {
          remove();
        }
        removers.length = 0;
      };

      const onAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        reject(makeAbortError());
      };

      for (const signal of [callerSignal, this.stopController.signal, extraSignal]) {
        if (signal === undefined) {
          continue;
        }
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        removers.push(() => signal.removeEventListener("abort", onAbort));
      }

      void delay.promise.then(() => {
        if (settled) {
          return;
        }
        settled = true;
        cleanup();
        resolve();
      });
    });
  }

  private resolveRequestId(requestId: string | undefined): string {
    if (requestId !== undefined && requestId.trim().length > 0) {
      return requestId;
    }
    return randomUUID();
  }

  private isStopRequested(): boolean {
    return (
      this.state === "stopping" || this.state === "stopped" || this.stopController.signal.aborted
    );
  }

  private trackActive(
    requestId: string,
    kind: "complete" | "stream",
    abort: () => void,
  ): { markDone: () => void } {
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    const entry: ActiveEntry = { requestId, kind, abort, done };
    this.active.add(entry);

    return {
      markDone: () => {
        this.active.delete(entry);
        resolveDone();
      },
    };
  }
}
