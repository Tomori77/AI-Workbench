import { describe, expect, it, vi } from "vitest";
import {
  AiStreamApiError,
  AiStreamInterruptedError,
  AiStreamProtocolError,
  ApiClientError,
  createApiClient,
  type AiChatRequest,
  type AiSseEvent,
} from "../src/index.js";

const encoder = new TextEncoder();

const providerListBody = {
  configured: true,
  providers: [{ id: "deepseek" }],
} as const;

const modelListBody = {
  configured: true,
  models: [
    {
      providerId: "deepseek",
      modelId: "deepseek-chat",
      ref: "deepseek:deepseek-chat",
      displayName: "DeepSeek Chat",
      contextWindow: 65536,
      maxOutputTokens: 8192,
      capabilities: {
        streaming: true,
        systemPrompt: true,
        temperature: true,
        jsonOutput: true,
      },
    },
  ],
} as const;

const chatRequest: AiChatRequest = {
  model: "deepseek:deepseek-chat",
  messages: [{ role: "user", content: "hello" }],
  stream: false,
};

const usage = {
  inputTokens: 3,
  outputTokens: 2,
  totalTokens: 5,
  source: "provider",
} as const;

const metadata = {
  providerId: "deepseek",
  modelId: "deepseek-chat",
  requestId: "req-1",
  durationMs: 12,
  attempts: 1,
} as const;

const chatResponseBody = {
  id: "chat-1",
  model: "deepseek:deepseek-chat",
  content: "hi",
  finishReason: "stop",
  usage,
  metadata,
} as const;

const startEvent = {
  type: "start",
  requestId: "req-1",
  model: "deepseek:deepseek-chat",
} as const;
const deltaEvent = { type: "delta", text: "Hel" } as const;
const usageEvent = { type: "usage", usage } as const;
const doneEvent = {
  type: "done",
  finishReason: "stop",
  usage,
  metadata,
} as const;
const errorEvent = {
  type: "error",
  error: { code: "SERVICE_UNAVAILABLE", message: "AI provider is unreachable" },
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function sseFrame(event: string, data: unknown): string {
  const serialized = typeof data === "string" ? data : JSON.stringify(data);
  return `event: ${event}\ndata: ${serialized}\n\n`;
}

function sseResponse(
  chunks: readonly string[],
  options: { readonly contentType?: string | null; readonly status?: number } = {},
): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  const headers = new Headers();
  if (options.contentType !== null) {
    headers.set("content-type", options.contentType ?? "text/event-stream");
  }
  return new Response(stream, { status: options.status ?? 200, headers });
}

interface ControlledStream {
  readonly stream: ReadableStream<Uint8Array>;
  enqueue(text: string): void;
  close(): void;
  fail(error: unknown): void;
  isCancelled(): boolean;
}

function createControlledStream(): ControlledStream {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
    cancel() {
      cancelled = true;
    },
  });
  const requireController = (): ReadableStreamDefaultController<Uint8Array> => {
    if (controller === undefined) {
      throw new Error("Stream controller is not ready");
    }
    return controller;
  };
  return {
    stream,
    enqueue(text: string): void {
      requireController().enqueue(encoder.encode(text));
    },
    close(): void {
      requireController().close();
    },
    fail(error: unknown): void {
      requireController().error(error);
    },
    isCancelled: () => cancelled,
  };
}

