import { DeploymentError } from "../errors.js";
import type {
  DeployedVersionInput,
  DeployedVersionPort,
  OnlineVerificationCheck,
  OnlineVerificationInput,
  OnlineVerificationResult,
  OnlineVerifierPort,
} from "../types.js";
import { createRuntimeFetch } from "./proxy-fetch.js";

export interface OnlineVerifierAdapterOptions {
  readonly fetch?: typeof fetch;
  /** Delays between retries of transient failures; tests can pass [] to disable waiting. */
  readonly retryDelaysMs?: readonly number[];
}

const SESSION_COOKIE_NAME = "__Host-ai_os_session";
const LOGIN_TIMEOUT_MS = 15_000;
const VERIFY_TIMEOUT_MS = 15_000;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const DEFAULT_RETRY_DELAYS_MS: readonly number[] = [500, 1000, 2000];
const VERIFICATION_PATHS: Readonly<Record<OnlineVerificationCheck["id"], string>> = {
  frontend: "/",
  health: "/api/v1/system/health",
  "auth-protection": "/api/v1/ai/providers",
  login: "/api/v1/auth/login",
  session: "/api/v1/auth/session",
  logout: "/api/v1/auth/logout",
};
const SAFE_NETWORK_ERROR_NAMES = new Set(["AbortError", "TimeoutError", "TypeError"]);

interface CheckOutcome {
  readonly id: OnlineVerificationCheck["id"];
  readonly ok: boolean;
  readonly url: string;
  readonly status?: number;
  readonly detail?: string;
  readonly transient?: boolean;
  readonly unreachable?: boolean;
}

interface LoginOutcome extends CheckOutcome {
  /** Kept in memory only; never included in public check results. */
  readonly cookie?: string;
}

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

function splitCombinedSetCookieHeader(header: string): string[] {
  // Split multiple Set-Cookie values joined by a comma, without splitting
  // comma-containing attributes such as Expires=Wed, 21 Oct 2015 ...
  return header.split(/,\s*(?=[^;,=\s]+=)/);
}

function parseSessionCookieSegment(segment: string): string | undefined {
  const parts = segment.split(";");
  const first = parts[0]?.trim() ?? "";
  const prefix = `${SESSION_COOKIE_NAME}=`;
  if (!first.startsWith(prefix)) {
    return undefined;
  }
  const value = first.slice(prefix.length);
  if (value.length === 0 || /[\s,]/.test(value)) {
    return undefined;
  }

  const lowerAttributes = parts.slice(1).map((attribute) => attribute.trim().toLowerCase());
  const hasHttpOnly = lowerAttributes.includes("httponly");
  const hasSecure = lowerAttributes.includes("secure");
  const hasSameSiteLax = lowerAttributes.includes("samesite=lax");
  const hasRootPath = lowerAttributes.includes("path=/");
  const hasDomain = lowerAttributes.some((attribute) => attribute.startsWith("domain="));
  if (!hasHttpOnly || !hasSecure || !hasSameSiteLax || !hasRootPath || hasDomain) {
    return undefined;
  }
  return first;
}

function extractSessionCookie(response: Response): string | undefined {
  const headers = response.headers as Headers & { getSetCookie?: () => string[] };
  const rawHeaders: string[] = [];
  if (typeof headers.getSetCookie === "function") {
    rawHeaders.push(...headers.getSetCookie());
  } else {
    const header = response.headers.get("set-cookie");
    if (header !== null) {
      rawHeaders.push(header);
    }
  }
  for (const rawHeader of rawHeaders) {
    for (const segment of splitCombinedSetCookieHeader(rawHeader)) {
      const cookie = parseSessionCookieSegment(segment);
      if (cookie !== undefined) {
        return cookie;
      }
    }
  }
  return undefined;
}

function safeSummary(value: string, maxLength = 80): string {
  let output = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    output += code < 0x20 || code === 0x7f ? " " : char;
    if (output.length >= maxLength) {
      break;
    }
  }
  return output.trim().slice(0, maxLength);
}

function extractSafeNetworkCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  const record = error as {
    readonly code?: unknown;
    readonly name?: unknown;
    readonly cause?: unknown;
  };
  const candidates: unknown[] = [record.code];
  if (typeof record.cause === "object" && record.cause !== null) {
    candidates.push((record.cause as { readonly code?: unknown }).code);
  }
  for (const candidate of candidates) {
    if (typeof candidate === "string" && /^[A-Z][A-Z0-9_]{1,63}$/.test(candidate)) {
      return candidate;
    }
  }
  if (typeof record.name === "string" && SAFE_NETWORK_ERROR_NAMES.has(record.name)) {
    return record.name;
  }
  return undefined;
}

