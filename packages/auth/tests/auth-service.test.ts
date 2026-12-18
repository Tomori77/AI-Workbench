import { describe, expect, it } from "vitest";
import {
  AuthError,
  createAuthService,
  createMemoryLoginLimitStore,
  createMemorySessionStore,
  hashPassword,
  type AuthServiceOptions,
  type LoginLimitStore,
  type SessionRecord,
  type SessionStore,
} from "../src/index.js";

const PASSWORD = "correct-password";
const passwordHash = await hashPassword(PASSWORD, { iterations: 1000 });
const rotatedPasswordHash = await hashPassword("new-password", { iterations: 1000 });

function createRecordingSessionStore(): {
  readonly store: SessionStore;
  readonly created: SessionRecord[];
} {
  const inner = createMemorySessionStore();
  const created: SessionRecord[] = [];
  return {
    created,
    store: {
      async create(record) {
        created.push(record);
        await inner.create(record);
      },
      async findByTokenHash(tokenHash) {
        return await inner.findByTokenHash(tokenHash);
      },
      async revokeByTokenHash(tokenHash, revokedAt) {
        await inner.revokeByTokenHash(tokenHash, revokedAt);
      },
    },
  };
}

function createTestService(
  overrides: Partial<AuthServiceOptions> & {
    sessionStore?: SessionStore;
    loginLimitStore?: LoginLimitStore;
  } = {},
) {
  let now = 1_700_000_000_000;
  const service = createAuthService({
    passwordHash,
    sessionStore: overrides.sessionStore ?? createMemorySessionStore(),
    loginLimitStore: overrides.loginLimitStore ?? createMemoryLoginLimitStore(),
    sessionTtlSeconds: 60,
    loginMaxFailures: 3,
    loginWindowSeconds: 60,
    loginLockSeconds: 120,
    now: () => now,
    ...overrides,
  });
  return {
    service,
    advance(ms: number) {
      now += ms;
    },
    setNow(value: number) {
      now = value;
    },
  };
}

