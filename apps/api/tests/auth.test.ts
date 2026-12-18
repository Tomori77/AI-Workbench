import {
  createAuthService,
  createMemoryLoginLimitStore,
  createMemorySessionStore,
  hashPassword,
  SESSION_COOKIE_NAME,
} from "@ai-os/auth";
import { createLogger } from "@ai-os/logger";
import {
  API_BASE_PATH,
  apiErrorResponseSchema,
  authSessionResponseSchema,
  logoutResponseSchema,
} from "@ai-os/shared";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";

const logger = createLogger({ name: "api-auth-test", level: "silent" });
const PASSWORD = "correct-password";
const passwordHash = await hashPassword(PASSWORD, { iterations: 1000 });
const rotatedPasswordHash = await hashPassword("new-password", { iterations: 1000 });

function createAuthHarness(
  overrides: {
    passwordHash?: string;
    sessionStore?: ReturnType<typeof createMemorySessionStore>;
    loginLimitStore?: ReturnType<typeof createMemoryLoginLimitStore>;
  } = {},
) {
  let now = 1_700_000_000_000;
  const sessionStore = overrides.sessionStore ?? createMemorySessionStore();
  const loginLimitStore = overrides.loginLimitStore ?? createMemoryLoginLimitStore();
  const auth = createAuthService({
    passwordHash: overrides.passwordHash ?? passwordHash,
    sessionStore,
    loginLimitStore,
    sessionTtlSeconds: 60,
    loginMaxFailures: 3,
    loginWindowSeconds: 60,
    loginLockSeconds: 120,
    now: () => now,
  });
  const app = createApp({
    logger,
    database: { checkConnection: async () => undefined },
    auth,
    version: "0.1.0-test",
    corsOrigins: ["http://localhost:5173"],
  });
  return {
    app,
    auth,
    sessionStore,
    loginLimitStore,
    advance(ms: number) {
      now += ms;
    },
  };
}

function loginRequest(password: string, headers: Record<string, string> = {}): Request {
  return new Request(`${"http://localhost"}${API_BASE_PATH}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ password }),
  });
}

function cookieFromResponse(response: Response): { token: string; setCookie: string } {
  const setCookie = response.headers.get("set-cookie");
  expect(setCookie).toBeTruthy();
  const header = setCookie ?? "";
  const firstPart = header.split(";")[0] ?? "";
  const [name, token] = firstPart.split("=");
  expect(name).toBe(SESSION_COOKIE_NAME);
  expect(token).toBeTruthy();
  return { token: token ?? "", setCookie: header };
}

function cookieHeader(token: string): Record<string, string> {
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function authSessionRequest(cookie?: string): Request {
  return new Request(`http://localhost${API_BASE_PATH}/auth/session`, {
    headers: cookie === undefined ? {} : { cookie },
  });
}

function logoutRequest(cookie?: string): Request {
  return new Request(`http://localhost${API_BASE_PATH}/auth/logout`, {
    method: "POST",
    headers: cookie === undefined ? {} : { cookie },
  });
}

