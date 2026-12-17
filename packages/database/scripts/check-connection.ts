import { fileURLToPath } from "node:url";
import { config as loadDotenv } from "dotenv";
import { createDatabaseClient } from "../src/index.js";

loadDotenv({
  path: [
    fileURLToPath(new URL("../../../local/.env", import.meta.url)),
    fileURLToPath(new URL("../../../.env", import.meta.url)),
  ],
  quiet: true,
});

const connectionString = process.env.DATABASE_URL;
if (!connectionString) {
  console.error("DATABASE_URL is not set. Copy .env.example to local/.env and configure it first.");
  process.exit(1);
}

const client = createDatabaseClient({ connectionString });

try {
  const versionResult = await client.pool.query<{ version: string }>("select version() as version");
  const version = versionResult.rows[0]?.version ?? "unknown";
  console.log(`PostgreSQL connected: ${version}`);

  const vectorResult = await client.pool.query<{ extversion: string }>(
    "select extversion from pg_extension where extname = 'vector'",
  );
  const vectorVersion = vectorResult.rows[0]?.extversion;
  if (vectorVersion) {
    console.log(`pgvector extension installed: ${vectorVersion}`);
  } else {
    console.warn("pgvector extension is NOT installed. Run `pnpm db:migrate` first.");
    process.exitCode = 1;
  }
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`Failed to connect to PostgreSQL: ${message}`);
  process.exitCode = 1;
} finally {
  await client.close();
}
