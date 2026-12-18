import { DeploymentError } from "../errors.js";
import type {
  OnlineVerificationCheck,
  OnlineVerificationInput,
  OnlineVerificationResult,
  OnlineVerifierPort,
} from "../types.js";
import { createRuntimeFetch } from "./proxy-fetch.js";

export interface OnlineVerifierAdapterOptions {
  readonly fetch?: typeof fetch;
}

const SESSION_COOKIE_NAME = "__Host-ai_os_session";
const LOGIN_TIMEOUT_MS = 15_000;
const VERIFY_TIMEOUT_MS = 15_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeOrigin(origin: string): string {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new DeploymentError("INVALID_INPUT", "Deployment origin is invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new DeploymentError("INVALID_INPUT", "Deployment origin must be an HTTPS origin");
  }
  return url.origin;
}

function extractSessionCookie(response: Response): string | undefined {
  const header = response.headers.get("set-cookie");
  if (header === null) {
    return undefined;
  }
  const match = new RegExp(`(?:^|,\\s*)(${SESSION_COOKIE_NAME}=[^;,\\s]+)`).exec(header);
  const cookie = match?.[1]?.trim();
  if (cookie === undefined || cookie.length <= SESSION_COOKIE_NAME.length + 1) {
    return undefined;
  }

  // Inspect only the cookie's own attribute segment.
  const cookieSegment = header.slice(header.indexOf(cookie));
  const firstSegment = cookieSegment.split(",", 1)[0] ?? cookieSegment;
  const attributes = firstSegment
    .split(";")
    .slice(1)
    .map((attribute) => attribute.trim());
  const lowerAttributes = attributes.map((attribute) => attribute.toLowerCase());

  const hasHttpOnly = lowerAttributes.includes("httponly");
  const hasSecure = lowerAttributes.includes("secure");
  const hasSameSiteLax = lowerAttributes.includes("samesite=lax");
  const hasRootPath = lowerAttributes.includes("path=/");
  const hasDomain = lowerAttributes.some((attribute) => attribute.startsWith("domain="));
  if (!hasHttpOnly || !hasSecure || !hasSameSiteLax || !hasRootPath || hasDomain) {
    return undefined;
  }
  return cookie;
}

/**
 * Online smoke verification against the deployed workers.dev origin. Passwords
 * and session cookies are held in local variables only and are never returned,
 * logged, or persisted.
 */
export class OnlineVerifierAdapter implements OnlineVerifierPort {
  private readonly fetchImpl: typeof fetch;

  constructor(options: OnlineVerifierAdapterOptions = {}) {
    this.fetchImpl = options.fetch ?? createRuntimeFetch();
  }

  async verify(input: OnlineVerificationInput): Promise<OnlineVerificationResult> {
    const origin = normalizeOrigin(input.origin);
    const checks: OnlineVerificationCheck[] = [];
    const add = (id: OnlineVerificationCheck["id"], ok: boolean): void => {
      checks.push({ id, ok });
    };

    const frontendOk = await this.verifyFrontend(origin);
    add("frontend", frontendOk);

    const healthOk = await this.verifyHealth(origin);
    add("health", healthOk);

    const protectedOk = await this.verifyProtected(origin);
    add("auth-protection", protectedOk);

    const login = await this.login(origin, input.workbenchPassword);
    add("login", login.ok);

    if (login.ok && login.cookie !== undefined) {
      const cookie = login.cookie;
      const sessionOk = await this.verifySession(origin, cookie);
      add("session", sessionOk);

      const logoutOk = await this.logoutAndConfirmInvalidated(origin, cookie);
      add("logout", logoutOk);
    } else {
      add("session", false);
      add("logout", false);
    }

    return {
      ok: checks.every((check) => check.ok),
      checks,
    };
  }