async function collectStream(iterable: AsyncIterable<AiSseEvent>): Promise<AiSseEvent[]> {
  const events: AiSseEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

describe("AI API client", () => {
  it("requests the provider list with GET and parses the response", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(providerListBody),
    );
    const client = createApiClient({
      baseUrl: "http://localhost:3001/",
      fetch: fetchMock,
    });

    await expect(client.ai.providers()).resolves.toEqual(providerListBody);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:3001/api/v1/ai/providers");
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.method ?? "GET").toBe("GET");
    expect(init).toMatchObject({
      credentials: "include",
      headers: { accept: "application/json" },
    });
  });

  it("requests the model list with GET and parses the response", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(modelListBody),
    );
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.ai.models()).resolves.toEqual(modelListBody);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/ai/models");
    const init = fetchMock.mock.calls[0]?.[1];
    expect(init?.method ?? "GET").toBe("GET");
    expect(init).toMatchObject({
      credentials: "include",
      headers: { accept: "application/json" },
    });
  });

  it("posts a non-streaming chat request with stream false and parses the response", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(chatResponseBody),
    );
    const client = createApiClient({ fetch: fetchMock });
    const request: AiChatRequest = {
      ...chatRequest,
      temperature: 0.5,
      maxOutputTokens: 100,
    };

    await expect(client.ai.chat(request)).resolves.toEqual(chatResponseBody);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/ai/chat");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ ...request, stream: false }),
    });
  });

  it("forwards AbortSignal for providers, models, and non-streaming chat", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(providerListBody))
      .mockResolvedValueOnce(jsonResponse(modelListBody))
      .mockResolvedValueOnce(jsonResponse(chatResponseBody));
    const client = createApiClient({ fetch: fetchMock });
    const controller = new AbortController();

    await client.ai.providers({ signal: controller.signal });
    await client.ai.models({ signal: controller.signal });
    await client.ai.chat(chatRequest, { signal: controller.signal });

    for (const call of fetchMock.mock.calls) {
      expect(call[1]?.signal).toBe(controller.signal);
    }
  });

  it("reuses ApiClientError for non-2xx AI responses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "SERVICE_UNAVAILABLE", message: "AI service is not configured" } },
          503,
        ),
      );
    const client = createApiClient({ fetch: fetchMock });

    const providerError = await client.ai.providers().catch((caught: unknown) => caught);

    expect(providerError).toBeInstanceOf(ApiClientError);
    expect(providerError).toMatchObject({
      status: 401,
      code: "UNAUTHORIZED",
      message: "Authentication required",
    });
    await expect(client.ai.chat(chatRequest)).rejects.toMatchObject({
      name: "ApiClientError",
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "AI service is not configured",
    });
  });

  it("rejects invalid non-streaming AI responses from Zod validation", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ configured: "yes", providers: [] }))
      .mockResolvedValueOnce(jsonResponse({ configured: true, models: [{ ref: "bad" }] }))
      .mockResolvedValueOnce(jsonResponse({ content: "missing fields" }));
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.ai.providers()).rejects.toMatchObject({
      name: "ApiClientError",
      status: 200,
      message: "Invalid AI provider list response",
    });
    await expect(client.ai.models()).rejects.toMatchObject({
      name: "ApiClientError",
      status: 200,
      message: "Invalid AI model list response",
    });
    await expect(client.ai.chat(chatRequest)).rejects.toMatchObject({
      name: "ApiClientError",
      status: 200,
      message: "Invalid AI chat response",
    });
  });
});

