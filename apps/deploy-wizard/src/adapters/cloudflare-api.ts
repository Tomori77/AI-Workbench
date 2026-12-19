import { DeploymentError } from "../errors.js";
import type {
  CloudflareAccount,
  CloudflareApiContext,
  CloudflareApiPort,
  D1DatabaseResource,
  TokenVerification,
  WorkerResource,
} from "../types.js";
import { createRuntimeFetch } from "./proxy-fetch.js";

export const CLOUDFLARE_API_BASE_URL = "https://api.cloudflare.com/client/v4";

const ENDPOINTS = {
  verifyToken: "GET /user/tokens/verify",
  checkAccount: "GET /accounts/{accountId}",
  getWorker: "GET /accounts/{accountId}/workers/scripts/{workerName}",
  listD1Databases: "GET /accounts/{accountId}/d1/database",
  createD1Database: "POST /accounts/{accountId}/d1/database",
  getWorkersDevOrigin: "GET /accounts/{accountId}/workers/subdomain",
} as const;

export interface CloudflareApiAdapterOptions {
  readonly fetch?: typeof fetch;
}

interface CloudflareEnvelope {
  readonly success?: unknown;
  readonly result?: unknown;
  readonly errors?: unknown;
}

interface ApiResponse {
  readonly status: number;
  readonly payload: CloudflareEnvelope;
}

interface CallOptions {
  readonly endpoint: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly allowNonJsonSuccess?: boolean;
  readonly redactValues?: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeDatabase(value: unknown): D1DatabaseResource | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const id = typeof value.uuid === "string" ? value.uuid : value.id;
  const name = value.name;
  if (typeof id !== "string" || id.length === 0 || typeof name !== "string") {
    return undefined;
  }
  return { id, name };
}

function sanitizeText(value: string, redactValues: readonly string[]): string {
  let output = "";
  for (const char of value) {
    const code = char.charCodeAt(0);
    output += code < 0x20 || code === 0x7f ? " " : char;
  }
  output = output.replace(/\s+/g, " ").trim();
  for (const secret of redactValues) {
    if (secret.length > 0) {
      output = output.split(secret).join("[redacted]");
    }
  }
  if (output.length > 200) {
    output = `${output.slice(0, 197)}...`;
  }
  return output;
}

