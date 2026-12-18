import { describe, expect, it } from "vitest";
import { TOOL_ID_MAX_LENGTH, ToolError, normalizeToolId } from "../src/index.js";

describe("normalizeToolId", () => {
  it("trims whitespace and lowercases ids", () => {
    expect(normalizeToolId("  Search.Users_By-Email  ")).toBe("search.users_by-email");
    expect(normalizeToolId("\tBOOKMARKS.List\n")).toBe("bookmarks.list");
  });

  it("keeps already normalized ids and accepts allowed characters", () => {
    expect(normalizeToolId("a")).toBe("a");
    expect(normalizeToolId("9.tool_name-v1")).toBe("9.tool_name-v1");
    expect(normalizeToolId("mcp.github.search_issues")).toBe("mcp.github.search_issues");
  });

  it("accepts ids at the maximum length", () => {
    const maxId = "a".repeat(TOOL_ID_MAX_LENGTH);
    expect(normalizeToolId(maxId)).toBe(maxId);
    expect(normalizeToolId(`  ${maxId.toUpperCase()}  `)).toBe(maxId);
  });

  it("rejects empty and whitespace-only ids with INVALID_TOOL_ID", () => {
    for (const value of ["", "   ", "\t\n"]) {
      expect(() => normalizeToolId(value)).toThrow(
        expect.objectContaining({
          name: "ToolError",
          code: "INVALID_TOOL_ID",
        }),
      );
    }
  });

  it("rejects invalid characters and leading symbols", () => {
    for (const value of [
      "tool/id",
      "tool:id",
      "tool name",
      ".tool",
      "-tool",
      "_tool",
      "tool@home",
      "工具",
    ]) {
      expect(() => normalizeToolId(value)).toThrow(
        expect.objectContaining({ code: "INVALID_TOOL_ID" }),
      );
    }
  });

  it("rejects ids longer than the maximum length", () => {
    const tooLong = "a".repeat(TOOL_ID_MAX_LENGTH + 1);
    expect(() => normalizeToolId(tooLong)).toThrow(
      expect.objectContaining({
        code: "INVALID_TOOL_ID",
        message: expect.stringContaining(String(TOOL_ID_MAX_LENGTH)),
      }),
    );
  });

  it("rejects non-string values", () => {
    expect(() => normalizeToolId(42 as unknown as string)).toThrow(ToolError);
  });
});
