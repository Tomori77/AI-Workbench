/**
 * Minimal Cloudflare D1 binding contract needed by the Worker composition root.
 * Kept structural so the database package does not depend on Workers runtime types.
 */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first(): Promise<unknown>;
  run(): Promise<unknown>;
  all(): Promise<{ results: unknown[] }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
}

export interface D1DatabaseClient {
  /** Runs a lightweight round-trip query to verify the D1 binding is usable. */
  checkConnection(): Promise<void>;
}

export function createD1Client(database: D1DatabaseLike | undefined): D1DatabaseClient {
  return {
    async checkConnection(): Promise<void> {
      if (database === undefined) {
        throw new Error("D1 binding is not configured");
      }
      await database.prepare("SELECT 1").first();
    },
  };
}
