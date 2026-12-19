import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";

import { DeploymentError, isDeploymentError } from "./errors.js";
import type {
  ApprovalRequirement,
  DeploymentApproval,
  DeploymentPlan,
  DeploymentRequest,
  DeploymentResult,
  UpdateApproval,
  UpdateComponentId,
  UpdatePlan,
  UpdateResult,
} from "./types.js";

export interface LocalDeploymentExecutor {
  preparePlan(request: DeploymentRequest): Promise<DeploymentPlan>;
  confirmAndExecute(approval: DeploymentApproval): Promise<DeploymentResult>;
  cancelPendingPlan(): void;
  prepareUpdatePlan?(request: DeploymentRequest): Promise<UpdatePlan>;
  confirmAndExecuteUpdate?(approval: UpdateApproval): Promise<UpdateResult>;
  cancelPendingUpdatePlan?(): void;
}

export interface EmbeddedStaticAsset {
  readonly contentType: string;
  readonly body: string | Uint8Array;
}

export type EmbeddedStaticAssets = Readonly<Record<string, EmbeddedStaticAsset>>;

export interface LocalExecutorServerOptions {
  readonly executor: LocalDeploymentExecutor;
  readonly port?: number;
  readonly accessToken?: string;
  /** In-memory UI assets used by the single-file SEA runtime. */
  readonly staticAssets?: EmbeddedStaticAssets;
  /** Called after the authenticated /api/shutdown response is flushed. */
  readonly onShutdown?: () => void | Promise<void>;
}

export interface LocalExecutorServer {
  readonly url: string;
  readonly accessToken: string;
  readonly port: number;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 64 * 1024;
const LOCAL_HOST = "127.0.0.1";
const ACCESS_TOKEN_HEADER = "x-deploy-wizard-token";
const ACCESS_TOKEN_PLACEHOLDER = "__DEPLOY_WIZARD_ACCESS_TOKEN__";
const STATIC_CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

interface StaticAssetDefinition {
  readonly relativePath: string;
  readonly contentType: string;
}

const STATIC_ASSET_DEFINITIONS: Readonly<Record<string, StaticAssetDefinition>> = {
  "/": {
    relativePath: "static/index.html",
    contentType: "text/html; charset=utf-8",
  },
  "/index.html": {
    relativePath: "static/index.html",
    contentType: "text/html; charset=utf-8",
  },
  "/ui/styles.css": {
    relativePath: "static/styles.css",
    contentType: "text/css; charset=utf-8",
  },
  "/ui/main.js": {
    relativePath: "dist/ui/main.js",
    contentType: "text/javascript; charset=utf-8",
  },
  "/ui/app.js": {
    relativePath: "dist/ui/app.js",
    contentType: "text/javascript; charset=utf-8",
  },
};

function escapeHtmlAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("'", "&#39;");
}

function resolveFilesystemRoot(): string {
  const entry = process.argv[1];
  if (entry !== undefined) {
    const candidate = resolve(dirname(entry), "..");
    if (existsSync(join(candidate, "static", "index.html"))) {
      return candidate;
    }
  }
  return process.cwd();
}

async function resolveStaticAsset(
  path: string,
  embeddedAssets: EmbeddedStaticAssets | undefined,
): Promise<EmbeddedStaticAsset | undefined> {
  if (embeddedAssets !== undefined) {
    return embeddedAssets[path];
  }

  const definition = STATIC_ASSET_DEFINITIONS[path];
  if (definition === undefined) {
    return undefined;
  }
  try {
    const content = await readFile(join(resolveFilesystemRoot(), definition.relativePath));
    return { contentType: definition.contentType, body: content };
  } catch {
    return undefined;
  }
}