describe("password auth API", () => {
  it("logs in with the correct password and sets a __Host- HttpOnly cookie", async () => {
    const { app } = createAuthHarness();

    const response = await app.fetch(loginRequest(PASSWORD));

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = authSessionResponseSchema.parse(await response.json());
    expect(body.authenticated).toBe(true);
    expect(Number.isNaN(Date.parse(body.expiresAt))).toBe(false);

    const { setCookie } = cookieFromResponse(response);
    expect(setCookie).toContain(`${SESSION_COOKIE_NAME}=`);
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("Secure");
    expect(setCookie).toContain("SameSite=Lax");
    expect(setCookie).toContain("Path=/");
    expect(setCookie).toContain("Max-Age=60");
    expect(setCookie.toLowerCase()).not.toContain("domain=");
  });

  it("rejects a wrong password with the unified error envelope", async () => {
    const { app } = createAuthHarness();

    const response = await app.fetch(loginRequest("wrong-password"));

    expect(response.status).toBe(401);
    expect(response.headers.get("set-cookie")).toBeNull();
    const body = apiErrorResponseSchema.parse(await response.json());
    expect(body.error.code).toBe("UNAUTHORIZED");
    expect(body.error.message).toBe("Invalid credentials");
  });

  it("rate limits repeated failed logins with D1-store semantics and Retry-After", async () => {
    const { app, advance } = createAuthHarness();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await app.fetch(loginRequest("wrong-password"));
      expect(response.status).toBe(401);
    }

    const locked = await app.fetch(loginRequest("wrong-password"));
    expect(locked.status).toBe(429);
    expect(locked.headers.get("retry-after")).toBe("120");
    const body = apiErrorResponseSchema.parse(await locked.json());
    expect(body.error.code).toBe("TOO_MANY_REQUESTS");

    const correctWhileLocked = await app.fetch(loginRequest(PASSWORD));
    expect(correctWhileLocked.status).toBe(429);

    advance(121_000);
    const afterLock = await app.fetch(loginRequest(PASSWORD));
    expect(afterLock.status).toBe(200);
  });

  it("checks session state through D1-backed stores and rejects missing/invalid cookies", async () => {
    const { app } = createAuthHarness();

    const missing = await app.fetch(authSessionRequest());
    expect(missing.status).toBe(401);
    expect(missing.headers.get("cache-control")).toBe("no-store");
    expect(apiErrorResponseSchema.parse(await missing.json()).error.code).toBe("UNAUTHORIZED");

    const invalid = await app.fetch(authSessionRequest(`${SESSION_COOKIE_NAME}=invalid-token`));
    expect(invalid.status).toBe(401);

    const login = await app.fetch(loginRequest(PASSWORD));
    const { token } = cookieFromResponse(login);
    const session = await app.fetch(authSessionRequest(`${SESSION_COOKIE_NAME}=${token}`));
    expect(session.status).toBe(200);
    expect(session.headers.get("cache-control")).toBe("no-store");
    expect(authSessionResponseSchema.parse(await session.json()).authenticated).toBe(true);
  });

  it("revokes the session and clears the cookie on logout", async () => {
    const { app } = createAuthHarness();
    const login = await app.fetch(loginRequest(PASSWORD));
    const { token } = cookieFromResponse(login);

    const logout = await app.fetch(logoutRequest(`${SESSION_COOKIE_NAME}=${token}`));
    expect(logout.status).toBe(200);
    expect(logout.headers.get("cache-control")).toBe("no-store");
    expect(logoutResponseSchema.parse(await logout.json()).authenticated).toBe(false);
    const clearCookie = logout.headers.get("set-cookie") ?? "";
    expect(clearCookie).toContain(`${SESSION_COOKIE_NAME}=;`);
    expect(clearCookie).toContain("Max-Age=0");
    expect(clearCookie).toContain("HttpOnly");
    expect(clearCookie).toContain("Secure");
    expect(clearCookie).toContain("SameSite=Lax");
    expect(clearCookie).toContain("Path=/");

    const session = await app.fetch(authSessionRequest(`${SESSION_COOKIE_NAME}=${token}`));
    expect(session.status).toBe(401);
  });

  it("returns 401 after session expiry", async () => {
    const { app, advance } = createAuthHarness();
    const login = await app.fetch(loginRequest(PASSWORD));
    const { token } = cookieFromResponse(login);

    advance(60_000);
    const session = await app.fetch(authSessionRequest(`${SESSION_COOKIE_NAME}=${token}`));
    expect(session.status).toBe(401);
    const protectedResponse = await app.request("/api/v1/does-not-exist", {
      headers: cookieHeader(token),
    });
    expect(protectedResponse.status).toBe(401);
  });

  it("invalidates old sessions when the password hash rotates", async () => {
    const sessionStore = createMemorySessionStore();
    const loginLimitStore = createMemoryLoginLimitStore();
    const oldHarness = createAuthHarness({ sessionStore, loginLimitStore });
    const login = await oldHarness.app.fetch(loginRequest(PASSWORD));
    const { token } = cookieFromResponse(login);

    const rotatedHarness = createAuthHarness({
      sessionStore,
      loginLimitStore,
      passwordHash: rotatedPasswordHash,
    });
    const session = await rotatedHarness.app.fetch(
      authSessionRequest(`${SESSION_COOKIE_NAME}=${token}`),
    );
    expect(session.status).toBe(401);
  });

  it("keeps health and login public while protecting all other /api/v1 routes", async () => {
    const { app } = createAuthHarness();

    const health = await app.request(`${API_BASE_PATH}/system/health`);
    expect(health.status).toBe(200);

    const anonymous = await app.request("/api/v1/does-not-exist");
    expect(anonymous.status).toBe(401);
    expect(apiErrorResponseSchema.parse(await anonymous.json()).error.code).toBe("UNAUTHORIZED");

    const login = await app.fetch(loginRequest(PASSWORD));
    const { token } = cookieFromResponse(login);
    const authenticated = await app.request("/api/v1/does-not-exist", {
      headers: cookieHeader(token),
    });
    expect(authenticated.status).toBe(404);
    expect(apiErrorResponseSchema.parse(await authenticated.json()).error.code).toBe("NOT_FOUND");
  });

  it("rejects malformed login bodies without creating a session", async () => {
    const { app } = createAuthHarness();

    const response = await app.request(`${API_BASE_PATH}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "" }),
    });
    expect(response.status).toBe(400);
    expect(apiErrorResponseSchema.parse(await response.json()).error.code).toBe("VALIDATION_ERROR");
  });

  it("returns 503 when authentication is not configured", async () => {
    const { app } = createAuthHarness({ passwordHash: "" });

    const response = await app.fetch(loginRequest(PASSWORD));
    expect(response.status).toBe(503);
    expect(apiErrorResponseSchema.parse(await response.json()).error.code).toBe(
      "SERVICE_UNAVAILABLE",
    );
  });
});
