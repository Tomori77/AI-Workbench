import { createLogger, type Logger } from "@ai-os/logger";
import {
  ModuleConfigError,
  ModuleRegistry,
  ServiceAccessDeniedError,
  defineModule,
  type ModuleContext,
  type ModuleDefinition,
  type ServiceToken,
} from "@ai-os/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  TOOLS_MODULE_ID,
  ToolError,
  ToolServiceImpl,
  createToolModule,
  toolsModuleConfigSchema,
  toolsServiceToken,
  type ToolResult,
  type ToolService,
  type ToolsModuleConfig,
} from "../src/index.js";
import {
  getActiveExecutionCount,
  listActiveExecutions,
  stopToolExecutor,
} from "../src/executor.js";
import { getToolServiceExecutor } from "../src/service.js";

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

const silentLogger = createLogger({ name: "tools-module-test", level: "silent" });

function createFakeLogger(warnImpl?: () => void): {
  readonly logger: Logger;
  readonly info: ReturnType<typeof vi.fn>;
  readonly warn: ReturnType<typeof vi.fn>;
  readonly error: ReturnType<typeof vi.fn>;
} {
  const info = vi.fn();
  const warn = vi.fn(warnImpl);
  const error = vi.fn();
  const logger = {
    info,
    warn,
    error,
    debug: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(),
  } as unknown as Logger;
  return { logger, info, warn, error };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve();
  }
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
  if (result.ok) {
    return result;
  }
  throw new Error("expected a success result");
}

function createDirectContext(
  options: {
    readonly config?: Partial<ToolsModuleConfig>;
    readonly logger?: Logger;
    readonly provideError?: Error;
  } = {},
): {
  readonly context: ModuleContext<ToolsModuleConfig>;
  readonly provided: ToolService[];
} {
  const provided: ToolService[] = [];
  const config = toolsModuleConfigSchema.parse(options.config ?? {});
  const context: ModuleContext<ToolsModuleConfig> = {
    module: { id: TOOLS_MODULE_ID, name: "Tools", version: "0.1.0" },
    logger: options.logger ?? silentLogger,
    config: Object.freeze({ ...config }),
    provide<T>(token: ServiceToken<T>, service: T): void {
      if (token.id !== toolsServiceToken.id) {
        throw new Error("unexpected service token");
      }
      if (options.provideError !== undefined) {
        throw options.provideError;
      }
      provided.push(service as ToolService);
    },
    resolve<T>(_token: ServiceToken<T>): T {
      throw new Error("resolve is not supported in direct module tests");
    },
    has(_token: ServiceToken<unknown>): boolean {
      return false;
    },
  };
  return { context, provided };
}

function runRegister(
  module: ModuleDefinition<ToolsModuleConfig>,
  context: ModuleContext<ToolsModuleConfig>,
): Promise<void> {
  return Promise.resolve().then(() => module.register?.(context));
}

function runStart(
  module: ModuleDefinition<ToolsModuleConfig>,
  context: ModuleContext<ToolsModuleConfig>,
): Promise<void> {
  return Promise.resolve().then(() => module.start?.(context));
}

function runStop(
  module: ModuleDefinition<ToolsModuleConfig>,
  context: ModuleContext<ToolsModuleConfig>,
): Promise<void> {
  return Promise.resolve().then(() => module.stop?.(context));
}

function resolveTools(registry: ModuleRegistry): ToolService {
  return registry.resolve(toolsServiceToken, TOOLS_MODULE_ID);
}

