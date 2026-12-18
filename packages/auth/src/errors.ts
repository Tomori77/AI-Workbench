export type AuthErrorCode = "INVALID_CREDENTIALS" | "TOO_MANY_ATTEMPTS" | "AUTH_UNAVAILABLE";

export interface AuthErrorOptions {
  readonly retryAfterSeconds?: number;
  readonly cause?: unknown;
}

/**
 * Authentication failure with a deliberately generic message.
 * Never includes password, hash, token, or other credential material.
 */
export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: number;
  readonly retryAfterSeconds?: number;

  constructor(code: AuthErrorCode, options: AuthErrorOptions = {}) {
    const status = code === "INVALID_CREDENTIALS" ? 401 : code === "TOO_MANY_ATTEMPTS" ? 429 : 503;
    const message =
      code === "INVALID_CREDENTIALS"
        ? "Invalid credentials"
        : code === "TOO_MANY_ATTEMPTS"
          ? "Too many login attempts. Try again later."
          : "Authentication unavailable";

    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "AuthError";
    this.code = code;
    this.status = status;
    if (options.retryAfterSeconds !== undefined) {
      this.retryAfterSeconds = Math.max(1, Math.ceil(options.retryAfterSeconds));
    }
  }
}

export function isAuthError(error: unknown): error is AuthError {
  return error instanceof AuthError;
}
