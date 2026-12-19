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
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "include" });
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

  it("logs in with credentials included and parses the auth session", async () => {
    const authSession = {
      authenticated: true,
      expiresAt: new Date().toISOString(),
    } as const;
    const fetchMock = vi.fn(async (_input: string | URL | Request, _init?: RequestInit) =>
      jsonResponse(authSession),
    );
    const client = createApiClient({ fetch: fetchMock });

    const session = await client.auth.login("workbench-password");

    expect(session).toEqual(authSession);
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/auth/login");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
      body: JSON.stringify({ password: "workbench-password" }),
    });
  });

  it("throws ApiClientError with status for failed login and rate limiting", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401),
      )
      .mockResolvedValueOnce(
        jsonResponse(
          {
            error: {
              code: "TOO_MANY_REQUESTS",
              message: "Too many login attempts. Try again later.",
            },
          },
          429,
        ),
      );
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.auth.login("wrong")).rejects.toMatchObject({
      name: "ApiClientError",
      status: 401,
      code: "UNAUTHORIZED",
    });
    await expect(client.auth.login("wrong")).rejects.toMatchObject({
      name: "ApiClientError",
      status: 429,
      code: "TOO_MANY_REQUESTS",
    });
  });

  it("checks session state and logs out with credentials included", async () => {
    const authSession = { authenticated: true, expiresAt: new Date().toISOString() } as const;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(authSession))
      .mockResolvedValueOnce(jsonResponse({ authenticated: false }));
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.auth.session()).resolves.toEqual(authSession);
    await expect(client.auth.logout()).resolves.toEqual({ authenticated: false });

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/auth/session");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "include" });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/auth/logout");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
    });
  });

  it("reads, updates, and clears AI settings with credentials included", async () => {
    const unconfigured = {
      provider: "deepseek",
      configured: false,
      baseUrl: "https://api.deepseek.com",
      models: ["deepseek-chat"],
      updatedAt: null,
    } as const;
    const configured = {
      ...unconfigured,
      configured: true,
      updatedAt: new Date().toISOString(),
    } as const;
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(unconfigured))
      .mockResolvedValueOnce(jsonResponse(configured))
      .mockResolvedValueOnce(jsonResponse(unconfigured));
    const client = createApiClient({ fetch: fetchMock });

    await expect(client.settings.ai.get()).resolves.toEqual(unconfigured);
    await expect(
      client.settings.ai.update({
        apiKey: "sk-test",
        baseUrl: "https://api.deepseek.com",
        models: ["deepseek-chat"],
      }),
    ).resolves.toEqual(configured);
    await expect(client.settings.ai.clear()).resolves.toEqual(unconfigured);

    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/v1/settings/ai");
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ credentials: "include" });
    expect(fetchMock.mock.calls[1]?.[0]).toBe("/api/v1/settings/ai");
    expect(fetchMock.mock.calls[1]?.[1]).toMatchObject({
      method: "PUT",
      credentials: "include",
      body: JSON.stringify({
        apiKey: "sk-test",
        baseUrl: "https://api.deepseek.com",
        models: ["deepseek-chat"],
      }),
    });
    expect(fetchMock.mock.calls[2]?.[0]).toBe("/api/v1/settings/ai");
    expect(fetchMock.mock.calls[2]?.[1]).toMatchObject({
      method: "DELETE",
      credentials: "include",
    });
  });
});
