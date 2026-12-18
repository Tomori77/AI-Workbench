import { randomUUID } from "node:crypto";

import { hashPassword } from "@ai-os/auth";

import { DeploymentError, isDeploymentError } from "./errors.js";
import {
  DEFAULT_D1_DATABASE_NAME,
  DEFAULT_WORKER_NAME,
  DEPLOYMENT_STEPS,
  WORKBENCH_PASSWORD_HASH_SECRET,
} from "./types.js";
import type {
  ApprovalRequirement,
  CloudflareApiPort,
  DeploymentApproval,
  DeploymentPlan,
  DeploymentProgressEvent,
  DeploymentRequest,
  DeploymentResult,
  DeploymentStepId,
  OnlineVerifierPort,
  WranglerPort,
} from "./types.js";

export interface DeploymentExecutorOptions {
  readonly cloudflare: CloudflareApiPort;
  readonly wrangler: WranglerPort;
  readonly onlineVerifier: OnlineVerifierPort;
  readonly workerName?: string;
  readonly databaseName?: string;
}

interface PendingDeployment {
  readonly plan: DeploymentPlan;
  readonly request: DeploymentRequest;
  readonly workerName: string;
  readonly databaseName: string;
}

export interface ExecuteDeploymentOptions {
  readonly onProgress?: (event: DeploymentProgressEvent) => void;
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function sanitizeText(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret.length === 0) {
      continue;
    }
    result = result.split(secret).join("[redacted]");
  }
  return result;
}

function toSafeError(
  error: unknown,
  fallbackCode: DeploymentError["code"],
  fallbackMessage: string,
  step: DeploymentStepId | undefined,
  secrets: readonly string[],
): DeploymentError {
  const effectiveStep = isDeploymentError(error) ? (error.step ?? step) : step;
  if (isDeploymentError(error)) {
    const code = error.code;
    const message = sanitizeText(error.message, secrets);
    return new DeploymentError(code, message, {
      ...(effectiveStep !== undefined ? { step: effectiveStep } : {}),
      ...(error.httpStatus !== undefined ? { httpStatus: error.httpStatus } : {}),
    });
  }
  return new DeploymentError(fallbackCode, fallbackMessage, {
    ...(effectiveStep !== undefined ? { step: effectiveStep } : {}),
  });
}

function normalizeHttpsOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare workers.dev origin is invalid");
  }
  if (
    url.protocol !== "https:" ||
    url.username.length > 0 ||
    url.password.length > 0 ||
    url.search.length > 0 ||
    url.hash.length > 0 ||
    (url.pathname !== "/" && url.pathname !== "")
  ) {
    throw new DeploymentError("CLOUDFLARE_API_ERROR", "Cloudflare workers.dev origin is invalid");
  }
  return url.origin;
}

/**
 * In-memory, one-shot deployment executor.
 *
 * preparePlan() performs read-only preflight checks and stores secrets only in
 * process memory. confirmAndExecute() requires explicit approval for the exact
 * pending plan and all detected existing-resource requirements, consumes the
 * pending plan, then runs build -> database -> migrations -> deploy -> secrets
 * -> verify. Any failure stops subsequent steps and keeps already-created
 * resources; no delete operation exists on the ports.
 */
export class DeploymentExecutor {
  private readonly cloudflare: CloudflareApiPort;
  private readonly wrangler: WranglerPort;
  private readonly onlineVerifier: OnlineVerifierPort;
  private readonly workerName: string;
  private readonly databaseName: string;
  private pending: PendingDeployment | null = null;

  constructor(options: DeploymentExecutorOptions) {
    this.cloudflare = options.cloudflare;
    this.wrangler = options.wrangler;
    this.onlineVerifier = options.onlineVerifier;
    this.workerName = options.workerName ?? DEFAULT_WORKER_NAME;
    this.databaseName = options.databaseName ?? DEFAULT_D1_DATABASE_NAME;
  }

