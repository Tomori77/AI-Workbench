import { fileURLToPath } from "node:url";
import { loadEnvFile } from "@ai-os/core";
import { createLogger } from "@ai-os/logger";
import { loadWorkerEnv } from "./env.js";

// Precedence: local/.env (gitignored local config) > root .env > apps/worker/.env.
loadEnvFile({
  paths: [
    fileURLToPath(new URL("../../../local/.env", import.meta.url)),
    fileURLToPath(new URL("../../../.env", import.meta.url)),
    fileURLToPath(new URL("../.env", import.meta.url)),
  ],
});

const env = loadWorkerEnv();
const logger = createLogger({ name: "worker", level: env.LOG_LEVEL });

// V0.1 only verifies environment configuration. The pg-boss powered task engine
// (via @ai-os/tasks) will turn this into a long-running worker in a later phase.
logger.info(
  { nodeEnv: env.NODE_ENV },
  "worker bootstrap complete: task engine is not implemented in V0.1; exiting",
);
