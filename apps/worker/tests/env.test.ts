import { EnvValidationError } from "@ai-os/core";
import { describe, expect, it } from "vitest";
import { loadWorkerEnv } from "../src/env.js";

describe("loadWorkerEnv", () => {
  it("applies defaults and parses valid values", () => {
    const env = loadWorkerEnv({
      DATABASE_URL: "postgresql://ai_os:secret@localhost:5432/ai_os",
    });
    expect(env.NODE_ENV).toBe("development");
    expect(env.LOG_LEVEL).toBe("info");
  });

  it("throws when DATABASE_URL is missing", () => {
    expect(() => loadWorkerEnv({})).toThrow(EnvValidationError);
  });

  it("rejects a non-postgres DATABASE_URL", () => {
    expect(() => loadWorkerEnv({ DATABASE_URL: "mysql://localhost/db" })).toThrow(
      EnvValidationError,
    );
  });
});