  private async request(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response | undefined> {
    const isGet = (init.method ?? "GET") === "GET";
    const maxAttempts = isGet ? 2 : 1;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        return await this.fetchImpl(url, {
          ...init,
          redirect: "error",
          credentials: "omit",
          signal: controller.signal,
        });
      } catch {
        const failedFast = Date.now() - startedAt < 3_000;
        if (attempt + 1 >= maxAttempts || !failedFast) {
          return undefined;
        }
      } finally {
        clearTimeout(timer);
      }
    }
    return undefined;
  }

  private async verifyFrontend(origin: string): Promise<boolean> {
    const response = await this.request(
      `${origin}/`,
      { method: "GET", headers: { Accept: "text/html" } },
      VERIFY_TIMEOUT_MS,
    );
    if (response === undefined || response.status !== 200) {
      return false;
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    await response.body?.cancel().catch(() => undefined);
    return contentType.includes("text/html");
  }

  private async verifyHealth(origin: string): Promise<boolean> {
    const response = await this.request(
      `${origin}/api/v1/system/health`,
      { method: "GET", headers: { Accept: "application/json" } },
      VERIFY_TIMEOUT_MS,
    );
    if (response === undefined || response.status !== 200) {
      return false;
    }
    try {
      const payload: unknown = await response.json();
      if (!isRecord(payload) || payload.status !== "ok" || !isRecord(payload.checks)) {
        return false;
      }
      return payload.checks.database === "ok";
    } catch {
      return false;
    }
  }

  private async verifyProtected(origin: string): Promise<boolean> {
    const response = await this.request(
      `${origin}/api/v1/ai/providers`,
      { method: "GET", headers: { Accept: "application/json" } },
      VERIFY_TIMEOUT_MS,
    );
    if (response === undefined) {
      return false;
    }
    const ok = response.status === 401;
    await response.body?.cancel().catch(() => undefined);
    return ok;
  }

  private async login(
    origin: string,
    password: string,
  ): Promise<{ readonly ok: boolean; readonly cookie?: string }> {
    const response = await this.request(
      `${origin}/api/v1/auth/login`,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      },
      LOGIN_TIMEOUT_MS,
    );
    if (response === undefined || response.status !== 200) {
      await response?.body?.cancel().catch(() => undefined);
      return { ok: false };
    }
    try {
      const payload: unknown = await response.json();
      const cookie = extractSessionCookie(response);
      if (!isRecord(payload) || payload.authenticated !== true || cookie === undefined) {
        return { ok: false };
      }
      return { ok: true, cookie };
    } catch {
      return { ok: false };
    }
  }

  private async verifySession(origin: string, cookie: string): Promise<boolean> {
    const response = await this.request(
      `${origin}/api/v1/auth/session`,
      { method: "GET", headers: { Accept: "application/json", Cookie: cookie } },
      VERIFY_TIMEOUT_MS,
    );
    if (response === undefined || response.status !== 200) {
      await response?.body?.cancel().catch(() => undefined);
      return false;
    }
    try {
      const payload: unknown = await response.json();
      return isRecord(payload) && payload.authenticated === true;
    } catch {
      return false;
    }
  }

  private async logoutAndConfirmInvalidated(origin: string, cookie: string): Promise<boolean> {
    const logoutResponse = await this.request(
      `${origin}/api/v1/auth/logout`,
      { method: "POST", headers: { Accept: "application/json", Cookie: cookie } },
      VERIFY_TIMEOUT_MS,
    );
    if (logoutResponse === undefined || logoutResponse.status !== 200) {
      await logoutResponse?.body?.cancel().catch(() => undefined);
      return false;
    }
    try {
      const payload: unknown = await logoutResponse.json();
      if (!isRecord(payload) || payload.authenticated !== false) {
        return false;
      }
    } catch {
      return false;
    }

    const sessionResponse = await this.request(
      `${origin}/api/v1/auth/session`,
      { method: "GET", headers: { Accept: "application/json", Cookie: cookie } },
      VERIFY_TIMEOUT_MS,
    );
    if (sessionResponse === undefined) {
      return false;
    }
    const invalidated = sessionResponse.status === 401;
    await sessionResponse.body?.cancel().catch(() => undefined);
    return invalidated;
  }
}
