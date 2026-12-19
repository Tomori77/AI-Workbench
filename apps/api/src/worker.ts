import type { AiService } from "@ai-os/ai";
import { createAuthService, createD1LoginLimitStore, createD1SessionStore } from "@ai-os/auth";
import { ModuleRegistry, type ModuleDefinition } from "@ai-os/core/runtime";
import { createD1Client, type D1DatabaseLike } from "@ai-os/database/d1";
import { createLogger, LOG_LEVELS, type LogLevel } from "@ai-os/logger";
import { aiChatModule } from "@ai-os/module-ai-chat";
import { dashboardModule } from "@ai-os/module-dashboard";
import { settingsModule } from "@ai-os/module-settings";
import type { ApiErrorResponse } from "@ai-os/shared";
import type { Hono } from "hono";
import { prepareAiModules, resolveAiService } from "./ai-integration.js";
import { createAiSettingsService } from "./ai-settings.js";
import { createApp } from "./app.js";

export interface WorkerEnv {
  readonly DB?: D1DatabaseLike;
  readonly APP_VERSION?: string;
  readonly CORS_ORIGINS?: string;
  readonly LOG_LEVEL?: string;
  /** Workers Secret / local .dev.vars; never passed to module config or logs. */
  readonly WORKBENCH_PASSWORD_HASH?: string;
  /** Optional override for local testing/operations (seconds). */
  readonly SESSION_TTL_SECONDS?: string;
  /** Workers Secret / local .dev.vars; never written to wrangler.jsonc vars or logs. */
  readonly DEEPSEEK_API_KEY?: string;
  readonly DEEPSEEK_MODELS?: string;
  readonly DEEPSEEK_BASE_URL?: string;
  readonly AI_REQUEST_TIMEOUT_MS?: string;
  readonly AI_STREAM_IDLE_TIMEOUT_MS?: string;
  readonly AI_MAX_RETRIES?: string;
}

const DEFAULT_APP_VERSION = "0.1.0";
const WORKER_MODULES: readonly ModuleDefinition<unknown>[] = [
  dashboardModule,
  aiChatModule,
  settingsModule,
];
const MODULE_ENV_KEYS = [
  "APP_VERSION",
  "CORS_ORIGINS",
  "LOG_LEVEL",
  "DEEPSEEK_API_KEY",
  "DEEPSEEK_MODELS",
  "DEEPSEEK_BASE_URL",
  "AI_REQUEST_TIMEOUT_MS",
  "AI_STREAM_IDLE_TIMEOUT_MS",
  "AI_MAX_RETRIES",
] as const;

export function toModuleEnv(env: WorkerEnv): Record<string, string | undefined> {
  const mapped: Record<string, string | undefined> = {};
  for (const key of MODULE_ENV_KEYS) {
    mapped[key] = env[key];
  }
  return mapped;
}

function resolveLogLevel(value: string | undefined): LogLevel {
  if (value !== undefined && (LOG_LEVELS as readonly string[]).includes(value)) {
    return value as LogLevel;
  }
  return "info";
}

function resolveVersion(value: string | undefined): string {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : DEFAULT_APP_VERSION;
}

function parsePositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

function parseCorsOrigins(value: string | undefined): string[] {
  if (value === undefined) {
    return [];
  }
  return value
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);
}

interface WorkerRuntime {
  readonly app: Hono;
  readonly ai?: AiService;
}

async function initializeRuntime(
  env: WorkerEnv,
  baseModules: readonly ModuleDefinition<unknown>[],
): Promise<WorkerRuntime> {
  const logger = createLogger({ name: "api-worker", level: resolveLogLevel(env.LOG_LEVEL) });
  const database = createD1Client(env.DB);
  const sessionTtlSeconds = parsePositiveInteger(env.SESSION_TTL_SECONDS);
  const auth = createAuthService({
    passwordHash: env.WORKBENCH_PASSWORD_HASH,
    sessionStore: createD1SessionStore(env.DB),
    loginLimitStore: createD1LoginLimitStore(env.DB),
    ...(sessionTtlSeconds !== undefined ? { sessionTtlSeconds } : {}),
  });
  const moduleEnv = toModuleEnv(env);
  const aiIntegration = prepareAiModules(moduleEnv, baseModules, logger);
  const registry = new ModuleRegistry({ logger, env: moduleEnv });

  await registry.initialize(aiIntegration.modules);
  const ai = resolveAiService(registry, aiIntegration);
  const aiSettings = createAiSettingsService({
    ...(env.DB !== undefined ? { database: env.DB } : {}),
    ...(env.WORKBENCH_PASSWORD_HASH !== undefined
      ? { passwordHash: env.WORKBENCH_PASSWORD_HASH }
      : {}),
    logger,
    ...(ai !== undefined ? { fallbackAi: ai } : {}),
  });

  const app = createApp({
    logger,
    database,
    auth,
    version: resolveVersion(env.APP_VERSION),
    corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
    registry,
    ...(ai !== undefined ? { ai } : {}),
    resolveAi: () => aiSettings.resolveAiService(),
    aiSettings,
  });
  registry.mountRoutes(app);
  await registry.start();

  return { app, ...(ai !== undefined ? { ai } : {}) };
}

export interface WorkerHandlerOptions {
  readonly modules?: readonly ModuleDefinition<unknown>[];
}

export function createWorkerFetchHandler(
  options: WorkerHandlerOptions = {},
): (request: Request, env: WorkerEnv) => Promise<Response> {
  const baseModules = options.modules ?? WORKER_MODULES;
  let runtimePromise: Promise<WorkerRuntime> | undefined;

  function getRuntime(env: WorkerEnv): Promise<WorkerRuntime> {
    if (runtimePromise === undefined) {
      const pending = initializeRuntime(env, baseModules);
      runtimePromise = pending;
      void pending.catch(() => {
        if (runtimePromise === pending) {
          runtimePromise = undefined;
        }
      });
    }
    return runtimePromise;
  }

  return async (request, env) => {
    let runtime: WorkerRuntime;
    try {
      runtime = await getRuntime(env);
    } catch (error) {
      console.error("Worker runtime initialization failed", error);
      const body: ApiErrorResponse = {
        error: {
          code: "SERVICE_UNAVAILABLE",
          message: "Service initialization failed",
        },
      };
      return new Response(JSON.stringify(body), {
        status: 503,
        headers: { "content-type": "application/json; charset=UTF-8" },
      });
    }
    return runtime.app.fetch(request);
  };
}

export default {
  fetch: createWorkerFetchHandler(),
};
