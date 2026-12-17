import { describe, expect, it, vi } from "vitest";
import { AiError } from "../src/errors.js";
import type { AiProvider } from "../src/provider.js";
import { createAiRuntime, type AiRuntimeOptions } from "../src/service.js";
import type { AiRequest } from "../src/types.js";
import { createFakeProvider, makeModel } from "./helpers/fake-provider.js";

function chatRequest(model = "fake:test-model", extra: Partial<AiRequest> = {}): AiRequest {
  return {
    model,
    messages: [{ role: "user", content: "hello" }],
    ...extra,
  };
}

async function startRuntime(options: AiRuntimeOptions) {
  const runtime = createAiRuntime(options);
  await runtime.start();
  return runtime;
}

describe("AiRuntime complete", () => {
  it("returns provider usage, metadata and normalized request", async () => {
    let receivedRequest: AiRequest | undefined;
    const provider = createFakeProvider({
      complete: async (request) => {
        receivedRequest = request;
        return {
          id: "completion-1",
          content: "world",
          finishReason: "stop",
          usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 },
        };
      },
    });
    const runtime = await startRuntime({ providers: [provider] });

    const response = await runtime.service.complete(chatRequest(), {
      requestId: "req-complete",
    });

    expect(receivedRequest).toEqual({
      model: "fake:test-model",
      messages: [{ role: "user", content: "hello" }],
    });
    expect(response).toMatchObject({
      id: "completion-1",
      model: "fake:test-model",
      content: "world",
      finishReason: "stop",
      usage: {
        inputTokens: 5,
        outputTokens: 2,
        totalTokens: 7,
        source: "provider",
      },
      metadata: {
        providerId: "fake",
        modelId: "test-model",
        requestId: "req-complete",
        attempts: 1,
      },
    });
    expect(response.metadata.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("estimates usage when the provider omits or returns invalid usage", async () => {
    const provider = createFakeProvider({
      complete: async () => ({
        content: "1234",
        finishReason: "stop",
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          totalTokens: 99,
        },
      }),
    });
    const runtime = await startRuntime({ providers: [provider] });

    const response = await runtime.service.complete(
      chatRequest("fake:test-model", {
        messages: [{ role: "user", content: "12345678" }],
      }),
    );

    expect(response.usage).toEqual({
      inputTokens: 2,
      outputTokens: 1,
      totalTokens: 3,
      source: "estimated",
    });
  });

  it("rejects requests when the service is not started or not configured", async () => {
    const provider = createFakeProvider();
    const unstarted = createAiRuntime({ providers: [provider] });
    const unconfigured = createAiRuntime({ providers: [], configured: false });

    await expect(unstarted.service.complete(chatRequest())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      metadata: { attempts: 0 },
    });
    await unstarted.stop();

    await unconfigured.start();
    await expect(unconfigured.service.complete(chatRequest())).rejects.toMatchObject({
      code: "CONFIG",
      metadata: { attempts: 0 },
    });
    expect(unconfigured.service.listModels()).toEqual([]);
    await unconfigured.stop();
  });

  it("validates model capabilities and public parameters without calling the provider", async () => {
    const complete = vi.fn(async () => ({ content: "x", finishReason: "stop" as const }));
    const model = makeModel("fake", {
      modelId: "limited",
      maxOutputTokens: 10,
      capabilities: {
        streaming: false,
        systemPrompt: false,
        temperature: false,
        jsonOutput: false,
      },
    });
    const provider = createFakeProvider({ models: [model], complete });
    const runtime = await startRuntime({ providers: [provider] });
    const base = chatRequest("fake:limited");

    const invalidRequests: unknown[] = [
      { ...base, messages: [] },
      { ...base, messages: [{ role: "system", content: "sys" }] },
      { ...base, temperature: 0.5 },
      { ...base, maxOutputTokens: 11 },
      { ...base, maxOutputTokens: 0 },
      { ...base, model: "fake:missing" },
    ];

    for (const invalid of invalidRequests) {
      await expect(runtime.service.complete(invalid as AiRequest)).rejects.toMatchObject({
        code: "INVALID_REQUEST",
        metadata: { attempts: 0 },
      });
    }
    expect(() => runtime.service.stream(chatRequest("fake:limited"))).toThrow(
      expect.objectContaining({ code: "INVALID_REQUEST" }),
    );
    expect(complete).not.toHaveBeenCalled();
  });

  it("rejects maxOutputTokens when the model does not declare a limit", async () => {
    const model = {
      ...makeModel("fake"),
      maxOutputTokens: undefined,
    };
    const provider = createFakeProvider({ models: [model] });
    const runtime = await startRuntime({ providers: [provider] });

    await expect(
      runtime.service.complete(chatRequest("fake:test-model", { maxOutputTokens: 5 })),
    ).rejects.toMatchObject({ code: "INVALID_REQUEST" });
  });

  it("retries retryable errors up to the configured limit and counts the first attempt", async () => {
    let calls = 0;
    const provider = createFakeProvider({
      complete: async () => {
        calls += 1;
        if (calls < 3) {
          throw new AiError({ code: "RATE_LIMIT", message: "slow down", statusCode: 429 });
        }
        return { content: "done", finishReason: "stop" };
      },
    });
    const runtime = await startRuntime({
      providers: [provider],
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryJitterMs: 0,
    });

    const response = await runtime.service.complete(chatRequest(), { requestId: "retry-req" });

    expect(calls).toBe(3);
    expect(response.metadata.attempts).toBe(3);
    await runtime.stop();
  });

  it("does not retry non-retryable errors and preserves error metadata", async () => {
    let calls = 0;
    const provider = createFakeProvider({
      complete: async () => {
        calls += 1;
        throw new AiError({
          code: "AUTH",
          message: "bad key",
          statusCode: 401,
        });
      },
    });
    const runtime = await startRuntime({
      providers: [provider],
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryJitterMs: 0,
    });

    const error = await runtime.service
      .complete(chatRequest(), { requestId: "auth-req" })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(AiError);
    expect(error).toMatchObject({
      code: "AUTH",
      statusCode: 401,
      metadata: {
        providerId: "fake",
        modelId: "test-model",
        requestId: "auth-req",
        attempts: 1,
      },
    });
    expect(calls).toBe(1);
    expect((error as AiError).metadata.durationMs).toBeGreaterThanOrEqual(0);
    await runtime.stop();
  });

  it("wraps unknown provider errors as UNKNOWN with metadata", async () => {
    const provider = createFakeProvider({
      complete: async () => {
        throw new Error("unexpected failure");
      },
    });
    const runtime = await startRuntime({
      providers: [provider],
      maxRetries: 0,
    });

    await expect(
      runtime.service.complete(chatRequest(), { requestId: "unknown-req" }),
    ).rejects.toMatchObject({
      code: "UNKNOWN",
      metadata: { requestId: "unknown-req", attempts: 1 },
    });
    await runtime.stop();
  });

  it("times out a hanging provider and retries only as configured", async () => {
    const provider = createFakeProvider({
      complete: () => new Promise(() => undefined),
    });
    const runtime = await startRuntime({
      providers: [provider],
      timeoutMs: 20,
      maxRetries: 0,
    });

    await expect(
      runtime.service.complete(chatRequest(), { requestId: "timeout-req" }),
    ).rejects.toMatchObject({
      code: "TIMEOUT",
      retryable: true,
      metadata: { requestId: "timeout-req", attempts: 1 },
    });
    await runtime.stop();
  });

  it("aborts an in-flight request when the caller signal is aborted", async () => {
    let receivedSignal: AbortSignal | undefined;
    const provider = createFakeProvider({
      complete: (_request, _model, context) => {
        receivedSignal = context.signal;
        return new Promise((_resolve, reject) => {
          context.signal.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
        });
      },
    });
    const runtime = await startRuntime({ providers: [provider] });
    const controller = new AbortController();

    const pending = runtime.service
      .complete(chatRequest(), { requestId: "abort-req", signal: controller.signal })
      .catch((error: unknown) => error);
    controller.abort();

    const error = await pending;
    expect(error).toMatchObject({
      code: "ABORTED",
      metadata: { requestId: "abort-req", attempts: 1 },
    });
    expect(receivedSignal?.aborted).toBe(true);
    await runtime.stop();
  });

  it("does not retry after the service starts stopping", async () => {
    const provider: AiProvider = {
      ...createFakeProvider({
        complete: (_request, _model, context) =>
          new Promise((_resolve, reject) => {
            context.signal.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
          }),
      }),
      stop: vi.fn(async () => undefined),
    };
    const logger = {
      warn: vi.fn(),
      error: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
    } as unknown as NonNullable<AiRuntimeOptions["logger"]>;
    const runtime = await startRuntime({
      providers: [provider],
      logger,
      maxRetries: 2,
      stopTimeoutMs: 50,
    });

    const pending = runtime.service
      .complete(chatRequest(), { requestId: "stop-req" })
      .catch((error: unknown) => error);
    await runtime.stop();

    await expect(pending).resolves.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
      metadata: { requestId: "stop-req", attempts: 1 },
    });
    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "AI runtime stop timed out waiting for active requests",
    );
  });
});

