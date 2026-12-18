import { describe, expect, it } from "vitest";
import {
  apiErrorCodeSchema,
  apiErrorResponseSchema,
  authSessionResponseSchema,
  healthResponseSchema,
  loginRequestSchema,
  logoutResponseSchema,
} from "../src/index.js";

const validHealth = {
  status: "ok",
  service: "api",
  version: "0.1.0",
  timestamp: new Date().toISOString(),
  uptimeSeconds: 12,
  checks: { database: "ok" },
} as const;

describe("healthResponseSchema", () => {
  it("accepts a valid ok response", () => {
    expect(healthResponseSchema.parse(validHealth)).toEqual(validHealth);
  });

  it("accepts a degraded response with an unavailable database", () => {
    const degraded = {
      ...validHealth,
      status: "degraded",
      checks: { database: "unavailable" },
    };
    expect(healthResponseSchema.parse(degraded)).toEqual(degraded);
  });

  it("accepts an optional module health map", () => {
    const withModules = {
      ...validHealth,
      checks: { database: "ok", modules: { bookmarks: "ok", knowledge: "degraded" } },
    };
    expect(healthResponseSchema.parse(withModules)).toEqual(withModules);
  });

  it("rejects invalid module health statuses", () => {
    const result = healthResponseSchema.safeParse({
      ...validHealth,
      checks: { database: "ok", modules: { bookmarks: "unavailable" } },
    });
    expect(result.success).toBe(false);
  });

  it("rejects an unknown status", () => {
    const result = healthResponseSchema.safeParse({ ...validHealth, status: "down" });
    expect(result.success).toBe(false);
  });

  it("rejects a non ISO timestamp", () => {
    const result = healthResponseSchema.safeParse({ ...validHealth, timestamp: "not-a-date" });
    expect(result.success).toBe(false);
  });
});

describe("apiErrorResponseSchema", () => {
  it("accepts an error envelope with optional details", () => {
    const payload = {
      error: { code: "VALIDATION_ERROR", message: "Invalid input", details: [{ path: "name" }] },
    };
    expect(apiErrorResponseSchema.parse(payload)).toEqual(payload);
  });

  it("rejects an unknown error code", () => {
    const result = apiErrorResponseSchema.safeParse({
      error: { code: "SOMETHING_ELSE", message: "nope" },
    });
    expect(result.success).toBe(false);
  });

  it("accepts the rate limit error code", () => {
    expect(apiErrorCodeSchema.parse("TOO_MANY_REQUESTS")).toBe("TOO_MANY_REQUESTS");
  });
});

describe("auth schemas", () => {
  it("validates login requests and auth session/logout responses", () => {
    expect(loginRequestSchema.parse({ password: "secret" })).toEqual({ password: "secret" });
    expect(loginRequestSchema.safeParse({ password: "" }).success).toBe(false);

    const session = { authenticated: true, expiresAt: new Date().toISOString() };
    expect(authSessionResponseSchema.parse(session)).toEqual(session);
    expect(
      authSessionResponseSchema.safeParse({ authenticated: true, expiresAt: "bad" }).success,
    ).toBe(false);
    expect(logoutResponseSchema.parse({ authenticated: false })).toEqual({
      authenticated: false,
    });
  });
});
