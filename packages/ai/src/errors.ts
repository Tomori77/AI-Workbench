import type { AiCallMetadata } from "./types.js";

export const AI_ERROR_CODES = [
  "CONFIG",
  "INVALID_REQUEST",
  "AUTH",
  "RATE_LIMIT",
  "TIMEOUT",
  "NETWORK",
  "PROVIDER_UNAVAILABLE",
  "INVALID_RESPONSE",
  "ABORTED",
  "UNKNOWN",
] as const;

export type AiErrorCode = (typeof AI_ERROR_CODES)[number];

const RETRYABLE_AI_ERROR_CODES: ReadonlySet<AiErrorCode> = new Set([
  "RATE_LIMIT",
  "TIMEOUT",
  "NETWORK",
  "PROVIDER_UNAVAILABLE",
]);

export function isRetryableAiErrorCode(code: AiErrorCode): boolean {
  return RETRYABLE_AI_ERROR_CODES.has(code);
}

export interface AiErrorOptions {
  readonly code: AiErrorCode;
  readonly message: string;
  readonly retryable?: boolean;
  readonly metadata?: Partial<AiCallMetadata>;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

export class AiError extends Error {
  readonly code: AiErrorCode;
  readonly retryable: boolean;
  readonly metadata: Partial<AiCallMetadata>;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;

  constructor(options: AiErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AiError";
    this.code = options.code;
    this.retryable = options.retryable ?? isRetryableAiErrorCode(options.code);
    this.metadata = Object.freeze({ ...(options.metadata ?? {}) });
    this.statusCode = options.statusCode;
    this.retryAfterMs = options.retryAfterMs;
  }
}

export function isAiError(error: unknown): error is AiError {
  return error instanceof AiError;
}
