import type { AiModelSummary, AiProviderSummary } from "@ai-os/shared";
import { vi } from "vitest";

export const usagePayload = {
  inputTokens: 3,
  outputTokens: 2,
  totalTokens: 5,
  source: "provider",
} as const;

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function makeModel(
  providerId: string,
  modelId: string,
  displayName: string,
  streaming = true,
): AiModelSummary {
  return {
    providerId,
    modelId,
    ref: `${providerId}:${modelId}`,
    displayName,
    capabilities: {
      streaming,
      systemPrompt: true,
      temperature: true,
      jsonOutput: false,
    },
  };
}

export const defaultProviders: AiProviderSummary[] = [{ id: "deepseek" }, { id: "openai" }];

export const defaultModels: AiModelSummary[] = [
  makeModel("deepseek", "deepseek-plain", "DeepSeek Plain", false),
  makeModel("deepseek", "deepseek-chat", "DeepSeek Chat"),
  makeModel("deepseek", "deepseek-reasoner", "DeepSeek Reasoner"),
  makeModel("openai", "gpt-4o", "GPT-4o"),
];

export const defaultProvidersResponse = {
  configured: true,
  providers: defaultProviders,
};

export const defaultModelsResponse = {
  configured: true,
  models: defaultModels,
};

export function startEvent(requestId = "req-1", model = "deepseek:deepseek-chat") {
  return { type: "start", requestId, model };
}

export function deltaEvent(text: string) {
  return { type: "delta", text };
}

export function usageEvent() {
  return { type: "usage", usage: usagePayload };
}

export function doneEvent(model = "deepseek:deepseek-chat") {
  const separator = model.indexOf(":");
  const providerId = separator > 0 ? model.slice(0, separator) : "deepseek";
  const modelId = separator > 0 ? model.slice(separator + 1) : model;
  return {
    type: "done",
    finishReason: "stop",
    usage: usagePayload,
    metadata: {
      providerId,
      modelId,
      requestId: "req-1",
      durationMs: 12,
      attempts: 1,
    },
  };
}

export function errorEvent(code: string, message: string) {
  return { type: "error", error: { code, message } };
}

function encodeSse(eventName: string, data: unknown): Uint8Array {
  const encoded = new TextEncoder().encode(
    `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`,
  );
  return Uint8Array.from(encoded);
}

export function sseResponse(events: ReadonlyArray<readonly [string, unknown]>): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const [eventName, data] of events) {
        controller.enqueue(encodeSse(eventName, data));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

export interface ControllableSse {
  readonly response: Response;
  emit: (eventName: string, data: unknown) => void;
  close: () => void;
  fail: (error: unknown) => void;
  wasCancelled: () => boolean;
}

export interface ControllableSseOptions {
  readonly cancel?: () => Promise<void> | void;
}

export function createControllableSse(options: ControllableSseOptions = {}): ControllableSse {
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      streamController = controller;
    },
    cancel() {
      cancelled = true;
      return options.cancel?.();
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });

  return {
    response,
    emit: (eventName, data) => {
      streamController?.enqueue(encodeSse(eventName, data));
    },
    close: () => {
      try {
        streamController?.close();
      } catch {
        // Stream may already be cancelled or closed.
      }
    },
    fail: (error) => {
      streamController?.error(error);
    },
    wasCancelled: () => cancelled,
  };
}

export type RouteHandler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

export function stubFetchRoutes(handlers: Partial<Record<string, RouteHandler>>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, "http://localhost");
    const handler = handlers[url.pathname];
    if (handler === undefined) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    return await handler(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}
