export interface SessionRecord {
  readonly id: string;
  readonly tokenHash: string;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly credentialVersion: string;
  readonly revokedAt: number | null;
}

export interface SessionStore {
  create(record: SessionRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<SessionRecord | null>;
  revokeByTokenHash(tokenHash: string, revokedAt: number): Promise<void>;
}

export interface LoginLimitState {
  readonly failedAttempts: number;
  readonly windowStartedAt: number;
  readonly lockedUntil: number | null;
  readonly updatedAt: number;
}

export interface LoginLimitStore {
  get(clientKey: string): Promise<LoginLimitState | null>;
  save(clientKey: string, state: LoginLimitState): Promise<void>;
  reset(clientKey: string): Promise<void>;
}

export interface AuthSession {
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface LoginResult {
  /** Opaque session token; only sent to the client in the HttpOnly cookie. */
  readonly token: string;
  readonly expiresAt: number;
  readonly maxAgeSeconds: number;
}
