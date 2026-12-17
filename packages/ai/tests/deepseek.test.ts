import { describe, expect, it, vi } from "vitest";
import { AiError } from "../src/errors.js";
import { createDeepSeekProvider } from "../src/providers/deepseek.js";
import { createAiRuntime } from "../src/service.js";
import type {
  AiModelCapabilities,
  AiModelDefinition,
  AiProviderStreamEvent,
  AiRequest,
} from "../src/types.js";
import { collectProviderStream, collectStream } from "./helpers/fake-provider.js";

const configuredCapabilities: AiModelCapabilities = {
  streaming: true,
  systemPrompt: true,
  temperature: true,
  jsonOutput: false,
};

const configuredModels: readonly AiModelDefinition[] = [
  {
    id: "configured-chat",
    displayName: "Configured Chat Model",
    contextWindow: 16_000,
    maxOutputTokens: 4_096,
    capabilities: configuredCapabilities,
  },
];

type FetchHandler = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: Parameters<typeof globalThis.fetch>[1],
) => Promise<Response>;

function createFetch(handler: FetchHandler) {
  return vi.fn(
    async (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => handler(input, init),
  );
}

function createProvider(
  fetchMock: ReturnType<typeof createFetch>,
  overrides: { apiKey?: string; baseUrl?: string } = {},
) {
  return createDeepSeekProvider({
    apiKey: overrides.apiKey ?? "test-api-key",
    ...(overrides.baseUrl !== undefined ? { baseUrl: overrides.baseUrl } : {}),
    models: configuredModels,
    fetch: fetchMock as unknown as typeof globalThis.fetch,
  });
}

function chatRequest(overrides: Partial<AiRequest> = {}): AiRequest {
  return {
    model: "deepseek:configured-chat",
    messages: [{ role: "user", content: "hello" }],
    ...overrides,
  };
}

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
  });
}