function createConsumer(
  id: string,
  dependsOn: readonly string[] = ["tools"],
): {
  readonly module: ModuleDefinition;
  readonly getService: () => ToolService;
} {
  let service: ToolService | undefined;
  const module = defineModule({
    id,
    name: id,
    version: "1.0.0",
    dependsOn,
    register(context) {
      service = context.resolve(toolsServiceToken);
    },
  });
  return {
    module,
    getService: () => {
      if (service === undefined) {
        throw new Error("consumer has not resolved the tools service");
      }
      return service;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("createToolModule Core integration", () => {
  it("exposes stable module metadata and enforces owner/dependency service access", async () => {
    const toolsModule = createToolModule();
    expect(toolsModule.id).toBe(TOOLS_MODULE_ID);
    expect(toolsModule.name).toBe("Tools");
    expect(toolsModule.version).toBe("0.1.0");

    const consumer = createConsumer("consumer");
    const transitive = createConsumer("transitive", ["consumer"]);
    const unrelated = defineModule({
      id: "unrelated",
      name: "Unrelated",
      version: "1.0.0",
    });
    const registry = new ModuleRegistry({
      logger: silentLogger,
      env: {},
    });

    await registry.initialize([toolsModule, consumer.module, transitive.module, unrelated]);

    const service = consumer.getService();
    expect(service).toBeInstanceOf(ToolServiceImpl);
    expect(transitive.getService()).toBe(service);
    expect(registry.resolve(toolsServiceToken, TOOLS_MODULE_ID)).toBe(service);
    expect(() => registry.resolve(toolsServiceToken, "unrelated")).toThrow(
      ServiceAccessDeniedError,
    );
    expect(registry.has(toolsServiceToken, "unrelated")).toBe(false);

    await registry.start();
    await registry.stop();
  });

  it("initializes locally with default config, reports zero tools healthy, and calls no network", async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error("network must not be called");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const registry = new ModuleRegistry({ logger: silentLogger, env: {} });
    await registry.initialize([createToolModule()]);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await registry.checkHealth()).toMatchObject({
      tools: { status: "degraded", details: { reason: "not_started" } },
    });

    const service = resolveTools(registry);
    expect(service.size).toBe(0);
    expect(service.list()).toEqual([]);

    await registry.start();
    expect(await registry.checkHealth()).toMatchObject({ tools: { status: "ok" } });
    expect(service.size).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();

    await registry.stop();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("applies configured default timeout from env to module execution", async () => {
    vi.useFakeTimers();
    const deferred = createDeferred<string>();
    const registry = new ModuleRegistry({
      logger: silentLogger,
      env: {
        TOOL_DEFAULT_TIMEOUT_MS: "25",
        TOOL_STOP_TIMEOUT_MS: "15",
      },
    });
    await registry.initialize([createToolModule()]);
    const service = resolveTools(registry);
    service.register({
      id: "env.timeout",
      name: "Env Timeout",
      description: "Uses module default timeout",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    await registry.start();

    const pending = service.execute("env.timeout", {}, { requestId: "env-request" });
    const executor = getToolServiceExecutor(service);
    if (executor === undefined) {
      throw new Error("expected service executor");
    }
    expect(getActiveExecutionCount(executor)).toBe(1);

    await vi.advanceTimersByTimeAsync(25);
    const failure = expectFailure(await pending);
    expect(failure.error.code).toBe("TIMEOUT");
    expect(failure.requestId).toBe("env-request");

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
    await registry.stop();
  });

  it("accepts plural env aliases for timeout configuration", async () => {
    vi.useFakeTimers();
    const deferred = createDeferred<string>();
    const registry = new ModuleRegistry({
      logger: silentLogger,
      env: { TOOLS_DEFAULT_TIMEOUT_MS: "30" },
    });
    await registry.initialize([createToolModule()]);
    const service = resolveTools(registry);
    service.register({
      id: "plural.timeout",
      name: "Plural Timeout",
      description: "Uses plural env alias",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    await registry.start();

    const pending = service.execute("plural.timeout", {});
    await vi.advanceTimersByTimeAsync(30);
    expect(expectFailure(await pending).error.code).toBe("TIMEOUT");

    deferred.resolve("late");
    await flushMicrotasks();
    await registry.stop();
  });

  it("rejects invalid module configuration and leaves the registry idle", async () => {
    const registry = new ModuleRegistry({
      logger: silentLogger,
      env: { TOOL_DEFAULT_TIMEOUT_MS: "0" },
    });

    await expect(registry.initialize([createToolModule()])).rejects.toBeInstanceOf(
      ModuleConfigError,
    );
    expect(registry.state).toBe("idle");
  });

  it("rejects execution before start and after stop while allowing registration while initialized", async () => {
    const registry = new ModuleRegistry({ logger: silentLogger, env: {} });
    await registry.initialize([createToolModule()]);
    const service = resolveTools(registry);
    const execute = vi.fn(async () => "ok");
    service.register({
      id: "lifecycle.tool",
      name: "Lifecycle",
      description: "Lifecycle tool",
      inputSchema: z.object({}),
      execute,
    });

    const beforeStart = expectFailure(await service.execute("lifecycle.tool", {}));
    expect(beforeStart.error.code).toBe("TOOL_UNAVAILABLE");
    expect(execute).not.toHaveBeenCalled();

    await registry.start();
    const started = expectSuccess(await service.execute("lifecycle.tool", {}));
    expect(started.output).toBe("ok");
    expect(execute).toHaveBeenCalledTimes(1);

    await registry.stop();
    const afterStop = expectFailure(await service.execute("lifecycle.tool", {}));
    expect(afterStop.error.code).toBe("TOOL_UNAVAILABLE");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("supports register, get, list, size, scope filtering, unregister and validation through the service", async () => {
    const registry = new ModuleRegistry({ logger: silentLogger, env: {} });
    await registry.initialize([createToolModule()]);
    const service = resolveTools(registry);
    await registry.start();

    const restrictedExecute = vi.fn(async (input: { value: number }) => input.value);
    const restricted = service.register({
      id: "restricted.tool",
      name: "Restricted",
      description: "Restricted tool",
      inputSchema: z.object({ value: z.number().int().positive() }),
      requiredScopes: ["tools:execute"],
      execute: restrictedExecute,
    });
    const publicDescriptor = service.register({
      id: "public.tool",
      name: "Public",
      description: "Public tool",
      inputSchema: z.object({}),
      execute: async () => "public",
    });

    expect(service.size).toBe(2);
    expect(service.get("restricted.tool")).toBe(restricted);
    expect(service.get("PUBLIC.TOOL")).toBe(publicDescriptor);
    expect(service.get("missing.tool")).toBeUndefined();
    expect(restricted).not.toHaveProperty("execute");
    expect(service.list()).toEqual([publicDescriptor]);
    expect(service.list({ caller: { scopes: ["tools:execute"] } })).toEqual([
      restricted,
      publicDescriptor,
    ]);

    const denied = expectFailure(
      await service.execute("restricted.tool", { value: 1 }, { caller: { scopes: [] } }),
    );
    expect(denied.error.code).toBe("PERMISSION_DENIED");
    expect(restrictedExecute).not.toHaveBeenCalled();

    const invalidInput = expectFailure(
      await service.execute(
        "restricted.tool",
        { value: -1 },
        { caller: { scopes: ["tools:execute"] } },
      ),
    );
    expect(invalidInput.error.code).toBe("INVALID_INPUT");
    expect(restrictedExecute).not.toHaveBeenCalled();

    const allowed = expectSuccess(
      await service.execute(
        "restricted.tool",
        { value: 7 },
        { caller: { scopes: ["tools:execute"] } },
      ),
    );
    expect(allowed.output).toBe(7);
    expect(restrictedExecute).toHaveBeenCalledTimes(1);

    expect(() =>
      service.register({
        id: "restricted.tool",
        name: "Duplicate",
        description: "Duplicate",
        inputSchema: z.object({}),
        execute: async () => "never",
      }),
    ).toThrow(ToolError);
    expect(service.unregister("restricted.tool")).toBe(true);
    expect(service.unregister("restricted.tool")).toBe(false);
    expect(service.size).toBe(1);

    const missing = expectFailure(await service.execute("restricted.tool", {}));
    expect(missing.error.code).toBe("TOOL_NOT_FOUND");
    await registry.stop();
  });

  it("provides the service during dependent module registration before tools start", async () => {
    let registeredDuringInitialize = false;
    const consumer = defineModule({
      id: "early-consumer",
      name: "Early Consumer",
      version: "1.0.0",
      dependsOn: ["tools"],
      register(context) {
        const service = context.resolve(toolsServiceToken);
        service.register({
          id: "early.tool",
          name: "Early",
          description: "Registered before start",
          inputSchema: z.object({}),
          execute: async () => "early",
        });
        registeredDuringInitialize = true;
      },
    });
    const registry = new ModuleRegistry({ logger: silentLogger, env: {} });
    await registry.initialize([createToolModule(), consumer]);
    expect(registeredDuringInitialize).toBe(true);

    const service = resolveTools(registry);
    expect(service.size).toBe(1);
    expect(expectFailure(await service.execute("early.tool", {})).error.code).toBe(
      "TOOL_UNAVAILABLE",
    );

    await registry.start();
    expect(expectSuccess(await service.execute("early.tool", {})).output).toBe("early");
    await registry.stop();
  });
});

describe("createToolModule direct lifecycle", () => {
  it("register is idempotent and does not leak duplicate runtime resources", async () => {
    const module = createToolModule();
    const { context, provided } = createDirectContext();
    await runRegister(module, context);
    await runRegister(module, context);

    expect(provided).toHaveLength(1);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "not_started" },
    });

    service.register({
      id: "idempotent.tool",
      name: "Idempotent",
      description: "Tool",
      inputSchema: z.object({}),
      execute: async () => "ok",
    });
    await runStart(module, context);
    expect(expectSuccess(await service.execute("idempotent.tool", {})).output).toBe("ok");
    expect(module.healthCheck?.(context)).toEqual({ status: "ok" });
    await runStop(module, context);
  });

  it("returns the same start promise to concurrent callers and same stop promise on repeat", async () => {
    const module = createToolModule();
    const { context, provided } = createDirectContext({ config: {} });
    await runRegister(module, context);

    const firstStart = module.start?.(context);
    const secondStart = module.start?.(context);
    expect(firstStart).toBeInstanceOf(Promise);
    expect(secondStart).toBe(firstStart);
    await Promise.resolve(firstStart);

    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "repeat.tool",
      name: "Repeat",
      description: "Repeat tool",
      inputSchema: z.object({}),
      execute: async () => "ok",
    });

    const firstStop = module.stop?.(context);
    const secondStop = module.stop?.(context);
    expect(firstStop).toBeInstanceOf(Promise);
    expect(secondStop).toBe(firstStop);
    await Promise.resolve(firstStop);
    expect(expectFailure(await service.execute("repeat.tool", {})).error.code).toBe(
      "TOOL_UNAVAILABLE",
    );
  });

  it("rejects start before initialization, makes idle stop terminal, and is idempotent", async () => {
    const module = createToolModule();
    const { context } = createDirectContext();

    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "not_initialized" },
    });
    await expect(runStart(module, context)).rejects.toThrow(
      'Cannot start tools module in state "uninitialized"',
    );

    const firstStop = module.stop?.(context);
    const secondStop = module.stop?.(context);
    expect(firstStop).toBe(secondStop);
    await Promise.resolve(firstStop);
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "stopped" },
    });
    await expect(runStart(module, context)).rejects.toThrow(
      'Cannot start tools module in state "stopped"',
    );
    await expect(runRegister(module, context)).rejects.toThrow(
      'Cannot initialize tools module in state "stopped"',
    );
  });

  it("handles stop called before awaiting start without leaving service active", async () => {
    const module = createToolModule();
    const { context, provided } = createDirectContext();
    await runRegister(module, context);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "race.tool",
      name: "Race",
      description: "Race tool",
      inputSchema: z.object({}),
      execute: async () => "ok",
    });

    const startResult = module.start?.(context);
    const stopResult = module.stop?.(context);
    expect(startResult).toBeInstanceOf(Promise);
    expect(stopResult).toBeInstanceOf(Promise);
    await Promise.all([Promise.resolve(startResult), Promise.resolve(stopResult)]);
    expect(expectFailure(await service.execute("race.tool", {})).error.code).toBe(
      "TOOL_UNAVAILABLE",
    );
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "stopped" },
    });
  });

  it("rolls back initial registration atomically when provide fails and allows retry", async () => {
    const module = createToolModule();
    const provideError = new Error("provide failed");
    const failedContext = createDirectContext({ provideError });
    await expect(runRegister(module, failedContext.context)).rejects.toThrow("provide failed");
    expect(failedContext.provided).toHaveLength(0);
    expect(module.healthCheck?.(failedContext.context)).toMatchObject({
      status: "degraded",
      details: { reason: "not_initialized" },
    });

    const retryContext = createDirectContext();
    await runRegister(module, retryContext.context);
    expect(retryContext.provided).toHaveLength(1);
    await runStart(module, retryContext.context);
    expect(module.healthCheck?.(retryContext.context)).toEqual({ status: "ok" });
    await runStop(module, retryContext.context);
  });

  it("marks failed start, performs cleanup, and does not leave a usable executor", async () => {
    const module = createToolModule();
    const { context, provided } = createDirectContext();
    await runRegister(module, context);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    const executor = getToolServiceExecutor(service);
    if (executor === undefined) {
      throw new Error("expected service executor");
    }
    await stopToolExecutor(executor);

    await expect(runStart(module, context)).rejects.toThrow(
      "Tool executor cannot be started in its current state",
    );
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "failed" },
    });
    service.register({
      id: "failed.tool",
      name: "Failed",
      description: "Unavailable after failed start",
      inputSchema: z.object({}),
      execute: async () => "never",
    });
    expect(expectFailure(await service.execute("failed.tool", {})).error.code).toBe(
      "TOOL_UNAVAILABLE",
    );
    await runStop(module, context);
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "stopped" },
    });
  });

  it("rejects new executions immediately on stop, cancels active tools, and keeps tracking until settle", async () => {
    const deferred = createDeferred<string>();
    let receivedSignal: AbortSignal | undefined;
    const module = createToolModule();
    const { context, provided } = createDirectContext({
      config: { stopTimeoutMs: 1_000 },
    });
    await runRegister(module, context);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "slow.tool",
      name: "Slow",
      description: "Slow tool",
      inputSchema: z.object({}),
      execute: (_input, toolContext) => {
        receivedSignal = toolContext.signal;
        return deferred.promise;
      },
    });
    await runStart(module, context);

    const executor = getToolServiceExecutor(service);
    if (executor === undefined) {
      throw new Error("expected service executor");
    }
    const active = service.execute("slow.tool", {}, { requestId: "active-request" });
    expect(getActiveExecutionCount(executor)).toBe(1);

    const stopPromise = module.stop?.(context);
    if (!(stopPromise instanceof Promise)) {
      throw new Error("expected stop promise");
    }
    const newExecution = expectFailure(
      await service.execute("slow.tool", {}, { requestId: "new-request" }),
    );
    expect(newExecution.error.code).toBe("TOOL_UNAVAILABLE");

    const activeFailure = expectFailure(await active);
    expect(activeFailure.error.code).toBe("TOOL_UNAVAILABLE");
    expect(receivedSignal?.aborted).toBe(true);
    expect(getActiveExecutionCount(executor)).toBe(1);
    expect(listActiveExecutions(executor)).toEqual([
      { toolId: "slow.tool", requestId: "active-request" },
    ]);

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
    await stopPromise;
  });

  it("bounds stop wait by stopTimeoutMs and preserves timed-out active tracking", async () => {
    vi.useFakeTimers();
    const deferred = createDeferred<string>();
    const module = createToolModule();
    const { context, provided } = createDirectContext({
      config: { stopTimeoutMs: 20 },
    });
    await runRegister(module, context);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "stuck.tool",
      name: "Stuck",
      description: "Never settles during stop",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    await runStart(module, context);
    const executor = getToolServiceExecutor(service);
    if (executor === undefined) {
      throw new Error("expected service executor");
    }

    const active = service.execute("stuck.tool", {}, { requestId: "stuck-request" });
    const stopPromise = module.stop?.(context);
    if (!(stopPromise instanceof Promise)) {
      throw new Error("expected stop promise");
    }
    expect(expectFailure(await active).error.code).toBe("TOOL_UNAVAILABLE");
    expect(getActiveExecutionCount(executor)).toBe(1);

    await vi.advanceTimersByTimeAsync(20);
    await stopPromise;
    expect(getActiveExecutionCount(executor)).toBe(1);
    expect(listActiveExecutions(executor)).toEqual([
      { toolId: "stuck.tool", requestId: "stuck-request" },
    ]);
    expect(module.stop?.(context)).toBe(stopPromise);
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "stopped" },
    });

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
  });

  it("handles late rejection after bounded stop wait without unhandled rejection", async () => {
    vi.useFakeTimers();
    const deferred = createDeferred<string>();
    const module = createToolModule();
    const { context, provided } = createDirectContext({
      config: { stopTimeoutMs: 15 },
    });
    await runRegister(module, context);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "late-reject.tool",
      name: "Late Reject",
      description: "Rejects after stop timeout",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    await runStart(module, context);
    const executor = getToolServiceExecutor(service);
    if (executor === undefined) {
      throw new Error("expected service executor");
    }

    const active = service.execute("late-reject.tool", {});
    const stopPromise = module.stop?.(context);
    if (!(stopPromise instanceof Promise)) {
      throw new Error("expected stop promise");
    }
    expect(expectFailure(await active).error.code).toBe("TOOL_UNAVAILABLE");
    await vi.advanceTimersByTimeAsync(15);
    await stopPromise;
    expect(getActiveExecutionCount(executor)).toBe(1);

    deferred.reject(new Error("late failure"));
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "stopped" },
    });
  });

  it("logs cleanup failure, continues finalization, and propagates the stop error", async () => {
    vi.useFakeTimers();
    const deferred = createDeferred<string>();
    const { logger, error } = createFakeLogger(() => {
      throw new Error("stop warning failed");
    });
    const module = createToolModule();
    const { context, provided } = createDirectContext({
      config: { stopTimeoutMs: 10 },
      logger,
    });
    await runRegister(module, context);
    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "cleanup-fail.tool",
      name: "Cleanup Fail",
      description: "Triggers cleanup failure",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    await runStart(module, context);
    const executor = getToolServiceExecutor(service);
    if (executor === undefined) {
      throw new Error("expected service executor");
    }

    const active = service.execute("cleanup-fail.tool", {});
    const stopPromise = module.stop?.(context);
    if (!(stopPromise instanceof Promise)) {
      throw new Error("expected stop promise");
    }
    const rejection = expect(stopPromise).rejects.toThrow("stop warning failed");
    expect(expectFailure(await active).error.code).toBe("TOOL_UNAVAILABLE");
    await vi.advanceTimersByTimeAsync(10);
    await rejection;

    expect(error).toHaveBeenCalledTimes(1);
    expect(module.healthCheck?.(context)).toMatchObject({
      status: "degraded",
      details: { reason: "failed" },
    });
    expect(getActiveExecutionCount(executor)).toBe(1);
    expect(module.stop?.(context)).toBe(stopPromise);

    deferred.resolve("late");
    await flushMicrotasks();
    expect(getActiveExecutionCount(executor)).toBe(0);
    expect(expectFailure(await service.execute("cleanup-fail.tool", {})).error.code).toBe(
      "TOOL_UNAVAILABLE",
    );
  });

  it("reports degraded health while stopping and healthy only while started", async () => {
    const deferred = createDeferred<string>();
    const module = createToolModule();
    const { context, provided } = createDirectContext({
      config: { stopTimeoutMs: 1_000 },
    });
    expect(module.healthCheck?.(context)).toMatchObject({ status: "degraded" });
    await runRegister(module, context);
    expect(module.healthCheck?.(context)).toEqual({
      status: "degraded",
      details: { reason: "not_started" },
    });
    const startPromise = module.start?.(context);
    if (!(startPromise instanceof Promise)) {
      throw new Error("expected start promise");
    }
    expect(module.healthCheck?.(context)).toEqual({
      status: "degraded",
      details: { reason: "starting" },
    });
    await startPromise;
    expect(module.healthCheck?.(context)).toEqual({ status: "ok" });

    const service = provided[0];
    if (service === undefined) {
      throw new Error("expected provided service");
    }
    service.register({
      id: "health.tool",
      name: "Health",
      description: "Slow health tool",
      inputSchema: z.object({}),
      execute: () => deferred.promise,
    });
    const active = service.execute("health.tool", {});
    const stopPromise = module.stop?.(context);
    if (!(stopPromise instanceof Promise)) {
      throw new Error("expected stop promise");
    }
    expect(expectFailure(await active).error.code).toBe("TOOL_UNAVAILABLE");
    expect(module.healthCheck?.(context)).toEqual({
      status: "degraded",
      details: { reason: "stopping" },
    });

    deferred.resolve("late");
    await flushMicrotasks();
    await stopPromise;
    expect(module.healthCheck?.(context)).toEqual({
      status: "degraded",
      details: { reason: "stopped" },
    });
  });
});
