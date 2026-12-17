import type { ModuleHealth } from "@ai-os/core";
import type { DatabaseClient } from "@ai-os/database";
import type { Logger } from "@ai-os/logger";
import type { HealthResponse, ModuleHealthStatus } from "@ai-os/shared";
import { Hono } from "hono";

export interface SystemRoutesDependencies {
  database: Pick<DatabaseClient, "checkConnection">;
  logger: Logger;
  version: string;
  startedAt?: number;
  checkModules?: () => Promise<Record<string, ModuleHealth>>;
}

interface ModuleCheckResult {
  readonly statuses?: Record<string, ModuleHealthStatus>;
  readonly degraded: boolean;
}

async function checkDatabase(
  deps: SystemRoutesDependencies,
): Promise<HealthResponse["checks"]["database"]> {
  try {
    await deps.database.checkConnection();
    return "ok";
  } catch (error) {
    deps.logger.warn({ err: error }, "database health check failed");
    return "unavailable";
  }
}

async function checkModules(deps: SystemRoutesDependencies): Promise<ModuleCheckResult> {
  if (!deps.checkModules) {
    return { degraded: false };
  }

  try {
    const health = await deps.checkModules();
    const statuses: Record<string, ModuleHealthStatus> = {};
    let degraded = false;

    for (const [moduleId, moduleHealth] of Object.entries(health)) {
      const status: ModuleHealthStatus = moduleHealth.status === "ok" ? "ok" : "degraded";
      statuses[moduleId] = status;
      if (status !== "ok") {
        degraded = true;
        deps.logger.warn(
          { module: moduleId, details: moduleHealth.details },
          "module health check degraded",
        );
      }
    }

    return { statuses, degraded };
  } catch (error) {
    deps.logger.warn({ err: error }, "module health check failed");
    return { statuses: {}, degraded: true };
  }
}

export function createSystemRoutes(deps: SystemRoutesDependencies): Hono {
  const routes = new Hono();
  const startedAt = deps.startedAt ?? Date.now();

  routes.get("/health", async (c) => {
    const [databaseStatus, moduleResult] = await Promise.all([
      checkDatabase(deps),
      checkModules(deps),
    ]);
    const status = databaseStatus === "ok" && !moduleResult.degraded ? "ok" : "degraded";

    const checks: HealthResponse["checks"] = {
      database: databaseStatus,
      ...(moduleResult.statuses !== undefined ? { modules: moduleResult.statuses } : {}),
    };

    const body: HealthResponse = {
      status,
      service: "api",
      version: deps.version,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.max(0, Math.floor((Date.now() - startedAt) / 1000)),
      checks,
    };

    return c.json(body, status === "ok" ? 200 : 503);
  });

  return routes;
}
