import { createLogger } from "@ai-os/logger";
import { describe, expect, it, vi } from "vitest";
import { AiError } from "../src/errors.js";
import { createAiRuntime } from "../src/service.js";
import type { AiProvider } from "../src/provider.js";
import type { AiProviderStreamEvent, AiRequest, AiStreamEvent } from "../src/types.js";
import { collectStream, createFakeProvider, streamFromEvents } from "./helpers/fake-provider.js";

function chatRequest(model = "fake:test-model"): AiRequest {
  return {
    model,
    messages: [{ role: "user", content: "hello" }],
  };
}

async function startRuntime(
  provider: AiProvider,
  overrides: Partial<Parameters<typeof createAiRuntime>[0]> = {},
) {
  const runtime = createAiRuntime({
    providers: [provider],
    timeoutMs: 200,
    streamIdleTimeoutMs: 200,
    retryBaseDelayMs: 1,
    retryJitterMs: 0,
    maxRetries: 0,
    ...overrides,
  });
  await runtime.start();
  return runtime;
}

function waitForSignal(signal: AbortSignal): Promise<never> {
  return new Promise<never>((_resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("aborted"));
      return;
    }
    signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  });
}

describe("AiRuntime stream", () => {
  it("emits start, deltas, usage and done in order with metadata", async () => {
    let receivedRequest: AiRequest | undefined;
    const provider = createFakeProvider({
      stream: (request) => {
        receivedRequest = request;
        return streamFromEvents([
          { type: "connected" },
          { type: "delta", text: "a" },
          { type: "delta", text: "b" },
          {
            type: "finish",
            finishReason: "stop",
            usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 },
          },
        ]);
      },
    });
    const runtime = await startRuntime(provider);

    const events = await collectStream(
      runtime.service.stream(chatRequest(), { requestId: "stream-1" }),
    );

    expect(receivedRequest).toEqual({
      model: "fake:test-model",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(events.map((event) => event.type)).toEqual(["start", "delta", "delta", "usage", "done"]);
    expect(events[0]).toEqual({ type: "start", requestId: "stream-1", model: "fake:test-model" });
    expect(events[1]).toEqual({ type: "delta", text: "a" });
    expect(events[2]).toEqual({ type: "delta", text: "b" });
    expect(events[3]).toEqual({
      type: "usage",
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, source: "provider" },
    });
    expect(events[4]).toMatchObject({
      type: "done",
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5, source: "provider" },
      metadata: {
        providerId: "fake",
        modelId: "test-model",
        requestId: "stream-1",
        attempts: 1,
      },
    });
    await runtime.stop();
  });

  it("estimates stream usage when the finish event has no valid usage", async () => {
    const provider = createFakeProvider({
      stream: () =>
        streamFromEvents([
          { type: "connected" },
          { type: "delta", text: "1234" },
          { type: "finish", finishReason: "length" },
        ]),
    });
    const runtime = await startRuntime(provider);

    const events = await collectStream(
      runtime.service.stream(chatRequest(), { requestId: "stream-estimated" }),
    );

    expect(events.at(-1)).toMatchObject({
      type: "done",
      finishReason: "length",
      usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3, source: "estimated" },
    });
    await runtime.stop();
  });

  it("emits done only once even if the provider yields extra events", async () => {
    let cleaned = false;
    const provider = createFakeProvider({
      stream: () =>
        (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          try {
            yield { type: "connected" };
            yield { type: "delta", text: "ok" };
            yield { type: "finish", finishReason: "stop" };
            yield { type: "delta", text: "ignored" };
          } finally {
            cleaned = true;
          }
        })(),
    });
    const runtime = await startRuntime(provider);

    const events = await collectStream(
      runtime.service.stream(chatRequest(), { requestId: "stream-once" }),
    );

    expect(events.map((event) => event.type)).toEqual(["start", "delta", "usage", "done"]);
    expect(events.filter((event) => event.type === "done")).toHaveLength(1);
    expect(cleaned).toBe(true);
    await runtime.stop();
  });

  it("retries before any delta without emitting start twice", async () => {
    let calls = 0;
    const provider = createFakeProvider({
      stream: () => {
        calls += 1;
        if (calls === 1) {
          return (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
            yield { type: "connected" };
            throw new AiError({ code: "NETWORK", message: "dropped" });
          })();
        }
        return streamFromEvents([
          { type: "connected" },
          { type: "delta", text: "recovered" },
          { type: "finish", finishReason: "stop" },
        ]);
      },
    });
    const runtime = await startRuntime(provider, { maxRetries: 2 });

    const events = await collectStream(
      runtime.service.stream(chatRequest(), { requestId: "stream-retry" }),
    );

    expect(calls).toBe(2);
    expect(events.map((event) => event.type)).toEqual(["start", "delta", "usage", "done"]);
    expect(events.filter((event) => event.type === "start")).toHaveLength(1);
    expect(events.at(-1)).toMatchObject({
      type: "done",
      metadata: { requestId: "stream-retry", attempts: 2 },
    });
    await runtime.stop();
  });

  it("does not retry after a delta and never emits done on failure", async () => {
    let calls = 0;
    const provider = createFakeProvider({
      stream: () => {
        calls += 1;
        return (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          yield { type: "connected" };
          yield { type: "delta", text: "partial" };
          throw new AiError({ code: "NETWORK", message: "connection lost" });
        })();
      },
    });
    const runtime = await startRuntime(provider, { maxRetries: 2 });
    const events: AiStreamEvent[] = [];
    let caught: unknown;

    try {
      for await (const event of runtime.service.stream(chatRequest(), {
        requestId: "stream-no-retry",
      })) {
        events.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(calls).toBe(1);
    expect(events.map((event) => event.type)).toEqual(["start", "delta"]);
    expect(caught).toMatchObject({
      code: "NETWORK",
      metadata: { requestId: "stream-no-retry", attempts: 1 },
    });
    await runtime.stop();
  });

  it("terminates with AbortError mapping on caller cancellation without done", async () => {
    let receivedSignal: AbortSignal | undefined;
    const provider = createFakeProvider({
      stream: (_request, _model, context) =>
        (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          receivedSignal = context.signal;
          yield { type: "connected" };
          yield { type: "delta", text: "partial" };
          await waitForSignal(context.signal);
        })(),
    });
    const runtime = await startRuntime(provider);
    const controller = new AbortController();
    const events: AiStreamEvent[] = [];
    let caught: unknown;

    try {
      for await (const event of runtime.service.stream(chatRequest(), {
        requestId: "stream-abort",
        signal: controller.signal,
      })) {
        events.push(event);
        if (event.type === "delta") {
          controller.abort();
        }
      }
    } catch (error) {
      caught = error;
    }

    expect(events.map((event) => event.type)).toEqual(["start", "delta"]);
    expect(caught).toMatchObject({
      code: "ABORTED",
      metadata: { requestId: "stream-abort", attempts: 1 },
    });
    expect(receivedSignal?.aborted).toBe(true);
    await runtime.stop();
  });

  it("applies first-packet timeout to a provider that never yields", async () => {
    let receivedSignal: AbortSignal | undefined;
    const provider = createFakeProvider({
      stream: (_request, _model, context) =>
        (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          receivedSignal = context.signal;
          await waitForSignal(context.signal);
          yield { type: "finish", finishReason: "stop" };
        })(),
    });
    const runtime = await startRuntime(provider, { timeoutMs: 20, maxRetries: 0 });

    await expect(
      collectStream(runtime.service.stream(chatRequest(), { requestId: "first-packet-timeout" })),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      metadata: { requestId: "first-packet-timeout", attempts: 1 },
    });
    expect(receivedSignal?.aborted).toBe(true);
    await runtime.stop();
  });

  it("applies idle timeout between delta chunks", async () => {
    const provider = createFakeProvider({
      stream: (_request, _model, context) =>
        (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          yield { type: "connected" };
          yield { type: "delta", text: "partial" };
          await waitForSignal(context.signal);
          yield { type: "finish", finishReason: "stop" };
        })(),
    });
    const runtime = await startRuntime(provider, {
      timeoutMs: 100,
      streamIdleTimeoutMs: 20,
      maxRetries: 0,
    });
    const events: AiStreamEvent[] = [];
    let caught: unknown;

    try {
      for await (const event of runtime.service.stream(chatRequest(), {
        requestId: "idle-timeout",
      })) {
        events.push(event);
      }
    } catch (error) {
      caught = error;
    }

    expect(events.map((event) => event.type)).toEqual(["start", "delta"]);
    expect(caught).toMatchObject({
      code: "TIMEOUT",
      metadata: { requestId: "idle-timeout", attempts: 1 },
    });
    await runtime.stop();
  });

  it("cancels active streams on stop and rejects new requests with PROVIDER_UNAVAILABLE", async () => {
    const stopProvider = vi.fn(async () => undefined);
    let receivedSignal: AbortSignal | undefined;
    const provider = createFakeProvider({
      stream: (_request, _model, context) =>
        (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          receivedSignal = context.signal;
          yield { type: "connected" };
          await waitForSignal(context.signal);
        })(),
      stop: stopProvider,
    });
    const runtime = await startRuntime(provider);
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const events: AiStreamEvent[] = [];
    let caught: unknown;

    const consuming = (async () => {
      try {
        for await (const event of runtime.service.stream(chatRequest(), {
          requestId: "stream-stop",
        })) {
          events.push(event);
          if (event.type === "start") {
            resolveStarted();
          }
        }
      } catch (error) {
        caught = error;
      }
    })();

    await started;
    await runtime.stop();
    await consuming;

    expect(events.map((event) => event.type)).toEqual(["start"]);
    expect(caught).toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      metadata: { requestId: "stream-stop", attempts: 1 },
    });
    expect(receivedSignal?.aborted).toBe(true);
    expect(stopProvider).toHaveBeenCalledTimes(1);
    expect(() => runtime.service.stream(chatRequest())).toThrow(
      expect.objectContaining({ code: "PROVIDER_UNAVAILABLE" }),
    );
  });

  it("bounds stop cleanup and logs unresolved requests", async () => {
    const logger = createLogger({ name: "ai-stream-test", level: "silent" });
    const warnSpy = vi.spyOn(logger, "warn");
    const provider = createFakeProvider({
      stream: () =>
        (async function* (): AsyncGenerator<AiProviderStreamEvent, void, void> {
          yield { type: "connected" };
          await new Promise<void>(() => undefined);
        })(),
    });
    const runtime = await startRuntime(provider, {
      logger,
      stopTimeoutMs: 20,
      timeoutMs: 5_000,
      streamIdleTimeoutMs: 5_000,
    });
    let resolveStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      resolveStarted = resolve;
    });
    const consuming = (async () => {
      try {
        for await (const event of runtime.service.stream(chatRequest(), {
          requestId: "stream-pending",
        })) {
          if (event.type === "start") {
            resolveStarted();
          }
        }
      } catch (error) {
        expect(error).toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
      }
    })();

    await started;
    const stopPromise = runtime.stop();
    // State switches synchronously so new requests are rejected immediately.
    await expect(
      runtime.service.complete(chatRequest(), { requestId: "after-stop" }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE", retryable: false });
    await stopPromise;

    expect(warnSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        pending: 1,
        timeoutMs: 20,
        pendingRequests: [expect.objectContaining({ requestId: "stream-pending", kind: "stream" })],
      }),
      "AI runtime stop timed out waiting for active requests",
    );
    await consuming;
    // Allow the bounded iterator close timer to finish without leaking handles.
    await new Promise((resolve) => setTimeout(resolve, 150));
    warnSpy.mockRestore();
  });
});
