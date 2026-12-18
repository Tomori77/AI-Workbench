export { AuthError, isAuthError, type AuthErrorCode, type AuthErrorOptions } from "./errors.js";
export {
  DEFAULT_PBKDF2_ITERATIONS,
  PASSWORD_HASH_ALGORITHM,
  PASSWORD_HASH_BYTES,
  PASSWORD_HASH_VERSION,
  PASSWORD_SALT_BYTES,
  hashPassword,
  parsePasswordHash,
  verifyPassword,
  type PasswordHashOptions,
  type ParsedPasswordHash,
} from "./password.js";
export {
  AuthService,
  DEFAULT_LOGIN_LOCK_SECONDS,
  DEFAULT_LOGIN_MAX_FAILURES,
  DEFAULT_LOGIN_WINDOW_SECONDS,
  DEFAULT_SESSION_TTL_SECONDS,
  SESSION_COOKIE_NAME,
  createAuthService,
  type AuthServiceOptions,
  type LoginInput,
} from "./auth-service.js";
export type {
  AuthSession,
  LoginLimitState,
  LoginLimitStore,
  LoginResult,
  SessionRecord,
  SessionStore,
} from "./types.js";
export { createMemoryLoginLimitStore, createMemorySessionStore } from "./memory-store.js";
export { createD1LoginLimitStore, createD1SessionStore } from "./d1-store.js";