async function sendStaticAsset(
  response: ServerResponse,
  asset: EmbeddedStaticAsset,
  accessToken: string,
): Promise<void> {
  let body =
    typeof asset.body === "string" ? Buffer.from(asset.body, "utf8") : Buffer.from(asset.body);

  if (asset.contentType.startsWith("text/html")) {
    const escapedToken = escapeHtmlAttribute(accessToken);
    body = Buffer.from(
      body.toString("utf8").split(ACCESS_TOKEN_PLACEHOLDER).join(escapedToken),
      "utf8",
    );
  }

  response.writeHead(200, {
    "Content-Type": asset.contentType,
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": STATIC_CONTENT_SECURITY_POLICY,
    "X-Frame-Options": "DENY",
  });
  response.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeTokenEquals(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== "string") {
    return false;
  }
  const left = Buffer.from(provided, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) {
    return false;
  }
  return timingSafeEqual(left, right);
}

function firstHeader(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  let body: string;
  try {
    body = JSON.stringify(payload);
  } catch {
    status = 500;
    body = JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "Response failed" } });
  }
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(body, "utf8")),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(body);
}

function sendError(response: ServerResponse, status: number, code: string, message: string): void {
  sendJson(response, status, { error: { code, message } });
}

function statusForError(error: DeploymentError): number {
  if (error.httpStatus !== undefined) {
    return error.httpStatus;
  }
  switch (error.code) {
    case "INVALID_INPUT":
    case "CONFIRMATION_REQUIRED":
    case "UPDATE_SELECTION_INVALID":
    case "UPDATE_INCOMPATIBLE":
      return 400;
    case "PLAN_NOT_FOUND":
    case "PLAN_MISMATCH":
    case "RESOURCE_CONFLICT":
    case "UPDATE_NOT_AVAILABLE":
      return 409;
    case "NOT_IMPLEMENTED":
      return 501;
    case "TOKEN_INVALID":
    case "ACCOUNT_ACCESS_DENIED":
      return 400;
    case "CLOUDFLARE_API_ERROR":
    case "WORKERS_DEV_SUBDOMAIN_UNAVAILABLE":
    case "WORKSPACE_ERROR":
    case "UPDATE_CHECK_FAILED":
    case "DEPLOYED_VERSION_UNAVAILABLE":
      return 502;
    default:
      return 500;
  }
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const contentLength = firstHeader(request.headers["content-length"]);
  if (contentLength !== undefined) {
    const parsed = Number(contentLength);
    if (Number.isFinite(parsed) && parsed > MAX_BODY_BYTES) {
      throw new DeploymentError("INVALID_INPUT", "Request body is too large", { httpStatus: 413 });
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  await new Promise<void>((resolvePromise, rejectPromise) => {
    let settled = false;
    const fail = (error: DeploymentError): void => {
      if (settled) {
        return;
      }
      settled = true;
      rejectPromise(error);
    };
    request.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_BODY_BYTES) {
        fail(
          new DeploymentError("INVALID_INPUT", "Request body is too large", { httpStatus: 413 }),
        );
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) {
        return;
      }
      settled = true;
      resolvePromise();
    });
    request.on("error", () => {
      fail(
        new DeploymentError("INVALID_INPUT", "Unable to read request body", { httpStatus: 400 }),
      );
    });
    request.on("aborted", () => {
      fail(new DeploymentError("INVALID_INPUT", "Request was aborted", { httpStatus: 400 }));
    });
  }).catch((error: unknown) => {
    request.resume();
    throw error;
  });

  const text = Buffer.concat(chunks).toString("utf8");
  if (text.trim().length === 0) {
    throw new DeploymentError("INVALID_INPUT", "Request body is required", { httpStatus: 400 });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new DeploymentError("INVALID_INPUT", "Invalid JSON request body", { httpStatus: 400 });
  }
  if (!isRecord(parsed)) {
    throw new DeploymentError("INVALID_INPUT", "Request body must be a JSON object", {
      httpStatus: 400,
    });
  }
  return parsed;
}

function parsePlanRequest(body: Record<string, unknown>): DeploymentRequest {
  const accountId = body.accountId;
  const apiToken = body.apiToken;
  const workbenchPassword = body.workbenchPassword;
  if (
    typeof accountId !== "string" ||
    typeof apiToken !== "string" ||
    typeof workbenchPassword !== "string"
  ) {
    throw new DeploymentError(
      "INVALID_INPUT",
      "accountId, apiToken, and workbenchPassword are required strings",
    );
  }

  return { accountId, apiToken, workbenchPassword };
}

