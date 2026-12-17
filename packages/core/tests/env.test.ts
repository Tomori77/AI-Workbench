import { describe, expect, it } from "vitest";
import { z } from "zod";
import { EnvValidationError, parseEnv } from "../src/env.js";

const schema = z.object({
  PORT: z.coerce.number().int().min(1).default(3001),
  DATABASE_URL: z.string().min(1),
});

describe("parseEnv", () => {
  it("parses and coerces valid values", () => {
    const env = parseEnv(schema, {
      DATABASE_URL: "postgresql://localhost/db",
      PORT: "4000",
    });
    expect(env).toEqual({ DATABASE_URL: "postgresql://localhost/db", PORT: 4000 });
  });

  it("applies defaults for missing optional values", () => {
    const env = parseEnv(schema, { DATABASE_URL: "postgresql://localhost/db" });
    expect(env.PORT).toBe(3001);
  });

  it("throws EnvValidationError with readable issues", () => {
    let caught: unknown;
    try {
      parseEnv(schema, {});
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(EnvValidationError);
    const error = caught as EnvValidationError;
    expect(error.message).toContain("Invalid environment variables");
    expect(error.issues.some((issue) => issue.startsWith("DATABASE_URL:"))).toBe(true);
  });
});
