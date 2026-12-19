import {
  API_BASE_PATH,
  aiChatResponseSchema,
  aiModelListResponseSchema,
  aiProviderListResponseSchema,
  aiSettingsStatusSchema,
  aiSseEventSchema,
  apiErrorResponseSchema,
  authSessionResponseSchema,
  healthResponseSchema,
  logoutResponseSchema,
  type AiChatRequest,
  type AiChatResponse,
  type AiModelListResponse,
  type AiProviderListResponse,
  type AiSettingsStatus,
  type AiSettingsUpdateRequest,
  type AiSseEvent,
  type ApiErrorCode,
  type AuthSessionResponse,
  type HealthResponse,
  type LogoutResponse,
} from "@ai-os/shared";
import {
  SseParseError,
  abortReason,
  isAbortError,
  isSignalAborted,
  parseSseStream,
  type SseEvent,
} from "./sse.js";

export {
  SseParseError,
  SseParser,
  createSseParser,
  parseSseStream,
  type SseEvent,
  type SseParseErrorOptions,
  type SseParseStreamOptions,
} from "./sse.js";
export type {
  AiChatRequest,
  AiChatResponse,
  AiModelListResponse,
  AiProviderListResponse,
  AiSettingsStatus,
  AiSettingsUpdateRequest,
  AiSseEvent,
} from "@ai-os/shared";

export interface ApiClientOptions {
  /** Base URL of the API (e.g. "http://localhost:3001"). Defaults to same-origin. */
  baseUrl?: string;
  /** Custom fetch implementation, mainly for tests. */
  fetch?: typeof globalThis.fetch;
}

export interface ApiClientErrorOptions {
  message: string;
  status: number;
  code?: string;
  details?: unknown;
}

export class ApiClientError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly details?: unknown;

  constructor(options: ApiClientErrorOptions) {
    super(options.message);
    this.name = "ApiClientError";
    this.status = options.status;
    this.code = options.code;
    this.details = options.details;
  }
}

export interface ApiRequestOptions {
  readonly signal?: AbortSignal;
}

export class AiStreamProtocolError extends Error {
  constructor(message: string, options: { readonly cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AiStreamProtocolError";
  }
}

export class AiStreamInterruptedError extends Error {
  constructor(message = "AI stream was interrupted", options: { readonly cause?: unknown } = {}) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AiStreamInterruptedError";
  }
}

export class AiStreamApiError extends Error {
  readonly code: ApiErrorCode;

  constructor(code: ApiErrorCode, message: string) {
    super(message);
    this.name = "AiStreamApiError";
    this.code = code;
  }
}

export interface AiClient {
  providers(options?: ApiRequestOptions): Promise<AiProviderListResponse>;
  models(options?: ApiRequestOptions): Promise<AiModelListResponse>;
  chat(request: AiChatRequest, options?: ApiRequestOptions): Promise<AiChatResponse>;
  streamChat(request: AiChatRequest, options?: ApiRequestOptions): AsyncIterable<AiSseEvent>;
}

export interface AiSettingsClient {
  get(options?: ApiRequestOptions): Promise<AiSettingsStatus>;
  update(input: AiSettingsUpdateRequest, options?: ApiRequestOptions): Promise<AiSettingsStatus>;
  clear(options?: ApiRequestOptions): Promise<AiSettingsStatus>;
}

export interface ApiClient {
  readonly system: {
    health(): Promise<HealthResponse>;
  };
  readonly auth: {
    login(password: string): Promise<AuthSessionResponse>;
    session(): Promise<AuthSessionResponse>;
    logout(): Promise<LogoutResponse>;
  };
  readonly ai: AiClient;
  readonly settings: {
    readonly ai: AiSettingsClient;
  };
}

function errorFromPayload(payload: unknown, status: number): ApiClientError {
  const errorPayload = apiErrorResponseSchema.safeParse(payload);
  if (errorPayload.success) {
    return new ApiClientError({
      message: errorPayload.data.error.message,
      status,
      code: errorPayload.data.error.code,
      details: errorPayload.data.error.details,
    });
  }
  return new ApiClientError({
    message: `Request failed with status ${status}`,
    status,
  });
}

async function readJsonPayload(response: Response, signal?: AbortSignal): Promise<unknown> {
  try {
    return await response.json();
  } catch (error) {
    if (isAbortError(error)) {
      throw error;
    }
    if (isSignalAborted(signal)) {
      throw abortReason(signal);
    }
    return undefined;
  }
}

