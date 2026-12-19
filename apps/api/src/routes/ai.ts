import {
  isAiError,
  type AiCallMetadata,
  type AiError,
  type AiErrorCode,
  type AiModel,
  type AiProviderInfo,
  type AiRequest,
  type AiResponse,
  type AiService,
  type AiStreamEvent,
  type AiTokenUsage,
} from "@ai-os/ai";
import { AppError } from "@ai-os/core/runtime";
import type { Logger } from "@ai-os/logger";
import {
  DEFAULT_AI_CHAT_LIMITS,
  createAiChatRequestSchema,
  type AiChatLimits,
  type AiChatRequest,
  type AiChatResponse,
  type AiModelListResponse,
  type AiModelSummary,
  type AiProviderListResponse,
  type AiSseErrorEvent,
  type AiSseEvent,
  type ApiErrorCode,
  type ApiErrorResponse,
} from "@ai-os/shared";
import { Hono, type Context } from "hono";
import { streamSSE, type SSEStreamingApi } from "hono/streaming";
import type { ContentfulStatusCode } from "hono/utils/http-status";

const MAX_RETRY_AFTER_SECONDS = 86_400;
const REQUEST_ABORTED_STATUS = 499;

type MappedAiErrorStatus = 400 | 429 | 500 | 503;

interface MappedAiError {
  readonly status: MappedAiErrorStatus;
  readonly code: ApiErrorCode;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

type MappedAiFailure =
  { readonly kind: "error"; readonly error: MappedAiError } | { readonly kind: "aborted" };

const AI_ERROR_RESPONSES: Record<
  Exclude<AiErrorCode, "ABORTED">,
  { readonly status: MappedAiErrorStatus; readonly code: ApiErrorCode; readonly message: string }
> = {
  CONFIG: {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "AI service is not configured",
  },
  INVALID_REQUEST: {
    status: 400,
    code: "BAD_REQUEST",
    message: "Invalid AI request",
  },
  AUTH: {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "AI provider authentication failed",
  },
  RATE_LIMIT: {
    status: 429,
    code: "TOO_MANY_REQUESTS",
    message: "AI provider rate limit exceeded",
  },
  TIMEOUT: {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "AI request timed out",
  },
  NETWORK: {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "AI provider is unreachable",
  },
  PROVIDER_UNAVAILABLE: {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "AI provider is unavailable",
  },
  INVALID_RESPONSE: {
    status: 503,
    code: "SERVICE_UNAVAILABLE",
    message: "AI provider returned an invalid response",
  },
  UNKNOWN: {
    status: 500,
    code: "INTERNAL_ERROR",
    message: "AI request failed",
  },
};

function retryAfterSecondsFor(error: AiError): number | undefined {
  if (error.code !== "RATE_LIMIT" || error.retryAfterMs === undefined) {
    return undefined;
  }
  const retryAfterMs = error.retryAfterMs;
  if (!Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return undefined;
  }
  return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(1, Math.ceil(retryAfterMs / 1000)));
}

function mapAiFailure(error: unknown): MappedAiFailure {
  if (!isAiError(error)) {
    return { kind: "error", error: AI_ERROR_RESPONSES.UNKNOWN };
  }
  if (error.code === "ABORTED") {
    return { kind: "aborted" };
  }
  const base = AI_ERROR_RESPONSES[error.code] ?? AI_ERROR_RESPONSES.UNKNOWN;
  const retryAfterSeconds = retryAfterSecondsFor(error);
  return {
    kind: "error",
    error: {
      ...base,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
    },
  };
}

function logAiFailure(
  logger: Logger,
  error: unknown,
  failure: MappedAiFailure,
  phase: "providers" | "models" | "complete" | "stream_start" | "stream",
): void {
  if (failure.kind !== "error") {
    return;
  }
  logger.warn(
    {
      aiErrorCode: isAiError(error) ? error.code : "UNKNOWN",
      apiErrorCode: failure.error.code,
      phase,
    },
    "AI request failed",
  );
}

function toContentfulStatus(status: MappedAiErrorStatus): ContentfulStatusCode {
  return status as ContentfulStatusCode;
}

function sendAiError(c: Context, error: MappedAiError): Response {
  if (error.retryAfterSeconds !== undefined) {
    c.header("Retry-After", String(error.retryAfterSeconds));
  }
  const body: ApiErrorResponse = {
    error: {
      code: error.code,
      message: error.message,
    },
  };
  return c.json(body, toContentfulStatus(error.status));
}

function abortResponse(): Response {
  return new Response(null, { status: REQUEST_ABORTED_STATUS });
}

function linkRequestSignal(requestSignal: AbortSignal): {
  readonly signal: AbortSignal;
  readonly abort: () => void;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const abort = (): void => {
    controller.abort();
  };
  if (requestSignal.aborted) {
    abort();
  } else {
    requestSignal.addEventListener("abort", abort, { once: true });
  }
  return {
    signal: controller.signal,
    abort,
    cleanup: () => {
      requestSignal.removeEventListener("abort", abort);
    },
  };
}