function parseDeployRequest(body: Record<string, unknown>): {
  readonly planId: string;
  readonly confirmed: boolean;
  readonly acceptedRequirements: readonly ApprovalRequirement[];
} {
  const { planId, confirmed, acceptedRequirements } = body;
  if (typeof planId !== "string" || planId.length === 0) {
    throw new DeploymentError("INVALID_INPUT", "planId is required");
  }
  if (typeof confirmed !== "boolean") {
    throw new DeploymentError("INVALID_INPUT", "confirmed must be a boolean");
  }
  if (
    !Array.isArray(acceptedRequirements) ||
    !acceptedRequirements.every((item) => typeof item === "string")
  ) {
    throw new DeploymentError("INVALID_INPUT", "acceptedRequirements must be an array of strings");
  }
  const allowed: readonly ApprovalRequirement[] = [
    "update-existing-worker",
    "reuse-existing-database",
  ];
  if (acceptedRequirements.some((item) => !allowed.includes(item as ApprovalRequirement))) {
    throw new DeploymentError("INVALID_INPUT", "acceptedRequirements contains an unknown value");
  }
  return {
    planId,
    confirmed,
    acceptedRequirements: acceptedRequirements as ApprovalRequirement[],
  };
}

function parseUpdateExecuteRequest(body: Record<string, unknown>): UpdateApproval {
  const { planId, confirmed, selectedComponents } = body;
  if (typeof planId !== "string" || planId.length === 0) {
    throw new DeploymentError("INVALID_INPUT", "planId is required");
  }
  if (typeof confirmed !== "boolean") {
    throw new DeploymentError("INVALID_INPUT", "confirmed must be a boolean");
  }
  const allowed: readonly UpdateComponentId[] = ["worker", "assets", "migrations"];
  if (
    !Array.isArray(selectedComponents) ||
    !selectedComponents.every(
      (item): item is UpdateComponentId =>
        typeof item === "string" && allowed.includes(item as UpdateComponentId),
    )
  ) {
    throw new DeploymentError(
      "INVALID_INPUT",
      "selectedComponents must contain only worker, assets, and migrations",
    );
  }
  return {
    planId,
    confirmed,
    selectedComponents: selectedComponents as UpdateComponentId[],
  };
}

