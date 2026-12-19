import { randomUUID } from "node:crypto";

import { hashPassword } from "@ai-os/auth";

import { DeploymentError, isDeploymentError } from "./errors.js";
import { isReleaseError } from "./release/errors.js";
import type { DownloadedRelease, LatestReleaseInfo } from "./release/github-release.js";
import type { ReleaseManifest, VerifiedReleaseBundle } from "./release/types.js";
import {
  buildUpdatePlanDetails,
  compareVersions,
  UPDATE_NON_ACTIONS,
  validateUpdateSelection,
} from "./update-plan.js";
import {
  DEFAULT_D1_DATABASE_NAME,
  DEFAULT_WORKER_NAME,
  DEPLOYMENT_STEPS,
  WORKBENCH_PASSWORD_HASH_SECRET,
} from "./types.js";
import type {
  ApprovalRequirement,
  CloudflareApiPort,
  DeployedVersionPort,
  DeploymentApproval,
  DeploymentPlan,
  DeploymentProgressEvent,
  DeploymentRequest,
  DeploymentResult,
  DeploymentStepId,
  OnlineVerificationCheck,
  OnlineVerificationResult,
  OnlineVerifierPort,
  ReleaseCatalogPort,
  UpdateApproval,
  UpdateComponent,
  UpdateComponentId,
  UpdateComponentResult,
  UpdatePlan,
  UpdateResult,
  WranglerPort,
} from "./types.js";

export interface DeploymentExecutorOptions {
  readonly cloudflare: CloudflareApiPort;
  readonly wrangler: WranglerPort;
  readonly onlineVerifier: OnlineVerifierPort;
  readonly releaseCatalog?: ReleaseCatalogPort;
  readonly deployedVersion?: DeployedVersionPort;
  readonly workerName?: string;
  readonly databaseName?: string;
}

interface PendingDeployment {
  readonly plan: DeploymentPlan;
  readonly request: DeploymentRequest;
  readonly workerName: string;
  readonly databaseName: string;
}

