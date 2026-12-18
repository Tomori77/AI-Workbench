import { ToolError } from "./errors.js";

export const TOOL_ID_MAX_LENGTH = 64;
export const TOOL_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*$/;

export function normalizeToolId(value: string): string {
  if (typeof value !== "string") {
    throw new ToolError({
      code: "INVALID_TOOL_ID",
      message: "Tool id must be a non-empty string",
    });
  }

  const normalized = value.trim().toLowerCase();
  if (normalized.length === 0) {
    throw new ToolError({
      code: "INVALID_TOOL_ID",
      message: "Tool id must not be empty",
    });
  }
  if (normalized.length > TOOL_ID_MAX_LENGTH) {
    throw new ToolError({
      code: "INVALID_TOOL_ID",
      message: `Tool id must be at most ${TOOL_ID_MAX_LENGTH} characters`,
    });
  }
  if (!TOOL_ID_PATTERN.test(normalized)) {
    throw new ToolError({
      code: "INVALID_TOOL_ID",
      message:
        'Tool id must start with a lowercase letter or digit and contain only lowercase letters, digits, ".", "_" or "-"',
    });
  }

  return normalized;
}