  async preparePlan(request: DeploymentRequest): Promise<DeploymentPlan> {
    this.pending = null;

    const accountId = request.accountId.trim();
    const apiToken = request.apiToken.trim();
    const workbenchPassword = request.workbenchPassword;
    if (!nonEmptyString(accountId) || accountId.length > 128) {
      throw new DeploymentError("INVALID_INPUT", "Cloudflare Account ID is required");
    }
    if (!nonEmptyString(apiToken) || apiToken.length > 4096) {
      throw new DeploymentError("INVALID_INPUT", "Cloudflare API token is required");
    }
    if (workbenchPassword.length === 0 || workbenchPassword.length > 1024) {
      throw new DeploymentError("INVALID_INPUT", "Workbench password is required");
    }
    const secrets = [apiToken, workbenchPassword];

    const context = { accountId, apiToken };
    const sanitizedRequest: DeploymentRequest = {
      accountId,
      apiToken,
      workbenchPassword,
    };

    await this.preflightCall(secrets, "TOKEN_INVALID", "Cloudflare token verification failed", () =>
      this.cloudflare.verifyToken(apiToken),
    );
    await this.preflightCall(
      secrets,
      "ACCOUNT_ACCESS_DENIED",
      "Cloudflare account check failed",
      () => this.cloudflare.checkAccount(context),
    );
    const worker = await this.preflightCall(
      secrets,
      "CLOUDFLARE_API_ERROR",
      "Cloudflare Worker lookup failed",
      () => this.cloudflare.getWorker({ ...context, workerName: this.workerName }),
    );
    const databases = await this.preflightCall(
      secrets,
      "CLOUDFLARE_API_ERROR",
      "Cloudflare D1 database lookup failed",
      () => this.cloudflare.listD1Databases(context),
    );

    const matchingDatabases = databases.filter((database) => database.name === this.databaseName);
    if (matchingDatabases.length > 1) {
      throw new DeploymentError(
        "RESOURCE_CONFLICT",
        "Multiple D1 databases match the configured database name",
      );
    }
    const existingDatabase = matchingDatabases[0];
    if (
      existingDatabase !== undefined &&
      (typeof existingDatabase.id !== "string" || existingDatabase.id.length === 0)
    ) {
      throw new DeploymentError(
        "RESOURCE_CONFLICT",
        "Existing D1 database is missing an identifier",
      );
    }

    const rawOrigin = await this.preflightCall(
      secrets,
      "CLOUDFLARE_API_ERROR",
      "workers.dev origin lookup failed",
      () => this.cloudflare.getWorkersDevOrigin({ ...context, workerName: this.workerName }),
    );
    const origin = normalizeHttpsOrigin(rawOrigin);

    const workspace = await this.preflightCall(
      secrets,
      "WORKSPACE_ERROR",
      "Unable to inspect the local workspace",
      () => this.wrangler.inspectWorkspace(),
    );
    if (
      !Array.isArray(workspace.migrationFiles) ||
      !workspace.migrationFiles.every((file) => typeof file === "string" && file.length > 0)
    ) {
      throw new DeploymentError("WORKSPACE_ERROR", "Unable to inspect the local D1 migrations");
    }
    const migrationFiles = [...workspace.migrationFiles];

    const approvalRequirements: ApprovalRequirement[] = [];
    const warnings: string[] = [];
    if (worker.exists) {
      approvalRequirements.push("update-existing-worker");
      warnings.push("An existing Worker with the same name was found; deployment will update it.");
    }
    if (existingDatabase !== undefined) {
      approvalRequirements.push("reuse-existing-database");
      warnings.push(
        "An existing D1 database with the same name was found; deployment will reuse it without deleting data.",
      );
    }
    const appliedMigrationsWarning =
      migrationFiles.length > 0
        ? `Remote D1 migrations will be applied: ${migrationFiles.join(", ")}`
        : "No D1 migration files were found in the local workspace.";
    if (migrationFiles.length === 0) {
      warnings.push(appliedMigrationsWarning);
    }

    const plan: DeploymentPlan = {
      planId: randomUUID(),
      createdAt: new Date().toISOString(),
      worker: {
        name: this.workerName,
        exists: worker.exists === true,
        action: worker.exists === true ? "update" : "create",
      },
      database: {
        name: this.databaseName,
        exists: existingDatabase !== undefined,
        ...(existingDatabase !== undefined ? { id: existingDatabase.id } : {}),
        action: existingDatabase !== undefined ? "reuse" : "create",
      },
      migrations: { files: migrationFiles },
      origin,
      secrets: [WORKBENCH_PASSWORD_HASH_SECRET],
      approvalRequirements,
      warnings,
    };

    this.pending = {
      plan,
      request: sanitizedRequest,
      workerName: this.workerName,
      databaseName: this.databaseName,
    };
    return plan;
  }

  cancelPendingPlan(): void {
    this.pending = null;
  }

