import { describe, expect, it } from "vitest";
import { TOOL_ERROR_CODES, ToolError, isToolError } from "../src/index.js";

describe("ToolError", () => {
  it("exposes the confirmed error codes", () => {
    expect(TOOL_ERROR_CODES).toEqual([
      "INVALID_DEFINITION",
      "INVALID_TOOL_ID",
      "DUPLICATE_TOOL",
      "TOOL_NOT_FOUND",
      "INVALID_INPUT",
      "PERMISSION_DENIED",
      "TIMEOUT",
      "ABORTED",
      "TOOL_UNAVAILABLE",
      "EXECUTION_FAILED",
    ]);
  });

  it("is an Error subclass with default non-retryable semantics", () => {
    const error = new ToolError({
      code: "INVALID_INPUT",
      message: "invalid tool input",
      toolId: "search.users",
      details: { field: "query" },
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ToolError);
    expect(isToolError(error)).toBe(true);
    expect(error.name).toBe("ToolError");
    expect(error.code).toBe("INVALID_INPUT");
    expect(error.message).toBe("invalid tool input");
    expect(error.retryable).toBe(false);
    expect(error.toolId).toBe("search.users");
    expect(error.details).toEqual({ field: "query" });
  });

  it("supports explicit retryable and preserves cause", () => {
    const cause = new Error("root cause");
    const error = new ToolError({
      code: "EXECUTION_FAILED",
      message: "tool failed",
      retryable: true,
      cause,
    });

    expect(error.retryable).toBe(true);
    expect(error.cause).toBe(cause);
    expect(error.toolId).toBeUndefined();
    expect(error.details).toBeUndefined();
  });

  it("does not treat plain errors as ToolError", () => {
    expect(isToolError(new Error("plain"))).toBe(false);
    expect(isToolError("error")).toBe(false);
  });
});