describe("AI streaming client", () => {
  it("posts a streaming chat request and yields start, delta, usage, done events", async () => {
    const response = sseResponse(
      [
        sseFrame("start", startEvent),
        sseFrame("delta", deltaEvent),
        sseFrame("usage", usageEvent),
        sseFrame("done", doneEvent),
      ],
      { contentType: "text/event-stream; charset=utf-8" },
    );
    const fetchMock = vi.fn(
      async (_input: string | URL | Request, _init?: RequestInit) => response,
    );
    const client = createApiClient({ fetch: fetchMock });
    const controller = new AbortController();

    const events = await collectStream(
      client.ai.streamChat(chatRequest, { signal: controller.signal }),
    );

    expect(events).toEqual([startEvent, deltaEvent, usageEvent, doneEvent]);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/ai/chat");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
      headers: { accept: "text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ ...chatRequest, stream: true }),
      signal: controller.signal,
    });
    expect(response.body?.locked).toBe(false);
  });

  it("parses streaming events split across chunks and preserves UTF-8 text", async () => {
    const response = sseResponse([
      'event: start\ndata: {"type":"st',
      'art","requestId":"req-1","model":"deepseek:deepseek-chat"}\n\nevent: delta\ndata: {"type":"delta","text":"你',
      '好"}\n\n',
      sseFrame("usage", usageEvent),
      sseFrame("done", doneEvent),
    ]);
    const fetchMock = vi.fn(async () => response);
    const client = createApiClient({ fetch: fetchMock });

    const events = await collectStream(client.ai.streamChat(chatRequest));

    expect(events).toEqual([startEvent, { type: "delta", text: "你好" }, usageEvent, doneEvent]);
  });

  it("throws AiStreamApiError for an error event and does not emit done", async () => {
    const response = sseResponse([
      sseFrame("start", startEvent),
      sseFrame("delta", deltaEvent),
      sseFrame("error", errorEvent),
    ]);
    const fetchMock = vi.fn(async () => response);
    const client = createApiClient({ fetch: fetchMock });

    const events: AiSseEvent[] = [];
    const caught = await (async () => {
      try {
        for await (const event of client.ai.streamChat(chatRequest)) {
          events.push(event);
        }
        return undefined;
      } catch (error) {
        return error;
      }
    })();

    expect(events).toEqual([startEvent, deltaEvent]);
    expect(caught).toBeInstanceOf(AiStreamApiError);
    expect(caught).toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "AI provider is unreachable",
    });
    expect(response.body?.locked).toBe(false);
  });

  it("throws AiStreamProtocolError for invalid JSON and invalid event schemas", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sseResponse(["event: start\ndata: {not-json}\n\n"]))
      .mockResolvedValueOnce(sseResponse(['event: delta\ndata: {"type":"delta"}\n\n']))
      .mockResolvedValueOnce(sseResponse([sseFrame("delta", startEvent)]));
    const client = createApiClient({ fetch: fetchMock });

    const invalidJsonError = await collectStream(client.ai.streamChat(chatRequest)).catch(
      (caught: unknown) => caught,
    );
    expect(invalidJsonError).toBeInstanceOf(AiStreamProtocolError);
    expect(invalidJsonError).toMatchObject({ message: "Invalid AI stream event JSON" });
    await expect(collectStream(client.ai.streamChat(chatRequest))).rejects.toMatchObject({
      name: "AiStreamProtocolError",
      message: "Invalid AI stream event",
    });
    await expect(collectStream(client.ai.streamChat(chatRequest))).rejects.toMatchObject({
      name: "AiStreamProtocolError",
      message: "AI stream event name does not match event type",
    });
  });

  it("throws AiStreamProtocolError when the stream ends without done", async () => {
    const response = sseResponse([sseFrame("start", startEvent), sseFrame("delta", deltaEvent)]);
    const fetchMock = vi.fn(async () => response);
    const client = createApiClient({ fetch: fetchMock });

    await expect(collectStream(client.ai.streamChat(chatRequest))).rejects.toMatchObject({
      name: "AiStreamProtocolError",
      message: "AI stream ended without a done event",
    });
    expect(response.body?.locked).toBe(false);
  });

  it("validates status, content type, and response body for streaming requests", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse(
          { error: { code: "SERVICE_UNAVAILABLE", message: "AI service is not configured" } },
          503,
        ),
      )
      .mockResolvedValueOnce(
        new Response(sseFrame("start", startEvent), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
      );
    const client = createApiClient({ fetch: fetchMock });

    await expect(collectStream(client.ai.streamChat(chatRequest))).rejects.toMatchObject({
      name: "ApiClientError",
      status: 503,
      code: "SERVICE_UNAVAILABLE",
      message: "AI service is not configured",
    });
    await expect(collectStream(client.ai.streamChat(chatRequest))).rejects.toMatchObject({
      name: "AiStreamProtocolError",
      message: "AI stream response must use text/event-stream content type",
    });
    await expect(collectStream(client.ai.streamChat(chatRequest))).rejects.toMatchObject({
      name: "AiStreamProtocolError",
      message: "AI stream response body is missing",
    });
  });

  it("throws AiStreamInterruptedError when the reader fails mid-stream", async () => {
    const controlled = createControlledStream();
    const fetchMock = vi.fn(
      async () =>
        new Response(controlled.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const client = createApiClient({ fetch: fetchMock });

    controlled.enqueue(sseFrame("start", startEvent));
    const iterator = client.ai.streamChat(chatRequest)[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: startEvent });

    controlled.fail(new Error("connection reset"));
    const error = await iterator.next().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiStreamInterruptedError);
    expect((error as Error).cause).toBeInstanceOf(Error);
    expect(((error as Error).cause as Error).message).toBe("connection reset");
    expect(controlled.stream.locked).toBe(false);
  });

  it("throws AiStreamInterruptedError when fetch rejects with a network error", async () => {
    const networkError = new TypeError("Failed to fetch");
    const fetchMock = vi.fn(async () => {
      throw networkError;
    });
    const client = createApiClient({ fetch: fetchMock });

    const error = await collectStream(client.ai.streamChat(chatRequest)).catch(
      (caught: unknown) => caught,
    );

    expect(error).toBeInstanceOf(AiStreamInterruptedError);
    expect((error as Error).cause).toBe(networkError);
  });

  it("propagates AbortError and stops emitting events after cancellation", async () => {
    const controlled = createControlledStream();
    const fetchMock = vi.fn(
      async () =>
        new Response(controlled.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const client = createApiClient({ fetch: fetchMock });
    const controller = new AbortController();
    controlled.enqueue(sseFrame("start", startEvent) + sseFrame("delta", deltaEvent));

    const iterator = client.ai
      .streamChat(chatRequest, {
        signal: controller.signal,
      })
      [Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: startEvent });
    controller.abort();

    const error = await iterator.next().catch((caught: unknown) => caught);

    expect(error).toMatchObject({ name: "AbortError" });
    expect(controlled.isCancelled()).toBe(true);
    expect(controlled.stream.locked).toBe(false);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });

  it("rejects a pre-aborted signal without calling fetch", async () => {
    const fetchMock = vi.fn(async () => sseResponse([]));
    const client = createApiClient({ fetch: fetchMock });
    const controller = new AbortController();
    controller.abort();

    await expect(
      collectStream(client.ai.streamChat(chatRequest, { signal: controller.signal })),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("cancels the reader and releases the lock when the consumer exits early", async () => {
    const controlled = createControlledStream();
    const fetchMock = vi.fn(
      async () =>
        new Response(controlled.stream, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        }),
    );
    const client = createApiClient({ fetch: fetchMock });
    controlled.enqueue(sseFrame("start", startEvent) + sseFrame("delta", deltaEvent));

    const iterator = client.ai.streamChat(chatRequest)[Symbol.asyncIterator]();
    await expect(iterator.next()).resolves.toMatchObject({ done: false, value: startEvent });
    await iterator.return?.();

    expect(controlled.isCancelled()).toBe(true);
    expect(controlled.stream.locked).toBe(false);
    await expect(iterator.next()).resolves.toMatchObject({ done: true });
  });
});
