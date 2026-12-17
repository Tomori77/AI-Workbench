import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { loadEnvFile, ModuleRegistry } from "@ai-os/core";
import { createDatabaseClient } from "@ai-os/database";
import { createLogger } from "@ai-os/logger";
import { aiChatModule } from "@ai-os/module-ai-chat";
import { dashboardModule } from "@ai-os/module-dashboard";
import { settingsModule } from "@ai-os/module-settings";
import { createApp } from "./app.js";
import { loadApiEnv, parseCorsOrigins } from "./env.js";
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

const registry = new ModuleRegistry({ logger });
await registry.register([dashboardModule, aiChatModule, settingsModule]);
logger.info(
  { modules: registry.list().map((module) => module.id) },
  "application modules registered",
);

const app = createApp({
  logger,
  database,
  version,
  corsOrigins: parseCorsOrigins(env.CORS_ORIGINS),
});

const server = serve({ fetch: app.fetch, hostname: env.API_HOST, port: env.API_PORT }, (info) => {
  logger.info(
    { host: info.address, port: info.port, version },
    "Personal AI OS API server listening",
  );
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, "shutting down API server");
  server.close();
  await database.close();
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