export async function startLocalExecutorServer(
  options: LocalExecutorServerOptions,
): Promise<LocalExecutorServer> {
  const accessToken = options.accessToken ?? randomBytes(32).toString("base64url");
  const requestedPort = options.port ?? 0;
  let port = requestedPort;

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    try {
      const hostHeader = firstHeader(request.headers.host)?.toLowerCase();
      const allowedHosts = new Set([`${LOCAL_HOST}:${port}`, `localhost:${port}`]);
      if (hostHeader === undefined || !allowedHosts.has(hostHeader)) {
        sendError(response, 403, "FORBIDDEN", "Invalid host");
        return;
      }
      const expectedOrigin = `http://${LOCAL_HOST}:${port}`;
      const origin = firstHeader(request.headers.origin);
      if (origin !== undefined && origin !== expectedOrigin) {
        sendError(response, 403, "FORBIDDEN", "Invalid origin");
        return;
      }

      const path = request.url?.split("?", 1)[0] ?? "";
      const method = request.method ?? "";

      const staticAsset = await resolveStaticAsset(path, options.staticAssets);
      if (staticAsset !== undefined) {
        if (method !== "GET") {
          response.setHeader("Allow", "GET");
          sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed");
          return;
        }
        await sendStaticAsset(response, staticAsset, accessToken);
        return;
      }

      const isKnownPath =
        path === "/api/plan" ||
        path === "/api/deploy" ||
        path === "/api/cancel" ||
        path === "/api/update/plan" ||
        path === "/api/update/execute" ||
        path === "/api/update/cancel" ||
        path === "/api/shutdown";
      if (!isKnownPath) {
        sendError(response, 404, "NOT_FOUND", "Not found");
        return;
      }
      if (method !== "POST") {
        response.setHeader("Allow", "POST");
        sendError(response, 405, "METHOD_NOT_ALLOWED", "Method not allowed");
        return;
      }
      if (!safeTokenEquals(firstHeader(request.headers[ACCESS_TOKEN_HEADER]), accessToken)) {
        sendError(response, 401, "UNAUTHORIZED", "Missing or invalid local access token");
        return;
      }

      if (path === "/api/shutdown") {
        if (options.onShutdown !== undefined) {
          response.once("finish", () => {
            void Promise.resolve(options.onShutdown?.()).catch(() => undefined);
          });
        }
        sendJson(response, 200, { ok: true });
        return;
      }

      const body = await readJsonBody(request);
      if (!isRecord(body)) {
        throw new DeploymentError("INVALID_INPUT", "Request body must be a JSON object");
      }

      if (path === "/api/plan") {
        const requestData = parsePlanRequest(body);
        const plan = await options.executor.preparePlan(requestData);
        sendJson(response, 200, { plan });
        return;
      }
      if (path === "/api/deploy") {
        const approval = parseDeployRequest(body);
        const result = await options.executor.confirmAndExecute(approval);
        sendJson(response, 200, { result });
        return;
      }
      if (path === "/api/update/plan") {
        const prepareUpdatePlan = options.executor.prepareUpdatePlan;
        if (prepareUpdatePlan === undefined) {
          throw new DeploymentError(
            "NOT_IMPLEMENTED",
            "Version update is not available in this executor",
          );
        }
        const requestData = parsePlanRequest(body);
        const plan = await prepareUpdatePlan.call(options.executor, requestData);
        sendJson(response, 200, { plan });
        return;
      }
      if (path === "/api/update/execute") {
        const confirmAndExecuteUpdate = options.executor.confirmAndExecuteUpdate;
        if (confirmAndExecuteUpdate === undefined) {
          throw new DeploymentError(
            "NOT_IMPLEMENTED",
            "Version update is not available in this executor",
          );
        }
        const approval = parseUpdateExecuteRequest(body);
        const result = await confirmAndExecuteUpdate.call(options.executor, approval);
        sendJson(response, 200, { result });
        return;
      }
      if (path === "/api/update/cancel") {
        options.executor.cancelPendingUpdatePlan?.();
        sendJson(response, 200, { ok: true });
        return;
      }
      options.executor.cancelPendingPlan();
      sendJson(response, 200, { ok: true });
    } catch (error) {
      if (isDeploymentError(error)) {
        sendError(response, statusForError(error), error.code, error.message);
        return;
      }
      sendError(response, 500, "INTERNAL_ERROR", "Local executor request failed");
    }
  };

  const server = createServer((request, response) => {
    void handler(request, response).catch(() => {
      if (!response.headersSent) {
        sendError(response, 500, "INTERNAL_ERROR", "Local executor request failed");
      } else {
        response.end();
      }
    });
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    server.once("error", rejectPromise);
    server.listen(requestedPort, LOCAL_HOST, () => {
      server.off("error", rejectPromise);
      resolvePromise();
    });
  });

  const address = server.address();
  if (address === null || typeof address === "string" || address.address !== LOCAL_HOST) {
    await new Promise<void>((resolvePromise) => {
      server.close(() => resolvePromise());
    });
    throw new Error("Local deployment executor must listen only on 127.0.0.1");
  }
  port = address.port;

  return {
    url: `http://${LOCAL_HOST}:${port}`,
    accessToken,
    port,
    close: async () => {
      options.executor.cancelPendingPlan();
      options.executor.cancelPendingUpdatePlan?.();
      await new Promise<void>((resolvePromise) => {
        server.close(() => resolvePromise());
        server.closeAllConnections?.();
      });
    },
  };
}
