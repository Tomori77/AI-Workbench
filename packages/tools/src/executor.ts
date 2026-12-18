import { randomUUID } from "node:crypto";
import { createLogger, type Logger } from "@ai-os/logger";
import {
  DEFAULT_TOOL_STOP_TIMEOUT_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_TOOL_STOP_TIMEOUT_MS,
  MAX_TOOL_TIMEOUT_MS,
} from "./config.js";
import { ToolError, isToolError, type ToolErrorCode } from "./errors.js";
import { normalizeToolId } from "./id.js";
import { getToolExecutionSnapshot, type ToolExecutionSnapshot } from "./registry.js";
import type {
  ToolCaller,
  ToolCallOptions,
  ToolContext,
  ToolExecutor,
  ToolFailure,
  ToolInput,
  ToolRegistry,
  ToolResult,
  ToolSuccess,
} from "./types.js";

export interface ToolExecutorOptions {
  readonly defaultTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly logger?: Logger;
}

interface ActiveExecutionRecord {
  readonly requestId: string;
  readonly toolId: string;
  readonly controller: AbortController;
  readonly underlyingDone: Promise<void>;
  stop(): void;
  release(): void;
}

interface ExecutorContext {
  state: "initialized" | "active" | "stopping" | "stopped";
  readonly active: Set<ActiveExecutionRecord>;
  readonly defaultTimeoutMs: number;
  readonly stopTimeoutMs: number;
  readonly logger: Logger;
  stopPromise?: Promise<void>;
}

export interface ActiveExecutionInfo {
  readonly toolId: string;
  readonly requestId: string;
}

const defaultSilentLogger = createLogger({ name: "tools-executor", level: "silent" });
const executorContexts = new WeakMap<object, ExecutorContext>();

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  if (typeof timer === "object" && timer !== null && "unref" in timer) {
    (timer as { unref: () => void }).unref();
  }
}

function validateTimeoutOption(
  value: unknown,
  name: "defaultTimeoutMs" | "stopTimeoutMs" | "timeoutMs",
  max: number,
): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0 || value > max) {
    throw new ToolError({
      code: "INVALID_DEFINITION",
      message: `${name} must be a positive integer no greater than ${max}`,
    });
  }
  return value;
}

function resolveRequestId(requestId: string | undefined): string {
  if (typeof requestId === "string") {
    const trimmed = requestId.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }
  return randomUUID();
}

function snapshotCaller(caller: ToolCaller | undefined): ToolCaller | undefined {
  if (caller === undefined) {
    return undefined;
  }
  if (typeof caller !== "object" || caller === null) {
    return undefined;
  }
  const raw = caller as unknown as {
    readonly moduleId?: unknown;
    readonly scopes?: unknown;
  };
  const moduleId =
    typeof raw.moduleId === "string" && raw.moduleId.trim().length > 0
      ? raw.moduleId.trim()
      : undefined;
  const scopes = Array.isArray(raw.scopes)
    ? raw.scopes.filter((scope): scope is string => typeof scope === "string")
    : [];
  return Object.freeze({
    ...(moduleId !== undefined ? { moduleId } : {}),
    ...(raw.scopes !== undefined ? { scopes: Object.freeze(scopes) } : {}),
  });
}

function hasRequiredScopes(
  requiredScopes: readonly string[] | undefined,
  caller: ToolCaller | undefined,
): boolean {
  const required = requiredScopes ?? [];
  if (required.length === 0) {
    return true;
  }
  if (caller === undefined) {
    return false;
  }
  const granted = new Set(caller.scopes ?? []);
  return required.every((scope) => granted.has(scope));
}