function isTransientStatus(status: number): boolean {
  return status === 404 || status === 408 || status === 425 || (status >= 500 && status <= 599);
}

function toPublicCheck(outcome: CheckOutcome): OnlineVerificationCheck {
  if (outcome.ok) {
    return { id: outcome.id, ok: true };
  }
  return {
    id: outcome.id,
    ok: false,
    url: outcome.url,
    ...(outcome.status !== undefined ? { status: outcome.status } : {}),
    ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
  };
}

async function cancelResponseBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

/**
 * Online smoke verification against the deployed workers.dev origin. Passwords
 * and session cookies are held in local variables only and are never returned,
 * logged, or persisted. Transient deployment/network failures are retried with
 * bounded backoff, but every final assertion remains strict.
 */
export class OnlineVerifierAdapter implements OnlineVerifierPort, DeployedVersionPort {
  private readonly fetchImpl: typeof fetch;
  private readonly retryDelaysMs: readonly number[];

  constructor(options: OnlineVerifierAdapterOptions = {}) {
    this.fetchImpl = options.fetch ?? createRuntimeFetch();
    this.retryDelaysMs = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  }

  async readVersion(input: DeployedVersionInput): Promise<{ readonly version: string }> {
    const origin = normalizeOrigin(input.origin);
    const url = `${origin}${VERIFICATION_PATHS.health}`;
    const fetched = await this.fetchOnce(
      url,
      { method: "GET", headers: { Accept: "application/json" } },
      VERIFY_TIMEOUT_MS,
    );
    if (fetched.response === undefined) {
      throw new DeploymentError(
        "DEPLOYED_VERSION_UNAVAILABLE",
        `Unable to read current deployed version: ${fetched.networkError ?? "network error"}`,
      );
    }
    const response = fetched.response;
    if (response.status !== 200) {
      await cancelResponseBody(response);
      throw new DeploymentError(
        "DEPLOYED_VERSION_UNAVAILABLE",
        `Unable to read current deployed version (HTTP ${response.status})`,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new DeploymentError(
        "DEPLOYED_VERSION_UNAVAILABLE",
        "Unable to read current deployed version: invalid health response",
      );
    }
    const version = isRecord(payload) ? payload.version : undefined;
    if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
      throw new DeploymentError(
        "DEPLOYED_VERSION_UNAVAILABLE",
        "Unable to read current deployed version: health response has no valid version",
      );
    }
    return { version };
  }

  async verify(input: OnlineVerificationInput): Promise<OnlineVerificationResult> {
    const origin = normalizeOrigin(input.origin);
    const checks: OnlineVerificationCheck[] = [];

    const frontend = await this.runCheck(() => this.verifyFrontend(origin));
    checks.push(toPublicCheck(frontend));
    if (frontend.unreachable === true) {
      for (const id of ["health", "auth-protection", "login", "session", "logout"] as const) {
        checks.push({
          id,
          ok: false,
          url: `${origin}${VERIFICATION_PATHS[id]}`,
          detail: "skipped: origin unreachable",
        });
      }
      return { ok: false, checks };
    }

    const health = await this.runCheck(() => this.verifyHealth(origin));
    checks.push(toPublicCheck(health));

    const protectedCheck = await this.runCheck(() => this.verifyProtected(origin));
    checks.push(toPublicCheck(protectedCheck));

    const login = await this.runCheck(() => this.login(origin, input.workbenchPassword));
    checks.push(toPublicCheck(login));

    if (login.ok && login.cookie !== undefined) {
      const cookie = login.cookie;
      const session = await this.runCheck(() => this.verifySession(origin, cookie));
      checks.push(toPublicCheck(session));

      const logout = await this.runCheck(() => this.logoutAndConfirmInvalidated(origin, cookie));
      checks.push(toPublicCheck(logout));
    } else {
      checks.push({
        id: "session",
        ok: false,
        url: `${origin}${VERIFICATION_PATHS.session}`,
        detail: "skipped: login failed",
      });
      checks.push({
        id: "logout",
        ok: false,
        url: `${origin}${VERIFICATION_PATHS.logout}`,
        detail: "skipped: login failed",
      });
    }

    return {
      ok: checks.every((check) => check.ok),
      checks,
    };
  }

