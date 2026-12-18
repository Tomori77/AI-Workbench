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

export interface CloudflareApiAdapterOptions {
  readonly fetch?: typeof fetch;
}

interface CloudflareEnvelope {
  readonly success?: unknown;
  readonly result?: unknown;
}

interface ApiResponse {
  readonly status: number;
  readonly payload: CloudflareEnvelope;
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
    const response = await this.call("GET", "/user/tokens/verify", apiToken);
    if (
      response.status === 200 &&
      response.payload.success === true &&
      isRecord(response.payload.result) &&
      response.payload.result.status === "active"
    ) {
      return { active: true };
    }
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError("TOKEN_INVALID", "Cloudflare API token is invalid or expired");
    }
    throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare token verification failed");
  }

  async checkAccount(context: CloudflareApiContext): Promise<CloudflareAccount> {
    const path = `/accounts/${encodeURIComponent(context.accountId)}`;
    const response = await this.call("GET", path, context.apiToken);
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        "Cloudflare API token cannot access the specified account",
      );
    }
    if (response.status !== 200 || response.payload.success !== true) {
      throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare account check failed");
    }
    if (!isRecord(response.payload.result) || typeof response.payload.result.id !== "string") {
      throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare account response was invalid");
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
    const path = `/accounts/${encodeURIComponent(context.accountId)}/workers/scripts/${encodeURIComponent(context.workerName)}`;
    const response = await this.call("GET", path, context.apiToken);
    if (response.status === 404) {
      return { workerName: context.workerName, exists: false };
    }
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        "Cloudflare API token cannot inspect Workers in the specified account",
      );
    }
    if (response.status !== 200 || response.payload.success !== true) {
      throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare Worker lookup failed");
    }
    return { workerName: context.workerName, exists: true };
  }

  async listD1Databases(context: CloudflareApiContext): Promise<readonly D1DatabaseResource[]> {
    const path = `/accounts/${encodeURIComponent(context.accountId)}/d1/database`;
    const response = await this.call("GET", path, context.apiToken);
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        "Cloudflare API token cannot inspect D1 databases in the specified account",
      );
    }
    if (
      response.status !== 200 ||
      response.payload.success !== true ||
      !Array.isArray(response.payload.result)
    ) {
      throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare D1 database lookup failed");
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
    const path = `/accounts/${encodeURIComponent(context.accountId)}/d1/database`;
    const response = await this.call("POST", path, context.apiToken, {
      name: context.databaseName,
    });
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        "Cloudflare API token cannot create D1 databases in the specified account",
      );
    }
    if (response.status !== 200 && response.status !== 201) {
      throw new DeploymentError("D1_CREATE_FAILED", "Cloudflare D1 database creation failed");
    }
    if (response.payload.success !== true) {
      throw new DeploymentError("D1_CREATE_FAILED", "Cloudflare D1 database creation failed");
    }
    const database = normalizeDatabase(response.payload.result);
    if (database === undefined) {
      throw new DeploymentError("D1_CREATE_FAILED", "Cloudflare D1 creation response was invalid");
    }
    return database;
  }

  async getWorkersDevOrigin(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<string> {
    const path = `/accounts/${encodeURIComponent(context.accountId)}/workers/subdomain`;
    const response = await this.call("GET", path, context.apiToken);
    if (response.status === 401 || response.status === 403) {
      throw new DeploymentError(
        "ACCOUNT_ACCESS_DENIED",
        "Cloudflare API token cannot read the workers.dev subdomain",
      );
    }
    if (
      response.status !== 200 ||
      response.payload.success !== true ||
      !isRecord(response.payload.result) ||
      typeof response.payload.result.subdomain !== "string" ||
      response.payload.result.subdomain.length === 0
    ) {
      throw new DeploymentError(
        "WORKERS_DEV_SUBDOMAIN_UNAVAILABLE",
        "Unable to resolve the workers.dev subdomain for this account",
      );
    }
    const subdomain = response.payload.result.subdomain;
    return `https://${context.workerName}.${subdomain}.workers.dev`;
  }

  private async call(
    method: "GET" | "POST",
    path: string,
    apiToken: string,
    body?: Readonly<Record<string, unknown>>,
  ): Promise<ApiResponse> {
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
      throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare API request failed");
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        "Cloudflare API returned an invalid response",
      );
    }
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      throw new DeploymentError(
        "CLOUDFLARE_API_ERROR",
        "Cloudflare API returned an invalid response",
      );
    }
    return { status: response.status, payload: payload as CloudflareEnvelope };
  }
}
