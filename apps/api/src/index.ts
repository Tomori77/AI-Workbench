import { fileURLToPath } from "node:url";
import {
  createAuthService,
  createMemoryLoginLimitStore,
  createMemorySessionStore,
} from "@ai-os/auth";
import {
  createServiceToken,
  loadEnvFile,
  ModuleRegistry,
  type ModuleDefinition,
} from "@ai-os/core";
import { createDatabaseClient, type DatabaseClient } from "@ai-os/database";
import { createLogger } from "@ai-os/logger";
import { aiChatModule } from "@ai-os/module-ai-chat";
import { dashboardModule } from "@ai-os/module-dashboard";
import { settingsModule } from "@ai-os/module-settings";
import { prepareAiModules, resolveAiService } from "./ai-integration.js";
import { createApp } from "./app.js";
import { loadApiEnv, parseCorsOrigins } from "./env.js";
import { startHttpServer } from "./http-server.js";
import { ApiLifecycle } from "./lifecycle.js";
import { readPackageVersion } from "./version.js";

// Precedence: local/.env (gitignored local config) > root .env > apps/api/.env.
loadEnvFile({
  paths: [
    fileURLToPath(new URL("../../../local/.env", import.meta.url)),
    fileURLToPath(new URL("../../../.env", import.meta.url)),
    fileURLToPath(new URL("../.env", import.meta.url)),
  ],
});

const env = loadApiEnv();
const logger = createLogger({ name: "api", level: env.LOG_LEVEL });
const version = readPackageVersion();

if (env.WORKBENCH_PASSWORD_HASH === undefined || env.WORKBENCH_PASSWORD_HASH.trim().length === 0) {
  logger.warn("WORKBENCH_PASSWORD_HASH is not configured; password login is unavailable");
}
// Node local development uses in-memory auth stores; Worker uses D1.
const auth = createAuthService({
  passwordHash: env.WORKBENCH_PASSWORD_HASH,
  sessionStore: createMemorySessionStore(),
  loginLimitStore: createMemoryLoginLimitStore(),
});

const database = createDatabaseClient({
  connectionString: env.DATABASE_URL,
  onPoolError: (error) => logger.error({ err: error }, "postgres pool error"),
});

try {
  await database.checkConnection();
  logger.info("database connection verified");
} catch (error) {
  logger.warn(
    { err: error },
    "database is not reachable at startup; /api/v1/system/health will report degraded",
  );
}

const baseModules: readonly ModuleDefinition<unknown>[] = [
  dashboardModule,
  aiChatModule,
  settingsModule,
];
const aiIntegration = prepareAiModules(process.env, baseModules, logger);
const modules = aiIntegration.modules;
const databaseToken = createServiceToken<DatabaseClient>("database");
const registry = new ModuleRegistry({ logger });
registry.registerGlobalService(databaseToken, database);

const lifecycle = new ApiLifecycle({
  logger,
  database,
  registry,
  modules,
  createApp: () => {
    const ai = resolveAiService(registry, aiIntegration);
    return createApp({
      logger,
      database,
      auth,
      version,
      corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
      registry,
      ...(ai !== undefined ? { ai } : {}),
    });
  },
  startHttp: (app) =>
    startHttpServer(app, {
      hostname: env.API_HOST,
      port: env.API_PORT,
      logger,
    }),
});

try {
  await lifecycle.start();
  logger.info(
    { modules: registry.list().map((module) => module.id) },
    "application modules started",
  );
} catch (error) {
  logger.error({ err: error }, "API startup failed; exiting");
  process.exit(1);
}

let shutdownPromise: Promise<void> | undefined;

function shutdown(signal: string): Promise<void> {
  if (shutdownPromise !== undefined) {
    return shutdownPromise;
  }

  shutdownPromise = (async () => {
    logger.info({ signal }, "shutting down API server");
    try {
      await lifecycle.shutdown(signal);
    } finally {
      process.exit(0);
    }
  })();

  return shutdownPromise;
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