function createFailureResult(
  toolId: string,
  requestId: string,
  error: ToolError,
  startedAt: number,
): ToolFailure {
  return {
    ok: false,
    toolId,
    requestId,
    error,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

function createToolFailure(
  code: ToolErrorCode,
  message: string,
  toolId: string,
  details?: unknown,
): ToolError {
  return new ToolError({
    code,
    message,
    toolId,
    ...(details !== undefined ? { details } : {}),
  });
}

function mapExecutionError(error: unknown, toolId: string): ToolError {
  if (isToolError(error)) {
    return new ToolError({
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      toolId: error.toolId ?? toolId,
      ...(error.details !== undefined ? { details: error.details } : {}),
      cause: error,
    });
  }
  return new ToolError({
    code: "EXECUTION_FAILED",
    message: "Tool execution failed",
    toolId,
    cause: error,
  });
}

function createSuccessResult(
  toolId: string,
  requestId: string,
  output: unknown,
  startedAt: number,
): ToolSuccess {
  return {
    ok: true,
    toolId,
    requestId,
    output,
    durationMs: Math.max(0, Date.now() - startedAt),
  };
}

function mapInputIssues(inputSchema: ToolExecutionSnapshot["inputSchema"], input: ToolInput) {
  try {
    const parsed = inputSchema.safeParse(input);
    if (parsed.success) {
      return { success: true as const, data: parsed.data as unknown };
    }
    return {
      success: false as const,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join("."),
        message: issue.message,
        code: issue.code,
      })),
    };
  } catch (error) {
    return {
      success: false as const,
      issues: [
        {
          path: "",
          message:
            error instanceof Error ? error.message : "Tool input validation could not be completed",
          code: "custom",
        },
      ],
    };
  }
}

function waitForUnderlying(
  records: readonly ActiveExecutionRecord[],
  timeoutMs: number,
): Promise<"done" | "timeout"> {
  return new Promise<"done" | "timeout">((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) {
        return;
      }
      settled = true;
      resolve("timeout");
    }, timeoutMs);
    unrefTimer(timer);

    Promise.all(records.map((record) => record.underlyingDone)).then(() => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve("done");
    });
  });
}

export class ToolExecutorImpl implements ToolExecutor {
  private readonly registry: ToolRegistry;
  private readonly context: ExecutorContext;

  constructor(registry: ToolRegistry, options: ToolExecutorOptions = {}) {
    const defaultTimeoutMs = validateTimeoutOption(
      options.defaultTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS,
      "defaultTimeoutMs",
      MAX_TOOL_TIMEOUT_MS,
    );
    const stopTimeoutMs = validateTimeoutOption(
      options.stopTimeoutMs ?? DEFAULT_TOOL_STOP_TIMEOUT_MS,
      "stopTimeoutMs",
      MAX_TOOL_STOP_TIMEOUT_MS,
    );
    const logger = options.logger ?? defaultSilentLogger;
    this.registry = registry;
    this.context = {
      state: "active",
      active: new Set<ActiveExecutionRecord>(),
      defaultTimeoutMs,
      stopTimeoutMs,
      logger,
    };
    executorContexts.set(this, this.context);
  }

