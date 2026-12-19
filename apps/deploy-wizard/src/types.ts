import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { DownloadedRelease, LatestReleaseInfo } from "./release/github-release.js";
import type { ReleaseManifest, VerifiedReleaseBundle } from "./release/types.js";

export const DEFAULT_WORKER_NAME = "personal-ai-os";
export const DEFAULT_D1_DATABASE_NAME = "personal-ai-os-db";
export const DEFAULT_APP_VERSION = "0.1.0";

export const WORKBENCH_PASSWORD_HASH_SECRET = "WORKBENCH_PASSWORD_HASH" as const;

export const DEPLOYMENT_STEPS = [
  "build",
  "database",
  "migrations",
  "deploy",
  "secrets",
  "verify",
] as const;

export interface DeploymentProjectPaths {
  readonly repoRoot: string;
  readonly wranglerConfigPath: string;
  readonly workerMain: string;
  readonly webAssetsDir: string;
  readonly migrationsDir: string;
  readonly workerName: string;
  readonly databaseName: string;
}

export type DeploymentStepId = (typeof DEPLOYMENT_STEPS)[number];

export type ApprovalRequirement = "update-existing-worker" | "reuse-existing-database";

export interface DeploymentRequest {
  readonly accountId: string;
  readonly apiToken: string;
  /** Workbench login password; kept in memory only, hashed locally before uploading. */
  readonly workbenchPassword: string;
}

export interface TokenVerification {
  readonly active: true;
}

export interface CloudflareAccount {
  readonly accountId: string;
  readonly name?: string;
}

export interface WorkerResource {
  readonly workerName: string;
  readonly exists: boolean;
}

export interface D1DatabaseResource {
  readonly id: string;
  readonly name: string;
}

export interface LocalWorkspaceInspection {
  readonly migrationFiles: readonly string[];
}

export interface CloudflareApiContext {
  readonly accountId: string;
  readonly apiToken: string;
}

