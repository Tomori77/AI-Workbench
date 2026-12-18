import {
  AiError,
  type AiCallOptions,
  type AiModel,
  type AiProviderInfo,
  type AiRequest,
  type AiResponse,
  type AiService,
  type AiStreamEvent,
} from "@ai-os/ai";
import {
  createAuthService,
  createMemoryLoginLimitStore,
  createMemorySessionStore,
  hashPassword,
  SESSION_COOKIE_NAME,
} from "@ai-os/auth";
import { createLogger } from "@ai-os/logger";
import {
  API_BASE_PATH,
  aiChatResponseSchema,
  aiModelListResponseSchema,
  aiProviderListResponseSchema,
  aiSseEventSchema,
  apiErrorResponseSchema,
  healthResponseSchema,
  type AiSseEvent,
} from "@ai-os/shared";
import type { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";

const logger = createLogger({ name: "api-ai-test", level: "silent" });
const PASSWORD = "test-password";
const passwordHash = await hashPassword(PASSWORD, { iterations: 1000 });

const testModel: AiModel = {
  providerId: "fake",
  modelId: "test-model",
  ref: "fake:test-model",
  displayName: "Test Model",
  contextWindow: 8192,
  maxOutputTokens: 1024,
  capabilities: {
    streaming: true,
    systemPrompt: true,
    temperature: true,
    jsonOutput: false,
  },
};

const testUsage = {
  inputTokens: 3,
  outputTokens: 2,
  totalTokens: 5,
  source: "provider" as const,
};

const testMetadata = {
  providerId: "fake",
  modelId: "test-model",
  requestId: "req-1",
  durationMs: 12,
  attempts: 1,
};

const testResponse: AiResponse = {
  id: "completion-1",
  model: "fake:test-model",
  content: "hello",
  finishReason: "stop",
  usage: testUsage,
  metadata: testMetadata,
};

function defaultStream(request: AiRequest): AsyncIterable<AiStreamEvent> {
  return (async function* () {
    yield { type: "start", requestId: "req-1", model: request.model };
    yield { type: "delta", text: "hel" };
    yield { type: "delta", text: "lo" };
    yield { type: "usage", usage: testUsage };
    yield { type: "done", finishReason: "stop", usage: testUsage, metadata: testMetadata };
  })();
}

function createFakeAiService(overrides: Partial<AiService> = {}): AiService {
  return {
    listProviders: vi.fn(() => [{ id: "fake", models: [testModel] }]),
    listModels: vi.fn(() => [testModel]),
    complete: vi.fn(async () => testResponse),
    stream: vi.fn((request: AiRequest) => defaultStream(request)),
    ...overrides,
  };
}

function createHarness(ai?: AiService): Hono {
  const auth = createAuthService({
    passwordHash,
    sessionStore: createMemorySessionStore(),
    loginLimitStore: createMemoryLoginLimitStore(),
  });
  return createApp({
    logger,
    database: { checkConnection: async () => undefined },
    auth,
    version: "0.1.0-test",
    corsOrigins: ["http://localhost:5173"],
    ...(ai !== undefined ? { ai } : {}),
  });
}

async function login(app: Hono): Promise<Record<string, string>> {
  const response = await app.fetch(
    new Request(`http://localhost${API_BASE_PATH}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  expect(response.status).toBe(200);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const token = setCookie.split(";")[0]?.split("=")[1] ?? "";
  expect(token.length).toBeGreaterThan(0);
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function getAiRequest(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`http://localhost${API_BASE_PATH}/ai/${path}`, { headers });
}

function chatRequest(
  headers: Record<string, string> = {},
  body: unknown = {
    model: "fake:test-model",
    messages: [{ role: "user", content: "hello" }],
  },
  init: { signal?: AbortSignal } = {},
): Request {
  return new Request(`http://localhost${API_BASE_PATH}/ai/chat`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
}

interface ParsedSseEvent {
  readonly event: string | undefined;
  readonly data: unknown;
}

function parseSse(text: string): ParsedSseEvent[] {
  return text
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .map((block) => {
      let event: string | undefined;
      const dataLines: string[] = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith("event:")) {
          event = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataLines.push(line.slice(5).trim());
        }
      }
      return { event, data: JSON.parse(dataLines.join("\n")) as unknown };
    });
}

function sseEvents(text: string): AiSseEvent[] {
  return parseSse(text).map((entry) => aiSseEventSchema.parse(entry.data));
}

describe("AI API authentication", () => {
  it("requires a valid session for providers, models, and chat", async () => {
    const listProviders = vi.fn(() => [{ id: "fake", models: [testModel] }]);
    const listModels = vi.fn(() => [testModel]);
    const complete = vi.fn(async () => testResponse);
    const service = createFakeAiService({ listProviders, listModels, complete });
    const app = createHarness(service);

    const responses = await Promise.all([
      app.fetch(getAiRequest("providers")),
      app.fetch(getAiRequest("models")),
      app.fetch(chatRequest()),
    ]);

    for (const response of responses) {
      expect(response.status).toBe(401);
      const body = apiErrorResponseSchema.parse(await response.json());
      expect(body.error.code).toBe("UNAUTHORIZED");
    }
    expect(listProviders).not.toHaveBeenCalled();
    expect(listModels).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
  });
});

describe("AI API without an AiService", () => {
  it("returns configured:false and empty lists for providers and models", async () => {
    const app = createHarness();
    const authHeaders = await login(app);

    const providersResponse = await app.fetch(getAiRequest("providers", authHeaders));
    expect(providersResponse.status).toBe(200);
    expect(aiProviderListResponseSchema.parse(await providersResponse.json())).toEqual({
      configured: false,
      providers: [],
    });

    const modelsResponse = await app.fetch(getAiRequest("models", authHeaders));
    expect(modelsResponse.status).toBe(200);
    expect(aiModelListResponseSchema.parse(await modelsResponse.json())).toEqual({
      configured: false,
      models: [],
    });
  });

  it("returns a clear 503 for chat when AI is not configured", async () => {
    const app = createHarness();
    const authHeaders = await login(app);

    const response = await app.fetch(chatRequest(authHeaders));

    expect(response.status).toBe(503);
    const body = apiErrorResponseSchema.parse(await response.json());
    expect(body.error).toEqual({
      code: "SERVICE_UNAVAILABLE",
      message: "AI service is not configured",
    });
  });
});

describe("AI API configured metadata", () => {
  it("projects provider and model metadata without leaking extra fields", async () => {
    const providerWithExtra = {
      id: "fake",
      models: [testModel],
      apiKey: "provider-secret",
      baseUrl: "https://secret.example",
    } as unknown as AiProviderInfo;
    const modelWithExtra = { ...testModel, apiKey: "model-secret" } as unknown as AiModel;
    const service = createFakeAiService({
      listProviders: vi.fn(() => [providerWithExtra]),
      listModels: vi.fn(() => [modelWithExtra]),
    });
    const app = createHarness(service);
    const authHeaders = await login(app);

    const providersResponse = await app.fetch(getAiRequest("providers", authHeaders));
    expect(providersResponse.status).toBe(200);
    const providersText = await providersResponse.text();
    expect(providersText).not.toContain("provider-secret");
    expect(aiProviderListResponseSchema.parse(JSON.parse(providersText))).toEqual({
      configured: true,
      providers: [{ id: "fake" }],
    });

    const modelsResponse = await app.fetch(getAiRequest("models", authHeaders));
    expect(modelsResponse.status).toBe(200);
    const modelsText = await modelsResponse.text();
    expect(modelsText).not.toContain("model-secret");
    expect(aiModelListResponseSchema.parse(JSON.parse(modelsText))).toEqual({
      configured: true,
      models: [testModel],
    });
  });
});

describe("AI API non-streaming chat", () => {
  it("maps the request, calls complete, and returns a safe projection", async () => {
    let receivedRequest: AiRequest | undefined;
    let receivedSignal: AbortSignal | undefined;
    const responseWithExtra = {
      ...testResponse,
      apiKey: "response-secret",
      rawProviderBody: "provider-raw-body",
    } as unknown as AiResponse;
    const complete = vi.fn(async (request: AiRequest, options?: AiCallOptions) => {
      receivedRequest = request;
      receivedSignal = options?.signal;
      return responseWithExtra;
    });
    const app = createHarness(createFakeAiService({ complete }));
    const authHeaders = await login(app);

    const response = await app.fetch(
      chatRequest(authHeaders, {
        model: "fake:test-model",
        messages: [{ role: "user", content: "hello" }],
        temperature: 0.5,
        maxOutputTokens: 128,
      }),
    );

    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain("response-secret");
    expect(raw).not.toContain("provider-raw-body");
    expect(aiChatResponseSchema.parse(JSON.parse(raw))).toEqual(testResponse);
    expect(receivedRequest).toEqual({
      model: "fake:test-model",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.5,
      maxOutputTokens: 128,
    });
    expect(receivedRequest).not.toHaveProperty("stream");
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    expect(receivedSignal?.aborted).toBe(false);
  });

  it("rejects oversized chat bodies", async () => {
    const complete = vi.fn(async () => testResponse);
    const app = createHarness(createFakeAiService({ complete }));
    const authHeaders = await login(app);
    const oversizedContent = "x".repeat(140 * 1024);

    const response = await app.fetch(
      chatRequest(authHeaders, {
        model: "fake:test-model",
        messages: [{ role: "user", content: oversizedContent }],
      }),
    );

    expect(response.status).toBe(400);
    const body = apiErrorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe("BAD_REQUEST");
    expect(complete).not.toHaveBeenCalled();
  });
});

describe("AI API streaming chat", () => {
  it("returns SSE events in start, delta, usage, done order with safe delta content", async () => {
    let receivedRequest: AiRequest | undefined;
    let receivedSignal: AbortSignal | undefined;
    const stream = vi.fn((request: AiRequest, options?: AiCallOptions) => {
      receivedRequest = request;
      receivedSignal = options?.signal;
      return defaultStream(request);
    });
    const app = createHarness(createFakeAiService({ stream }));
    const authHeaders = await login(app);

    const response = await app.fetch(
      chatRequest(authHeaders, {
        model: "fake:test-model",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    const raw = await response.text();
    const parsed = parseSse(raw);
    expect(parsed.map((entry) => entry.event)).toEqual([
      "start",
      "delta",
      "delta",
      "usage",
      "done",
    ]);
    const events = sseEvents(raw);
    expect(events[0]).toEqual({ type: "start", requestId: "req-1", model: "fake:test-model" });
    expect(events[1]).toEqual({ type: "delta", text: "hel" });
    expect(events[2]).toEqual({ type: "delta", text: "lo" });
    expect(receivedRequest).toEqual({
      model: "fake:test-model",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(receivedRequest).not.toHaveProperty("stream");
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
  });

  it("preserves usage and metadata in usage and done events", async () => {
    const app = createHarness(createFakeAiService());
    const authHeaders = await login(app);

    const response = await app.fetch(
      chatRequest(authHeaders, {
        model: "fake:test-model",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );

    expect(response.status).toBe(200);
    const events = sseEvents(await response.text());
    expect(events[3]).toEqual({ type: "usage", usage: testUsage });
    expect(events[4]).toEqual({
      type: "done",
      finishReason: "stop",
      usage: testUsage,
      metadata: testMetadata,
    });
  });

  it("returns a JSON error envelope when streaming fails before the first event", async () => {
    const rawProviderMessage = "raw-provider-body-before-start";
    const failureCases: Array<() => AsyncIterable<AiStreamEvent>> = [
      () => {
        throw new AiError({
          code: "AUTH",
          message: rawProviderMessage,
          cause: new Error("secret-cause-before-start"),
        });
      },
      () => ({
        [Symbol.asyncIterator](): AsyncIterator<AiStreamEvent> {
          return {
            next: async () => {
              throw new AiError({
                code: "AUTH",
                message: rawProviderMessage,
                cause: new Error("secret-cause-before-start"),
              });
            },
          };
        },
      }),
    ];

    for (const createStream of failureCases) {
      const app = createHarness(createFakeAiService({ stream: vi.fn(createStream) }));
      const authHeaders = await login(app);

      const response = await app.fetch(
        chatRequest(authHeaders, {
          model: "fake:test-model",
          messages: [{ role: "user", content: "hello" }],
          stream: true,
        }),
      );

      expect(response.status).toBe(503);
      expect(response.headers.get("content-type")).toContain("application/json");
      const raw = await response.text();
      expect(raw).not.toContain(rawProviderMessage);
      expect(raw).not.toContain("secret-cause-before-start");
      const body = apiErrorResponseSchema.parse(JSON.parse(raw));
      expect(body.error).toEqual({
        code: "SERVICE_UNAVAILABLE",
        message: "AI provider authentication failed",
      });
    }
  });

  it("sends an SSE error event without done when the stream fails after starting", async () => {
    const rawProviderMessage = "raw-provider-body-after-start";
    const stream = vi.fn((request: AiRequest) =>
      (async function* () {
        yield { type: "start", requestId: "req-1", model: request.model } satisfies AiStreamEvent;
        yield { type: "delta", text: "partial" } satisfies AiStreamEvent;
        throw new AiError({
          code: "NETWORK",
          message: rawProviderMessage,
          cause: new Error("secret-cause-after-start"),
        });
      })(),
    );
    const app = createHarness(createFakeAiService({ stream }));
    const authHeaders = await login(app);

    const response = await app.fetch(
      chatRequest(authHeaders, {
        model: "fake:test-model",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );

    expect(response.status).toBe(200);
    const raw = await response.text();
    expect(raw).not.toContain(rawProviderMessage);
    expect(raw).not.toContain("secret-cause-after-start");
    const events = sseEvents(raw);
    expect(events.map((event) => event.type)).toEqual(["start", "delta", "error"]);
    expect(events[2]).toEqual({
      type: "error",
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "AI provider is unreachable",
      },
    });
    expect(events.some((event) => event.type === "done")).toBe(false);
  });
});

describe("AI API error mapping", () => {
  const mappings = [
    { aiCode: "CONFIG", status: 503, apiCode: "SERVICE_UNAVAILABLE" },
    { aiCode: "INVALID_REQUEST", status: 400, apiCode: "BAD_REQUEST" },
    { aiCode: "AUTH", status: 503, apiCode: "SERVICE_UNAVAILABLE" },
    { aiCode: "RATE_LIMIT", status: 429, apiCode: "TOO_MANY_REQUESTS" },
    { aiCode: "TIMEOUT", status: 503, apiCode: "SERVICE_UNAVAILABLE" },
    { aiCode: "NETWORK", status: 503, apiCode: "SERVICE_UNAVAILABLE" },
    { aiCode: "PROVIDER_UNAVAILABLE", status: 503, apiCode: "SERVICE_UNAVAILABLE" },
    { aiCode: "INVALID_RESPONSE", status: 503, apiCode: "SERVICE_UNAVAILABLE" },
    { aiCode: "UNKNOWN", status: 500, apiCode: "INTERNAL_ERROR" },
  ] as const;

  it.each(mappings)(
    "maps AiError $aiCode to HTTP $status and $apiCode",
    async ({ aiCode, status, apiCode }) => {
      const rawProviderMessage = `raw-provider-body-${aiCode}`;
      const complete = vi.fn(async () => {
        throw new AiError({
          code: aiCode,
          message: rawProviderMessage,
          cause: new Error("secret-cause"),
          statusCode: aiCode === "AUTH" ? 401 : aiCode === "RATE_LIMIT" ? 429 : undefined,
        });
      });
      const app = createHarness(createFakeAiService({ complete }));
      const authHeaders = await login(app);

      const response = await app.fetch(chatRequest(authHeaders));

      expect(response.status).toBe(status);
      const raw = await response.text();
      expect(raw).not.toContain(rawProviderMessage);
      expect(raw).not.toContain("secret-cause");
      const body = apiErrorResponseSchema.parse(JSON.parse(raw));
      expect(body.error.code).toBe(apiCode);
    },
  );

  it("returns a validated Retry-After header for provider rate limits", async () => {
    const complete = vi.fn(async () => {
      throw new AiError({
        code: "RATE_LIMIT",
        message: "raw rate limit body",
        retryAfterMs: 2_501,
      });
    });
    const app = createHarness(createFakeAiService({ complete }));
    const authHeaders = await login(app);

    const response = await app.fetch(chatRequest(authHeaders));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3");
    const body = apiErrorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe("TOO_MANY_REQUESTS");
  });

  it("omits invalid Retry-After values", async () => {
    const complete = vi.fn(async () => {
      throw new AiError({
        code: "RATE_LIMIT",
        message: "raw rate limit body",
        retryAfterMs: Number.NaN,
      });
    });
    const app = createHarness(createFakeAiService({ complete }));
    const authHeaders = await login(app);

    const response = await app.fetch(chatRequest(authHeaders));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBeNull();
  });
});

describe("AI API cancellation and isolation", () => {
  it("propagates a client abort signal to complete and treats cancellation as aborted", async () => {
    let receivedSignal: AbortSignal | undefined;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    const complete = vi.fn((_request: AiRequest, options?: AiCallOptions) => {
      receivedSignal = options?.signal;
      notifyStarted();
      return new Promise<AiResponse>((_resolve, reject) => {
        const signal = options?.signal;
        const onAbort = (): void => {
          reject(new AiError({ code: "ABORTED", message: "raw abort message" }));
        };
        if (signal?.aborted === true) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    });
    const app = createHarness(createFakeAiService({ complete }));
    const authHeaders = await login(app);
    const controller = new AbortController();

    const responsePromise = app.fetch(
      chatRequest(authHeaders, undefined, {
        signal: controller.signal,
      }),
    );
    await started;
    expect(receivedSignal?.aborted).toBe(false);
    controller.abort();
    const response = await responsePromise;

    expect(receivedSignal?.aborted).toBe(true);
    expect(response.status).toBe(499);
  });

  it("aborts the upstream stream and stops when the SSE client disconnects", async () => {
    let receivedSignal: AbortSignal | undefined;
    let iteratorClosed = false;
    const stream = vi.fn((request: AiRequest, options?: AiCallOptions) => {
      return (async function* () {
        receivedSignal = options?.signal;
        try {
          yield { type: "start", requestId: "req-1", model: request.model } satisfies AiStreamEvent;
          yield { type: "delta", text: "first" } satisfies AiStreamEvent;
          await new Promise<void>((resolve) => {
            if (options?.signal?.aborted === true) {
              resolve();
              return;
            }
            options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          });
          if (options?.signal?.aborted !== true) {
            yield { type: "delta", text: "must-not-be-written" } satisfies AiStreamEvent;
          }
        } finally {
          iteratorClosed = true;
        }
      })();
    });
    const app = createHarness(createFakeAiService({ stream }));
    const authHeaders = await login(app);

    const response = await app.fetch(
      chatRequest(authHeaders, {
        model: "fake:test-model",
        messages: [{ role: "user", content: "hello" }],
        stream: true,
      }),
    );

    expect(response.status).toBe(200);
    expect(receivedSignal).toBeInstanceOf(AbortSignal);
    const reader = response.body?.getReader();
    expect(reader).toBeDefined();
    const firstChunk = await reader?.read();
    expect(new TextDecoder().decode(firstChunk?.value)).toContain("event: start");
    await reader?.cancel();

    await vi.waitFor(() => {
      expect(receivedSignal?.aborted).toBe(true);
      expect(iteratorClosed).toBe(true);
    });
  });

  it("does not let AI route failures affect other API routes", async () => {
    const complete = vi.fn(async () => {
      throw new Error("raw internal provider error");
    });
    const app = createHarness(createFakeAiService({ complete }));
    const authHeaders = await login(app);

    const chatResponse = await app.fetch(chatRequest(authHeaders));
    expect(chatResponse.status).toBe(500);
    const chatRaw = await chatResponse.text();
    expect(chatRaw).not.toContain("raw internal provider error");
    expect(apiErrorResponseSchema.parse(JSON.parse(chatRaw)).error.code).toBe("INTERNAL_ERROR");

    const healthResponse = await app.fetch(
      new Request(`http://localhost${API_BASE_PATH}/system/health`),
    );
    expect(healthResponse.status).toBe(200);
    expect(healthResponseSchema.parse(await healthResponse.json()).status).toBe("ok");

    const sessionResponse = await app.fetch(
      new Request(`http://localhost${API_BASE_PATH}/auth/session`, { headers: authHeaders }),
    );
    expect(sessionResponse.status).toBe(200);
  });
});
