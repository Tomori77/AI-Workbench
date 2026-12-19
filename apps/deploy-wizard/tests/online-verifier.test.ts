import { describe, expect, it } from "vitest";

import { OnlineVerifierAdapter } from "../src/adapters/online-verifier.js";
import { TEST_ORIGIN, TEST_WORKBENCH_PASSWORD, expectSafeDeploymentError } from "./fakes.js";

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly cookie: string | null;
  readonly body: string | undefined;
  readonly redirect: RequestInit["redirect"];
  readonly credentials: RequestInit["credentials"];
}

const SESSION_COOKIE_VALUE = "7f3c-session-token-value-should-never-leak";
const SESSION_COOKIE = `__Host-ai_os_session=${SESSION_COOKIE_VALUE}`;
const LOGIN_SET_COOKIE = `${SESSION_COOKIE}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`;

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

interface VerifierFetchOptions {
  readonly setCookieHeader?: string;
  readonly setCookieHeaders?: readonly string[];
  readonly sessionAfterLogoutStatus?: number;
  readonly loginStatus?: number;
  readonly frontendFailuresBeforeSuccess?: number;
  readonly loginFailuresBeforeSuccess?: number;
  readonly networkFailure?: boolean;
}

function createVerifierFetch(options: VerifierFetchOptions = {}): {
  readonly fetchImpl: typeof fetch;
  readonly requests: CapturedRequest[];
  readonly state: { loggedOut: boolean };
} {
  const requests: CapturedRequest[] = [];
  const state = { loggedOut: false };
  let frontendFailuresRemaining = options.frontendFailuresBeforeSuccess ?? 0;
  let loginFailuresRemaining = options.loginFailuresBeforeSuccess ?? 0;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const parsed = new URL(url);
    const headers = new Headers(init?.headers);
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? "GET",
      cookie: headers.get("cookie"),
      body: typeof init?.body === "string" ? init.body : undefined,
      redirect: init?.redirect,
      credentials: init?.credentials,
    };
    requests.push(captured);

    if (options.networkFailure === true) {
      throw new Error(`network failure ${TEST_WORKBENCH_PASSWORD}`);
    }

    if (captured.method === "GET" && parsed.pathname === "/") {
      if (frontendFailuresRemaining > 0) {
        frontendFailuresRemaining -= 1;
        return new Response("temporarily unavailable", {
          status: 503,
          headers: { "Content-Type": "text/plain" },
        });
      }
      return new Response("<!doctype html><html><body>workbench</body></html>", {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    }
    if (captured.method === "GET" && parsed.pathname === "/api/v1/system/health") {
      return jsonResponse({ status: "ok", checks: { database: "ok" } });
    }
    if (captured.method === "POST" && parsed.pathname === "/api/v1/auth/login") {
      if (loginFailuresRemaining > 0) {
        loginFailuresRemaining -= 1;
        return jsonResponse(
          { error: { code: "SERVICE_UNAVAILABLE", message: "Authentication unavailable" } },
          503,
        );
      }
      if (options.loginStatus !== undefined && options.loginStatus !== 200) {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Invalid credentials" } },
          options.loginStatus,
        );
      }
      const loginHeaders = new Headers({ "Content-Type": "application/json" });
      const setCookies = options.setCookieHeaders ?? [options.setCookieHeader ?? LOGIN_SET_COOKIE];
      for (const value of setCookies) {
        loginHeaders.append("Set-Cookie", value);
      }
      return new Response(
        JSON.stringify({
          authenticated: true,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
        }),
        { status: 200, headers: loginHeaders },
      );
    }
    if (captured.method === "GET" && parsed.pathname === "/api/v1/auth/session") {
      if (state.loggedOut || captured.cookie !== SESSION_COOKIE) {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
          state.loggedOut ? (options.sessionAfterLogoutStatus ?? 401) : 401,
        );
      }
      return jsonResponse({
        authenticated: true,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
    }
    if (captured.method === "POST" && parsed.pathname === "/api/v1/auth/logout") {
      state.loggedOut = true;
      return jsonResponse({ authenticated: false }, 200, {
        "Set-Cookie": "__Host-ai_os_session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0",
      });
    }
    if (captured.method === "GET" && parsed.pathname === "/api/v1/ai/providers") {
      if (captured.cookie !== SESSION_COOKIE || state.loggedOut) {
        return jsonResponse(
          { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
          401,
        );
      }
      return jsonResponse({ configured: false, providers: [] });
    }
    return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
  };

  return { fetchImpl, requests, state };
}

describe("OnlineVerifierAdapter", () => {
  it("verifies frontend, health, auth protection, login/session/logout without exposing secrets", async () => {
    const { fetchImpl, requests } = createVerifierFetch({ setCookieHeader: LOGIN_SET_COOKIE });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual([
      { id: "frontend", ok: true },
      { id: "health", ok: true },
      { id: "auth-protection", ok: true },
      { id: "login", ok: true },
      { id: "session", ok: true },
      { id: "logout", ok: true },
    ]);
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(TEST_WORKBENCH_PASSWORD);
    expect(serialized).not.toContain(SESSION_COOKIE_VALUE);
    expect(serialized).not.toContain(SESSION_COOKIE);

    expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual(
      [
        "GET /",
        "GET /api/v1/system/health",
        "GET /api/v1/ai/providers",
        "POST /api/v1/auth/login",
        "GET /api/v1/auth/session",
        "POST /api/v1/auth/logout",
        "GET /api/v1/auth/session",
      ],
    );
    for (const request of requests) {
      expect(request.url.startsWith(TEST_ORIGIN)).toBe(true);
      expect(request.redirect).toBe("error");
      expect(request.credentials).toBe("omit");
    }
    const loginRequest = requests[3];
    expect(loginRequest?.body).toBe(JSON.stringify({ password: TEST_WORKBENCH_PASSWORD }));
    expect(requests[4]?.cookie).toBe(SESSION_COOKIE);
    expect(requests[5]?.cookie).toBe(SESSION_COOKIE);
    expect(requests[6]?.cookie).toBe(SESSION_COOKIE);
  });

  it("reports failure for invalid login cookies with safe diagnostics", async () => {
    const { fetchImpl, requests } = createVerifierFetch({
      setCookieHeader: "__Host-ai_os_session=abc; HttpOnly; SameSite=Lax; Path=/",
    });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl, retryDelaysMs: [] });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.ok).toBe(false);
    expect(result.checks).toEqual([
      { id: "frontend", ok: true },
      { id: "health", ok: true },
      { id: "auth-protection", ok: true },
      {
        id: "login",
        ok: false,
        url: `${TEST_ORIGIN}/api/v1/auth/login`,
        status: 200,
        detail: "missing or invalid session cookie",
      },
      {
        id: "session",
        ok: false,
        url: `${TEST_ORIGIN}/api/v1/auth/session`,
        detail: "skipped: login failed",
      },
      {
        id: "logout",
        ok: false,
        url: `${TEST_ORIGIN}/api/v1/auth/logout`,
        detail: "skipped: login failed",
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(TEST_WORKBENCH_PASSWORD);
    expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
      "/",
      "/api/v1/system/health",
      "/api/v1/ai/providers",
      "/api/v1/auth/login",
    ]);
  });

  it("extracts the session cookie from multiple Set-Cookie headers and Expires attributes", async () => {
    const cookieWithExpires = `${SESSION_COOKIE}; Expires=Wed, 21 Oct 2030 07:28:00 GMT; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=604800`;
    const { fetchImpl, requests } = createVerifierFetch({
      setCookieHeaders: ["__cf_bm=decoy; Path=/; Secure; HttpOnly", cookieWithExpires],
    });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.ok).toBe(true);
    expect(requests.find((request) => request.url.endsWith("/api/v1/auth/session"))?.cookie).toBe(
      SESSION_COOKIE,
    );
  });

  it("reports failing login URL, HTTP status, and skipped session/logout checks", async () => {
    const { fetchImpl, requests } = createVerifierFetch({ loginStatus: 503 });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl, retryDelaysMs: [] });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.ok).toBe(false);
    expect(result.checks.find((check) => check.id === "login")).toEqual({
      id: "login",
      ok: false,
      url: `${TEST_ORIGIN}/api/v1/auth/login`,
      status: 503,
      detail: "login failed with HTTP 503",
    });
    expect(result.checks.find((check) => check.id === "session")).toEqual({
      id: "session",
      ok: false,
      url: `${TEST_ORIGIN}/api/v1/auth/session`,
      detail: "skipped: login failed",
    });
    expect(result.checks.find((check) => check.id === "logout")).toEqual({
      id: "logout",
      ok: false,
      url: `${TEST_ORIGIN}/api/v1/auth/logout`,
      detail: "skipped: login failed",
    });
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(TEST_WORKBENCH_PASSWORD);
    expect(serialized).not.toContain(SESSION_COOKIE_VALUE);
    expect(requests).toHaveLength(4);
  });

  it("retries transient deployment failures and still requires strict success", async () => {
    const { fetchImpl, requests } = createVerifierFetch({
      frontendFailuresBeforeSuccess: 1,
      loginFailuresBeforeSuccess: 2,
    });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl, retryDelaysMs: [1, 1, 1] });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.ok).toBe(true);
    expect(result.checks).toEqual([
      { id: "frontend", ok: true },
      { id: "health", ok: true },
      { id: "auth-protection", ok: true },
      { id: "login", ok: true },
      { id: "session", ok: true },
      { id: "logout", ok: true },
    ]);
    expect(
      requests.filter((request) => request.method === "GET" && request.url === `${TEST_ORIGIN}/`),
    ).toHaveLength(2);
    expect(
      requests.filter(
        (request) =>
          request.method === "POST" && request.url === `${TEST_ORIGIN}/api/v1/auth/login`,
      ),
    ).toHaveLength(3);
  });

  it("does not retry permanent login rejection", async () => {
    const { fetchImpl, requests } = createVerifierFetch({ loginStatus: 401 });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl, retryDelaysMs: [1, 1, 1] });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.checks.find((check) => check.id === "login")).toEqual({
      id: "login",
      ok: false,
      url: `${TEST_ORIGIN}/api/v1/auth/login`,
      status: 401,
      detail: "login failed with HTTP 401",
    });
    expect(
      requests.filter(
        (request) =>
          request.method === "POST" && request.url === `${TEST_ORIGIN}/api/v1/auth/login`,
      ),
    ).toHaveLength(1);
  });

  it("rejects cookie attributes with Domain", async () => {
    const withDomain = createVerifierFetch({
      setCookieHeader: `${SESSION_COOKIE}; HttpOnly; Secure; SameSite=Lax; Path=/; Domain=example.com`,
    });
    const domainResult = await new OnlineVerifierAdapter({
      fetch: withDomain.fetchImpl,
      retryDelaysMs: [],
    }).verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });
    expect(domainResult.ok).toBe(false);
    expect(domainResult.checks.find((check) => check.id === "login")?.ok).toBe(false);
  });

  it("handles network failures as failed checks without throwing raw errors", async () => {
    const { fetchImpl, requests } = createVerifierFetch({ networkFailure: true });
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl, retryDelaysMs: [] });

    const result = await adapter.verify({
      origin: TEST_ORIGIN,
      workbenchPassword: TEST_WORKBENCH_PASSWORD,
    });

    expect(result.ok).toBe(false);
    expect(result.checks.every((check) => !check.ok)).toBe(true);
    expect(result.checks[0]).toEqual({
      id: "frontend",
      ok: false,
      url: `${TEST_ORIGIN}/`,
      detail: "network error",
    });
    expect(
      result.checks.slice(1).every((check) => check.detail === "skipped: origin unreachable"),
    ).toBe(true);
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain(TEST_WORKBENCH_PASSWORD);
  });

  it("requires a valid HTTPS origin", async () => {
    const { fetchImpl, requests } = createVerifierFetch();
    const adapter = new OnlineVerifierAdapter({ fetch: fetchImpl });

    await expectSafeDeploymentError(
      () =>
        adapter.verify({
          origin: "http://personal-ai-os.example.workers.dev",
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        }),
      { code: "INVALID_INPUT", secrets: [TEST_WORKBENCH_PASSWORD] },
    );
    expect(requests).toEqual([]);
  });
});
