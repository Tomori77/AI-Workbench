import { describe, expect, it } from "vitest";
import {
  DEFAULT_TOOL_STOP_TIMEOUT_MS,
  DEFAULT_TOOL_TIMEOUT_MS,
  MAX_TOOL_STOP_TIMEOUT_MS,
  MAX_TOOL_TIMEOUT_MS,
  toolsModuleConfigSchema,
  type ToolsModuleConfig,
} from "../src/index.js";

describe("toolsModuleConfigSchema", () => {
  it("applies defaults when values are absent", () => {
    const config: ToolsModuleConfig = toolsModuleConfigSchema.parse({});

    expect(config).toEqual({
      defaultTimeoutMs: 30_000,
      stopTimeoutMs: 5_000,
    });
    expect(DEFAULT_TOOL_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_TOOL_STOP_TIMEOUT_MS).toBe(5_000);
  });

  it("parses numeric and numeric string values", () => {
    expect(
      toolsModuleConfigSchema.parse({
        defaultTimeoutMs: 1_500,
        stopTimeoutMs: "2500",
      }),
    ).toEqual({
      defaultTimeoutMs: 1_500,
      stopTimeoutMs: 2_500,
    });
  });

  it("accepts configured upper limits", () => {
    expect(
      toolsModuleConfigSchema.parse({
        defaultTimeoutMs: MAX_TOOL_TIMEOUT_MS,
        stopTimeoutMs: MAX_TOOL_STOP_TIMEOUT_MS,
      }),
    ).toEqual({
      defaultTimeoutMs: 600_000,
      stopTimeoutMs: 60_000,
    });
  });

  it("maps TOOL_* and TOOLS_* env aliases with deterministic precedence", () => {
    expect(
      toolsModuleConfigSchema.parse({
        TOOL_DEFAULT_TIMEOUT_MS: "1000",
        TOOL_STOP_TIMEOUT_MS: "2000",
      }),
    ).toEqual({ defaultTimeoutMs: 1_000, stopTimeoutMs: 2_000 });

    expect(
      toolsModuleConfigSchema.parse({
        TOOLS_DEFAULT_TIMEOUT_MS: "3000",
        TOOLS_STOP_TIMEOUT_MS: "4000",
      }),
    ).toEqual({ defaultTimeoutMs: 3_000, stopTimeoutMs: 4_000 });

    expect(
      toolsModuleConfigSchema.parse({
        TOOL_DEFAULT_TIMEOUT_MS: "5000",
        TOOLS_DEFAULT_TIMEOUT_MS: "6000",
        TOOL_STOP_TIMEOUT_MS: "7000",
        TOOLS_STOP_TIMEOUT_MS: "8000",
      }),
    ).toEqual({ defaultTimeoutMs: 5_000, stopTimeoutMs: 7_000 });

    expect(
      toolsModuleConfigSchema.parse({
        defaultTimeoutMs: 100,
        TOOL_DEFAULT_TIMEOUT_MS: "5000",
        TOOLS_DEFAULT_TIMEOUT_MS: "6000",
        stopTimeoutMs: 200,
        TOOL_STOP_TIMEOUT_MS: "7000",
        TOOLS_STOP_TIMEOUT_MS: "8000",
      }),
    ).toEqual({ defaultTimeoutMs: 100, stopTimeoutMs: 200 });
  });

  it("rejects non-positive, non-integer, unparsable and out-of-range values", () => {
    const invalidConfigs: unknown[] = [
      { defaultTimeoutMs: 0 },
      { defaultTimeoutMs: -1 },
      { defaultTimeoutMs: 1.5 },
      { defaultTimeoutMs: "abc" },
      { defaultTimeoutMs: MAX_TOOL_TIMEOUT_MS + 1 },
      { defaultTimeoutMs: Number.POSITIVE_INFINITY },
      { stopTimeoutMs: 0 },
      { stopTimeoutMs: -100 },
      { stopTimeoutMs: 2.5 },
      { stopTimeoutMs: "not-a-number" },
      { stopTimeoutMs: MAX_TOOL_STOP_TIMEOUT_MS + 1 },
    ];

    for (const input of invalidConfigs) {
      expect(toolsModuleConfigSchema.safeParse(input).success).toBe(false);
    }
  });
});
