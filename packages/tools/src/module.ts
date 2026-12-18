import { createServiceToken, defineModule } from "@ai-os/core";
import type { ModuleDefinition, ModuleHealth } from "@ai-os/core";
import type { Logger } from "@ai-os/logger";
import { toolsModuleConfigSchema } from "./config.js";
import {
  ToolExecutorImpl,
  initializeToolExecutorLifecycle,
  startToolExecutorLifecycle,
  stopToolExecutor,
} from "./executor.js";
import { ToolRegistryImpl } from "./registry.js";
import { ToolServiceImpl } from "./service.js";
import type { ToolService, ToolsModuleConfig } from "./types.js";

export const TOOLS_MODULE_ID = "tools";
export const toolsServiceToken = createServiceToken<ToolService>("tools.service");

type ToolModuleLifecycleState =
  "uninitialized" | "initialized" | "starting" | "started" | "stopping" | "stopped" | "failed";

interface ToolModuleRuntime {
  readonly registry: ToolRegistryImpl;
  readonly executor: ToolExecutorImpl;
  readonly service: ToolServiceImpl;
  readonly logger: Logger;
}

function lifecycleError(action: string, state: ToolModuleLifecycleState): Error {
  return new Error(`Cannot ${action} tools module in state "${state}"`);
}

export function createToolModule(): ModuleDefinition<ToolsModuleConfig> {
  let state: ToolModuleLifecycleState = "uninitialized";
  let runtime: ToolModuleRuntime | undefined;
  let startPromise: Promise<void> | undefined;
  let stopPromise: Promise<void> | undefined;
  let stopRequestedDuringStart = false;

  const performStop = (activeRuntime: ToolModuleRuntime): Promise<void> => {
    state = "stopping";
    return (async () => {
      const cleanupErrors: unknown[] = [];
      try {
        await stopToolExecutor(activeRuntime.executor);
      } catch (error) {
        cleanupErrors.push(error);
        activeRuntime.logger.error(
          { err: error, module: TOOLS_MODULE_ID },
          "tool module stop cleanup failed",
        );
      }

      if (cleanupErrors.length > 0) {
        state = "failed";
        throw cleanupErrors.length === 1
          ? cleanupErrors[0]
          : new AggregateError(cleanupErrors, "Failed to stop tools module");
      }
      state = "stopped";
    })();
  };

  const beginStop = (activeRuntime: ToolModuleRuntime): Promise<void> => {
    const operation = performStop(activeRuntime);
    stopPromise = operation;
    return operation;
  };

  const handleStopDuringStart = (): Promise<void> => {
    if (stopPromise !== undefined) {
      return stopPromise;
    }
    if (startPromise === undefined) {
      throw lifecycleError("stop", state);
    }
    stopRequestedDuringStart = true;
    const pendingStart = startPromise;
    const waiting = (async () => {
      try {
        await pendingStart;
      } catch {
        // Start failure already performed its bounded cleanup.
      }
      if (state === "stopped") {
        return;
      }
      if (runtime === undefined) {
        state = "stopped";
        return;
      }
      await performStop(runtime);
    })();
    stopPromise = waiting;
    return waiting;
  };

  return defineModule<ToolsModuleConfig>({
    id: TOOLS_MODULE_ID,
    name: "Tools",
    version: "0.1.0",
    description: "Unified tool registry and execution service.",
    configSchema: toolsModuleConfigSchema,

    register(context) {
      if (runtime !== undefined) {
        return;
      }
      if (state !== "uninitialized") {
        throw lifecycleError("initialize", state);
      }

      const config = toolsModuleConfigSchema.parse(context.config);
      const registry = new ToolRegistryImpl();
      const executor = new ToolExecutorImpl(registry, {
        defaultTimeoutMs: config.defaultTimeoutMs,
        stopTimeoutMs: config.stopTimeoutMs,
        logger: context.logger,
      });
      initializeToolExecutorLifecycle(executor);
      const service = new ToolServiceImpl(registry, executor);
      const nextRuntime: ToolModuleRuntime = {
        registry,
        executor,
        service,
        logger: context.logger,
      };

      try {
        context.provide(toolsServiceToken, service);
      } catch (error) {
        runtime = undefined;
        state = "uninitialized";
        throw error;
      }

      runtime = nextRuntime;
      state = "initialized";
    },

    start() {
      if (state === "starting" || state === "started") {
        if (startPromise !== undefined) {
          return startPromise;
        }
        if (state === "started") {
          return;
        }
      }
      if (state !== "initialized" || runtime === undefined) {
        throw lifecycleError("start", state);
      }

      state = "starting";
      stopRequestedDuringStart = false;
      const activeRuntime = runtime;
      const operation = (async () => {
        await Promise.resolve();
        if (stopRequestedDuringStart) {
          return;
        }
        try {
          startToolExecutorLifecycle(activeRuntime.executor);
          state = "started";
        } catch (error) {
          state = "failed";
          try {
            await stopToolExecutor(activeRuntime.executor);
          } catch (cleanupError) {
            activeRuntime.logger.error(
              { err: cleanupError, module: TOOLS_MODULE_ID },
              "tool module start cleanup failed",
            );
          }
          throw error;
        }
      })();

      startPromise = operation;
      return operation;
    },

    stop() {
      if (state === "stopped") {
        return stopPromise ?? Promise.resolve();
      }
      if (state === "stopping" && stopPromise !== undefined) {
        return stopPromise;
      }
      if (state === "starting") {
        return handleStopDuringStart();
      }
      if (state === "uninitialized") {
        state = "stopped";
        stopPromise = Promise.resolve();
        return stopPromise;
      }
      if (runtime === undefined) {
        state = "stopped";
        stopPromise = Promise.resolve();
        return stopPromise;
      }
      if (stopPromise !== undefined) {
        return stopPromise;
      }
      return beginStop(runtime);
    },

    healthCheck(): ModuleHealth {
      if (state === "uninitialized") {
        return { status: "degraded", details: { reason: "not_initialized" } };
      }
      if (state === "initialized") {
        return { status: "degraded", details: { reason: "not_started" } };
      }
      if (state === "started") {
        return { status: "ok" };
      }
      return { status: "degraded", details: { reason: state } };
    },
  });
}
