import { z } from "zod";
import type { ToolsModuleConfig } from "./types.js";

export const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
export const DEFAULT_TOOL_STOP_TIMEOUT_MS = 5_000;
export const MAX_TOOL_TIMEOUT_MS = 600_000;
export const MAX_TOOL_STOP_TIMEOUT_MS = 60_000;

function normalizeConfigInput(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return input;
  }

  const record = input as Record<string, unknown>;
  const normalized: Record<string, unknown> = { ...record };
  // Deterministic precedence when multiple names are present:
  // direct field > TOOL_* > TOOLS_*.
  const aliases: ReadonlyArray<readonly [string, readonly string[]]> = [
    ["defaultTimeoutMs", ["TOOL_DEFAULT_TIMEOUT_MS", "TOOLS_DEFAULT_TIMEOUT_MS"]],
    ["stopTimeoutMs", ["TOOL_STOP_TIMEOUT_MS", "TOOLS_STOP_TIMEOUT_MS"]],
  ];

  for (const [field, envNames] of aliases) {
    if (normalized[field] !== undefined) {
      continue;
    }
    for (const envName of envNames) {
      if (record[envName] !== undefined) {
        normalized[field] = record[envName];
        break;
      }
    }
  }
  return normalized;
}

export const toolsModuleConfigSchema: z.ZodType<ToolsModuleConfig> = z.preprocess(
  normalizeConfigInput,
  z.object({
    defaultTimeoutMs: z.coerce
      .number()
      .int()
      .positive()
      .max(MAX_TOOL_TIMEOUT_MS)
      .default(DEFAULT_TOOL_TIMEOUT_MS),
    stopTimeoutMs: z.coerce
      .number()
      .int()
      .positive()
      .max(MAX_TOOL_STOP_TIMEOUT_MS)
      .default(DEFAULT_TOOL_STOP_TIMEOUT_MS),
  }),
);
