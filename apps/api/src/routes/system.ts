import type { DatabaseClient } from "@ai-os/database";
import type { Logger } from "@ai-os/logger";
import type { HealthResponse } from "@ai-os/shared";
import { Hono } from "hono";

export interface SystemRoutesDependencies {
  database: Pick<DatabaseClient, "checkConnection">;
  logger: Logger;
  version: string;
  startedAt?: number;
}

export function createSystemRoutes(deps: SystemRoutesDependencies): Hono {
  const routes = new Hono();
  const startedAt = deps.startedAt ?? Date.now();

  routes.get("/health", async (c) => {
    let databaseStatus: HealthResponse["checks"]["database"] = "ok";
    try {
      await deps.database.checkConnection();
    } catch (error) {
      databaseStatus = "unavailable";
      deps.logger.warn({ err: error }, "database health check failed");
    }

    const body: HealthResponse = {
      status: databaseStatus === "ok" ? "ok" : "degraded",
      service: "api",
      version: deps.version,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
      checks: { database: databaseStatus },
    };

    return c.json(body, databaseStatus === "ok" ? 200 : 503);
  });

  return routes;
}