function toAiUsage(usage: AiTokenUsage): AiChatResponse["usage"] {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens,
    source: usage.source,
  };
}

function toAiMetadata(metadata: AiCallMetadata): AiChatResponse["metadata"] {
  return {
    providerId: metadata.providerId,
    modelId: metadata.modelId,
    requestId: metadata.requestId,
    durationMs: metadata.durationMs,
    attempts: metadata.attempts,
  };
}

function toAiChatResponse(response: AiResponse): AiChatResponse {
  return {
    ...(response.id !== undefined && response.id.length > 0 ? { id: response.id } : {}),
    model: response.model,
    content: response.content,
    finishReason: response.finishReason,
    usage: toAiUsage(response.usage),
    metadata: toAiMetadata(response.metadata),
  };
}

function toAiModelSummary(model: AiModel): AiModelSummary {
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ref: model.ref,
    ...(model.displayName !== undefined && model.displayName.length > 0
      ? { displayName: model.displayName }
      : {}),
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    capabilities: {
      streaming: model.capabilities.streaming,
      systemPrompt: model.capabilities.systemPrompt,
      temperature: model.capabilities.temperature,
      jsonOutput: model.capabilities.jsonOutput,
    },
  };
}

function toAiRequest(request: AiChatRequest): AiRequest {
  return {
    model: request.model,
    messages: request.messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
    ...(request.maxOutputTokens !== undefined ? { maxOutputTokens: request.maxOutputTokens } : {}),
  };
}

function toAiSseEvent(event: AiStreamEvent): AiSseEvent {
  switch (event.type) {
    case "start":
      return { type: "start", requestId: event.requestId, model: event.model };
    case "delta":
      return { type: "delta", text: event.text };
    case "usage":
      return { type: "usage", usage: toAiUsage(event.usage) };
    case "done":
      return {
        type: "done",
        finishReason: event.finishReason,
        usage: toAiUsage(event.usage),
        metadata: toAiMetadata(event.metadata),
      };
  }
}

async function writeSseEvent(stream: SSEStreamingApi, event: AiSseEvent): Promise<void> {
  await stream.writeSSE({
    event: event.type,
    data: JSON.stringify(event),
  });
}

function toAiSseErrorEvent(error: MappedAiError): AiSseErrorEvent {
  return {
    type: "error",
    error: {
      code: error.code,
      message: error.message,
    },
  };
}

async function closeIterator(iterator: AsyncIterator<AiStreamEvent> | undefined): Promise<void> {
  if (iterator?.return === undefined) {
    return;
  }
  try {
    await iterator.return();
  } catch {
    // Cleanup failures must not replace the response outcome.
  }
}

async function readChatRequest(
  c: Context,
  schema: ReturnType<typeof createAiChatRequestSchema>,
  maxRequestBytes: number,
): Promise<AiChatRequest> {
  const contentLengthHeader = c.req.header("content-length");
  if (contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxRequestBytes) {
      throw new AppError({
        code: "BAD_REQUEST",
        message: "AI chat request body is too large",
      });
    }
  }

  let rawBody: string;
  try {
    rawBody = await c.req.text();
  } catch {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Invalid request body",
    });
  }
  if (new TextEncoder().encode(rawBody).byteLength > maxRequestBytes) {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "AI chat request body is too large",
    });
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Invalid JSON body",
    });
  }
  return schema.parse(rawJson);
}

async function handleStreamingChat(
  c: Context,
  ai: AiService,
  request: AiRequest,
  logger: Logger,
): Promise<Response> {
  const linkedSignal = linkRequestSignal(c.req.raw.signal);
  if (linkedSignal.signal.aborted) {
    linkedSignal.cleanup();
    return abortResponse();
  }

  let iterator: AsyncIterator<AiStreamEvent> | undefined;
  let firstEvent: AiStreamEvent;
  try {
    const iterable = ai.stream(request, { signal: linkedSignal.signal });
    iterator = iterable[Symbol.asyncIterator]();
    const first = await iterator.next();
    if (first.done === true) {
      linkedSignal.cleanup();
      await closeIterator(iterator);
      const failure: MappedAiError = {
        status: 500,
        code: "INTERNAL_ERROR",
        message: "AI stream ended before starting",
      };
      logger.warn(
        { aiErrorCode: "INVALID_RESPONSE", apiErrorCode: failure.code, phase: "stream_start" },
        "AI request failed",
      );
      return sendAiError(c, failure);
    }
    firstEvent = first.value;
  } catch (error) {
    linkedSignal.cleanup();
    await closeIterator(iterator);
    if (linkedSignal.signal.aborted || (isAiError(error) && error.code === "ABORTED")) {
      return abortResponse();
    }
    const failure = mapAiFailure(error);
    if (failure.kind === "aborted") {
      return abortResponse();
    }
    logAiFailure(logger, error, failure, "stream_start");
    return sendAiError(c, failure.error);
  }

  if (linkedSignal.signal.aborted) {
    linkedSignal.cleanup();
    await closeIterator(iterator);
    return abortResponse();
  }

  let streamResponse: Response;
  try {
    streamResponse = streamSSE(c, async (stream) => {
      stream.onAbort(() => {
        linkedSignal.abort();
      });
      let current = firstEvent;
      try {
        while (true) {
          if (linkedSignal.signal.aborted || stream.aborted) {
            return;
          }
          const event = toAiSseEvent(current);
          await writeSseEvent(stream, event);
          if (event.type === "done") {
            return;
          }
          const next = await iterator.next();
          if (next.done === true) {
            return;
          }
          current = next.value;
        }
      } catch (error) {
        if (
          linkedSignal.signal.aborted ||
          stream.aborted ||
          (isAiError(error) && error.code === "ABORTED")
        ) {
          return;
        }
        const failure = mapAiFailure(error);
        if (failure.kind === "aborted") {
          return;
        }
        logAiFailure(logger, error, failure, "stream");
        if (linkedSignal.signal.aborted || stream.aborted) {
          return;
        }
        try {
          await writeSseEvent(stream, toAiSseErrorEvent(failure.error));
        } catch {
          // The client may have disconnected while the error event was being written.
        }
      } finally {
        linkedSignal.cleanup();
        await closeIterator(iterator);
      }
    });
  } catch (error) {
    linkedSignal.cleanup();
    await closeIterator(iterator);
    const failure = mapAiFailure(error);
    if (failure.kind === "aborted" || linkedSignal.signal.aborted) {
      return abortResponse();
    }
    logAiFailure(logger, error, failure, "stream");
    return sendAiError(c, failure.error);
  }

  return streamResponse;
}