  execute(toolId: string, input: ToolInput, options: ToolCallOptions = {}): Promise<ToolResult> {
    const startedAt = Date.now();
    const requestId = resolveRequestId(options.requestId);
    const caller = snapshotCaller(options.caller);
    const fallbackToolId = typeof toolId === "string" ? toolId : "";

    const finishFailure = (
      error: ToolError,
      resultToolId = fallbackToolId,
    ): Promise<ToolResult> => {
      const result = createFailureResult(resultToolId, requestId, error, startedAt);
      this.logResult(result, caller);
      return Promise.resolve(result);
    };

    if (this.context.state !== "active") {
      return finishFailure(
        createToolFailure("TOOL_UNAVAILABLE", "Tool executor is not available", fallbackToolId),
      );
    }

    let normalizedToolId: string;
    try {
      normalizedToolId = normalizeToolId(toolId);
    } catch (error) {
      if (isToolError(error)) {
        return finishFailure(error);
      }
      return finishFailure(
        createToolFailure("EXECUTION_FAILED", "Tool execution failed", fallbackToolId),
      );
    }

    const snapshot = getToolExecutionSnapshot(this.registry, normalizedToolId);
    if (snapshot === undefined) {
      return finishFailure(
        createToolFailure(
          "TOOL_NOT_FOUND",
          `Tool "${normalizedToolId}" was not found`,
          normalizedToolId,
        ),
        normalizedToolId,
      );
    }

    if (!hasRequiredScopes(snapshot.requiredScopes, caller)) {
      return finishFailure(
        createToolFailure(
          "PERMISSION_DENIED",
          `Caller is not allowed to execute tool "${normalizedToolId}"`,
          normalizedToolId,
        ),
        normalizedToolId,
      );
    }

    const timeoutMs =
      options.timeoutMs !== undefined
        ? options.timeoutMs
        : (snapshot.timeoutMs ?? this.context.defaultTimeoutMs);
    try {
      validateTimeoutOption(timeoutMs, "timeoutMs", MAX_TOOL_TIMEOUT_MS);
    } catch (error) {
      const toolError = isToolError(error)
        ? (error as ToolError)
        : createToolFailure("INVALID_DEFINITION", "Invalid tool timeout", normalizedToolId);
      return finishFailure(
        new ToolError({
          code: "INVALID_INPUT",
          message: toolError.message,
          toolId: normalizedToolId,
          cause: toolError,
        }),
        normalizedToolId,
      );
    }

    const validation = mapInputIssues(snapshot.inputSchema, input);
    if (!validation.success) {
      return finishFailure(
        createToolFailure("INVALID_INPUT", "Tool input validation failed", normalizedToolId, {
          issues: validation.issues,
        }),
        normalizedToolId,
      );
    }

    if (options.signal?.aborted === true) {
      return finishFailure(
        createToolFailure("ABORTED", "Tool execution was aborted", normalizedToolId),
        normalizedToolId,
      );
    }

    const callerSnapshot = caller;
    return new Promise<ToolResult>((resolve) => {
      let callerSettled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let removeAbortListener: (() => void) | undefined;
      let resolveUnderlying!: () => void;
      const underlyingDone = new Promise<void>((resolveDone) => {
        resolveUnderlying = resolveDone;
      });
      const controller = new AbortController();

      const cleanupCallerWaiters = (): void => {
        if (timer !== undefined) {
          clearTimeout(timer);
          timer = undefined;
        }
        if (removeAbortListener !== undefined) {
          removeAbortListener();
          removeAbortListener = undefined;
        }
      };

      const settleCaller = (result: ToolResult): void => {
        if (callerSettled) {
          return;
        }
        callerSettled = true;
        cleanupCallerWaiters();
        this.logResult(result, callerSnapshot);
        resolve(result);
      };

      const settleByCode = (code: ToolErrorCode, message: string): void => {
        if (callerSettled) {
          return;
        }
        settleCaller(
          createFailureResult(
            normalizedToolId,
            requestId,
            createToolFailure(code, message, normalizedToolId),
            startedAt,
          ),
        );
      };

      const record: ActiveExecutionRecord = {
        requestId,
        toolId: normalizedToolId,
        controller,
        underlyingDone,
        stop: (): void => {
          controller.abort();
          settleByCode("TOOL_UNAVAILABLE", "Tool executor is stopping");
        },
        release: (): void => {
          this.context.active.delete(record);
          resolveUnderlying();
        },
      };
      this.context.active.add(record);

      const toolContext: ToolContext = Object.freeze({
        toolId: normalizedToolId,
        requestId,
        signal: controller.signal,
        logger: this.context.logger,
        ...(callerSnapshot !== undefined ? { caller: callerSnapshot } : {}),
      });

      if (options.signal !== undefined) {
        const externalSignal = options.signal;
        if (externalSignal.aborted) {
          controller.abort();
          settleByCode("ABORTED", "Tool execution was aborted");
        } else {
          const onExternalAbort = (): void => {
            controller.abort();
            settleByCode("ABORTED", "Tool execution was aborted");
          };
          externalSignal.addEventListener("abort", onExternalAbort, { once: true });
          removeAbortListener = () => {
            externalSignal.removeEventListener("abort", onExternalAbort);
          };
        }
      }

      if (!callerSettled) {
        timer = setTimeout(() => {
          timer = undefined;
          controller.abort();
          settleByCode("TIMEOUT", "Tool execution timed out");
        }, timeoutMs);
        unrefTimer(timer);
      }

      let underlying: Promise<unknown>;
      try {
        underlying = Promise.resolve(snapshot.execute(validation.data, toolContext));
      } catch (error) {
        underlying = Promise.reject(error);
      }

      underlying.then(
        (output) => {
          record.release();
          if (!callerSettled) {
            settleCaller(createSuccessResult(normalizedToolId, requestId, output, startedAt));
          }
        },
        (error: unknown) => {
          record.release();
          if (!callerSettled) {
            settleCaller(
              createFailureResult(
                normalizedToolId,
                requestId,
                mapExecutionError(error, normalizedToolId),
                startedAt,
              ),
            );
          }
        },
      );
    });
  }