  private async runCheck<T extends CheckOutcome>(run: () => Promise<T>): Promise<T> {
    let outcome = await run();
    for (const delayMs of this.retryDelaysMs) {
      if (outcome.ok || outcome.transient !== true) {
        break;
      }
      const waitMs = Number.isFinite(delayMs) ? Math.max(0, Math.floor(delayMs)) : 0;
      if (waitMs > 0) {
        await new Promise<void>((resolvePromise) => {
          setTimeout(resolvePromise, waitMs);
        });
      }
      outcome = await run();
    }
    return outcome;
  }

  private async fetchOnce(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<{ readonly response?: Response; readonly networkError?: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
      });
      return { response };
    } catch (error) {
      if (controller.signal.aborted) {
        return { networkError: "request timed out" };
      }
      const code = extractSafeNetworkCode(error);
      return {
        networkError: code === undefined ? "network error" : `network error (${code})`,
      };
    } finally {
      clearTimeout(timer);
    }
  }

  private async verifyFrontend(origin: string): Promise<CheckOutcome> {
    const url = `${origin}${VERIFICATION_PATHS.frontend}`;
    const fetched = await this.fetchOnce(
      url,
      { method: "GET", headers: { Accept: "text/html" } },
      VERIFY_TIMEOUT_MS,
    );
    if (fetched.response === undefined) {
      return {
        id: "frontend",
        ok: false,
        url,
        detail: fetched.networkError ?? "network error",
        transient: true,
        unreachable: true,
      };
    }
    const response = fetched.response;
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return {
        id: "frontend",
        ok: false,
        url,
        status: response.status,
        detail: `expected HTTP 200, got HTTP ${response.status}`,
        transient: isTransientStatus(response.status),
      };
    }
    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    await cancelResponseBody(response);
    if (!contentType.includes("text/html")) {
      const shown = safeSummary(contentType);
      return {
        id: "frontend",
        ok: false,
        url,
        status: 200,
        detail:
          shown.length > 0
            ? `unexpected content-type: ${shown}`
            : "missing content-type; expected text/html",
        transient: false,
      };
    }
    return { id: "frontend", ok: true, url };
  }

  private async verifyHealth(origin: string): Promise<CheckOutcome> {
    const url = `${origin}${VERIFICATION_PATHS.health}`;
    const fetched = await this.fetchOnce(
      url,
      { method: "GET", headers: { Accept: "application/json" } },
      VERIFY_TIMEOUT_MS,
    );
    if (fetched.response === undefined) {
      return {
        id: "health",
        ok: false,
        url,
        detail: fetched.networkError ?? "network error",
        transient: true,
      };
    }
    const response = fetched.response;
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return {
        id: "health",
        ok: false,
        url,
        status: response.status,
        detail: `expected HTTP 200, got HTTP ${response.status}`,
        transient: isTransientStatus(response.status),
      };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        id: "health",
        ok: false,
        url,
        status: 200,
        detail: "health response was not valid JSON",
        transient: false,
      };
    }
    if (!isRecord(payload) || payload.status !== "ok" || !isRecord(payload.checks)) {
      return {
        id: "health",
        ok: false,
        url,
        status: 200,
        detail: "health response did not report status ok",
        transient: false,
      };
    }
    if (payload.checks.database !== "ok") {
      return {
        id: "health",
        ok: false,
        url,
        status: 200,
        detail: "database health check is not ok",
        transient: false,
      };
    }
    return { id: "health", ok: true, url };
  }

  private async verifyProtected(origin: string): Promise<CheckOutcome> {
    const url = `${origin}${VERIFICATION_PATHS["auth-protection"]}`;
    const fetched = await this.fetchOnce(
      url,
      { method: "GET", headers: { Accept: "application/json" } },
      VERIFY_TIMEOUT_MS,
    );
    if (fetched.response === undefined) {
      return {
        id: "auth-protection",
        ok: false,
        url,
        detail: fetched.networkError ?? "network error",
        transient: true,
      };
    }
    const response = fetched.response;
    await cancelResponseBody(response);
    if (response.status === 401) {
      return { id: "auth-protection", ok: true, url };
    }
    return {
      id: "auth-protection",
      ok: false,
      url,
      status: response.status,
      detail: `expected HTTP 401, got HTTP ${response.status}`,
      transient: isTransientStatus(response.status),
    };
  }

  private async login(origin: string, password: string): Promise<LoginOutcome> {
    const url = `${origin}${VERIFICATION_PATHS.login}`;
    const fetched = await this.fetchOnce(
      url,
      {
        method: "POST",
        headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify({ password }),
      },
      LOGIN_TIMEOUT_MS,
    );
    if (fetched.response === undefined) {
      return {
        id: "login",
        ok: false,
        url,
        detail: fetched.networkError ?? "network error",
        transient: true,
      };
    }
    const response = fetched.response;
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return {
        id: "login",
        ok: false,
        url,
        status: response.status,
        detail: `login failed with HTTP ${response.status}`,
        transient: isTransientStatus(response.status),
      };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        id: "login",
        ok: false,
        url,
        status: 200,
        detail: "login response was not valid JSON",
        transient: false,
      };
    }
    const cookie = extractSessionCookie(response);
    if (!isRecord(payload) || payload.authenticated !== true) {
      return {
        id: "login",
        ok: false,
        url,
        status: 200,
        detail: "login response was not authenticated",
        transient: false,
      };
    }
    if (cookie === undefined) {
      return {
        id: "login",
        ok: false,
        url,
        status: 200,
        detail: "missing or invalid session cookie",
        transient: false,
      };
    }
    return { id: "login", ok: true, url, cookie };
  }

  private async verifySession(origin: string, cookie: string): Promise<CheckOutcome> {
    const url = `${origin}${VERIFICATION_PATHS.session}`;
    const fetched = await this.fetchOnce(
      url,
      { method: "GET", headers: { Accept: "application/json", Cookie: cookie } },
      VERIFY_TIMEOUT_MS,
    );
    if (fetched.response === undefined) {
      return {
        id: "session",
        ok: false,
        url,
        detail: fetched.networkError ?? "network error",
        transient: true,
      };
    }
    const response = fetched.response;
    if (response.status !== 200) {
      await cancelResponseBody(response);
      return {
        id: "session",
        ok: false,
        url,
        status: response.status,
        detail:
          response.status === 401
            ? "session was not authenticated"
            : `expected HTTP 200, got HTTP ${response.status}`,
        transient: isTransientStatus(response.status),
      };
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return {
        id: "session",
        ok: false,
        url,
        status: 200,
        detail: "session response was not valid JSON",
        transient: false,
      };
    }
    if (!isRecord(payload) || payload.authenticated !== true) {
      return {
        id: "session",
        ok: false,
        url,
        status: 200,
        detail: "session response was not authenticated",
        transient: false,
      };
    }
    return { id: "session", ok: true, url };
  }

  private async logoutAndConfirmInvalidated(origin: string, cookie: string): Promise<CheckOutcome> {
    const logoutUrl = `${origin}${VERIFICATION_PATHS.logout}`;
    const logoutFetched = await this.fetchOnce(
      logoutUrl,
      { method: "POST", headers: { Accept: "application/json", Cookie: cookie } },
      VERIFY_TIMEOUT_MS,
    );
    if (logoutFetched.response === undefined) {
      return {
        id: "logout",
        ok: false,
        url: logoutUrl,
        detail: logoutFetched.networkError ?? "network error",
        transient: true,
      };
    }
    const logoutResponse = logoutFetched.response;
    if (logoutResponse.status !== 200) {
      await cancelResponseBody(logoutResponse);
      return {
        id: "logout",
        ok: false,
        url: logoutUrl,
        status: logoutResponse.status,
        detail: `logout failed with HTTP ${logoutResponse.status}`,
        transient: isTransientStatus(logoutResponse.status),
      };
    }
    try {
      const payload: unknown = await logoutResponse.json();
      if (!isRecord(payload) || payload.authenticated !== false) {
        return {
          id: "logout",
          ok: false,
          url: logoutUrl,
          status: 200,
          detail: "logout response was not confirmed",
          transient: false,
        };
      }
    } catch {
      return {
        id: "logout",
        ok: false,
        url: logoutUrl,
        status: 200,
        detail: "logout response was not valid JSON",
        transient: false,
      };
    }

    const sessionUrl = `${origin}${VERIFICATION_PATHS.session}`;
    const sessionFetched = await this.fetchOnce(
      sessionUrl,
      { method: "GET", headers: { Accept: "application/json", Cookie: cookie } },
      VERIFY_TIMEOUT_MS,
    );
    if (sessionFetched.response === undefined) {
      return {
        id: "logout",
        ok: false,
        url: sessionUrl,
        detail: `post-logout session check: ${sessionFetched.networkError ?? "network error"}`,
        transient: true,
      };
    }
    const sessionResponse = sessionFetched.response;
    await cancelResponseBody(sessionResponse);
    if (sessionResponse.status === 401) {
      return { id: "logout", ok: true, url: logoutUrl };
    }
    return {
      id: "logout",
      ok: false,
      url: sessionUrl,
      status: sessionResponse.status,
      detail: `session still accepted after logout (HTTP ${sessionResponse.status})`,
      transient: isTransientStatus(sessionResponse.status),
    };
  }
}
