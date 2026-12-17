import type { AiErrorCode } from "../errors.js";
import { AiError, isAiError } from "../errors.js";
import type { AiProvider } from "../provider.js";
import type {
  AiCallMetadata,
  AiFinishReason,
  AiModel,
  AiModelDefinition,
  AiProviderCompletion,
  AiProviderContext,
  AiProviderHealth,
  AiProviderStreamEvent,
  AiProviderUsage,
  AiRequest,
} from "../types.js";

export const DEEPSEEK_PROVIDER_ID = "deepseek";
const DEFAULT_DEEPSEEK_BASE_URL = "https://api.deepseek.com";

export interface DeepSeekProviderConfig {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly models: readonly AiModelDefinition[];
  readonly fetch?: typeof globalThis.fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function mapFinishReason(value: unknown): AiFinishReason {
  if (value === "stop" || value === "length" || value === "content_filter") {
    return value;
  }
  return "unknown";
}

function mapDeepSeekUsage(value: unknown): AiProviderUsage | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { prompt_tokens, completion_tokens, total_tokens } = value;
  if (
    typeof prompt_tokens !== "number" ||
    typeof completion_tokens !== "number" ||
    typeof total_tokens !== "number"
  ) {
    return undefined;
  }
  return {
    inputTokens: prompt_tokens,
    outputTokens: completion_tokens,
    totalTokens: total_tokens,
  };
}

function toMetadata(model: AiModel, context: AiProviderContext): Partial<AiCallMetadata> {
  return {
    providerId: DEEPSEEK_PROVIDER_ID,
    modelId: model.modelId,
    requestId: context.requestId,
  };
}

function invalidResponse(message: string, metadata: Partial<AiCallMetadata>): AiError {
  return new AiError({ code: "INVALID_RESPONSE", message, metadata });
}

function parseRetryAfter(value: string | null): number | undefined {
  if (value === null) {
    return undefined;
  }
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) {
    const seconds = Number(trimmed);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return seconds * 1_000;
    }
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) {
    return undefined;
  }
  return Math.max(0, timestamp - Date.now());
}

function mapHttpStatus(
  status: number,
  retryAfterMs: number | undefined,
  metadata: Partial<AiCallMetadata>,
): AiError {
  let code: AiErrorCode;
  if (status === 401 || status === 403) {
    code = "AUTH";
  } else if (status === 408) {
    code = "TIMEOUT";
  } else if (status === 429) {
    code = "RATE_LIMIT";
  } else if (status >= 500) {
    code = "PROVIDER_UNAVAILABLE";
  } else if (status >= 400) {
    code = "INVALID_REQUEST";
  } else {
    code = "UNKNOWN";
  }
  return new AiError({
    code,
    message: `DeepSeek request failed with status ${status}`,
    metadata,
    statusCode: status,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  });
}

function parseCompletionPayload(
  payload: unknown,
  metadata: Partial<AiCallMetadata>,
): AiProviderCompletion {
  if (!isRecord(payload)) {
    throw invalidResponse("DeepSeek returned an invalid response", metadata);
  }
  const choices = payload.choices;
  if (!Array.isArray(choices) || choices.length === 0 || !isRecord(choices[0])) {
    throw invalidResponse("DeepSeek returned an invalid response", metadata);
  }
  const choice = choices[0];
  const message = choice.message;
  if (!isRecord(message) || typeof message.content !== "string") {
    throw invalidResponse("DeepSeek returned an invalid response", metadata);
  }
  const usage = mapDeepSeekUsage(payload.usage);
  return {
    ...(typeof payload.id === "string" ? { id: payload.id } : {}),
    content: message.content,
    finishReason: mapFinishReason(choice.finish_reason),
    ...(usage !== undefined ? { usage } : {}),
  };
}

type SseLine =
  | { readonly kind: "ignore" }
  | { readonly kind: "done" }
  | { readonly kind: "data"; readonly payload: unknown };

function parseSseLine(line: string, metadata: Partial<AiCallMetadata>): SseLine {
  if (
    line.length === 0 ||
    line.startsWith(":") ||
    line.startsWith("event:") ||
    line.startsWith("id:") ||
    line.startsWith("retry:")
  ) {
    return { kind: "ignore" };
  }
  if (!line.startsWith("data:")) {
    return { kind: "ignore" };
  }
  const data = line.slice(5).trim();
  if (data.length === 0) {
    return { kind: "ignore" };
  }
  if (data === "[DONE]") {
    return { kind: "done" };
  }
  try {
    return { kind: "data", payload: JSON.parse(data) as unknown };
  } catch {
    throw invalidResponse("DeepSeek returned invalid SSE data", metadata);
  }
}