function handleRouteFailure(
  c: Context,
  logger: Logger,
  error: unknown,
  phase: "providers" | "models",
): Response {
  const failure = mapAiFailure(error);
  if (failure.kind === "aborted") {
    return abortResponse();
  }
  logAiFailure(logger, error, failure, phase);
  return sendAiError(c, failure.error);
}

export interface AiRoutesDependencies {
  readonly ai?: AiService;
  readonly resolveAi?: () => Promise<AiService | undefined>;
  readonly logger: Logger;
  readonly chatLimits?: Partial<AiChatLimits>;
}

export function createAiRoutes(deps: AiRoutesDependencies): Hono {
  const limits: AiChatLimits = { ...DEFAULT_AI_CHAT_LIMITS, ...deps.chatLimits };
  const requestSchema = createAiChatRequestSchema(limits);
  const logger = deps.logger;
  const routes = new Hono();

  const resolveAi = async (): Promise<AiService | undefined> => {
    if (deps.resolveAi === undefined) {
      return deps.ai;
    }
    try {
      return await deps.resolveAi();
    } catch {
      logger.warn(
        { aiErrorCode: "CONFIG", phase: "resolve" },
        "AI configuration resolution failed",
      );
      return undefined;
    }
  };

  routes.get("/providers", async (c) => {
    const ai = await resolveAi();
    if (ai === undefined) {
      const body: AiProviderListResponse = { configured: false, providers: [] };
      return c.json(body);
    }
    try {
      const body: AiProviderListResponse = {
        configured: true,
        providers: ai.listProviders().map((provider: AiProviderInfo) => ({ id: provider.id })),
      };
      return c.json(body);
    } catch (error) {
      return handleRouteFailure(c, logger, error, "providers");
    }
  });

  routes.get("/models", async (c) => {
    const ai = await resolveAi();
    if (ai === undefined) {
      const body: AiModelListResponse = { configured: false, models: [] };
      return c.json(body);
    }
    try {
      const body: AiModelListResponse = {
        configured: true,
        models: ai.listModels().map(toAiModelSummary),
      };
      return c.json(body);
    } catch (error) {
      return handleRouteFailure(c, logger, error, "models");
    }
  });

  routes.post("/chat", async (c) => {
    const request = await readChatRequest(c, requestSchema, limits.maxRequestBytes);
    const ai = await resolveAi();
    if (ai === undefined) {
      return sendAiError(c, {
        status: 503,
        code: "SERVICE_UNAVAILABLE",
        message: "AI service is not configured",
      });
    }

    const aiRequest = toAiRequest(request);
    if (request.stream) {
      return handleStreamingChat(c, ai, aiRequest, logger);
    }

    const linkedSignal = linkRequestSignal(c.req.raw.signal);
    try {
      if (linkedSignal.signal.aborted) {
        return abortResponse();
      }
      const response = await ai.complete(aiRequest, { signal: linkedSignal.signal });
      return c.json(toAiChatResponse(response));
    } catch (error) {
      if (linkedSignal.signal.aborted || (isAiError(error) && error.code === "ABORTED")) {
        return abortResponse();
      }
      const failure = mapAiFailure(error);
      if (failure.kind === "aborted") {
        return abortResponse();
      }
      logAiFailure(logger, error, failure, "complete");
      return sendAiError(c, failure.error);
    } finally {
      linkedSignal.cleanup();
    }
  });

  return routes;
}
