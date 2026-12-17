import { describe, expect, it } from "vitest";
import { createLogger, LOG_LEVELS } from "../src/index.js";

describe("createLogger", () => {
  it("creates a logger with the configured name and level", () => {
    const logger = createLogger({ name: "test-service", level: "debug" });
    expect(logger.level).toBe("debug");
    expect(logger.bindings()).toMatchObject({ name: "test-service" });
  });

  it("defaults to info level", () => {
    const logger = createLogger({ name: "test-service" });
    expect(logger.level).toBe("info");
  });

  it("creates child loggers that inherit the level", () => {
    const logger = createLogger({ name: "test-service", level: "warn" });
    const child = logger.child({ component: "unit" });
    expect(child.level).toBe("warn");
    expect(child.bindings()).toMatchObject({ name: "test-service", component: "unit" });
  });

  it("exposes the supported log levels", () => {
    expect(LOG_LEVELS).toContain("info");
    expect(LOG_LEVELS).toContain("silent");
  });
});