describe("AiRuntime lifecycle and health", () => {
  it("runs provider start/stop once and rejects new calls after stop", async () => {
    const start = vi.fn(async () => undefined);
    const stop = vi.fn(async () => undefined);
    const provider = createFakeProvider({ start, stop });
    const runtime = createAiRuntime({ providers: [provider] });

    expect(runtime.service.listProviders().map((item) => item.id)).toEqual(["fake"]);
    await runtime.start();
    expect(start).toHaveBeenCalledTimes(1);

    const firstStop = runtime.stop();
    const secondStop = runtime.stop();
    expect(secondStop).toBe(firstStop);
    await firstStop;
    expect(stop).toHaveBeenCalledTimes(1);

    await expect(runtime.service.complete(chatRequest())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
    expect(() => runtime.service.stream(chatRequest())).toThrow(
      expect.objectContaining({ code: "PROVIDER_UNAVAILABLE" }),
    );
  });

  it("treats stop before start as terminal and rejects later start", async () => {
    const start = vi.fn(async () => undefined);
    const provider = createFakeProvider({ start });
    const runtime = createAiRuntime({ providers: [provider] });

    const firstStop = runtime.stop();
    const secondStop = runtime.stop();
    expect(secondStop).toBe(firstStop);
    await firstStop;

    await expect(runtime.start()).rejects.toThrow('AI runtime cannot start in state "stopped"');
    expect(start).not.toHaveBeenCalled();
    await expect(runtime.service.complete(chatRequest())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("stops providers that finish starting during a concurrent stop", async () => {
    let resolveProviderStart!: () => void;
    let providerRunning = false;
    const stop = vi.fn(async () => {
      providerRunning = false;
    });
    const provider = createFakeProvider({
      start: () =>
        new Promise<void>((resolve) => {
          resolveProviderStart = () => {
            providerRunning = true;
            resolve();
          };
        }),
      stop,
    });
    const runtime = createAiRuntime({ providers: [provider] });

    const startPromise = runtime.start();
    const firstStop = runtime.stop();
    const secondStop = runtime.stop();
    expect(secondStop).toBe(firstStop);
    await expect(runtime.service.complete(chatRequest())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });

    resolveProviderStart();
    await expect(startPromise).rejects.toThrow("stop was requested");
    await firstStop;

    expect(providerRunning).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);
    await expect(runtime.start()).rejects.toThrow('AI runtime cannot start in state "stopped"');
    await expect(runtime.service.complete(chatRequest())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("stops a provider that finishes starting after the startup wait timed out", async () => {
    let resolveProviderStart!: () => void;
    let providerRunning = false;
    const stop = vi.fn(async () => {
      providerRunning = false;
    });
    const provider = createFakeProvider({
      start: () =>
        new Promise<void>((resolve) => {
          resolveProviderStart = () => {
            providerRunning = true;
            resolve();
          };
        }),
      stop,
    });
    const runtime = createAiRuntime({ providers: [provider], stopTimeoutMs: 20 });

    const startPromise = runtime.start();
    await runtime.stop();
    expect(providerRunning).toBe(false);
    expect(stop).toHaveBeenCalledTimes(1);

    resolveProviderStart();
    await expect(startPromise).rejects.toThrow("stop was requested");
    expect(providerRunning).toBe(false);
    expect(stop).toHaveBeenCalledTimes(2);
    await expect(runtime.service.complete(chatRequest())).rejects.toMatchObject({
      code: "PROVIDER_UNAVAILABLE",
    });
  });

  it("rolls back started providers when a provider start fails", async () => {
    const stopped = vi.fn(async () => undefined);
    const first = createFakeProvider({
      id: "first",
      models: [makeModel("first")],
      stop: stopped,
    });
    const failing = createFakeProvider({
      id: "failing",
      models: [makeModel("failing")],
      start: async () => {
        throw new Error("start failed");
      },
      stop: stopped,
    });
    const runtime = createAiRuntime({ providers: [first, failing] });

    await expect(runtime.start()).rejects.toThrow("start failed");
    expect(stopped).toHaveBeenCalledTimes(2);
    await expect(runtime.stop()).resolves.toBeUndefined();
    expect(stopped).toHaveBeenCalledTimes(2);
  });

  it("checks health locally without calling models", async () => {
    const complete = vi.fn(async () => ({ content: "x", finishReason: "stop" as const }));
    const stream = vi.fn(() => ({
      async *[Symbol.asyncIterator]() {
        yield { type: "finish" as const, finishReason: "stop" as const };
      },
    }));
    const provider = createFakeProvider({
      complete,
      stream,
      healthCheck: async () => ({ status: "ok" }),
    });
    const runtime = await startRuntime({ providers: [provider] });

    await expect(runtime.healthCheck()).resolves.toEqual({
      status: "ok",
      details: { providers: { fake: "ok" } },
    });
    expect(complete).not.toHaveBeenCalled();
    expect(stream).not.toHaveBeenCalled();
    await runtime.stop();
  });

  it("reports degraded health when not configured or provider health degrades", async () => {
    const unconfigured = await startRuntime({ providers: [], configured: false });
    await expect(unconfigured.healthCheck()).resolves.toEqual({
      status: "degraded",
      details: { reason: "not_configured" },
    });
    await unconfigured.stop();

    const degradedProvider = createFakeProvider({
      healthCheck: async () => ({ status: "degraded", details: { note: "offline" } }),
    });
    const runtime = await startRuntime({ providers: [degradedProvider] });
    await expect(runtime.healthCheck()).resolves.toEqual({
      status: "degraded",
      details: { providers: { fake: "degraded" } },
    });
    await runtime.stop();
  });

  it("reports degraded when health is checked before start", async () => {
    const runtime = createAiRuntime({ providers: [createFakeProvider()] });
    await expect(runtime.healthCheck()).resolves.toEqual({
      status: "degraded",
      details: { reason: "not_started" },
    });
    await runtime.stop();
  });
});
