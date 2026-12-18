export const TOOL_ERROR_CODES = [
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
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

export interface ToolErrorOptions {
  readonly code: ToolErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly toolId?: string;
  readonly details?: unknown;
  readonly cause?: unknown;
}

export class ToolError extends Error {
  readonly code: ToolErrorCode;
  readonly retryable: boolean;
  readonly toolId?: string;
  readonly details?: unknown;

  constructor(options: ToolErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ToolError";
    this.code = options.code;
    this.retryable = options.retryable ?? false;
    this.toolId = options.toolId;
    this.details = options.details;
  }
}

export function isToolError(error: unknown): error is ToolError {
  return error instanceof ToolError;
}