export interface CloudflareApiPort {
  verifyToken(apiToken: string): Promise<TokenVerification>;
  checkAccount(context: CloudflareApiContext): Promise<CloudflareAccount>;
  getWorker(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<WorkerResource>;
  listD1Databases(context: CloudflareApiContext): Promise<readonly D1DatabaseResource[]>;
  createD1Database(
    context: CloudflareApiContext & { readonly databaseName: string },
  ): Promise<D1DatabaseResource>;
  getWorkersDevOrigin(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<string>;
}

export interface WranglerMigrationInput extends CloudflareApiContext {
  readonly databaseName: string;
  readonly databaseId: string;
}

export interface WranglerDeployInput extends CloudflareApiContext {
  readonly workerName: string;
  readonly databaseName: string;
  readonly databaseId: string;
  readonly origin: string;
  readonly vars: Readonly<Record<string, string>>;
}

export interface WranglerSecretInput extends CloudflareApiContext {
  readonly workerName: string;
  readonly databaseId: string;
  readonly name: string;
  readonly value: string;
}

export interface WranglerReleaseMigrationInput extends CloudflareApiContext {
  readonly workerName: string;
  readonly databaseId: string;
  readonly manifest: ReleaseManifest;
  readonly migrations: ReadonlyMap<string, Uint8Array>;
}

export interface WranglerReleaseDeployInput extends CloudflareApiContext {
  readonly workerName: string;
  readonly databaseName: string;
  readonly databaseId: string;
  readonly origin: string;
  readonly manifest: ReleaseManifest;
  readonly bundle: VerifiedReleaseBundle;
  readonly vars?: Readonly<Record<string, string>>;
}

export interface WranglerPort {
  inspectWorkspace(): Promise<LocalWorkspaceInspection>;
  buildWorkspace(): Promise<void>;
  applyRemoteMigrations(input: WranglerMigrationInput): Promise<readonly string[]>;
  deployWorkerAndAssets(input: WranglerDeployInput): Promise<void>;
  putWorkerSecret(input: WranglerSecretInput): Promise<void>;
  applyReleaseMigrations(input: WranglerReleaseMigrationInput): Promise<readonly string[]>;
  deployRelease(input: WranglerReleaseDeployInput): Promise<void>;
}

export interface OnlineVerificationInput {
  readonly origin: string;
  readonly workbenchPassword: string;
}

export interface OnlineVerificationCheck {
  readonly id: "frontend" | "health" | "auth-protection" | "login" | "session" | "logout";
  readonly ok: boolean;
  /** Failed check URL; contains no credentials, query, or secrets. */
  readonly url?: string;
  /** HTTP status observed for a failed check, when a response was received. */
  readonly status?: number;
  /** Safe, bounded failure summary; never includes passwords, cookies, or tokens. */
  readonly detail?: string;
}

export interface OnlineVerificationResult {
  readonly ok: boolean;
  readonly checks: readonly OnlineVerificationCheck[];
}

export interface OnlineVerifierPort {
  verify(input: OnlineVerificationInput): Promise<OnlineVerificationResult>;
}

export interface DeployedVersionInput {
  readonly origin: string;
}

export interface DeployedVersionPort {
  readVersion(input: DeployedVersionInput): Promise<{ readonly version: string }>;
}

export interface ReleaseCatalogPort {
  getLatestRelease(): Promise<LatestReleaseInfo>;
  getReleaseManifest(version: string): Promise<ReleaseManifest | undefined>;
  downloadRelease(input: {
    readonly tag: string;
    readonly version: string;
    readonly commitSha: string;
  }): Promise<DownloadedRelease>;
}

export type UpdateComponentId = "worker" | "assets" | "migrations";

export interface UpdateComponent {
  readonly id: UpdateComponentId;
  readonly changed: boolean;
  readonly required: boolean;
  /** Components that must be selected together with this component. */
  readonly requires: readonly UpdateComponentId[];
  readonly reason?: string;
  readonly details: readonly string[];
}

export interface UpdateMigrationPreview {
  readonly name: string;
  readonly sql: string;
}

export interface UpdatePlan {
  readonly planId: string;
  readonly createdAt: string;
  readonly updateAvailable: boolean;
  readonly origin: string;
  readonly workerName: string;
  readonly databaseName: string;
  readonly databaseId: string;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly releaseNotes: string;
  readonly components: readonly UpdateComponent[];
  readonly requiredComponents: readonly UpdateComponentId[];
  readonly dependencyRules: readonly string[];
  readonly migrationPreviews: readonly UpdateMigrationPreview[];
  readonly migrationImpact: string;
  readonly actions: readonly string[];
  readonly nonActions: readonly string[];
  readonly warnings: readonly string[];
}

export interface UpdateApproval {
  readonly planId: string;
  readonly confirmed: boolean;
  readonly selectedComponents: readonly UpdateComponentId[];
}

export type UpdateComponentStatus = "updated" | "no-update" | "skipped" | "failed";

export interface UpdateComponentResult {
  readonly id: UpdateComponentId;
  readonly status: UpdateComponentStatus;
  readonly detail?: string;
  readonly migrations?: readonly string[];
}

export interface UpdateResult {
  readonly success: boolean;
  readonly origin: string;
  readonly workerName: string;
  readonly databaseName: string;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly finalVersion: string;
  readonly components: readonly UpdateComponentResult[];
  readonly verification?: OnlineVerificationResult;
  readonly error?: { readonly code: string; readonly message: string };
  readonly warnings: readonly string[];
}

export interface DeploymentPlan {
  readonly planId: string;
  readonly createdAt: string;
  readonly worker: {
    readonly name: string;
    readonly exists: boolean;
    readonly action: "create" | "update";
  };
  readonly database: {
    readonly name: string;
    readonly exists: boolean;
    readonly id?: string;
    readonly action: "create" | "reuse";
  };
  readonly migrations: {
    readonly files: readonly string[];
  };
  readonly origin: string;
  readonly secrets: readonly string[];
  readonly approvalRequirements: readonly ApprovalRequirement[];
  readonly warnings: readonly string[];
}

export interface DeploymentApproval {
  readonly planId: string;
  readonly confirmed: boolean;
  readonly acceptedRequirements: readonly ApprovalRequirement[];
}

export interface DeploymentProgressEvent {
  readonly step: DeploymentStepId;
  readonly status: "running" | "succeeded" | "failed";
  readonly message: string;
}

export interface DeploymentResult {
  readonly success: true;
  readonly origin: string;
  readonly workerName: string;
  readonly databaseName: string;
  readonly appliedMigrations: readonly string[];
  readonly secretsConfigured: readonly string[];
  readonly verification: OnlineVerificationResult;
}

export function resolveProjectPaths(repoRoot: string): DeploymentProjectPaths {
  const root = resolve(repoRoot);
  return {
    repoRoot: root,
    wranglerConfigPath: join(root, "wrangler.jsonc"),
    workerMain: join(root, "apps", "api", "src", "worker.ts"),
    webAssetsDir: join(root, "apps", "web", "dist"),
    migrationsDir: join(root, "packages", "database", "d1", "migrations"),
    workerName: DEFAULT_WORKER_NAME,
    databaseName: DEFAULT_D1_DATABASE_NAME,
  };
}

export function resolveDefaultRepoRoot(): string {
  return resolve(fileURLToPath(new URL("../../..", import.meta.url)));
}
