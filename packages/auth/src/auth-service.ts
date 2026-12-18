import { encodeBase64Url, encodeHex, randomBytes, utf8Encoder } from "./encoding.js";
import { AuthError } from "./errors.js";
import { parsePasswordHash, verifyPassword } from "./password.js";
import type {
  AuthSession,
  LoginLimitState,
  LoginLimitStore,
  LoginResult,
  SessionStore,
} from "./types.js";

export const SESSION_COOKIE_NAME = "__Host-ai_os_session" as const;

export const DEFAULT_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const DEFAULT_LOGIN_MAX_FAILURES = 5;
export const DEFAULT_LOGIN_WINDOW_SECONDS = 15 * 60;
export const DEFAULT_LOGIN_LOCK_SECONDS = 15 * 60;

export interface AuthServiceOptions {
  /** Encoded PBKDF2 hash from Workers Secret `WORKBENCH_PASSWORD_HASH`. */
  readonly passwordHash?: string;
  readonly sessionStore: SessionStore;
  readonly loginLimitStore: LoginLimitStore;
  readonly sessionTtlSeconds?: number;
  readonly loginMaxFailures?: number;
  readonly loginWindowSeconds?: number;
  readonly loginLockSeconds?: number;
  /** Injectable clock for tests; epoch milliseconds. */
  readonly now?: () => number;
}

export interface LoginInput {
  readonly password: string;
  /** Raw client identifier (for example CF-Connecting-IP); hashed before storage. */
  readonly clientKey: string;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", utf8Encoder.encode(value));
  return encodeHex(new Uint8Array(digest));
}

function positiveNumber(value: number | undefined, fallback: number): number {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error("Auth duration and limit options must be positive numbers");
  }
  return value;
}

function generateToken(): string {
  return encodeBase64Url(randomBytes(32));
}

export class AuthService {
  private readonly passwordHash: string | undefined;
  private readonly sessionStore: SessionStore;
  private readonly loginLimitStore: LoginLimitStore;
  private readonly sessionTtlSeconds: number;
  private readonly loginMaxFailures: number;
  private readonly loginWindowSeconds: number;
  private readonly loginLockSeconds: number;
  private readonly now: () => number;

  constructor(options: AuthServiceOptions) {
    this.passwordHash = options.passwordHash;
    this.sessionStore = options.sessionStore;
    this.loginLimitStore = options.loginLimitStore;
    this.sessionTtlSeconds = Math.floor(
      positiveNumber(options.sessionTtlSeconds, DEFAULT_SESSION_TTL_SECONDS),
    );
    this.loginMaxFailures = Math.floor(
      positiveNumber(options.loginMaxFailures, DEFAULT_LOGIN_MAX_FAILURES),
    );
    this.loginWindowSeconds = positiveNumber(
      options.loginWindowSeconds,
      DEFAULT_LOGIN_WINDOW_SECONDS,
    );
    this.loginLockSeconds = positiveNumber(options.loginLockSeconds, DEFAULT_LOGIN_LOCK_SECONDS);
    this.now = options.now ?? Date.now;
    if (this.sessionTtlSeconds < 1 || this.loginMaxFailures < 1) {
      throw new Error("Auth duration and limit options must be at least 1");
    }
  }

  async login(input: LoginInput): Promise<LoginResult> {
    const { hash, credentialVersion } = await this.requirePasswordConfig();
    const now = this.now();
    const clientKeyHash = await sha256Hex(`login-client:v1:${input.clientKey}`);
    const currentLimit = await this.checkRateLimit(clientKeyHash, now);

    const passwordValid = await verifyPassword(input.password, hash);
    if (!passwordValid) {
      await this.recordFailedLogin(clientKeyHash, currentLimit, now);
    }

    if (currentLimit !== null) {
      await this.loginLimitStore.reset(clientKeyHash);
    }

    const token = generateToken();
    const tokenHash = await sha256Hex(token);
    const expiresAt = now + this.sessionTtlSeconds * 1000;
    await this.sessionStore.create({
      id: encodeHex(randomBytes(16)),
      tokenHash,
      createdAt: now,
      expiresAt,
      credentialVersion,
      revokedAt: null,
    });

    return {
      token,
      expiresAt,
      maxAgeSeconds: this.sessionTtlSeconds,
    };
  }

  async verifySession(token: string | undefined): Promise<AuthSession | null> {
    if (token === undefined || token.length === 0) {
      return null;
    }
    const { credentialVersion } = await this.requirePasswordConfig();
    const tokenHash = await sha256Hex(token);
    const record = await this.sessionStore.findByTokenHash(tokenHash);
    if (record === null) {
      return null;
    }
    const now = this.now();
    if (
      record.revokedAt !== null ||
      record.expiresAt <= now ||
      record.credentialVersion !== credentialVersion
    ) {
      return null;
    }
    return { createdAt: record.createdAt, expiresAt: record.expiresAt };
  }

  async logout(token: string | undefined): Promise<void> {
    if (token === undefined || token.length === 0) {
      return;
    }
    const tokenHash = await sha256Hex(token);
    await this.sessionStore.revokeByTokenHash(tokenHash, this.now());
  }

  private async requirePasswordConfig(): Promise<{
    readonly hash: string;
    readonly credentialVersion: string;
  }> {
    const hash = this.passwordHash?.trim();
    if (hash === undefined || hash.length === 0) {
      throw new AuthError("AUTH_UNAVAILABLE");
    }
    parsePasswordHash(hash);
    return {
      hash,
      credentialVersion: await sha256Hex(`ai-os:credential-version:v1:${hash}`),
    };
  }

  private async checkRateLimit(
    clientKeyHash: string,
    now: number,
  ): Promise<LoginLimitState | null> {
    const state = await this.loginLimitStore.get(clientKeyHash);
    if (state === null) {
      return null;
    }
    if (state.lockedUntil !== null && state.lockedUntil > now) {
      throw new AuthError("TOO_MANY_ATTEMPTS", {
        retryAfterSeconds: (state.lockedUntil - now) / 1000,
      });
    }
    const lockExpired = state.lockedUntil !== null && state.lockedUntil <= now;
    const windowExpired = now - state.windowStartedAt >= this.loginWindowSeconds * 1000;
    if (lockExpired || windowExpired) {
      await this.loginLimitStore.reset(clientKeyHash);
      return null;
    }
    return state;
  }

  private async recordFailedLogin(
    clientKeyHash: string,
    current: LoginLimitState | null,
    now: number,
  ): Promise<never> {
    const failedAttempts = (current?.failedAttempts ?? 0) + 1;
    const lockedUntil =
      failedAttempts >= this.loginMaxFailures ? now + this.loginLockSeconds * 1000 : null;
    const nextState: LoginLimitState = {
      failedAttempts,
      windowStartedAt: current?.windowStartedAt ?? now,
      lockedUntil,
      updatedAt: now,
    };
    await this.loginLimitStore.save(clientKeyHash, nextState);
    if (lockedUntil !== null) {
      throw new AuthError("TOO_MANY_ATTEMPTS", {
        retryAfterSeconds: (lockedUntil - now) / 1000,
      });
    }
    throw new AuthError("INVALID_CREDENTIALS");
  }
}

export function createAuthService(options: AuthServiceOptions): AuthService {
  return new AuthService(options);
}