describe("AuthService", () => {
  it("logs in with the correct password and stores only a token hash", async () => {
    const recording = createRecordingSessionStore();
    const { service } = createTestService({ sessionStore: recording.store });

    const result = await service.login({ password: PASSWORD, clientKey: "127.0.0.1" });

    expect(result.token.length).toBeGreaterThanOrEqual(32);
    expect(result.maxAgeSeconds).toBe(60);
    expect(result.expiresAt).toBe(1_700_000_060_000);
    expect(recording.created).toHaveLength(1);
    const record = recording.created[0];
    expect(record).toBeDefined();
    expect(record?.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(record?.tokenHash).not.toBe(result.token);
    expect(record?.tokenHash).not.toContain(result.token);
    expect(record?.revokedAt).toBeNull();
    expect(record?.credentialVersion).toMatch(/^[0-9a-f]{64}$/);

    await expect(service.verifySession(result.token)).resolves.toEqual({
      createdAt: 1_700_000_000_000,
      expiresAt: 1_700_000_060_000,
    });
  });

  it("rejects an incorrect password with a uniform error and creates no session", async () => {
    const recording = createRecordingSessionStore();
    const { service } = createTestService({ sessionStore: recording.store });

    const first = await service
      .login({ password: "wrong", clientKey: "127.0.0.1" })
      .catch((error: unknown) => error);
    const second = await service
      .login({ password: "another-wrong", clientKey: "127.0.0.1" })
      .catch((error: unknown) => error);

    expect(first).toBeInstanceOf(AuthError);
    expect(second).toBeInstanceOf(AuthError);
    expect((first as AuthError).code).toBe("INVALID_CREDENTIALS");
    expect((first as AuthError).status).toBe(401);
    expect((first as AuthError).message).toBe("Invalid credentials");
    expect((second as AuthError).message).toBe("Invalid credentials");
    expect(recording.created).toHaveLength(0);
  });

  it("locks a client after repeated failures and allows retry after lock expiry", async () => {
    const loginLimitStore = createMemoryLoginLimitStore();
    const { service, advance } = createTestService({ loginLimitStore });

    await expect(
      service.login({ password: "wrong-1", clientKey: "1.2.3.4" }),
    ).rejects.toMatchObject({
      code: "INVALID_CREDENTIALS",
      status: 401,
    });
    await expect(
      service.login({ password: "wrong-2", clientKey: "1.2.3.4" }),
    ).rejects.toMatchObject({
      code: "INVALID_CREDENTIALS",
      status: 401,
    });
    await expect(
      service.login({ password: "wrong-3", clientKey: "1.2.3.4" }),
    ).rejects.toMatchObject({
      code: "TOO_MANY_ATTEMPTS",
      status: 429,
      retryAfterSeconds: 120,
    });

    // Even the correct password is rejected while locked.
    await expect(service.login({ password: PASSWORD, clientKey: "1.2.3.4" })).rejects.toMatchObject(
      {
        code: "TOO_MANY_ATTEMPTS",
        status: 429,
      },
    );

    // Another client is not affected by this lock.
    await expect(
      service.login({ password: PASSWORD, clientKey: "5.6.7.8" }),
    ).resolves.toMatchObject({
      maxAgeSeconds: 60,
    });

    advance(119_000);
    await expect(service.login({ password: PASSWORD, clientKey: "1.2.3.4" })).rejects.toMatchObject(
      {
        code: "TOO_MANY_ATTEMPTS",
      },
    );

    advance(2_000);
    await expect(
      service.login({ password: PASSWORD, clientKey: "1.2.3.4" }),
    ).resolves.toMatchObject({
      maxAgeSeconds: 60,
    });
  });

  it("resets the failure window after it expires and on successful login", async () => {
    const { service, advance } = createTestService();

    await expect(service.login({ password: "wrong", clientKey: "local" })).rejects.toMatchObject({
      code: "INVALID_CREDENTIALS",
    });
    await expect(service.login({ password: "wrong", clientKey: "local" })).rejects.toMatchObject({
      code: "INVALID_CREDENTIALS",
    });
    advance(61_000);
    await expect(service.login({ password: "wrong", clientKey: "local" })).rejects.toMatchObject({
      code: "INVALID_CREDENTIALS",
    });
    await expect(service.login({ password: PASSWORD, clientKey: "local" })).resolves.toMatchObject({
      maxAgeSeconds: 60,
    });
    await expect(service.login({ password: "wrong", clientKey: "local" })).rejects.toMatchObject({
      code: "INVALID_CREDENTIALS",
    });
  });

  it("verifies sessions from the shared store across service instances", async () => {
    const sessionStore = createMemorySessionStore();
    const loginLimitStore = createMemoryLoginLimitStore();
    const first = createTestService({ sessionStore, loginLimitStore }).service;
    const second = createTestService({ sessionStore, loginLimitStore }).service;

    const login = await first.login({ password: PASSWORD, clientKey: "local" });

    await expect(second.verifySession(login.token)).resolves.toMatchObject({
      expiresAt: login.expiresAt,
    });
  });

  it("revokes sessions on logout", async () => {
    const { service } = createTestService();
    const login = await service.login({ password: PASSWORD, clientKey: "local" });

    await service.logout(login.token);
    await expect(service.verifySession(login.token)).resolves.toBeNull();
    await expect(service.logout(login.token)).resolves.toBeUndefined();
    await expect(service.logout(undefined)).resolves.toBeUndefined();
  });

  it("rejects expired sessions", async () => {
    const { service, advance } = createTestService();
    const login = await service.login({ password: PASSWORD, clientKey: "local" });

    advance(59_999);
    await expect(service.verifySession(login.token)).resolves.not.toBeNull();

    advance(1);
    await expect(service.verifySession(login.token)).resolves.toBeNull();
  });

  it("invalidates old sessions when the password hash changes", async () => {
    const sessionStore = createMemorySessionStore();
    const loginLimitStore = createMemoryLoginLimitStore();
    const oldService = createTestService({ sessionStore, loginLimitStore }).service;
    const login = await oldService.login({ password: PASSWORD, clientKey: "local" });

    const rotatedService = createTestService({
      sessionStore,
      loginLimitStore,
      passwordHash: rotatedPasswordHash,
    }).service;

    await expect(rotatedService.verifySession(login.token)).resolves.toBeNull();
    await expect(
      rotatedService.login({ password: PASSWORD, clientKey: "local" }),
    ).rejects.toMatchObject({ code: "INVALID_CREDENTIALS" });
    const newLogin = await rotatedService.login({
      password: "new-password",
      clientKey: "local",
    });
    await expect(rotatedService.verifySession(newLogin.token)).resolves.not.toBeNull();
  });

  it("fails closed when the password hash is missing or malformed", async () => {
    const missing = createTestService({ passwordHash: undefined }).service;
    await expect(missing.login({ password: PASSWORD, clientKey: "local" })).rejects.toMatchObject({
      code: "AUTH_UNAVAILABLE",
      status: 503,
    });
    await expect(missing.verifySession("token")).rejects.toMatchObject({
      code: "AUTH_UNAVAILABLE",
      status: 503,
    });

    const malformed = createTestService({ passwordHash: "not-a-valid-hash" }).service;
    await expect(malformed.login({ password: PASSWORD, clientKey: "local" })).rejects.toMatchObject(
      {
        code: "AUTH_UNAVAILABLE",
        status: 503,
      },
    );
  });
});
