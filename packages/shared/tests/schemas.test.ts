import { describe, expect, it } from "vitest";
import { apiErrorResponseSchema, healthResponseSchema } from "../src/index.js";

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
});
