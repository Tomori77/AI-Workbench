import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import * as schema from "./schema/index.js";

export type Database = NodePgDatabase<typeof schema>;

export interface DatabaseClient {
  readonly db: Database;
  readonly pool: Pool;
  /** Runs a lightweight round-trip query to verify the connection. */
  checkConnection(): Promise<void>;
  /** Closes all pooled connections. */
  close(): Promise<void>;
}

export interface CreateDatabaseClientOptions {
  connectionString: string;
  maxConnections?: number;
  onPoolError?: (error: Error) => void;
}

export function createDatabaseClient(options: CreateDatabaseClientOptions): DatabaseClient {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.maxConnections ?? 10,
  });

  if (options.onPoolError) {
    const onPoolError = options.onPoolError;
    pool.on("error", (error) => onPoolError(error));
  }

  const db = drizzle(pool, { schema });

  return {
    db,
    pool,
    async checkConnection(): Promise<void> {
      await pool.query("select 1");
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}