function parseAiSseEvent(sseEvent: SseEvent): AiSseEvent {
  let payload: unknown;
  try {
    payload = JSON.parse(sseEvent.data);
  } catch {
    throw new AiStreamProtocolError("Invalid AI stream event JSON");
  }

  const parsed = aiSseEventSchema.safeParse(payload);
  if (!parsed.success) {
    throw new AiStreamProtocolError("Invalid AI stream event");
  }
  if (sseEvent.event !== parsed.data.type) {
    throw new AiStreamProtocolError("AI stream event name does not match event type");
  }
  return parsed.data;
}

export function createApiClient(options: ApiClientOptions = {}): ApiClient {
  const baseUrl = (options.baseUrl ?? "").replace(/\/+$/, "");

  // Resolve fetch at call time so tests and polyfills can replace it after creation.
  // Session cookies are HttpOnly; credentials must be included on every request.
  const request = async (path: string, init: RequestInit = {}): Promise<Response> => {
    const fetchImpl = options.fetch ?? globalThis.fetch;
    return fetchImpl(`${baseUrl}${path}`, { ...init, credentials: "include" });
  };

  return {
    system: {
      async health(): Promise<HealthResponse> {
        const response = await request(`${API_BASE_PATH}/system/health`, {
          headers: { accept: "application/json" },
        });
        const payload: unknown = await response.json().catch(() => undefined);

        // 503 still carries a valid health document describing a degraded service.
        if (response.ok || response.status === 503) {
          const parsed = healthResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
        }

        throw errorFromPayload(payload, response.status);
      },
    },
    auth: {
      async login(password: string): Promise<AuthSessionResponse> {
        const response = await request(`${API_BASE_PATH}/auth/login`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ password }),
        });
        const payload: unknown = await response.json().catch(() => undefined);

        if (response.ok) {
          const parsed = authSessionResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          throw new ApiClientError({
            message: "Invalid login response",
            status: response.status,
          });
        }
        throw errorFromPayload(payload, response.status);
      },

      async session(): Promise<AuthSessionResponse> {
        const response = await request(`${API_BASE_PATH}/auth/session`, {
          headers: { accept: "application/json" },
        });
        const payload: unknown = await response.json().catch(() => undefined);

        if (response.ok) {
          const parsed = authSessionResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          throw new ApiClientError({
            message: "Invalid session response",
            status: response.status,
          });
        }
        throw errorFromPayload(payload, response.status);
      },

      async logout(): Promise<LogoutResponse> {
        const response = await request(`${API_BASE_PATH}/auth/logout`, {
          method: "POST",
          headers: { accept: "application/json" },
        });
        const payload: unknown = await response.json().catch(() => undefined);

        if (response.ok) {
          const parsed = logoutResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          throw new ApiClientError({
            message: "Invalid logout response",
            status: response.status,
          });
        }
        throw errorFromPayload(payload, response.status);
      },
    },
    ai: {
      async providers(requestOptions: ApiRequestOptions = {}): Promise<AiProviderListResponse> {
        const signal = requestOptions.signal;
        const response = await request(`${API_BASE_PATH}/ai/providers`, {
          headers: { accept: "application/json" },
          ...(signal !== undefined ? { signal } : {}),
        });
        const payload = await readJsonPayload(response, signal);

        if (response.ok) {
          const parsed = aiProviderListResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          throw new ApiClientError({
            message: "Invalid AI provider list response",
            status: response.status,
          });
        }
        throw errorFromPayload(payload, response.status);
      },

      async models(requestOptions: ApiRequestOptions = {}): Promise<AiModelListResponse> {
        const signal = requestOptions.signal;
        const response = await request(`${API_BASE_PATH}/ai/models`, {
          headers: { accept: "application/json" },
          ...(signal !== undefined ? { signal } : {}),
        });
        const payload = await readJsonPayload(response, signal);

        if (response.ok) {
          const parsed = aiModelListResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          throw new ApiClientError({
            message: "Invalid AI model list response",
            status: response.status,
          });
        }
        throw errorFromPayload(payload, response.status);
      },

      async chat(
        chatRequest: AiChatRequest,
        requestOptions: ApiRequestOptions = {},
      ): Promise<AiChatResponse> {
        const signal = requestOptions.signal;
        const response = await request(`${API_BASE_PATH}/ai/chat`, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ ...chatRequest, stream: false }),
          ...(signal !== undefined ? { signal } : {}),
        });
        const payload = await readJsonPayload(response, signal);

        if (response.ok) {
          const parsed = aiChatResponseSchema.safeParse(payload);
          if (parsed.success) {
            return parsed.data;
          }
          throw new ApiClientError({
            message: "Invalid AI chat response",
            status: response.status,
          });
        }
        throw errorFromPayload(payload, response.status);
      },

      async *streamChat(
        chatRequest: AiChatRequest,
        requestOptions: ApiRequestOptions = {},
      ): AsyncGenerator<AiSseEvent, void, void> {
        const signal = requestOptions.signal;
        if (isSignalAborted(signal)) {
          throw abortReason(signal);
        }

        let response: Response;
        try {
          response = await request(`${API_BASE_PATH}/ai/chat`, {
            method: "POST",
            headers: { accept: "text/event-stream", "content-type": "application/json" },
            body: JSON.stringify({ ...chatRequest, stream: true }),
            ...(signal !== undefined ? { signal } : {}),
          });
        } catch (error) {
          if (isAbortError(error)) {
            throw error;
          }
          if (isSignalAborted(signal)) {
            throw abortReason(signal);
          }
          throw new AiStreamInterruptedError("AI stream request failed", { cause: error });
        }

        if (!response.ok) {
          const payload = await readJsonPayload(response, signal);
          throw errorFromPayload(payload, response.status);
        }

        const contentType = response.headers.get("content-type");
        const mediaType = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
        if (mediaType !== "text/event-stream") {
          await response.body?.cancel().catch(() => undefined);
          throw new AiStreamProtocolError(
            "AI stream response must use text/event-stream content type",
          );
        }

        const body = response.body;
        if (body === null) {
          throw new AiStreamProtocolError("AI stream response body is missing");
        }

        try {
          for await (const sseEvent of parseSseStream(
            body,
            signal !== undefined ? { signal } : {},
          )) {
            if (isSignalAborted(signal)) {
              throw abortReason(signal);
            }
            const event = parseAiSseEvent(sseEvent);
            if (event.type === "error") {
              throw new AiStreamApiError(event.error.code, event.error.message);
            }
            if (event.type === "done") {
              yield event;
              return;
            }
            yield event;
          }
          throw new AiStreamProtocolError("AI stream ended without a done event");
        } catch (error) {
          if (isAbortError(error)) {
            throw error;
          }
          if (isSignalAborted(signal)) {
            throw abortReason(signal);
          }
          if (error instanceof SseParseError) {
            throw new AiStreamInterruptedError("AI stream was interrupted", {
              cause: error.cause !== undefined ? error.cause : error,
            });
          }
          throw error;
        }
      },
    },
    settings: {
      ai: {
        async get(requestOptions: ApiRequestOptions = {}): Promise<AiSettingsStatus> {
          const signal = requestOptions.signal;
          const response = await request(`${API_BASE_PATH}/settings/ai`, {
            headers: { accept: "application/json" },
            ...(signal !== undefined ? { signal } : {}),
          });
          const payload = await readJsonPayload(response, signal);

          if (response.ok) {
            const parsed = aiSettingsStatusSchema.safeParse(payload);
            if (parsed.success) {
              return parsed.data;
            }
            throw new ApiClientError({
              message: "Invalid AI settings response",
              status: response.status,
            });
          }
          throw errorFromPayload(payload, response.status);
        },

        async update(
          input: AiSettingsUpdateRequest,
          requestOptions: ApiRequestOptions = {},
        ): Promise<AiSettingsStatus> {
          const signal = requestOptions.signal;
          const response = await request(`${API_BASE_PATH}/settings/ai`, {
            method: "PUT",
            headers: { accept: "application/json", "content-type": "application/json" },
            body: JSON.stringify(input),
            ...(signal !== undefined ? { signal } : {}),
          });
          const payload = await readJsonPayload(response, signal);

          if (response.ok) {
            const parsed = aiSettingsStatusSchema.safeParse(payload);
            if (parsed.success) {
              return parsed.data;
            }
            throw new ApiClientError({
              message: "Invalid AI settings response",
              status: response.status,
            });
          }
          throw errorFromPayload(payload, response.status);
        },

        async clear(requestOptions: ApiRequestOptions = {}): Promise<AiSettingsStatus> {
          const signal = requestOptions.signal;
          const response = await request(`${API_BASE_PATH}/settings/ai`, {
            method: "DELETE",
            headers: { accept: "application/json" },
            ...(signal !== undefined ? { signal } : {}),
          });
          const payload = await readJsonPayload(response, signal);

          if (response.ok) {
            const parsed = aiSettingsStatusSchema.safeParse(payload);
            if (parsed.success) {
              return parsed.data;
            }
            throw new ApiClientError({
              message: "Invalid AI settings response",
              status: response.status,
            });
          }
          throw errorFromPayload(payload, response.status);
        },
      },
    },
  };
}
