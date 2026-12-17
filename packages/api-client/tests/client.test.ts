import { describe, expect, it, vi } from "vitest";
import { ApiClientError, createApiClient } from "../src/index.js";

const healthyBody = {
  status: "ok",
  service: "api",
  version: "0.1.0",
  timestamp: new Date().toISOString(),
  uptimeSeconds: 10,
  checks: { database: "ok" },
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("createApiClient", () => {
  it("requests the versioned health endpoint and parses the response", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(healthyBody),
    );
    const client = createApiClient({
      baseUrl: "http://localhost:3001/",
      fetch: fetchMock,
    });

    const health = await client.system.health();

    expect(health).toEqual(healthyBody);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("http://localhost:3001/api/v1/system/health");
  });

  it("returns the degraded health document from a 503 response", async () => {
    const degradedBody = {
      ...healthyBody,
      status: "degraded",
      checks: { database: "unavailable" },
    } as const;
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(degradedBody, 503),
    );
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.system.health()).resolves.toEqual(degradedBody);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/system/health");
  });

  it("throws ApiClientError with the API error envelope", async () => {
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse({ error: { code: "NOT_FOUND", message: "Route not found" } }, 404),
    );
    const client = createApiClient({ fetch: fetchMock });

    const error = await client.system.health().catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ApiClientError);
    const apiError = error as ApiClientError;
    expect(apiError.status).toBe(404);
    expect(apiError.code).toBe("NOT_FOUND");
    expect(apiError.message).toBe("Route not found");
  });

  it("throws a generic ApiClientError for non-JSON error responses", async () => {
    const fetchMock = vi.fn(async () => new Response("boom", { status: 500 }));
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.system.health()).rejects.toMatchObject({
      name: "ApiClientError",
      status: 500,
      message: "Request failed with status 500",
    });
  });
});