function summarizeCloudflareErrors(
  payload: CloudflareEnvelope | undefined,
  redactValues: readonly string[],
): string | undefined {
  if (payload === undefined || !Array.isArray(payload.errors)) {
    return undefined;
  }
  const parts: string[] = [];
  for (const entry of payload.errors) {
    if (!isRecord(entry)) {
      continue;
    }
    const code =
      typeof entry.code === "number" || typeof entry.code === "string"
        ? String(entry.code)
        : undefined;
    const message =
      typeof entry.message === "string" ? sanitizeText(entry.message, redactValues) : undefined;
    if (code !== undefined && message !== undefined && message.length > 0) {
      parts.push(`[${code}] ${message}`);
    } else if (message !== undefined && message.length > 0) {
      parts.push(message);
    } else if (code !== undefined) {
      parts.push(`[${code}]`);
    }
    if (parts.length >= 3) {
      break;
    }
  }
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function formatApiFailure(
  action: string,
  endpoint: string,
  status: number,
  payload: CloudflareEnvelope | undefined,
  redactValues: readonly string[],
  reason?: string,
): string {
  const details: string[] = [];
  const cloudflareErrors = summarizeCloudflareErrors(payload, redactValues);
  if (cloudflareErrors !== undefined) {
    details.push(cloudflareErrors);
  }
  if (reason !== undefined) {
    details.push(reason);
  }
  const suffix = details.length > 0 ? ` (${details.join("; ")})` : "";
  return `${action}: ${endpoint} returned HTTP ${status}${suffix}`;
}

function invalidResponseError(endpoint: string, status: number, detail: string): DeploymentError {
  return new DeploymentError(
    "CLOUDFLARE_API_ERROR",
    `Cloudflare API request failed: ${endpoint} returned HTTP ${status} (${detail})`,
  );
}

/**
 * Fixed, allow-listed Cloudflare API operations required by the deployment
 * flow. There is intentionally no generic request/proxy method.
 */
export class CloudflareApiAdapter implements CloudflareApiPort {
  private readonly fetchImpl: typeof fetch;

  constructor(options: CloudflareApiAdapterOptions = {}) {
    this.fetchImpl = options.fetch ?? createRuntimeFetch();
  }

  async verifyToken(apiToken: string): Promise<TokenVerification> {
    const endpoint = ENDPOINTS.verifyToken;
    const redactValues = [apiToken];
    const response = await this.call("GET", "/user/tokens/verify", apiToken, {
      endpoint,
      redactValues,
    });
    if (
      response.status === 200 &&
      response.payload.success === true &&
      isRecord(response.payload.result) &&
      response.payload.result.status === "active"
    ) {
      return { active: true };
    }
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "TOKEN_INVALID",
        formatApiFailure(
          "Cloudflare API token is invalid or expired",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    const reason = response.status === 200 ? "response did not contain an active token" : undefined;
    throw new DeploymentError(
      "CLOUDFLARE_API_ERROR",
      formatApiFailure(
        "Cloudflare token verification failed",
        endpoint,
        response.status,
        response.payload,
        redactValues,
        reason,
      ),
    );
  }

  async checkAccount(context: CloudflareApiContext): Promise<CloudflareAccount> {
    const endpoint = ENDPOINTS.checkAccount;
    const redactValues = [context.apiToken, context.accountId];
    const path = `/accounts/${encodeURIComponent(context.accountId)}`;
    const response = await this.call("GET", path, context.apiToken, {
      endpoint,
      redactValues,
    });
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        formatApiFailure(
          "Cloudflare API token cannot access the specified account",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (response.status !== 200 || response.payload.success !== true) {
      const reason = response.status === 200 ? "request was not successful" : undefined;
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        formatApiFailure(
          "Cloudflare account check failed",
          endpoint,
          response.status,
          response.payload,
          redactValues,
          reason,
        ),
      );
    }
    if (!isRecord(response.payload.result) || typeof response.payload.result.id !== "string") {
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        formatApiFailure(
          "Cloudflare account response was invalid",
          endpoint,
          response.status,
          response.payload,
          redactValues,
          "missing account id",
        ),
      );
    }
    const name = response.payload.result.name;
    return {
      accountId: context.accountId,
      ...(typeof name === "string" ? { name } : {}),
    };
  }

  async getWorker(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<WorkerResource> {
    const endpoint = ENDPOINTS.getWorker;
    const redactValues = [context.apiToken, context.accountId];
    const path = `/accounts/${encodeURIComponent(context.accountId)}/workers/scripts/${encodeURIComponent(context.workerName)}`;
    const response = await this.call("GET", path, context.apiToken, {
      endpoint,
      redactValues,
      // Downloading an existing Worker script returns raw JavaScript/module source,
      // not a Cloudflare JSON envelope.
      allowNonJsonSuccess: true,
    });
    if (response.status === 404) {
      return { workerName: context.workerName, exists: false };
    }
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        formatApiFailure(
          "Cloudflare API token cannot inspect Workers in the specified account",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (response.status !== 200) {
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        formatApiFailure(
          "Cloudflare Worker lookup failed",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (response.payload.success === false) {
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        formatApiFailure(
          "Cloudflare Worker lookup failed",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    return { workerName: context.workerName, exists: true };
  }

  async listD1Databases(context: CloudflareApiContext): Promise<readonly D1DatabaseResource[]> {
    const endpoint = ENDPOINTS.listD1Databases;
    const redactValues = [context.apiToken, context.accountId];
    const path = `/accounts/${encodeURIComponent(context.accountId)}/d1/database`;
    const response = await this.call("GET", path, context.apiToken, {
      endpoint,
      redactValues,
    });
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        formatApiFailure(
          "Cloudflare API token cannot inspect D1 databases in the specified account",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (
      response.status !== 200 ||
      response.payload.success !== true ||
      !Array.isArray(response.payload.result)
    ) {
      const reason =
        response.status !== 200
          ? undefined
          : response.payload.success !== true
            ? "request was not successful"
            : "result must be an array";
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        formatApiFailure(
          "Cloudflare D1 database lookup failed",
          endpoint,
          response.status,
          response.payload,
          redactValues,
          reason,
        ),
      );
    }

    const databases: D1DatabaseResource[] = [];
    for (const entry of response.payload.result) {
      const normalized = normalizeDatabase(entry);
      if (normalized !== undefined) {
        databases.push(normalized);
      }
    }
    return databases;
  }

  async createD1Database(
    context: CloudflareApiContext & { readonly databaseName: string },
  ): Promise<D1DatabaseResource> {
    const endpoint = ENDPOINTS.createD1Database;
    const redactValues = [context.apiToken, context.accountId];
    const path = `/accounts/${encodeURIComponent(context.accountId)}/d1/database`;
    const response = await this.call("POST", path, context.apiToken, {
      endpoint,
      redactValues,
      body: { name: context.databaseName },
    });
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        formatApiFailure(
          "Cloudflare API token cannot create D1 databases in the specified account",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new DeploymentError(
        "D1_CREATE_FAILED",
        formatApiFailure(
          "Cloudflare D1 database creation failed",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (response.payload.success !== true) {
      throw new DeploymentError(
        "D1_CREATE_FAILED",
        formatApiFailure(
          "Cloudflare D1 database creation failed",
          endpoint,
          response.status,
          response.payload,
          redactValues,
          "request was not successful",
        ),
      );
    }
    const database = normalizeDatabase(response.payload.result);
    if (database === undefined) {
      throw new DeploymentError(
        "D1_CREATE_FAILED",
        formatApiFailure(
          "Cloudflare D1 creation response was invalid",
          endpoint,
          response.status,
          response.payload,
          redactValues,
          "missing database id or name",
        ),
      );
    }
    return database;
  }

  async getWorkersDevOrigin(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<string> {
    const endpoint = ENDPOINTS.getWorkersDevOrigin;
    const redactValues = [context.apiToken, context.accountId];
    const path = `/accounts/${encodeURIComponent(context.accountId)}/workers/subdomain`;
    const response = await this.call("GET", path, context.apiToken, {
      endpoint,
      redactValues,
    });
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        formatApiFailure(
          "Cloudflare API token cannot read the workers.dev subdomain",
          endpoint,
          response.status,
          response.payload,
          redactValues,
        ),
      );
    }
    if (
      response.status !== 200 ||
      response.payload.success !== true ||
      !isRecord(response.payload.result) ||
      typeof response.payload.result.subdomain !== "string" ||
      response.payload.result.subdomain.length === 0
    ) {
      const reason =
        response.status !== 200
          ? undefined
          : response.payload.success !== true
            ? "request was not successful"
            : "missing workers.dev subdomain";
      throw new DeploymentError(
        "WORKERS_DEV_SUBDOMAIN_UNAVAILABLE",
        formatApiFailure(
          "Unable to resolve the workers.dev subdomain for this account",
          endpoint,
          response.status,
          response.payload,
          redactValues,
          reason,
        ),
      );
    }
    const subdomain = response.payload.result.subdomain;
    return `https://${context.workerName}.${subdomain}.workers.dev`;
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    apiToken: string,
    options: CallOptions,
  ): Promise<ApiResponse> {
    const { endpoint, body, allowNonJsonSuccess = false, redactValues = [] } = options;
    let response: Response;
    try {
      response = await this.fetchImpl(`${CLOUDFLARE_API_BASE_URL}${path}`, {
        method,
        redirect: "error",
        credentials: "omit",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${apiToken}`,
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        `Cloudflare API request failed: ${endpoint} (network error)`,
      );
    }

    let rawText: string;
    try {
      rawText = await response.text();
    } catch {
      throw invalidResponseError(endpoint, response.status, "unable to read response body");
    }

    let parsed = false;
    let payload: unknown;
    if (rawText.trim().length > 0) {
      try {
        payload = JSON.parse(rawText);
        parsed = true;
      } catch {
        parsed = false;
      }
    }

    if (parsed && isRecord(payload)) {
      return { status: response.status, payload: payload as CloudflareEnvelope };
    }
    if (allowNonJsonSuccess && response.ok) {
      return { status: response.status, payload: { success: true } };
    }
    if (parsed) {
      throw invalidResponseError(endpoint, response.status, "unexpected JSON response structure");
    }
    const snippet = sanitizeText(rawText, redactValues);
    const detail =
      snippet.length > 0 ? `non-JSON response: ${snippet}` : "empty or non-JSON response";
    throw invalidResponseError(endpoint, response.status, detail);
  }
}