interface PendingUpdate {
  readonly plan: UpdatePlan;
  readonly request: DeploymentRequest;
  readonly origin: string;
  readonly workerName: string;
  readonly databaseName: string;
  readonly databaseId: string;
  readonly targetManifest: ReleaseManifest;
  readonly targetBundle: VerifiedReleaseBundle;
  readonly pendingMigrations: readonly string[];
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

function formatVerificationFailure(checks: readonly OnlineVerificationCheck[]): string {
  const failed = checks.filter((check) => check.ok !== true);
  if (failed.length === 0) {
    return "Online verification failed";
  }
  const summaries = failed.map((check) => {
    const parts: string[] = [];
    if (typeof check.url === "string" && check.url.length > 0) {
      parts.push(check.url);
    }
    if (typeof check.status === "number" && Number.isInteger(check.status)) {
      parts.push(`HTTP ${check.status}`);
    }
    if (typeof check.detail === "string" && check.detail.length > 0) {
      parts.push(check.detail.slice(0, 200));
    }
    return parts.length > 0 ? `${check.id} (${parts.join(", ")})` : check.id;
  });
  return `Online verification failed: ${summaries.join("; ")}`;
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
  private readonly releaseCatalog: ReleaseCatalogPort | undefined;
  private readonly deployedVersion: DeployedVersionPort | undefined;
  private readonly workerName: string;
  private readonly databaseName: string;
  private pending: PendingDeployment | null = null;
  private pendingUpdate: PendingUpdate | null = null;

  constructor(options: DeploymentExecutorOptions) {
    this.cloudflare = options.cloudflare;
    this.wrangler = options.wrangler;
    this.onlineVerifier = options.onlineVerifier;
    this.releaseCatalog = options.releaseCatalog;
    this.deployedVersion = options.deployedVersion;
    this.workerName = options.workerName ?? DEFAULT_WORKER_NAME;
    this.databaseName = options.databaseName ?? DEFAULT_D1_DATABASE_NAME;
  }

  async preparePlan(request: DeploymentRequest): Promise<DeploymentPlan> {
    this.pending = null;
    this.pendingUpdate = null;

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
    this.pendingUpdate = null;
  }

  cancelPendingUpdatePlan(): void {
    this.pendingUpdate = null;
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
        const checks = Array.isArray(result.checks) ? result.checks : [];
        if (
          result.ok !== true ||
          checks.length === 0 ||
          !checks.every((check) => check.ok === true)
        ) {
          throw new DeploymentError(
            "ONLINE_VERIFICATION_FAILED",
            checks.length > 0 ? formatVerificationFailure(checks) : "Online verification failed",
            { step: "verify" },
          );
        }
        return {
          ok: true as const,
          checks: checks.map((check) => ({ id: check.id, ok: check.ok === true })),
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

  async prepareUpdatePlan(request: DeploymentRequest): Promise<UpdatePlan> {
    this.pendingUpdate = null;
    this.pending = null;

    const releaseCatalog = this.releaseCatalog;
    const deployedVersion = this.deployedVersion;
    if (releaseCatalog === undefined || deployedVersion === undefined) {
      throw new DeploymentError(
        "NOT_IMPLEMENTED",
        "Version update is not available in this executor",
      );
    }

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
    if (worker.exists !== true) {
      throw new DeploymentError(
        "UPDATE_NOT_AVAILABLE",
        "No existing Worker was found; use first deployment instead",
      );
    }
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
      existingDatabase === undefined ||
      typeof existingDatabase.id !== "string" ||
      existingDatabase.id.length === 0
    ) {
      throw new DeploymentError(
        "UPDATE_NOT_AVAILABLE",
        "Existing D1 database was not found; version update will not create or rebuild D1",
      );
    }
    const rawOrigin = await this.preflightCall(
      secrets,
      "CLOUDFLARE_API_ERROR",
      "workers.dev origin lookup failed",
      () => this.cloudflare.getWorkersDevOrigin({ ...context, workerName: this.workerName }),
    );
    const origin = normalizeHttpsOrigin(rawOrigin);

    let currentVersion: string;
    try {
      currentVersion = (await deployedVersion.readVersion({ origin })).version;
    } catch (error) {
      throw toSafeError(
        error,
        "DEPLOYED_VERSION_UNAVAILABLE",
        "Unable to read current deployed version",
        undefined,
        secrets,
      );
    }
    let latest: LatestReleaseInfo;
    try {
      latest = await releaseCatalog.getLatestRelease();
    } catch (error) {
      throw this.toReleaseCheckError(error, secrets);
    }

    const planBase = {
      planId: randomUUID(),
      createdAt: new Date().toISOString(),
      origin,
      workerName: this.workerName,
      databaseName: this.databaseName,
      databaseId: existingDatabase.id,
      currentVersion,
      targetVersion: latest.version,
      releaseNotes: latest.notes,
    };

    if (compareVersions(currentVersion, latest.version) >= 0) {
      const upToDate = compareVersions(currentVersion, latest.version) === 0;
      return {
        ...planBase,
        updateAvailable: false,
        components: this.buildNoUpdateComponents(),
        requiredComponents: [],
        dependencyRules: [],
        migrationPreviews: [],
        migrationImpact: "当前无需执行数据库迁移。",
        actions: [
          upToDate
            ? "当前已是最新正式版本，无需执行更新。"
            : "当前部署版本高于最新正式版本，不会执行降级更新。",
        ],
        nonActions: [...UPDATE_NON_ACTIONS],
        warnings: upToDate ? [] : ["当前部署版本高于最新正式版本，不会执行降级更新。"],
      };
    }

    let downloaded: DownloadedRelease;
    try {
      downloaded = await releaseCatalog.downloadRelease({
        tag: latest.tag,
        version: latest.version,
        commitSha: latest.commitSha,
      });
    } catch (error) {
      throw this.toReleaseCheckError(error, secrets);
    }
    if (
      downloaded.manifest.releaseVersion !== latest.version ||
      downloaded.manifest.releaseTag !== latest.tag
    ) {
      throw new DeploymentError(
        "UPDATE_CHECK_FAILED",
        "Target release manifest does not match the latest release",
      );
    }
    if (downloaded.manifest.worker.name !== this.workerName) {
      throw new DeploymentError(
        "UPDATE_INCOMPATIBLE",
        "Release Worker name does not match the deployed Worker",
      );
    }
    if (
      downloaded.manifest.runtime.database_binding !== "DB" ||
      downloaded.manifest.runtime.database_name !== this.databaseName
    ) {
      throw new DeploymentError(
        "UPDATE_INCOMPATIBLE",
        "Release D1 configuration does not match the existing database",
      );
    }

    let currentManifest: ReleaseManifest | undefined;
    try {
      currentManifest = await releaseCatalog.getReleaseManifest(currentVersion);
    } catch {
      currentManifest = undefined;
    }
    const details = buildUpdatePlanDetails({
      current: currentManifest,
      target: downloaded.manifest,
      targetMigrations: downloaded.bundle.migrations,
    });
    const updateAvailable = details.hasChanges;
    const warnings = [...details.warnings];
    const actions = [...details.actions];
    if (!updateAvailable) {
      warnings.push("目标版本号较新，但 Release Manifest 中组件均无变化，无需执行更新。");
      actions.splice(0, actions.length, "目标版本号较新，但组件均无变化，无需执行更新。");
    }

    const plan: UpdatePlan = {
      ...planBase,
      updateAvailable,
      components: details.components,
      requiredComponents: details.requiredComponents,
      dependencyRules: details.dependencyRules,
      migrationPreviews: details.migrationPreviews,
      migrationImpact: details.migrationImpact,
      actions,
      nonActions: details.nonActions,
      warnings,
    };
    if (updateAvailable) {
      this.pendingUpdate = {
        plan,
        request: { accountId, apiToken, workbenchPassword },
        origin,
        workerName: this.workerName,
        databaseName: this.databaseName,
        databaseId: existingDatabase.id,
        targetManifest: downloaded.manifest,
        targetBundle: downloaded.bundle,
        pendingMigrations: details.pendingMigrations,
      };
    }
    return plan;
  }

  async confirmAndExecuteUpdate(approval: UpdateApproval): Promise<UpdateResult> {
    const pending = this.pendingUpdate;
    if (pending === null) {
      throw new DeploymentError("PLAN_NOT_FOUND", "No update plan is pending");
    }
    if (approval.planId !== pending.plan.planId) {
      throw new DeploymentError("PLAN_MISMATCH", "Update plan does not match the pending plan");
    }
    if (approval.confirmed !== true) {
      throw new DeploymentError(
        "CONFIRMATION_REQUIRED",
        "Explicit confirmation is required before update",
      );
    }
    const validation = validateUpdateSelection(
      pending.plan.components,
      approval.selectedComponents,
    );
    if (!validation.ok || validation.selected === undefined) {
      throw new DeploymentError(
        validation.code ?? "UPDATE_SELECTION_INVALID",
        validation.message ?? "Update selection is invalid",
      );
    }
    this.pendingUpdate = null;

    const selected = new Set<UpdateComponentId>(validation.selected);
    const secrets = [pending.request.apiToken, pending.request.workbenchPassword];
    const results = new Map<UpdateComponentId, UpdateComponentResult>();
    for (const component of pending.plan.components) {
      if (!component.changed) {
        results.set(component.id, {
          id: component.id,
          status: "no-update",
          detail: "Release Manifest 未检测到变化",
        });
      } else if (!selected.has(component.id)) {
        results.set(component.id, {
          id: component.id,
          status: "skipped",
          detail: "用户选择跳过",
        });
      }
    }
    const warnings = [...pending.plan.warnings];
    const context = { accountId: pending.request.accountId, apiToken: pending.request.apiToken };
    const finish = (
      success: boolean,
      finalVersion: string,
      options: {
        readonly verification?: OnlineVerificationResult;
        readonly error?: { readonly code: string; readonly message: string };
      } = {},
    ): UpdateResult => ({
      success,
      origin: pending.origin,
      workerName: pending.workerName,
      databaseName: pending.databaseName,
      currentVersion: pending.plan.currentVersion,
      targetVersion: pending.plan.targetVersion,
      finalVersion,
      components: pending.plan.components.map(
        (component) =>
          results.get(component.id) ?? {
            id: component.id,
            status: "skipped",
            detail: "未执行",
          },
      ),
      ...(options.verification !== undefined ? { verification: options.verification } : {}),
      ...(options.error !== undefined ? { error: options.error } : {}),
      warnings: [...warnings],
    });

    if (selected.has("migrations")) {
      try {
        await this.wrangler.applyReleaseMigrations({
          ...context,
          workerName: pending.workerName,
          databaseId: pending.databaseId,
          manifest: pending.targetManifest,
          migrations: pending.targetBundle.migrations,
        });
        results.set("migrations", {
          id: "migrations",
          status: "updated",
          detail:
            pending.pendingMigrations.length > 0
              ? `已执行迁移：${pending.pendingMigrations.join(", ")}`
              : "没有待执行的新迁移文件",
          migrations: [...pending.pendingMigrations],
        });
      } catch (error) {
        const safeError = toSafeError(
          error,
          "MIGRATIONS_FAILED",
          "Database migration failed",
          "migrations",
          secrets,
        );
        results.set("migrations", {
          id: "migrations",
          status: "failed",
          detail: safeError.message,
        });
        for (const component of pending.plan.components) {
          if (
            (component.id === "worker" || component.id === "assets") &&
            component.changed &&
            selected.has(component.id)
          ) {
            results.set(component.id, {
              id: component.id,
              status: "skipped",
              detail: "数据库迁移失败，未执行部署",
            });
          }
        }
        return finish(false, pending.plan.currentVersion, {
          error: { code: safeError.code, message: safeError.message },
        });
      }
    }

    const runDeploy = selected.has("worker") || selected.has("assets");
    let deploySucceeded = false;
    if (runDeploy) {
      const vars = {
        ...pending.targetManifest.runtime.vars,
        APP_VERSION: pending.plan.targetVersion,
        CORS_ORIGINS: pending.origin,
      };
      try {
        await this.wrangler.deployRelease({
          ...context,
          workerName: pending.workerName,
          databaseName: pending.databaseName,
          databaseId: pending.databaseId,
          origin: pending.origin,
          manifest: pending.targetManifest,
          bundle: pending.targetBundle,
          vars,
        });
        deploySucceeded = true;
        for (const component of pending.plan.components) {
          if (component.id === "worker" && component.changed && selected.has("worker")) {
            results.set("worker", {
              id: "worker",
              status: "updated",
              detail: "已使用 Release Bundle 更新 Worker 后端",
            });
          }
          if (component.id === "assets" && component.changed && selected.has("assets")) {
            results.set("assets", {
              id: "assets",
              status: "updated",
              detail: "已更新前端页面与 Static Assets",
            });
          }
        }
      } catch (error) {
        const safeError = toSafeError(
          error,
          "DEPLOY_FAILED",
          "Release deployment failed",
          "deploy",
          secrets,
        );
        for (const component of pending.plan.components) {
          if (
            (component.id === "worker" || component.id === "assets") &&
            component.changed &&
            selected.has(component.id)
          ) {
            results.set(component.id, {
              id: component.id,
              status: "failed",
              detail: safeError.message,
            });
          }
        }
        return finish(false, pending.plan.currentVersion, {
          error: { code: safeError.code, message: safeError.message },
        });
      }
    }

    let verification: OnlineVerificationResult | undefined;
    let verificationError: DeploymentError | undefined;
    try {
      verification = await this.onlineVerifier.verify({
        origin: pending.origin,
        workbenchPassword: pending.request.workbenchPassword,
      });
    } catch (error) {
      verificationError = toSafeError(
        error,
        "ONLINE_VERIFICATION_FAILED",
        "Online verification failed",
        "verify",
        secrets,
      );
    }

    let finalVersion = pending.plan.currentVersion;
    if (this.deployedVersion !== undefined) {
      try {
        finalVersion = (await this.deployedVersion.readVersion({ origin: pending.origin })).version;
      } catch {
        if (deploySucceeded) {
          finalVersion = pending.plan.targetVersion;
        }
        warnings.push("无法读取更新后的部署版本，最终版本按已执行步骤显示。");
      }
    } else if (deploySucceeded) {
      finalVersion = pending.plan.targetVersion;
    }

    if (verificationError !== undefined) {
      return finish(false, finalVersion, {
        error: { code: verificationError.code, message: verificationError.message },
      });
    }
    if (verification === undefined) {
      return finish(false, finalVersion, {
        error: { code: "ONLINE_VERIFICATION_FAILED", message: "Online verification failed" },
      });
    }
    if (!verification.ok) {
      return finish(false, finalVersion, {
        verification,
        error: {
          code: "ONLINE_VERIFICATION_FAILED",
          message: formatVerificationFailure(verification.checks),
        },
      });
    }
    return finish(true, finalVersion, { verification });
  }

  private buildNoUpdateComponents(): readonly UpdateComponent[] {
    return (["worker", "assets", "migrations"] as const).map((id) => ({
      id,
      changed: false,
      required: false,
      requires: [],
      details: ["无需更新。"],
    }));
  }

  private toReleaseCheckError(error: unknown, secrets: readonly string[]): DeploymentError {
    if (isDeploymentError(error)) {
      return toSafeError(
        error,
        "UPDATE_CHECK_FAILED",
        "Unable to check latest release",
        undefined,
        secrets,
      );
    }
    if (isReleaseError(error)) {
      return new DeploymentError(
        "UPDATE_CHECK_FAILED",
        sanitizeText(`Release check failed: ${error.message}`, secrets),
      );
    }
    return new DeploymentError("UPDATE_CHECK_FAILED", "Unable to check latest release");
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