  async confirmAndExecute(
    approval: DeploymentApproval,
    options: ExecuteDeploymentOptions = {},
  ): Promise<DeploymentResult> {
    const pending = this.pending;
    if (pending === null) {
      throw new DeploymentError("PLAN_NOT_FOUND", "No deployment plan is pending");
    }
    if (approval.planId !== pending.plan.planId) {
      throw new DeploymentError("PLAN_MISMATCH", "Deployment plan does not match the pending plan");
    }
    if (approval.confirmed !== true) {
      throw new DeploymentError(
        "CONFIRMATION_REQUIRED",
        "Explicit confirmation is required before deployment",
      );
    }
    const accepted = new Set<string>(approval.acceptedRequirements);
    for (const requirement of pending.plan.approvalRequirements) {
      if (!accepted.has(requirement)) {
        throw new DeploymentError(
          "CONFIRMATION_REQUIRED",
          `Confirmation is required for: ${requirement}`,
        );
      }
    }

    // Consume the one-shot plan before any side effect; it cannot be replayed.
    this.pending = null;

    const request = pending.request;
    const context = { accountId: request.accountId, apiToken: request.apiToken };
    const secrets = [request.apiToken, request.workbenchPassword];

    const emit = (
      step: DeploymentStepId,
      status: DeploymentProgressEvent["status"],
      message: string,
    ): void => {
      if (options.onProgress === undefined) {
        return;
      }
      try {
        options.onProgress({ step, status, message: sanitizeText(message, secrets) });
      } catch {
        // Progress observers must not interrupt or leak secrets into deployment flow.
      }
    };

    const runStep = async <T>(
      step: DeploymentStepId,
      startMessage: string,
      successMessage: string,
      fallbackCode: DeploymentError["code"],
      fallbackMessage: string,
      action: () => Promise<T>,
    ): Promise<T> => {
      emit(step, "running", startMessage);
      try {
        const value = await action();
        emit(step, "succeeded", successMessage);
        return value;
      } catch (error) {
        const safeError = toSafeError(error, fallbackCode, fallbackMessage, step, secrets);
        emit(step, "failed", safeError.message);
        throw safeError;
      }
    };

    await runStep(
      "build",
      "Building the workspace...",
      "Workspace build completed",
      "BUILD_FAILED",
      "Workspace build failed",
      () => this.wrangler.buildWorkspace(),
    );

    const database = await runStep(
      "database",
      pending.plan.database.exists ? "Reusing existing D1 database..." : "Creating D1 database...",
      pending.plan.database.exists ? "Existing D1 database ready" : "D1 database created",
      "D1_CREATE_FAILED",
      "D1 database preparation failed",
      async () => {
        if (pending.plan.database.exists) {
          const existingId = pending.plan.database.id;
          if (existingId === undefined || existingId.length === 0) {
            throw new DeploymentError(
              "RESOURCE_CONFLICT",
              "Existing D1 database is missing an identifier",
            );
          }
          return { name: pending.databaseName, id: existingId };
        }
        const created = await this.cloudflare.createD1Database({
          ...context,
          databaseName: pending.databaseName,
        });
        if (
          typeof created.id !== "string" ||
          created.id.length === 0 ||
          created.name !== pending.databaseName
        ) {
          throw new DeploymentError(
            "D1_CREATE_FAILED",
            "Cloudflare D1 database creation response was invalid",
          );
        }
        return { name: created.name, id: created.id };
      },
    );

    const appliedMigrations = await runStep(
      "migrations",
      "Applying remote D1 migrations...",
      "Remote D1 migrations applied",
      "MIGRATIONS_FAILED",
      "Remote D1 migration failed",
      async () => {
        const applied = await this.wrangler.applyRemoteMigrations({
          ...context,
          databaseName: pending.databaseName,
          databaseId: database.id,
        });
        if (!Array.isArray(applied) || !applied.every((file) => typeof file === "string")) {
          throw new DeploymentError("MIGRATIONS_FAILED", "Remote D1 migration failed");
        }
        return [...applied];
      },
    );

    await runStep(
      "deploy",
      "Deploying Worker and static assets...",
      "Worker and static assets deployed",
      "DEPLOY_FAILED",
      "Worker deployment failed",
      () =>
        this.wrangler.deployWorkerAndAssets({
          ...context,
          workerName: pending.workerName,
          databaseName: pending.databaseName,
          databaseId: database.id,
          origin: pending.plan.origin,
          vars: {},
        }),
    );

    const secretsConfigured = await runStep(
      "secrets",
      "Configuring Worker secrets...",
      "Worker secrets configured",
      "SECRET_SET_FAILED",
      "Failed to configure Worker secrets",
      async () => {
        const passwordHash = await hashPassword(request.workbenchPassword);
        await this.wrangler.putWorkerSecret({
          ...context,
          workerName: pending.workerName,
          databaseId: database.id,
          name: WORKBENCH_PASSWORD_HASH_SECRET,
          value: passwordHash,
        });
        return [...pending.plan.secrets];
      },
    );

    const verification = await runStep(
      "verify",
      "Verifying the deployed workbench...",
      "Online verification passed",
      "ONLINE_VERIFICATION_FAILED",
      "Online verification failed",
      async () => {
        const result = await this.onlineVerifier.verify({
          origin: pending.plan.origin,
          workbenchPassword: request.workbenchPassword,
        });
        if (
          result.ok !== true ||
          !Array.isArray(result.checks) ||
          result.checks.length === 0 ||
          !result.checks.every((check) => check.ok === true)
        ) {
          throw new DeploymentError("ONLINE_VERIFICATION_FAILED", "Online verification failed", {
            step: "verify",
          });
        }
        return {
          ok: true as const,
          checks: result.checks.map((check) => ({ id: check.id, ok: check.ok === true })),
        };
      },
    );

    return {
      success: true,
      origin: pending.plan.origin,
      workerName: pending.workerName,
      databaseName: pending.databaseName,
      appliedMigrations,
      secretsConfigured,
      verification,
    };
  }

  private async preflightCall<T>(
    secrets: readonly string[],
    fallbackCode: DeploymentError["code"],
    fallbackMessage: string,
    action: () => Promise<T>,
  ): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw toSafeError(error, fallbackCode, fallbackMessage, undefined, secrets);
    }
  }
}

export { DEPLOYMENT_STEPS };
