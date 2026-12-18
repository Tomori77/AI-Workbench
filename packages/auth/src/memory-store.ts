import type { LoginLimitState, LoginLimitStore, SessionRecord, SessionStore } from "./types.js";

export function createMemorySessionStore(): SessionStore {
  const sessions = new Map<string, SessionRecord>();

  return {
    async create(record: SessionRecord): Promise<void> {
      sessions.set(record.tokenHash, { ...record });
    },
    async findByTokenHash(tokenHash: string): Promise<SessionRecord | null> {
      const record = sessions.get(tokenHash);
      return record === undefined ? null : { ...record };
    },
    async revokeByTokenHash(tokenHash: string, revokedAt: number): Promise<void> {
      const record = sessions.get(tokenHash);
      if (record !== undefined && record.revokedAt === null) {
        sessions.set(tokenHash, { ...record, revokedAt });
      }
    },
  };
}

export function createMemoryLoginLimitStore(): LoginLimitStore {
  const limits = new Map<string, LoginLimitState>();

  return {
    async get(clientKey: string): Promise<LoginLimitState | null> {
      const state = limits.get(clientKey);
      return state === undefined ? null : { ...state };
    },
    async save(clientKey: string, state: LoginLimitState): Promise<void> {
      limits.set(clientKey, { ...state });
    },
    async reset(clientKey: string): Promise<void> {
      limits.delete(clientKey);
    },
  };
}
