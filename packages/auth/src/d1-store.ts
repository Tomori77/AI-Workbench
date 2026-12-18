import type { D1DatabaseLike } from "@ai-os/database/d1";
import { AuthError } from "./errors.js";
import type { LoginLimitState, LoginLimitStore, SessionRecord, SessionStore } from "./types.js";

interface SessionRow {
  readonly id: string;
  readonly token_hash: string;
  readonly created_at: number;
  readonly expires_at: number;
  readonly credential_version: string;
  readonly revoked_at: number | null;
}

interface LoginLimitRow {
  readonly failed_attempts: number;
  readonly window_started_at: number;
  readonly locked_until: number | null;
  readonly updated_at: number;
}

function requireDatabase(database: D1DatabaseLike | undefined): D1DatabaseLike {
  if (database === undefined) {
    throw new AuthError("AUTH_UNAVAILABLE");
  }
  return database;
}

function wrapStoreError(error: unknown): never {
  if (error instanceof AuthError) {
    throw error;
  }
  throw new AuthError("AUTH_UNAVAILABLE", { cause: error });
}

export function createD1SessionStore(database: D1DatabaseLike | undefined): SessionStore {
  return {
    async create(record: SessionRecord): Promise<void> {
      try {
        await requireDatabase(database)
          .prepare(
            "INSERT INTO auth_sessions (id, token_hash, created_at, expires_at, credential_version, revoked_at) VALUES (?, ?, ?, ?, ?, ?)",
          )
          .bind(
            record.id,
            record.tokenHash,
            record.createdAt,
            record.expiresAt,
            record.credentialVersion,
            record.revokedAt,
          )
          .run();
      } catch (error) {
        wrapStoreError(error);
      }
    },

    async findByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
      try {
        const row = await requireDatabase(database)
          .prepare(
            "SELECT id, token_hash, created_at, expires_at, credential_version, revoked_at FROM auth_sessions WHERE token_hash = ?",
          )
          .bind(tokenHash)
          .first();
        if (row === null || row === undefined) {
          return null;
        }
        const session = row as SessionRow;
        return {
          id: session.id,
          tokenHash: session.token_hash,
          createdAt: session.created_at,
          expiresAt: session.expires_at,
          credentialVersion: session.credential_version,
          revokedAt: session.revoked_at,
        };
      } catch (error) {
        wrapStoreError(error);
      }
    },

    async revokeByTokenHash(tokenHash: string, revokedAt: number): Promise<void> {
      try {
        await requireDatabase(database)
          .prepare(
            "UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL",
          )
          .bind(revokedAt, tokenHash)
          .run();
      } catch (error) {
        wrapStoreError(error);
      }
    },
  };
}

export function createD1LoginLimitStore(database: D1DatabaseLike | undefined): LoginLimitStore {
  return {
    async get(clientKey: string): Promise<LoginLimitState | null> {
      try {
        const row = await requireDatabase(database)
          .prepare(
            "SELECT failed_attempts, window_started_at, locked_until, updated_at FROM auth_login_limits WHERE client_key = ?",
          )
          .bind(clientKey)
          .first();
        if (row === null || row === undefined) {
          return null;
        }
        const limit = row as LoginLimitRow;
        return {
          failedAttempts: limit.failed_attempts,
          windowStartedAt: limit.window_started_at,
          lockedUntil: limit.locked_until,
          updatedAt: limit.updated_at,
        };
      } catch (error) {
        wrapStoreError(error);
      }
    },

    async save(clientKey: string, state: LoginLimitState): Promise<void> {
      try {
        await requireDatabase(database)
          .prepare(
            "INSERT INTO auth_login_limits (client_key, failed_attempts, window_started_at, locked_until, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(client_key) DO UPDATE SET failed_attempts = excluded.failed_attempts, window_started_at = excluded.window_started_at, locked_until = excluded.locked_until, updated_at = excluded.updated_at",
          )
          .bind(
            clientKey,
            state.failedAttempts,
            state.windowStartedAt,
            state.lockedUntil,
            state.updatedAt,
          )
          .run();
      } catch (error) {
        wrapStoreError(error);
      }
    },

    async reset(clientKey: string): Promise<void> {
      try {
        await requireDatabase(database)
          .prepare("DELETE FROM auth_login_limits WHERE client_key = ?")
          .bind(clientKey)
          .run();
      } catch (error) {
        wrapStoreError(error);
      }
    },
  };
}