function sseResponse(chunks: readonly string[]): Response {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

describe("createDeepSeekProvider complete", () => {
  it("uses configured models and maps request/response fields", async () => {
    const fetchMock = createFetch(async () =>
      jsonResponse({
        id: "completion-1",
        choices: [
          {
            message: { role: "assistant", content: "hi there" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
      }),
    );
    const provider = createProvider(fetchMock, { baseUrl: "https://deepseek.test/v1/" });

    expect(provider.id).toBe("deepseek");
    expect(provider.models.map((model) => model.ref)).toEqual(["deepseek:configured-chat"]);

    const result = await provider.complete(
      chatRequest({ temperature: 0.2, maxOutputTokens: 100 }),
      provider.models[0]!,
      { requestId: "req-1", signal: new AbortController().signal },
    );

    expect(result).toEqual({
      id: "completion-1",
      content: "hi there",
      finishReason: "stop",
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://deepseek.test/v1/chat/completions");
    expect(init?.method).toBe("POST");
    const headers = init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe("Bearer test-api-key");
    expect(JSON.parse(String(init?.body))).toEqual({
      model: "configured-chat",
      messages: [{ role: "user", content: "hello" }],
      temperature: 0.2,
      max_tokens: 100,
      stream: false,
    });
  });

  it("leaves missing or partial usage undefined for service-level estimation", async () => {
    const fetchMock = createFetch(async () =>
      jsonResponse({
        choices: [{ message: { content: "ok" }, finish_reason: "length" }],
        usage: { prompt_tokens: 3 },
      }),
    );
    const provider = createProvider(fetchMock);

    const result = await provider.complete(chatRequest(), provider.models[0]!, {
      requestId: "req-2",
      signal: new AbortController().signal,
    });

    expect(result.finishReason).toBe("length");
    expect(result.usage).toBeUndefined();
  });

  it("maps HTTP status codes and Retry-After without leaking response bodies", async () => {
    const cases: Array<{
      status: number;
      code: string;
      retryable: boolean;
      retryAfterMs?: number;
    }> = [
      { status: 401, code: "AUTH", retryable: false },
      { status: 429, code: "RATE_LIMIT", retryable: true, retryAfterMs: 2_000 },
      { status: 500, code: "PROVIDER_UNAVAILABLE", retryable: true },
      { status: 400, code: "INVALID_REQUEST", retryable: false },
    ];

    for (const testCase of cases) {
      const fetchMock = createFetch(async () =>
        jsonResponse(
          { error: { message: "secret upstream detail" } },
          {
            status: testCase.status,
            headers: testCase.status === 429 ? { "retry-after": "2" } : {},
          },
        ),
      );
      const provider = createProvider(fetchMock);

      const error = await provider
        .complete(chatRequest(), provider.models[0]!, {
          requestId: `req-${testCase.status}`,
          signal: new AbortController().signal,
        })
        .catch((caught: unknown) => caught);

      expect(error).toBeInstanceOf(AiError);
      expect(error).toMatchObject({
        code: testCase.code,
        retryable: testCase.retryable,
        statusCode: testCase.status,
      });
      expect((error as AiError).message).not.toContain("secret upstream detail");
      if (testCase.retryAfterMs !== undefined) {
        expect((error as AiError).retryAfterMs).toBe(testCase.retryAfterMs);
      }
    }
  });

  it("maps network errors, invalid JSON, invalid payloads and missing keys", async () => {
    const networkProvider = createProvider(
      createFetch(async () => {
        throw new Error("socket hang up");
      }),
    );
    await expect(
      networkProvider.complete(chatRequest(), networkProvider.models[0]!, {
        requestId: "net-req",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "NETWORK", retryable: true });

    const invalidJsonProvider = createProvider(
      createFetch(async () => new Response("not json", { status: 200 })),
    );
    await expect(
      invalidJsonProvider.complete(chatRequest(), invalidJsonProvider.models[0]!, {
        requestId: "json-req",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });

    const invalidPayloadProvider = createProvider(
      createFetch(async () => jsonResponse({ choices: [{ message: {} }] })),
    );
    await expect(
      invalidPayloadProvider.complete(chatRequest(), invalidPayloadProvider.models[0]!, {
        requestId: "payload-req",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });

    const missingKeyFetch = createFetch(async () => jsonResponse({}));
    const missingKeyProvider = createProvider(missingKeyFetch, { apiKey: "" });
    await expect(
      missingKeyProvider.complete(chatRequest(), missingKeyProvider.models[0]!, {
        requestId: "key-req",
        signal: new AbortController().signal,
      }),
    ).rejects.toMatchObject({ code: "CONFIG" });
    expect(missingKeyFetch).not.toHaveBeenCalled();
  });

  it("aborts active requests on provider stop and checks health locally", async () => {
    const fetchMock = createFetch(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(new Error("aborted by stop")), {
            once: true,
          });
        }),
    );
    const provider = createProvider(fetchMock);
    const request = provider.complete(chatRequest(), provider.models[0]!, {
      requestId: "stop-req",
      signal: new AbortController().signal,
    });

    await Promise.resolve();
    await provider.stop?.();

    await expect(request).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    await expect(provider.healthCheck?.()).resolves.toEqual({
      status: "degraded",
      details: { reason: "stopped" },
    });

    const healthFetch = createFetch(async () => {
      throw new Error("health must not call the network");
    });
    const healthy = createProvider(healthFetch);
    await expect(healthy.healthCheck?.()).resolves.toEqual({ status: "ok" });
    expect(healthFetch).not.toHaveBeenCalled();
  });
});

describe("createDeepSeekProvider stream", () => {
  it("parses SSE across chunk boundaries and yields connected, deltas, and finish", async () => {
    const sse = [
      'data: {"choices":[{"delta":{"role":"assistant","content":"你好"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":" world"},"finish_reason":"stop"}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n',
      "data: [DONE]\n\n",
    ].join("");
    const bytes = new TextEncoder().encode(sse);
    // Split every few bytes, including inside a multi-byte character.
    const chunks: Uint8Array[] = [];
    for (let index = 0; index < bytes.length; index += 5) {
      chunks.push(bytes.slice(index, index + 5));
    }
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(chunk);
        }
        controller.close();
      },
    });
    const fetchMock = createFetch(
      async () =>
        new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } }),
    );
    const provider = createProvider(fetchMock);

    const events: AiProviderStreamEvent[] = [];
    for await (const event of provider.stream(chatRequest(), provider.models[0]!, {
      requestId: "stream-req",
      signal: new AbortController().signal,
    })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: "connected" },
      { type: "delta", text: "你好" },
      { type: "delta", text: " world" },
      {
        type: "finish",
        finishReason: "stop",
        usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
      },
    ]);
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true });
  });

  it("maps stream HTTP errors and malformed SSE", async () => {
    const httpProvider = createProvider(
      createFetch(async () => jsonResponse({ error: "forbidden" }, { status: 403 })),
    );
    await expect(
      collectProviderStream(
        httpProvider.stream(chatRequest(), httpProvider.models[0]!, {
          requestId: "stream-403",
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toMatchObject({ code: "AUTH", statusCode: 403 });

    const malformedProvider = createProvider(
      createFetch(async () => sseResponse(["data: {broken\n\n"])),
    );
    await expect(
      collectProviderStream(
        malformedProvider.stream(chatRequest(), malformedProvider.models[0]!, {
          requestId: "stream-bad",
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });

    const incompleteProvider = createProvider(
      createFetch(async () =>
        sseResponse(['data: {"choices":[{"delta":{"content":"partial"}}]}\n\n']),
      ),
    );
    await expect(
      collectProviderStream(
        incompleteProvider.stream(chatRequest(), incompleteProvider.models[0]!, {
          requestId: "stream-incomplete",
          signal: new AbortController().signal,
        }),
      ),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("works through AiRuntime with usage and metadata mapping", async () => {
    const fetchMock = createFetch(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"content":"a"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"b"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":1,"total_tokens":3}}\n\n',
        "data: [DONE]\n\n",
      ]),
    );
    const provider = createProvider(fetchMock);
    const runtime = createAiRuntime({ providers: [provider] });
    await runtime.start();

    const events = await collectStream(
      runtime.service.stream(chatRequest(), { requestId: "runtime-stream" }),
    );

    expect(events.map((event) => event.type)).toEqual(["start", "delta", "delta", "usage", "done"]);
    const done = events[events.length - 1];
    expect(done).toMatchObject({
      type: "done",
      finishReason: "stop",
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3, source: "provider" },
      metadata: {
        providerId: "deepseek",
        modelId: "configured-chat",
        requestId: "runtime-stream",
        attempts: 1,
      },
    });
    await runtime.stop();
  });
});
