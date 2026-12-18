import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { Logger } from "@ai-os/logger";
import {
  MAX_TOOL_TIMEOUT_MS,
  ToolError,
  ToolExecutorImpl,
  ToolRegistryImpl,
  type ToolContext,
  type ToolResult,
} from "../src/index.js";
import {
  getActiveExecutionCount,
  listActiveExecutions,
  stopToolExecutor,
} from "../src/executor.js";

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolvePromise!: (value: T) => void;
  let rejectPromise!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  return { promise, resolve: resolvePromise, reject: rejectPromise };
}

function createFakeLogger(): {
  readonly logger: Logger;
  readonly info: ReturnType<typeof vi.fn>;
  readonly warn: ReturnType<typeof vi.fn>;
} {
  const info = vi.fn();
  const warn = vi.fn();
  const logger = {
    info,
    warn,
    error: vi.fn(),
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(),
  } as unknown as Logger;
  return { logger, info, warn };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

function expectFailure(result: ToolResult): Extract<ToolResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("expected a failure result");
  }
  return result;
}

function expectSuccess(result: ToolResult): Extract<ToolResult, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("expected a success result");
  }
  return result;
}

afterEach(() => {
  vi.useRealTimers();
});

describe("ToolExecutorImpl execution", () => {
  it("executes a registered tool with validated input and context", async () => {
    const registry = new ToolRegistryImpl();
    let receivedInput: unknown;
    let receivedContext: ToolContext | undefined;
    registry.register({
      id: "  Echo.Tool  ",
      name: "Echo",
      description: "Echo input",
      inputSchema: z.object({ text: z.string() }),
      execute: async (input: { text: string }, context: ToolContext) => {
        receivedInput = input;
        receivedContext = context;
        return { echoed: input.text };
      },
    });
    const executor = new ToolExecutorImpl(registry);

    const result = expectSuccess(
      await executor.execute(
        "  ECHO.TOOL ",
        { text: "hello" },
        {
          requestId: "  request-1  ",
          caller: { moduleId: "chat", scopes: ["read"] },
        },
      ),
    );

    expect(result.toolId).toBe("echo.tool");
    expect(result.requestId).toBe("request-1");
    expect(result.output).toEqual({ echoed: "hello" });
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
    expect(receivedInput).toEqual({ text: "hello" });
    expect(receivedContext).toMatchObject({
      toolId: "echo.tool",
      requestId: "request-1",
      caller: { moduleId: "chat", scopes: ["read"] },
    });
    expect(receivedContext?.signal).toBeInstanceOf(AbortSignal);
    expect(receivedContext?.signal.aborted).toBe(false);
    expect(Object.isFrozen(receivedContext)).toBe(true);
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("generates unique request ids when none is provided", async () => {
    const registry = new ToolRegistryImpl();
    registry.register({
      id: "simple.tool",
      name: "Simple",
      description: "Simple tool",
      inputSchema: z.object({}),
      execute: async () => "ok",
    });
    const executor = new ToolExecutorImpl(registry);

    const first = expectSuccess(await executor.execute("simple.tool", {}));
    const second = expectSuccess(await executor.execute("simple.tool", {}));

    expect(first.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(second.requestId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(first.requestId).not.toBe(second.requestId);
  });

  it("returns TOOL_NOT_FOUND for unknown tools", async () => {
    const registry = new ToolRegistryImpl();
    const executor = new ToolExecutorImpl(registry);

    const failure = expectFailure(
      await executor.execute("  Missing.Tool ", {}, { requestId: "req-404" }),
    );
    expect(failure.error.code).toBe("TOOL_NOT_FOUND");
    expect(failure.toolId).toBe("missing.tool");
    expect(failure.requestId).toBe("req-404");
    expect(failure.error.toolId).toBe("missing.tool");
  });

  it("enforces requiredScopes on execute without relying on list filtering", async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn(async () => "allowed");
    registry.register({
      id: "restricted.tool",
      name: "Restricted",
      description: "Restricted tool",
      inputSchema: z.object({}),
      requiredScopes: ["read", "write"],
      execute,
    });
    const executor = new ToolExecutorImpl(registry);

    const missing = expectFailure(await executor.execute("restricted.tool", {}));
    expect(missing.error.code).toBe("PERMISSION_DENIED");

    const partial = expectFailure(
      await executor.execute("restricted.tool", {}, { caller: { scopes: ["read"] } }),
    );
    expect(partial.error.code).toBe("PERMISSION_DENIED");

    const moduleOnly = expectFailure(
      await executor.execute("restricted.tool", {}, { caller: { moduleId: "read" } }),
    );
    expect(moduleOnly.error.code).toBe("PERMISSION_DENIED");
    expect(execute).not.toHaveBeenCalled();

    const allowed = expectSuccess(
      await executor.execute(
        "restricted.tool",
        {},
        { caller: { moduleId: "writer", scopes: ["read", "write", "extra"] } },
      ),
    );
    expect(allowed.output).toBe("allowed");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("treats tools with empty requiredScopes as public", async () => {
    const registry = new ToolRegistryImpl();
    registry.register({
      id: "public.tool",
      name: "Public",
      description: "Public tool",
      inputSchema: z.object({}),
      requiredScopes: [],
      execute: async () => "public",
    });
    const executor = new ToolExecutorImpl(registry);

    const result = expectSuccess(await executor.execute("public.tool", {}));
    expect(result.output).toBe("public");
  });

  it("validates input before invoking execute", async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn(async () => "never");
    registry.register({
      id: "input.tool",
      name: "Input",
      description: "Input tool",
      inputSchema: z.object({ count: z.number().int().positive() }),
      execute,
    });
    const executor = new ToolExecutorImpl(registry);

    const failure = expectFailure(
      await executor.execute("input.tool", { count: "TOP_SECRET_INPUT" }),
    );
    expect(failure.error.code).toBe("INVALID_INPUT");
    expect(failure.error.details).toMatchObject({
      issues: [
        {
          path: "count",
        },
      ],
    });
    expect(execute).not.toHaveBeenCalled();
    expect(JSON.stringify(failure.error.details)).not.toContain("TOP_SECRET_INPUT");
  });

  it("returns EXECUTION_FAILED for synchronous tool errors and preserves cause", async () => {
    const registry = new ToolRegistryImpl();
    const originalError = new Error("sync failure");
    registry.register({
      id: "sync-throw.tool",
      name: "Sync Throw",
      description: "Throws synchronously",
      inputSchema: z.object({}),
      execute: () => {
        throw originalError;
      },
    });
    const executor = new ToolExecutorImpl(registry);

    const pending = executor.execute("sync-throw.tool", {});
    expect(getActiveExecutionCount(executor)).toBe(1);
    const failure = expectFailure(await pending);

    expect(failure.error.code).toBe("EXECUTION_FAILED");
    expect(failure.error.cause).toBe(originalError);
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("returns EXECUTION_FAILED for asynchronous tool errors and preserves cause", async () => {
    const registry = new ToolRegistryImpl();
    const originalError = new Error("async failure");
    registry.register({
      id: "async-throw.tool",
      name: "Async Throw",
      description: "Rejects asynchronously",
      inputSchema: z.object({}),
      execute: async () => {
        throw originalError;
      },
    });
    const executor = new ToolExecutorImpl(registry);

    const failure = expectFailure(await executor.execute("async-throw.tool", {}));

    expect(failure.error.code).toBe("EXECUTION_FAILED");
    expect(failure.error.cause).toBe(originalError);
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("preserves explicit ToolError details and cause from a tool", async () => {
    const registry = new ToolRegistryImpl();
    const originalError = new Error("root");
    registry.register({
      id: "tool-error.tool",
      name: "Tool Error",
      description: "Throws ToolError",
      inputSchema: z.object({}),
      execute: async () => {
        throw new ToolError({
          code: "PERMISSION_DENIED",
          message: "tool denied",
          details: { reason: "policy" },
          cause: originalError,
        });
      },
    });
    const executor = new ToolExecutorImpl(registry);

    const failure = expectFailure(await executor.execute("tool-error.tool", {}));
    expect(failure.error.code).toBe("PERMISSION_DENIED");
    expect(failure.error.message).toBe("tool denied");
    expect(failure.error.details).toEqual({ reason: "policy" });
    expect(failure.error.cause).toBeInstanceOf(ToolError);
  });

  it("runs concurrent executions independently", async () => {
    const registry = new ToolRegistryImpl();
    const firstDeferred = createDeferred<string>();
    const secondDeferred = createDeferred<string>();
    registry.register({
      id: "first.tool",
      name: "First",
      description: "First tool",
      inputSchema: z.object({}),
      execute: () => firstDeferred.promise,
    });
    registry.register({
      id: "second.tool",
      name: "Second",
      description: "Second tool",
      inputSchema: z.object({}),
      execute: () => secondDeferred.promise,
    });
    const executor = new ToolExecutorImpl(registry);

    const first = executor.execute("first.tool", {});
    const second = executor.execute("second.tool", {});
    expect(getActiveExecutionCount(executor)).toBe(2);
    expect(
      listActiveExecutions(executor)
        .map((item) => item.toolId)
        .sort(),
    ).toEqual(["first.tool", "second.tool"]);

    secondDeferred.resolve("second-output");
    const secondResult = expectSuccess(await second);
    expect(secondResult.output).toBe("second-output");
    expect(getActiveExecutionCount(executor)).toBe(1);

    firstDeferred.resolve("first-output");
    const firstResult = expectSuccess(await first);
    expect(firstResult.output).toBe("first-output");
    expect(getActiveExecutionCount(executor)).toBe(0);
  });
});

describe("ToolExecutorImpl timeout and cancellation", () => {
  it("applies tool-level timeout and keeps tracking the underlying promise", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    let receivedSignal: AbortSignal | undefined;
    registry.register({
      id: "tool-timeout.tool",
      name: "Tool Timeout",
      description: "Has its own timeout",
      inputSchema: z.object({}),
      timeoutMs: 20,
      execute: (_input, context) => {
        receivedSignal = context.signal;
        return deferred.promise;
      },
    });
    const executor = new ToolExecutorImpl(registry, { defaultTimeoutMs: 1_000 });

    const pending = executor.execute("tool-timeout.tool", {}, { requestId: "timeout-req" });
    expect(getActiveExecutionCount(executor)).toBe(1);
    await vi.advanceTimersByTimeAsync(20);
    const failure = expectFailure(await pending);

    expect(failure.error.code).toBe("TIMEOUT");
    expect(failure.requestId).toBe("timeout-req");
    expect(receivedSignal?.aborted).toBe(true);
    expect(getActiveExecutionCount(executor)).toBe(1);
    expect(listActiveExecutions(executor)).toEqual([
      { toolId: "tool-timeout.tool", requestId: "timeout-req" },
    ]);

    deferred.resolve("late-output");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("prefers call-level timeout over tool-level timeout and default", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    registry.register({
      id: "call-timeout.tool",
      name: "Call Timeout",
      description: "Tool timeout is longer",
      inputSchema: z.object({}),
      timeoutMs: 1_000,
      execute: () => deferred.promise,
    });
    const executor = new ToolExecutorImpl(registry, { defaultTimeoutMs: 2_000 });

    const pending = executor.execute("call-timeout.tool", {}, { timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    const failure = expectFailure(await pending);
    expect(failure.error.code).toBe("TIMEOUT");
    expect(getActiveExecutionCount(executor)).toBe(1);

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("uses the executor default timeout when tool and call timeouts are absent", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    registry.register({
      id: "default-timeout.tool",
      name: "Default Timeout",
      description: "Uses executor default",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    const executor = new ToolExecutorImpl(registry, { defaultTimeoutMs: 15 });

    const pending = executor.execute("default-timeout.tool", {});
    await vi.advanceTimersByTimeAsync(15);
    const failure = expectFailure(await pending);
    expect(failure.error.code).toBe("TIMEOUT");

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("aborts on external AbortSignal and returns ABORTED", async () => {
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    let receivedSignal: AbortSignal | undefined;
    registry.register({
      id: "abort.tool",
      name: "Abort",
      description: "Waits for abort",
      inputSchema: z.object({}),
      execute: (_input, context) => {
        receivedSignal = context.signal;
        return deferred.promise;
      },
    });
    const executor = new ToolExecutorImpl(registry, { defaultTimeoutMs: 1_000 });
    const controller = new AbortController();

    const pending = executor.execute(
      "abort.tool",
      {},
      { requestId: "abort-req", signal: controller.signal },
    );
    expect(getActiveExecutionCount(executor)).toBe(1);
    controller.abort();
    const failure = expectFailure(await pending);

    expect(failure.error.code).toBe("ABORTED");
    expect(receivedSignal?.aborted).toBe(true);
    expect(getActiveExecutionCount(executor)).toBe(1);

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("returns ABORTED without invoking the tool when the signal is already aborted", async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn(async () => "never");
    registry.register({
      id: "pre-aborted.tool",
      name: "Pre Aborted",
      description: "Should not run",
      inputSchema: z.object({}),
      execute,
    });
    const executor = new ToolExecutorImpl(registry);
    const controller = new AbortController();
    controller.abort();

    const failure = expectFailure(
      await executor.execute("pre-aborted.tool", {}, { signal: controller.signal }),
    );
    expect(failure.error.code).toBe("ABORTED");
    expect(execute).not.toHaveBeenCalled();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("handles timeout/abort races without resolving or logging twice", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistryImpl();
    const firstDeferred = createDeferred<string>();
    const secondDeferred = createDeferred<string>();
    registry.register({
      id: "first-race.tool",
      name: "First Race",
      description: "First race tool",
      inputSchema: z.object({}),
      execute: () => firstDeferred.promise,
    });
    registry.register({
      id: "second-race.tool",
      name: "Second Race",
      description: "Second race tool",
      inputSchema: z.object({}),
      execute: () => secondDeferred.promise,
    });
    const { logger, info } = createFakeLogger();
    const executor = new ToolExecutorImpl(registry, { logger });

    const firstController = new AbortController();
    const firstPending = executor.execute(
      "first-race.tool",
      {},
      { timeoutMs: 10, signal: firstController.signal, requestId: "race-timeout" },
    );
    await vi.advanceTimersByTimeAsync(10);
    const firstFailure = expectFailure(await firstPending);
    firstController.abort();
    expect(firstFailure.error.code).toBe("TIMEOUT");
    expect(info).toHaveBeenCalledTimes(1);

    const secondController = new AbortController();
    const secondPending = executor.execute(
      "second-race.tool",
      {},
      { timeoutMs: 10, signal: secondController.signal, requestId: "race-abort" },
    );
    secondController.abort();
    const secondFailure = expectFailure(await secondPending);
    await vi.advanceTimersByTimeAsync(20);
    expect(secondFailure.error.code).toBe("ABORTED");
    expect(info).toHaveBeenCalledTimes(2);

    firstDeferred.resolve("late-first");
    secondDeferred.resolve("late-second");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("returns INVALID_INPUT for invalid call timeout values before invoking the tool", async () => {
    const registry = new ToolRegistryImpl();
    const execute = vi.fn(async () => "never");
    registry.register({
      id: "invalid-call-timeout.tool",
      name: "Invalid Call Timeout",
      description: "Must not run",
      inputSchema: z.object({}),
      execute,
    });
    const executor = new ToolExecutorImpl(registry);

    const invalidTimeouts: unknown[] = [
      null,
      0,
      -1,
      1.5,
      "10",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_TOOL_TIMEOUT_MS + 1,
    ];
    for (const timeoutMs of invalidTimeouts) {
      const failure = expectFailure(
        await executor.execute("invalid-call-timeout.tool", {}, { timeoutMs: timeoutMs as number }),
      );
      expect(failure.error.code).toBe("INVALID_INPUT");
      expect(failure.error.cause).toMatchObject({ code: "INVALID_DEFINITION" });
    }
    expect(execute).not.toHaveBeenCalled();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("tracks underlying rejection after timeout and avoids unhandled rejection", async () => {
    vi.useFakeTimers();
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    registry.register({
      id: "late-reject.tool",
      name: "Late Reject",
      description: "Rejects after timeout",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    const executor = new ToolExecutorImpl(registry);

    const pending = executor.execute("late-reject.tool", {}, { timeoutMs: 10 });
    await vi.advanceTimersByTimeAsync(10);
    const failure = expectFailure(await pending);
    expect(failure.error.code).toBe("TIMEOUT");
    expect(getActiveExecutionCount(executor)).toBe(1);

    deferred.reject(new Error("late failure"));
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });
});

describe("ToolExecutorImpl stop and logging", () => {
  it("rejects new executions and cancels active calls on stop, reusing stop Promise", async () => {
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    let receivedSignal: AbortSignal | undefined;
    registry.register({
      id: "stop-active.tool",
      name: "Stop Active",
      description: "Runs until stopped",
      inputSchema: z.object({}),
      execute: (_input, context) => {
        receivedSignal = context.signal;
        return deferred.promise;
      },
    });
    const executor = new ToolExecutorImpl(registry, { stopTimeoutMs: 20 });
    const activePromise = executor.execute("stop-active.tool", {}, { requestId: "stop-req" });
    const stopPromise = stopToolExecutor(executor);
    expect(stopToolExecutor(executor)).toBe(stopPromise);

    const rejected = await executor.execute("stop-active.tool", {}, { requestId: "new-req" });
    expect(expectFailure(rejected).error.code).toBe("TOOL_UNAVAILABLE");

    const activeResult = expectFailure(await activePromise);
    expect(activeResult.error.code).toBe("TOOL_UNAVAILABLE");
    expect(receivedSignal?.aborted).toBe(true);
    expect(getActiveExecutionCount(executor)).toBe(1);

    await stopPromise;
    expect(getActiveExecutionCount(executor)).toBe(1);

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("waits for underlying execution to settle and logs pending executions on timeout", async () => {
    const registry = new ToolRegistryImpl();
    const deferred = createDeferred<string>();
    registry.register({
      id: "stop-timeout.tool",
      name: "Stop Timeout",
      description: "Ignores abort",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    const { logger, warn } = createFakeLogger();
    const executor = new ToolExecutorImpl(registry, { stopTimeoutMs: 20, logger });

    const pending = executor.execute("stop-timeout.tool", {}, { requestId: "pending-req" });
    await stopToolExecutor(executor);

    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({
        pending: 1,
        timeoutMs: 20,
        pendingExecutions: [{ toolId: "stop-timeout.tool", requestId: "pending-req" }],
      }),
      "Tool executor stop timed out waiting for active executions",
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain("SENSITIVE");
    expect(getActiveExecutionCount(executor)).toBe(1);

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
    const result = await pending;
    expect(expectFailure(result).error.code).toBe("TOOL_UNAVAILABLE");
  });

  it("logs only safe execution metadata and never input/output or error messages", async () => {
    const registry = new ToolRegistryImpl();
    const secretInput = "TOP_SECRET_INPUT";
    const secretOutput = "TOP_SECRET_OUTPUT";
    const secretError = new Error("TOP_SECRET_ERROR");
    registry.register({
      id: "log.success.tool",
      name: "Log Success",
      description: "Logs safely",
      inputSchema: z.object({ secret: z.string() }),
      execute: () => secretOutput,
    });
    registry.register({
      id: "log.failure.tool",
      name: "Log Failure",
      description: "Logs failures safely",
      inputSchema: z.object({ secret: z.string() }),
      execute: () => {
        throw secretError;
      },
    });
    const { logger, info } = createFakeLogger();
    const executor = new ToolExecutorImpl(registry, { logger });

    expectSuccess(
      await executor.execute(
        "log.success.tool",
        { secret: secretInput },
        { requestId: "safe-req", caller: { moduleId: "module-a", scopes: ["read"] } },
      ),
    );
    const failure = expectFailure(
      await executor.execute(
        "log.failure.tool",
        { secret: secretInput },
        { requestId: "safe-fail-req", caller: { moduleId: "module-a" } },
      ),
    );
    expect(failure.error.cause).toBe(secretError);

    expect(info).toHaveBeenCalledTimes(2);
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain(secretInput);
    expect(logged).not.toContain(secretOutput);
    expect(logged).not.toContain("TOP_SECRET_ERROR");
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      toolId: "log.success.tool",
      requestId: "safe-req",
      callerModuleId: "module-a",
      durationMs: expect.any(Number),
    });
    expect(info.mock.calls[1]?.[0]).toMatchObject({
      toolId: "log.failure.tool",
      requestId: "safe-fail-req",
      callerModuleId: "module-a",
      errorCode: "EXECUTION_FAILED",
      durationMs: expect.any(Number),
    });
  });

  it("validates executor timeout options", () => {
    const registry = new ToolRegistryImpl();
    expect(() => new ToolExecutorImpl(registry, { defaultTimeoutMs: 0 })).toThrow(ToolError);
    expect(() => new ToolExecutorImpl(registry, { stopTimeoutMs: -1 })).toThrow(ToolError);
    expect(() => new ToolExecutorImpl(registry, { defaultTimeoutMs: 600_001 })).toThrow(ToolError);
  });
});
