import { describe, expect, it } from "vitest";
import { createD1LoginLimitStore, createD1SessionStore } from "../src/index.js";
import type { D1DatabaseLike } from "@ai-os/database/d1";

describe("D1 auth stores", () => {
  it("fails with AUTH_UNAVAILABLE when the D1 binding is missing", async () => {
    const sessions = createD1SessionStore(undefined);
    const limits = createD1LoginLimitStore(undefined);

    await expect(
      sessions.create({
        id: "session-1",
        tokenHash: "hash",
        createdAt: 1,
        expiresAt: 2,
        credentialVersion: "v1",
        revokedAt: null,
      }),
    ).rejects.toMatchObject({ code: "AUTH_UNAVAILABLE", status: 503 });
    await expect(sessions.findByTokenHash("hash")).rejects.toMatchObject({
      code: "AUTH_UNAVAILABLE",
    });
    await expect(limits.get("client")).rejects.toMatchObject({ code: "AUTH_UNAVAILABLE" });
  });

  it("maps D1 snake_case rows and binds session queries", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const database: D1DatabaseLike = {
      prepare(sql) {
        let values: unknown[] = [];
        const statement = {
          bind(...nextValues: unknown[]) {
            values = nextValues;
            return statement;
          },
          async first() {
            calls.push({ sql, values });
            if (sql.startsWith("SELECT") && sql.includes("FROM auth_sessions")) {
              return {
                id: "session-1",
                token_hash: "token-hash",
                created_at: 100,
                expires_at: 200,
                credential_version: "version-1",
                revoked_at: null,
              };
            }
            return null;
          },
          async run() {
            calls.push({ sql, values });
            return {};
          },
          async all() {
            return { results: [] };
          },
        };
        return statement;
      },
    };

    const sessions = createD1SessionStore(database);
    const record = await sessions.findByTokenHash("token-hash");
    expect(record).toEqual({
      id: "session-1",
      tokenHash: "token-hash",
      createdAt: 100,
      expiresAt: 200,
      credentialVersion: "version-1",
      revokedAt: null,
    });
    expect(calls[0]).toMatchObject({ values: ["token-hash"] });

    await sessions.revokeByTokenHash("token-hash", 150);
    expect(calls[1]?.sql).toContain("UPDATE auth_sessions SET revoked_at = ?");
    expect(calls[1]?.values).toEqual([150, "token-hash"]);
  });

  it("saves and deletes login limit rows", async () => {
    const calls: Array<{ sql: string; values: unknown[] }> = [];
    const database: D1DatabaseLike = {
      prepare(sql) {
        let values: unknown[] = [];
        const statement = {
          bind(...nextValues: unknown[]) {
            values = nextValues;
            return statement;
          },
          async first() {
            calls.push({ sql, values });
            return null;
          },
          async run() {
            calls.push({ sql, values });
            return {};
          },
          async all() {
            return { results: [] };
          },
        };
        return statement;
      },
    };

    const limits = createD1LoginLimitStore(database);
    await expect(limits.get("client-hash")).resolves.toBeNull();
    await limits.save("client-hash", {
      failedAttempts: 2,
      windowStartedAt: 100,
      lockedUntil: null,
      updatedAt: 120,
    });
    await limits.reset("client-hash");

    expect(calls[1]?.sql).toContain("INSERT INTO auth_login_limits");
    expect(calls[1]?.values).toEqual(["client-hash", 2, 100, null, 120]);
    expect(calls[2]?.sql).toContain("DELETE FROM auth_login_limits");
    expect(calls[2]?.values).toEqual(["client-hash"]);
  });
});