interface StreamChunkUpdate {
  readonly deltaText?: string;
  readonly finishReason?: AiFinishReason;
  readonly usage?: AiProviderUsage;
}

function parseStreamChunk(payload: unknown, metadata: Partial<AiCallMetadata>): StreamChunkUpdate {
  if (!isRecord(payload)) {
    throw invalidResponse("DeepSeek returned an invalid stream chunk", metadata);
  }
  const usage = mapDeepSeekUsage(payload.usage);
  let deltaText: string | undefined;
  let finishReason: AiFinishReason | undefined;

  const choices = payload.choices;
  if (choices !== undefined) {
    if (!Array.isArray(choices)) {
      throw invalidResponse("DeepSeek returned an invalid stream chunk", metadata);
    }
    if (choices.length > 0) {
      const choice = choices[0];
      if (!isRecord(choice)) {
        throw invalidResponse("DeepSeek returned an invalid stream chunk", metadata);
      }
      if (typeof choice.finish_reason === "string" && choice.finish_reason.length > 0) {
        finishReason = mapFinishReason(choice.finish_reason);
      }
      const delta = choice.delta;
      if (delta !== undefined && delta !== null) {
        if (!isRecord(delta)) {
          throw invalidResponse("DeepSeek returned an invalid stream delta", metadata);
        }
        if (typeof delta.content === "string" && delta.content.length > 0) {
          deltaText = delta.content;
        }
      }
    }
  }

  return {
    ...(deltaText !== undefined ? { deltaText } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function buildRequestBody(request: AiRequest, model: AiModel, stream: boolean): string {
  return JSON.stringify({
    model: model.modelId,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxOutputTokens !== undefined ? { max_tokens: request.maxOutputTokens } : {}),
    stream,
  });
}

function normalizeFetchError(
  error: unknown,
  stopped: boolean,
  signal: AbortSignal,
  metadata: Partial<AiCallMetadata>,
): AiError {
  if (isAiError(error)) {
    return error;
  }
  if (stopped) {
    return new AiError({
      code: "PROVIDER_UNAVAILABLE",
      message: "DeepSeek provider is stopped",
      metadata,
      retryable: false,
      cause: error,
    });
  }
  if (signal.aborted) {
    return new AiError({
      code: "ABORTED",
      message: "DeepSeek request was aborted",
      metadata,
      cause: error,
    });
  }
  return new AiError({
    code: "NETWORK",
    message: "DeepSeek network request failed",
    metadata,
    cause: error,
  });
}

const PROVIDER_ID = DEEPSEEK_PROVIDER_ID;

export function createDeepSeekProvider(config: DeepSeekProviderConfig): AiProvider {
  const apiKey = config.apiKey?.trim();
  const baseUrl = (config.baseUrl?.trim() ?? DEFAULT_DEEPSEEK_BASE_URL).replace(/\/+$/, "");
  const models: readonly AiModel[] = config.models.map((definition) => ({
    providerId: PROVIDER_ID,
    modelId: definition.id,
    ref: `${PROVIDER_ID}:${definition.id}`,
    ...(definition.displayName !== undefined ? { displayName: definition.displayName } : {}),
    ...(definition.contextWindow !== undefined ? { contextWindow: definition.contextWindow } : {}),
    ...(definition.maxOutputTokens !== undefined
      ? { maxOutputTokens: definition.maxOutputTokens }
      : {}),
    capabilities: { ...definition.capabilities },
  }));

  let stopped = false;
  const activeControllers = new Set<AbortController>();

  function beginRequest(context: AiProviderContext): { signal: AbortSignal; release: () => void } {
    if (stopped) {
      throw new AiError({
        code: "PROVIDER_UNAVAILABLE",
        message: "DeepSeek provider is stopped",
        retryable: false,
      });
    }
    if (apiKey === undefined || apiKey.length === 0) {
      throw new AiError({ code: "CONFIG", message: "DEEPSEEK_API_KEY is not configured" });
    }
    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    if (context.signal.aborted) {
      controller.abort();
    } else {
      context.signal.addEventListener("abort", onAbort, { once: true });
    }
    activeControllers.add(controller);
    return {
      signal: controller.signal,
      release: () => {
        context.signal.removeEventListener("abort", onAbort);
        activeControllers.delete(controller);
      },
    };
  }

  const provider: AiProvider = {
    id: PROVIDER_ID,
    models,

    async start(): Promise<void> {
      stopped = false;
    },

    async stop(): Promise<void> {
      stopped = true;
      for (const controller of activeControllers) {
        controller.abort();
      }
      activeControllers.clear();
    },

    async healthCheck(): Promise<AiProviderHealth> {
      if (apiKey === undefined || apiKey.length === 0) {
        return { status: "degraded", details: { reason: "not_configured" } };
      }
      if (stopped) {
        return { status: "degraded", details: { reason: "stopped" } };
      }
      return { status: "ok" };
    },

    async complete(
      request: AiRequest,
      model: AiModel,
      context: AiProviderContext,
    ): Promise<AiProviderCompletion> {
      const metadata = toMetadata(model, context);
      const handle = beginRequest(context);
      try {
        const fetchImpl = config.fetch ?? globalThis.fetch;
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey ?? ""}`,
              "Content-Type": "application/json",
              Accept: "application/json",
            },
            body: buildRequestBody(request, model, false),
            signal: handle.signal,
          });
        } catch (error) {
          throw normalizeFetchError(error, stopped, handle.signal, metadata);
        }

        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw mapHttpStatus(
            response.status,
            parseRetryAfter(response.headers.get("retry-after")),
            metadata,
          );
        }

        let payload: unknown;
        try {
          payload = await response.json();
        } catch (error) {
          if (isAiError(error)) {
            throw error;
          }
          if (stopped || handle.signal.aborted) {
            throw normalizeFetchError(error, stopped, handle.signal, metadata);
          }
          throw invalidResponse("DeepSeek returned invalid JSON", metadata);
        }
        return parseCompletionPayload(payload, metadata);
      } finally {
        handle.release();
      }
    },

    async *stream(
      request: AiRequest,
      model: AiModel,
      context: AiProviderContext,
    ): AsyncGenerator<AiProviderStreamEvent, void, void> {
      const metadata = toMetadata(model, context);
      const handle = beginRequest(context);
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

      try {
        const fetchImpl = config.fetch ?? globalThis.fetch;
        let response: Response;
        try {
          response = await fetchImpl(`${baseUrl}/chat/completions`, {
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey ?? ""}`,
              "Content-Type": "application/json",
              Accept: "text/event-stream",
            },
            body: buildRequestBody(request, model, true),
            signal: handle.signal,
          });
        } catch (error) {
          throw normalizeFetchError(error, stopped, handle.signal, metadata);
        }

        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          throw mapHttpStatus(
            response.status,
            parseRetryAfter(response.headers.get("retry-after")),
            metadata,
          );
        }
        if (response.body === null) {
          throw invalidResponse("DeepSeek returned an empty stream", metadata);
        }

        yield { type: "connected" };

        reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let finishReason: AiFinishReason | undefined;
        let usage: AiProviderUsage | undefined;
        let sawDone = false;

        const processLine = (line: string): readonly string[] => {
          const parsedLine = parseSseLine(line, metadata);
          if (parsedLine.kind === "ignore") {
            return [];
          }
          if (parsedLine.kind === "done") {
            sawDone = true;
            return [];
          }
          const update = parseStreamChunk(parsedLine.payload, metadata);
          if (update.finishReason !== undefined) {
            finishReason = update.finishReason;
          }
          if (update.usage !== undefined) {
            usage = update.usage;
          }
          return update.deltaText !== undefined ? [update.deltaText] : [];
        };

        while (!sawDone) {
          let readResult: Awaited<ReturnType<typeof reader.read>>;
          try {
            readResult = await reader.read();
          } catch (error) {
            throw normalizeFetchError(error, stopped, handle.signal, metadata);
          }
          if (readResult.done === true) {
            buffer += decoder.decode();
            break;
          }
          if (readResult.value !== undefined) {
            buffer += decoder.decode(readResult.value, { stream: true });
          }
          let newlineIndex = buffer.indexOf("\n");
          while (newlineIndex >= 0 && !sawDone) {
            const line = buffer.slice(0, newlineIndex).replace(/\r$/, "");
            buffer = buffer.slice(newlineIndex + 1);
            for (const text of processLine(line)) {
              yield { type: "delta", text };
            }
            newlineIndex = buffer.indexOf("\n");
          }
        }

        if (!sawDone && buffer.length > 0) {
          for (const text of processLine(buffer.replace(/\r$/, ""))) {
            yield { type: "delta", text };
          }
        }

        if (finishReason === undefined && !sawDone) {
          throw invalidResponse("DeepSeek stream ended without a finish reason", metadata);
        }
        const finalFinishReason = finishReason ?? "unknown";
        yield {
          type: "finish",
          finishReason: finalFinishReason,
          ...(usage !== undefined ? { usage } : {}),
        };
      } finally {
        if (reader !== undefined) {
          try {
            await reader.cancel();
          } catch {
            // Reader may already be closed or cancelled.
          }
          reader.releaseLock();
        }
        handle.release();
      }
    },
  };

  return provider;
}
