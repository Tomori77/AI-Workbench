import { createLogger } from "@ai-os/logger";
import { API_BASE_PATH, apiErrorResponseSchema, healthResponseSchema } from "@ai-os/shared";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";

const logger = createLogger({ name: "api-test", level: "silent" });

function buildApp(checkConnection: () => Promise<void>) {
  return createApp({
    logger,
    database: { checkConnection },
    version: "0.1.0-test",
    corsOrigins: ["http://localhost:5173"],
    startedAt: Date.now() - 5_000,
  });
}

describe("GET /api/v1/system/health", () => {
  it("returns 200 ok when the database is reachable", async () => {
    const checkConnection = vi.fn(async () => undefined);
    const app = buildApp(checkConnection);

    const response = await app.request(`${API_BASE_PATH}/system/health`);

    expect(response.status).toBe(200);
    const body = healthResponseSchema.parse(await response.json());
    expect(body.status).toBe("ok");
    expect(body.service).toBe("api");
    expect(body.version).toBe("0.1.0-test");
    expect(body.checks.database).toBe("ok");
    expect(body.uptimeSeconds).toBeGreaterThanOrEqual(5);
    expect(checkConnection).toHaveBeenCalledTimes(1);
  });

  it("returns 503 degraded when the database is unreachable", async () => {
    const checkConnection = vi.fn(async () => {
      throw new Error("connection refused");
    });
    const app = buildApp(checkConnection);

    const response = await app.request(`${API_BASE_PATH}/system/health`);

    expect(response.status).toBe(503);
    const body = healthResponseSchema.parse(await response.json());
    expect(body.status).toBe("degraded");
    expect(body.checks.database).toBe("unavailable");
  });
});

describe("error handling", () => {
  it("returns a unified error envelope for unknown routes", async () => {
    const app = buildApp(async () => undefined);

    const response = await app.request("/api/v1/does-not-exist");

    expect(response.status).toBe(404);
    const body = apiErrorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe("NOT_FOUND");
  });

  it("allows configured CORS origins", async () => {
    const app = buildApp(async () => undefined);

    const response = await app.request(`${API_BASE_PATH}/system/health`, {
      headers: { origin: "http://localhost:5173" },
    });

    expect(response.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
  });
});