  private logResult(result: ToolResult, caller: ToolCaller | undefined): void {
    const fields: Record<string, unknown> = {
      toolId: result.toolId,
      requestId: result.requestId,
      durationMs: result.durationMs,
    };
    const moduleId = caller?.moduleId;
    if (moduleId !== undefined) {
      fields.callerModuleId = moduleId;
    }
    if (!result.ok) {
      fields.errorCode = result.error.code;
    }
    this.context.logger.info(fields, "tool execution completed");
  }
}

export function getActiveExecutionCount(executor: ToolExecutor): number {
  return executorContexts.get(executor)?.active.size ?? 0;
}

export function listActiveExecutions(executor: ToolExecutor): readonly ActiveExecutionInfo[] {
  const context = executorContexts.get(executor);
  if (context === undefined) {
    return Object.freeze([]);
  }
  return Object.freeze(
    [...context.active].map((record) =>
      Object.freeze({ toolId: record.toolId, requestId: record.requestId }),
    ),
  );
}

export function initializeToolExecutorLifecycle(executor: ToolExecutor): void {
  const context = executorContexts.get(executor);
  if (context === undefined) {
    throw new Error("Tool executor is not managed by ToolExecutorImpl");
  }
  if (context.state !== "active" || context.active.size > 0) {
    throw new Error("Tool executor cannot be initialized in its current state");
  }
  context.state = "initialized";
}

export function startToolExecutorLifecycle(executor: ToolExecutor): void {
  const context = executorContexts.get(executor);
  if (context === undefined) {
    throw new Error("Tool executor is not managed by ToolExecutorImpl");
  }
  if (context.state !== "initialized") {
    throw new Error("Tool executor cannot be started in its current state");
  }
  context.state = "active";
}

export function stopToolExecutor(executor: ToolExecutor): Promise<void> {
  const context = executorContexts.get(executor);
  if (context === undefined) {
    return Promise.resolve();
  }
  if (context.stopPromise !== undefined) {
    return context.stopPromise;
  }
  context.state = "stopping";
  context.stopPromise = (async () => {
    const activeSnapshot = [...context.active];
    for (const record of activeSnapshot) {
      record.stop();
    }
    if (activeSnapshot.length > 0) {
      const outcome = await waitForUnderlying(activeSnapshot, context.stopTimeoutMs);
      if (outcome === "timeout") {
        context.logger.warn(
          {
            pending: context.active.size,
            pendingExecutions: listActiveExecutions(executor),
            timeoutMs: context.stopTimeoutMs,
          },
          "Tool executor stop timed out waiting for active executions",
        );
      }
    }
    context.state = "stopped";
  })();
  return context.stopPromise;
}
