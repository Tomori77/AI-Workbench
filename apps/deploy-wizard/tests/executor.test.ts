import { describe, expect, it } from "vitest";

import { verifyPassword } from "@ai-os/auth";

import { CloudflareApiAdapter } from "../src/adapters/cloudflare-api.js";
import { DeploymentExecutor } from "../src/executor.js";
import { WORKBENCH_PASSWORD_HASH_SECRET } from "../src/types.js";
import type {
  DeploymentPlan,
  DeploymentRequest,
  OnlineVerificationResult,
  UpdatePlan,
} from "../src/types.js";
import {
  MockCloudflareApi,
  MockDeployedVersion,
  MockOnlineVerifier,
  MockReleaseCatalog,
  MockWrangler,
  TEST_ACCOUNT_ID,
  TEST_API_TOKEN,
  TEST_ORIGIN,
  TEST_WORKBENCH_PASSWORD,
  createMockRelease,
  expectSafeDeploymentError,
} from "./fakes.js";
import type { CloudflareFailureMap, MockWranglerOptions } from "./fakes.js";
import {
  addMigration,
  createVersionedManifest,
  TARGET_COMMIT,
  TARGET_VERSION,
  withAssetChange,
  withWorkerChange,
} from "./update-fixtures.js";

const ALL_SECRETS = [TEST_API_TOKEN, TEST_WORKBENCH_PASSWORD] as const;

function baseRequest(overrides: Partial<DeploymentRequest> = {}): DeploymentRequest {
  return {
    accountId: TEST_ACCOUNT_ID,
    apiToken: TEST_API_TOKEN,
    workbenchPassword: TEST_WORKBENCH_PASSWORD,
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createRuntime(options: {
  readonly workerExists?: boolean;
  readonly d1Databases?: readonly { id: string; name: string }[];
  readonly cloudflareFailures?: CloudflareFailureMap;
  readonly wrangler?: MockWranglerOptions;
  readonly verifierError?: Error;
  readonly verifierResult?: OnlineVerificationResult;
  readonly releaseCatalog?: MockReleaseCatalog;
  readonly deployedVersion?: MockDeployedVersion;
}) {
  const log: string[] = [];
  const cloudflare = new MockCloudflareApi({
    log,
    workerExists: options.workerExists ?? false,
    ...(options.d1Databases !== undefined ? { d1Databases: options.d1Databases } : {}),
    ...(options.cloudflareFailures !== undefined ? { failures: options.cloudflareFailures } : {}),
  });
  const wrangler = new MockWrangler({ log, ...(options.wrangler ?? {}) });
  const verifier = new MockOnlineVerifier({
    log,
    ...(options.verifierError !== undefined ? { error: options.verifierError } : {}),
    ...(options.verifierResult !== undefined ? { result: options.verifierResult } : {}),
  });
  const executor = new DeploymentExecutor({
    cloudflare,
    wrangler,
    onlineVerifier: verifier,
    ...(options.releaseCatalog !== undefined ? { releaseCatalog: options.releaseCatalog } : {}),
    ...(options.deployedVersion !== undefined ? { deployedVersion: options.deployedVersion } : {}),
  });
  return {
    log,
    cloudflare,
    wrangler,
    verifier,
    executor,
    releaseCatalog: options.releaseCatalog,
    deployedVersion: options.deployedVersion,
  };
}

function assertNoSecrets(value: unknown, secrets: readonly string[] = ALL_SECRETS): void {
  const serialized = JSON.stringify(value);
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
  }
}

describe("DeploymentExecutor preflight planning", () => {
  it("performs only read-only preflight checks and returns a sanitized creation plan", async () => {
    const { log, cloudflare, wrangler, verifier, executor } = createRuntime({});

    const plan = await executor.preparePlan(baseRequest());

    expect(log).toEqual([
      "cloudflare.verifyToken",
      "cloudflare.checkAccount",
      "cloudflare.getWorker",
      "cloudflare.listD1Databases",
      "cloudflare.getWorkersDevOrigin",
      "wrangler.inspectWorkspace",
    ]);
    expect(cloudflare.createDatabaseCalls).toEqual([]);
    expect(wrangler.buildCount).toBe(0);
    expect(wrangler.deployInputs).toEqual([]);
    expect(verifier.inputs).toEqual([]);
    expect(plan).toMatchObject({
      worker: { name: "personal-ai-os", exists: false, action: "create" },
      database: { name: "personal-ai-os-db", exists: false, action: "create" },
      migrations: { files: ["0001_auth.sql", "0002_ai.sql"] },
      origin: TEST_ORIGIN,
      secrets: [WORKBENCH_PASSWORD_HASH_SECRET],
      approvalRequirements: [],
      warnings: [],
    });
    expect(plan.planId).toEqual(expect.any(String));
    expect(plan.planId.length).toBeGreaterThan(0);
    expect(Date.parse(plan.createdAt)).not.toBeNaN();
    assertNoSecrets(plan);
  });

  it("detects existing Worker and D1 database and requires explicit approval for both", async () => {
    const { executor } = createRuntime({
      workerExists: true,
      d1Databases: [{ id: "existing-db-id", name: "personal-ai-os-db" }],
    });

    const plan = await executor.preparePlan(baseRequest());

    expect(plan.worker).toEqual({ name: "personal-ai-os", exists: true, action: "update" });
    expect(plan.database).toEqual({
      name: "personal-ai-os-db",
      exists: true,
      id: "existing-db-id",
      action: "reuse",
    });
    expect(plan.approvalRequirements).toEqual([
      "update-existing-worker",
      "reuse-existing-database",
    ]);
    expect(plan.warnings).toHaveLength(2);
    assertNoSecrets(plan);
  });

  it("preflights an existing Worker whose script download is non-JSON", async () => {
    const fetchImpl: typeof fetch = async (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith("/user/tokens/verify")) {
        return jsonResponse({ success: true, result: { id: "token", status: "active" } });
      }
      if (url.endsWith(`/accounts/${TEST_ACCOUNT_ID}`)) {
        return jsonResponse({ success: true, result: { id: TEST_ACCOUNT_ID } });
      }
      if (url.endsWith(`/accounts/${TEST_ACCOUNT_ID}/workers/scripts/personal-ai-os`)) {
        return new Response("export default { fetch() { return new Response('ok'); } };", {
          status: 200,
          headers: { "Content-Type": "application/javascript" },
        });
      }
      if (url.endsWith(`/accounts/${TEST_ACCOUNT_ID}/d1/database`)) {
        return jsonResponse({ success: true, result: [] });
      }
      if (url.endsWith(`/accounts/${TEST_ACCOUNT_ID}/workers/subdomain`)) {
        return jsonResponse({ success: true, result: { subdomain: "test-subdomain" } });
      }
      throw new Error(`Unexpected request: ${url}`);
    };
    const executor = new DeploymentExecutor({
      cloudflare: new CloudflareApiAdapter({ fetch: fetchImpl }),
      wrangler: new MockWrangler({}),
      onlineVerifier: new MockOnlineVerifier({}),
    });

    const plan = await executor.preparePlan(baseRequest());

    expect(plan.worker).toEqual({ name: "personal-ai-os", exists: true, action: "update" });
    expect(plan.database).toEqual({ name: "personal-ai-os-db", exists: false, action: "create" });
    expect(plan.approvalRequirements).toEqual(["update-existing-worker"]);
    assertNoSecrets(plan);
  });

  it("fails preflight on duplicate D1 names without writing resources", async () => {
    const { cloudflare, wrangler, executor } = createRuntime({
      d1Databases: [
        { id: "db-1", name: "personal-ai-os-db" },
        { id: "db-2", name: "personal-ai-os-db" },
      ],
    });

    await expectSafeDeploymentError(() => executor.preparePlan(baseRequest()), {
      code: "RESOURCE_CONFLICT",
      secrets: ALL_SECRETS,
    });
    expect(cloudflare.createDatabaseCalls).toEqual([]);
    expect(wrangler.buildCount).toBe(0);
  });

  it("validates required input before any Cloudflare call", async () => {
    const { cloudflare, wrangler, executor } = createRuntime({});

    await expectSafeDeploymentError(() => executor.preparePlan(baseRequest({ accountId: "  " })), {
      code: "INVALID_INPUT",
      secrets: ALL_SECRETS,
    });
    await expectSafeDeploymentError(() => executor.preparePlan(baseRequest({ apiToken: "" })), {
      code: "INVALID_INPUT",
      secrets: ALL_SECRETS,
    });
    await expectSafeDeploymentError(
      () => executor.preparePlan(baseRequest({ workbenchPassword: "" })),
      { code: "INVALID_INPUT", secrets: ALL_SECRETS },
    );

    expect(cloudflare.calls).toEqual([]);
    expect(wrangler.calls).toEqual([]);
  });
});

describe("DeploymentExecutor confirmation and execution", () => {
  it("rejects execution without a matching explicit confirmed plan and required approvals", async () => {
    const { cloudflare, wrangler, executor } = createRuntime({
      workerExists: true,
      d1Databases: [{ id: "existing-db-id", name: "personal-ai-os-db" }],
    });

    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: "missing",
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "PLAN_NOT_FOUND", secrets: ALL_SECRETS },
    );

    const plan = await executor.preparePlan(baseRequest());
    const preflightCallCount = cloudflare.calls.length;

    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: "wrong-plan-id",
          confirmed: true,
          acceptedRequirements: ["update-existing-worker", "reuse-existing-database"],
        }),
      { code: "PLAN_MISMATCH", secrets: ALL_SECRETS },
    );
    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: false,
          acceptedRequirements: ["update-existing-worker", "reuse-existing-database"],
        }),
      { code: "CONFIRMATION_REQUIRED", secrets: ALL_SECRETS },
    );
    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: ["update-existing-worker"],
        }),
      { code: "CONFIRMATION_REQUIRED", secrets: ALL_SECRETS },
    );

    expect(cloudflare.calls).toHaveLength(preflightCallCount);
    expect(wrangler.buildCount).toBe(0);
  });

  it("reuses confirmed existing resources without creating or deleting them", async () => {
    const { log, cloudflare, wrangler, verifier, executor } = createRuntime({
      workerExists: true,
      d1Databases: [{ id: "existing-db-id", name: "personal-ai-os-db" }],
    });
    const plan = await executor.preparePlan(baseRequest());
    log.length = 0;

    const result = await executor.confirmAndExecute({
      planId: plan.planId,
      confirmed: true,
      acceptedRequirements: ["update-existing-worker", "reuse-existing-database"],
    });

    expect(log).toEqual([
      "wrangler.buildWorkspace",
      "wrangler.applyRemoteMigrations",
      "wrangler.deployWorkerAndAssets",
      `wrangler.putWorkerSecret:${WORKBENCH_PASSWORD_HASH_SECRET}`,
      "verifier.verify",
    ]);
    expect(cloudflare.createDatabaseCalls).toEqual([]);
    expect(wrangler.migrationInputs).toEqual([
      {
        accountId: TEST_ACCOUNT_ID,
        apiToken: TEST_API_TOKEN,
        databaseName: "personal-ai-os-db",
        databaseId: "existing-db-id",
      },
    ]);
    expect(wrangler.deployInputs[0]).toMatchObject({
      origin: TEST_ORIGIN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      databaseId: "existing-db-id",
      vars: {},
    });
    expect(wrangler.secretInputs).toHaveLength(1);
    const firstSecret = wrangler.secretInputs[0];
    expect(firstSecret?.name).toBe(WORKBENCH_PASSWORD_HASH_SECRET);
    expect(firstSecret?.value).not.toBe(TEST_WORKBENCH_PASSWORD);
    expect(await verifyPassword(TEST_WORKBENCH_PASSWORD, firstSecret?.value ?? "")).toBe(true);
    expect(verifier.inputs).toEqual([
      {
        origin: TEST_ORIGIN,
        workbenchPassword: TEST_WORKBENCH_PASSWORD,
      },
    ]);
    expect(result).toMatchObject({
      success: true,
      origin: TEST_ORIGIN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      appliedMigrations: ["0001_auth.sql", "0002_ai.sql"],
      secretsConfigured: [WORKBENCH_PASSWORD_HASH_SECRET],
    });
    const serialized = JSON.stringify(result);
    assertNoSecrets(result);
    expect(serialized).not.toContain(firstSecret?.value ?? "missing-hash");

    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: ["update-existing-worker", "reuse-existing-database"],
        }),
      { code: "PLAN_NOT_FOUND", secrets: ALL_SECRETS },
    );
  });

  it("creates D1, applies migrations, deploys, sets the password secret, and verifies", async () => {
    const { log, cloudflare, wrangler, verifier, executor } = createRuntime({});

    const plan = await executor.preparePlan(baseRequest());
    assertNoSecrets(plan);
    expect(plan.secrets).toEqual([WORKBENCH_PASSWORD_HASH_SECRET]);
    log.length = 0;

    const progress: Array<{ step: string; status: string }> = [];
    const result = await executor.confirmAndExecute(
      { planId: plan.planId, confirmed: true, acceptedRequirements: [] },
      {
        onProgress: (event) => {
          progress.push({ step: event.step, status: event.status });
          expect(JSON.stringify(event)).not.toContain(TEST_API_TOKEN);
          expect(JSON.stringify(event)).not.toContain(TEST_WORKBENCH_PASSWORD);
        },
      },
    );

    const createdId = "11111111-2222-3333-4444-555555555555";
    expect(cloudflare.createDatabaseCalls).toEqual([
      { accountId: TEST_ACCOUNT_ID, databaseName: "personal-ai-os-db" },
    ]);
    expect(log).toEqual([
      "wrangler.buildWorkspace",
      "cloudflare.createD1Database",
      "wrangler.applyRemoteMigrations",
      "wrangler.deployWorkerAndAssets",
      `wrangler.putWorkerSecret:${WORKBENCH_PASSWORD_HASH_SECRET}`,
      "verifier.verify",
    ]);
    expect(wrangler.migrationInputs[0]?.databaseId).toBe(createdId);
    expect(wrangler.deployInputs[0]).toEqual({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      databaseId: createdId,
      origin: TEST_ORIGIN,
      vars: {},
    });
    expect(wrangler.secretInputs.map((input) => input.name)).toEqual([
      WORKBENCH_PASSWORD_HASH_SECRET,
    ]);
    expect(
      await verifyPassword(TEST_WORKBENCH_PASSWORD, wrangler.secretInputs[0]?.value ?? ""),
    ).toBe(true);
    expect(verifier.inputs).toEqual([
      { origin: TEST_ORIGIN, workbenchPassword: TEST_WORKBENCH_PASSWORD },
    ]);
    expect(result).toMatchObject({
      success: true,
      appliedMigrations: ["0001_auth.sql", "0002_ai.sql"],
      secretsConfigured: [WORKBENCH_PASSWORD_HASH_SECRET],
    });
    assertNoSecrets(result);
    expect(JSON.stringify(result)).not.toContain(wrangler.secretInputs[0]?.value ?? "missing-hash");

    expect(progress).toEqual([
      { step: "build", status: "running" },
      { step: "build", status: "succeeded" },
      { step: "database", status: "running" },
      { step: "database", status: "succeeded" },
      { step: "migrations", status: "running" },
      { step: "migrations", status: "succeeded" },
      { step: "deploy", status: "running" },
      { step: "deploy", status: "succeeded" },
      { step: "secrets", status: "running" },
      { step: "secrets", status: "succeeded" },
      { step: "verify", status: "running" },
      { step: "verify", status: "succeeded" },
    ]);
  });

  it("stops subsequent steps on failure, keeps created resources, and never leaks secrets", async () => {
    const runtime = createRuntime({
      wrangler: {
        migrationsError: new Error(
          `migration failed with ${TEST_API_TOKEN} / ${TEST_WORKBENCH_PASSWORD}`,
        ),
      },
    });
    const plan = await runtime.executor.preparePlan(baseRequest());
    runtime.log.length = 0;

    const error = await expectSafeDeploymentError(
      () =>
        runtime.executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "MIGRATIONS_FAILED", secrets: ALL_SECRETS },
    );
    expect(error.step).toBe("migrations");
    expect(runtime.log).toEqual([
      "wrangler.buildWorkspace",
      "cloudflare.createD1Database",
      "wrangler.applyRemoteMigrations",
    ]);
    expect(runtime.cloudflare.createDatabaseCalls).toHaveLength(1);
    expect(
      runtime.cloudflare.d1Databases.some((database) => database.name === "personal-ai-os-db"),
    ).toBe(true);
    expect(runtime.wrangler.deployInputs).toEqual([]);
    expect(runtime.wrangler.secretInputs).toEqual([]);
    expect(runtime.verifier.inputs).toEqual([]);

    // The one-shot plan is consumed even when execution fails.
    await expectSafeDeploymentError(
      () =>
        runtime.executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "PLAN_NOT_FOUND", secrets: ALL_SECRETS },
    );
  });

  it("stops before resource creation when build fails", async () => {
    const { log, cloudflare, executor } = createRuntime({
      wrangler: { buildError: new Error(`build failed ${TEST_API_TOKEN}`) },
    });
    const plan = await executor.preparePlan(baseRequest());
    log.length = 0;

    const error = await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "BUILD_FAILED", secrets: ALL_SECRETS },
    );
    expect(error.step).toBe("build");
    expect(log).toEqual(["wrangler.buildWorkspace"]);
    expect(cloudflare.createDatabaseCalls).toEqual([]);
  });

  it("stops after deployment when secret configuration fails", async () => {
    const { log, wrangler, verifier, executor } = createRuntime({
      wrangler: {
        secretErrors: {
          [WORKBENCH_PASSWORD_HASH_SECRET]: new Error(
            `secret write failed ${TEST_WORKBENCH_PASSWORD}`,
          ),
        },
      },
    });
    const plan = await executor.preparePlan(baseRequest());
    log.length = 0;

    const error = await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "SECRET_SET_FAILED", secrets: ALL_SECRETS },
    );
    expect(error.step).toBe("secrets");
    expect(log).toEqual([
      "wrangler.buildWorkspace",
      "cloudflare.createD1Database",
      "wrangler.applyRemoteMigrations",
      "wrangler.deployWorkerAndAssets",
      `wrangler.putWorkerSecret:${WORKBENCH_PASSWORD_HASH_SECRET}`,
    ]);
    expect(wrangler.secretInputs).toHaveLength(1);
    expect(verifier.inputs).toEqual([]);
  });

  it("maps raw adapter failures to fixed safe messages", async () => {
    const { executor } = createRuntime({
      cloudflareFailures: {
        verifyToken: new Error(`raw upstream failure containing ${TEST_API_TOKEN}`),
      },
    });

    const error = await expectSafeDeploymentError(() => executor.preparePlan(baseRequest()), {
      code: "TOKEN_INVALID",
      secrets: ALL_SECRETS,
    });
    expect(error.message).toBe("Cloudflare token verification failed");
  });

  it("fails verification with sanitized failing check diagnostics and no secret leakage", async () => {
    const { log, executor } = createRuntime({
      verifierResult: {
        ok: false,
        checks: [
          { id: "frontend", ok: true },
          { id: "health", ok: true },
          { id: "auth-protection", ok: true },
          {
            id: "login",
            ok: false,
            url: `${TEST_ORIGIN}/api/v1/auth/login`,
            status: 503,
            detail: `login failed with HTTP 503 ${TEST_WORKBENCH_PASSWORD}`,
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
        ],
      },
    });
    const plan = await executor.preparePlan(baseRequest());
    log.length = 0;

    const error = await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "ONLINE_VERIFICATION_FAILED", secrets: ALL_SECRETS },
    );
    expect(error.message).toContain("Online verification failed");
    expect(error.message).toContain("login");
    expect(error.message).toContain(`${TEST_ORIGIN}/api/v1/auth/login`);
    expect(error.message).toContain("HTTP 503");
    expect(error.message).toContain("skipped: login failed");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain(TEST_WORKBENCH_PASSWORD);
    expect(log.at(-1)).toBe("verifier.verify");
  });

  it("clears pending state on cancellation", async () => {
    const { executor } = createRuntime({});
    const plan = await executor.preparePlan(baseRequest());
    executor.cancelPendingPlan();

    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "PLAN_NOT_FOUND", secrets: ALL_SECRETS },
    );
  });
});

describe("DeploymentExecutor version updates", () => {
  function createUpdateRuntime(
    options: {
      readonly currentManifest?: ReturnType<typeof createVersionedManifest> | undefined;
      readonly targetManifest?: ReturnType<typeof createVersionedManifest>;
      readonly targetMigrations?: ReadonlyMap<string, Uint8Array>;
      readonly versions?: readonly string[];
      readonly latest?: {
        readonly tag: string;
        readonly version: string;
        readonly commitSha: string;
        readonly notes: string;
      };
      readonly wrangler?: MockWranglerOptions;
      readonly verifierResult?: OnlineVerificationResult;
      readonly latestError?: Error;
      readonly deployedVersionError?: Error;
    } = {},
  ) {
    const currentManifest =
      "currentManifest" in options ? options.currentManifest : createVersionedManifest();
    const targetManifest = options.targetManifest ?? createVersionedManifest(TARGET_VERSION);
    const downloaded = createMockRelease({
      manifest: targetManifest,
      migrations: options.targetMigrations ?? new Map(),
    });
    const releaseCatalog = new MockReleaseCatalog({
      ...(currentManifest !== undefined ? { currentManifest } : {}),
      downloaded,
      ...(options.latest !== undefined ? { latest: options.latest } : {}),
      ...(options.latestError !== undefined ? { latestError: options.latestError } : {}),
    });
    const deployedVersion = new MockDeployedVersion({
      ...(options.versions !== undefined ? { versions: options.versions } : {}),
      ...(options.deployedVersionError !== undefined
        ? { error: options.deployedVersionError }
        : {}),
    });
    const runtime = createRuntime({
      workerExists: true,
      d1Databases: [{ id: "existing-db-id", name: "personal-ai-os-db" }],
      ...(options.wrangler !== undefined ? { wrangler: options.wrangler } : {}),
      ...(options.verifierResult !== undefined ? { verifierResult: options.verifierResult } : {}),
      releaseCatalog,
      deployedVersion,
    });
    return {
      ...runtime,
      currentManifest,
      targetManifest,
      downloaded,
      releaseCatalog,
      deployedVersion,
    };
  }

  function fullUpdateTarget(): {
    readonly manifest: ReturnType<typeof createVersionedManifest>;
    readonly migrations: Map<string, Uint8Array>;
  } {
    const added = addMigration(
      withAssetChange(withWorkerChange(createVersionedManifest(TARGET_VERSION))),
      "0002_update.sql",
      "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
    );
    const migrations = new Map<string, Uint8Array>([
      ["0001_init.sql", new TextEncoder().encode("CREATE TABLE items (id TEXT PRIMARY KEY);\n")],
      ["0002_update.sql", added.bytes],
    ]);
    return { manifest: added.manifest, migrations };
  }

  it("builds a read-only update plan from the deployed version and Release Manifest comparison", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
    });

    const plan: UpdatePlan = await runtime.executor.prepareUpdatePlan(baseRequest());

    expect(plan).toMatchObject({
      updateAvailable: true,
      origin: TEST_ORIGIN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      databaseId: "existing-db-id",
      currentVersion: "0.1.0",
      targetVersion: TARGET_VERSION,
      releaseNotes: "Release notes",
      requiredComponents: ["worker", "assets", "migrations"],
    });
    expect(plan.components.every((item) => item.changed && item.required)).toBe(true);
    expect(plan.migrationPreviews).toEqual([
      {
        name: "0002_update.sql",
        sql: "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
      },
    ]);
    expect(plan.actions.join("\n")).toContain("0002_update.sql");
    expect(plan.nonActions.join("\n")).toContain("不会重建或删除 D1 数据库");
    expect(plan.nonActions.join("\n")).toContain("不会重新设置工作台密码");

    expect(runtime.log).toEqual([
      "cloudflare.verifyToken",
      "cloudflare.checkAccount",
      "cloudflare.getWorker",
      "cloudflare.listD1Databases",
      "cloudflare.getWorkersDevOrigin",
    ]);
    expect(runtime.releaseCatalog.calls).toEqual([
      "getLatestRelease",
      `downloadRelease:v${TARGET_VERSION}`,
      "getReleaseManifest:0.1.0",
    ]);
    expect(runtime.deployedVersion.inputs).toEqual([{ origin: TEST_ORIGIN }]);
    expect(runtime.cloudflare.createDatabaseCalls).toEqual([]);
    expect(runtime.wrangler.calls).toEqual([]);
    expect(runtime.wrangler.buildCount).toBe(0);
    expect(runtime.verifier.inputs).toEqual([]);
    assertNoSecrets(plan);
  });

  it("reports up-to-date and newer deployed versions without downloading or changing resources", async () => {
    const upToDate = createUpdateRuntime({
      versions: ["0.2.0", "0.2.0"],
      latest: {
        tag: "v0.2.0",
        version: "0.2.0",
        commitSha: TARGET_COMMIT,
        notes: "No changes",
      },
      targetManifest: createVersionedManifest(TARGET_VERSION),
    });
    const upToDatePlan = await upToDate.executor.prepareUpdatePlan(baseRequest());
    expect(upToDatePlan.updateAvailable).toBe(false);
    expect(upToDatePlan.components.every((item) => !item.changed)).toBe(true);
    expect(upToDatePlan.actions.join("\n")).toContain("当前已是最新正式版本");
    expect(upToDate.releaseCatalog.calls).toEqual(["getLatestRelease"]);
    expect(upToDate.wrangler.calls).toEqual([]);
    expect(upToDate.cloudflare.createDatabaseCalls).toEqual([]);

    const newer = createUpdateRuntime({ versions: ["0.3.0", "0.3.0"] });
    const newerPlan = await newer.executor.prepareUpdatePlan(baseRequest());
    expect(newerPlan.updateAvailable).toBe(false);
    expect(newerPlan.warnings.join("\n")).toContain("不会执行降级更新");
    expect(newer.releaseCatalog.calls).toEqual(["getLatestRelease"]);
    expect(newer.wrangler.calls).toEqual([]);
  });

  it("treats an unavailable current manifest as unknown and marks all target components changed", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      currentManifest: undefined,
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
    });

    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());
    expect(plan.updateAvailable).toBe(true);
    expect(plan.components.every((item) => item.changed && item.required)).toBe(true);
    expect(plan.warnings.join("\n")).toContain("没有可用的 Release Manifest");
    expect(plan.requiredComponents).toEqual(["worker", "assets", "migrations"]);
    assertNoSecrets(plan);
  });

  it("requires existing Worker and D1 resources and never creates or rebuilds them", async () => {
    const missingWorker = createRuntime({
      workerExists: false,
      releaseCatalog: new MockReleaseCatalog({}),
      deployedVersion: new MockDeployedVersion({}),
    });
    await expectSafeDeploymentError(() => missingWorker.executor.prepareUpdatePlan(baseRequest()), {
      code: "UPDATE_NOT_AVAILABLE",
      secrets: ALL_SECRETS,
    });
    expect(missingWorker.cloudflare.createDatabaseCalls).toEqual([]);
    expect(missingWorker.wrangler.calls).toEqual([]);

    const missingDatabase = createRuntime({
      workerExists: true,
      d1Databases: [],
      releaseCatalog: new MockReleaseCatalog({}),
      deployedVersion: new MockDeployedVersion({}),
    });
    await expectSafeDeploymentError(
      () => missingDatabase.executor.prepareUpdatePlan(baseRequest()),
      { code: "UPDATE_NOT_AVAILABLE", secrets: ALL_SECRETS },
    );
    expect(missingDatabase.cloudflare.createDatabaseCalls).toEqual([]);
    expect(missingDatabase.wrangler.calls).toEqual([]);
  });

  it("fails safely when the deployed version, latest release, or release manifest is invalid", async () => {
    const versionError = createUpdateRuntime({
      deployedVersionError: new Error(`version read failed ${TEST_API_TOKEN}`),
    });
    const versionFailure = await expectSafeDeploymentError(
      () => versionError.executor.prepareUpdatePlan(baseRequest()),
      { code: "DEPLOYED_VERSION_UNAVAILABLE", secrets: ALL_SECRETS },
    );
    expect(versionFailure.message).not.toContain(TEST_API_TOKEN);
    expect(versionError.releaseCatalog.calls).toEqual([]);

    const latestError = createUpdateRuntime({
      latestError: new Error(`github failed ${TEST_API_TOKEN}`),
    });
    const latestFailure = await expectSafeDeploymentError(
      () => latestError.executor.prepareUpdatePlan(baseRequest()),
      { code: "UPDATE_CHECK_FAILED", secrets: ALL_SECRETS },
    );
    expect(latestFailure.message).not.toContain(TEST_API_TOKEN);

    const wrongWorker = createUpdateRuntime({
      targetManifest: {
        ...createVersionedManifest(TARGET_VERSION),
        worker: { ...createVersionedManifest(TARGET_VERSION).worker, name: "other-worker" },
      },
    });
    await expectSafeDeploymentError(() => wrongWorker.executor.prepareUpdatePlan(baseRequest()), {
      code: "UPDATE_INCOMPATIBLE",
      secrets: ALL_SECRETS,
    });
    expect(wrongWorker.wrangler.calls).toEqual([]);

    const wrongDatabase = createUpdateRuntime({
      targetManifest: {
        ...createVersionedManifest(TARGET_VERSION),
        runtime: {
          ...createVersionedManifest(TARGET_VERSION).runtime,
          database_name: "other-database",
        },
      },
    });
    await expectSafeDeploymentError(() => wrongDatabase.executor.prepareUpdatePlan(baseRequest()), {
      code: "UPDATE_INCOMPATIBLE",
      secrets: ALL_SECRETS,
    });
    expect(wrongDatabase.wrangler.calls).toEqual([]);
  });

  it("executes selected migrations before deploying the verified bundle and preserves secrets and D1", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
      versions: ["0.1.0", "0.2.0"],
    });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());

    const result = await runtime.executor.confirmAndExecuteUpdate({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["worker", "assets", "migrations"],
    });

    expect(result).toMatchObject({
      success: true,
      origin: TEST_ORIGIN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      currentVersion: "0.1.0",
      targetVersion: "0.2.0",
      finalVersion: "0.2.0",
    });
    expect(result.components).toEqual([
      {
        id: "worker",
        status: "updated",
        detail: "已使用 Release Bundle 更新 Worker 后端",
      },
      {
        id: "assets",
        status: "updated",
        detail: "已更新前端页面与 Static Assets",
      },
      {
        id: "migrations",
        status: "updated",
        detail: "已执行迁移：0002_update.sql",
        migrations: ["0002_update.sql"],
      },
    ]);
    expect(result.verification?.ok).toBe(true);
    expect(result.error).toBeUndefined();

    expect(runtime.wrangler.calls).toEqual(["applyReleaseMigrations", "deployRelease"]);
    expect(runtime.wrangler.buildCount).toBe(0);
    expect(runtime.wrangler.migrationInputs).toEqual([]);
    expect(runtime.wrangler.deployInputs).toEqual([]);
    expect(runtime.wrangler.secretInputs).toEqual([]);
    expect(runtime.cloudflare.createDatabaseCalls).toEqual([]);
    expect(runtime.cloudflare.calls).not.toContain("createD1Database");
    expect(runtime.wrangler.releaseMigrationInputs[0]).toMatchObject({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseId: "existing-db-id",
      manifest: target.manifest,
    });
    expect(runtime.wrangler.releaseMigrationInputs[0]?.migrations.has("0002_update.sql")).toBe(
      true,
    );
    expect(runtime.wrangler.releaseDeployInputs[0]).toMatchObject({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      databaseId: "existing-db-id",
      origin: TEST_ORIGIN,
      manifest: target.manifest,
    });
    expect(runtime.wrangler.releaseDeployInputs[0]?.vars).toMatchObject({
      APP_VERSION: "0.2.0",
      CORS_ORIGINS: TEST_ORIGIN,
      LOG_LEVEL: "info",
    });
    expect(runtime.verifier.inputs).toEqual([
      { origin: TEST_ORIGIN, workbenchPassword: TEST_WORKBENCH_PASSWORD },
    ]);
    expect(runtime.deployedVersion.inputs).toEqual([
      { origin: TEST_ORIGIN },
      { origin: TEST_ORIGIN },
    ]);
    assertNoSecrets(plan);
    assertNoSecrets(result);
  });

  it("stops before deployment when release migrations fail and marks app components skipped", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
      wrangler: { releaseMigrationsError: new Error(`migration failed ${TEST_API_TOKEN}`) },
    });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());

    const result = await runtime.executor.confirmAndExecuteUpdate({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["worker", "assets", "migrations"],
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "MIGRATIONS_FAILED" });
    expect(result.finalVersion).toBe("0.1.0");
    expect(result.components).toEqual([
      { id: "worker", status: "skipped", detail: "数据库迁移失败，未执行部署" },
      { id: "assets", status: "skipped", detail: "数据库迁移失败，未执行部署" },
      {
        id: "migrations",
        status: "failed",
        detail: "Database migration failed",
      },
    ]);
    expect(runtime.wrangler.calls).toEqual(["applyReleaseMigrations"]);
    expect(runtime.verifier.inputs).toEqual([]);
    expect(runtime.deployedVersion.inputs).toHaveLength(1);
    assertNoSecrets(result);
  });

  it("marks selected app components failed when release deployment fails", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
      wrangler: { releaseDeployError: new Error(`deploy failed ${TEST_API_TOKEN}`) },
    });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());

    const result = await runtime.executor.confirmAndExecuteUpdate({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["worker", "assets", "migrations"],
    });

    expect(result.success).toBe(false);
    expect(result.error).toMatchObject({ code: "DEPLOY_FAILED" });
    expect(result.finalVersion).toBe("0.1.0");
    expect(result.components).toEqual([
      { id: "worker", status: "failed", detail: "Release deployment failed" },
      { id: "assets", status: "failed", detail: "Release deployment failed" },
      {
        id: "migrations",
        status: "updated",
        detail: "已执行迁移：0002_update.sql",
        migrations: ["0002_update.sql"],
      },
    ]);
    expect(runtime.wrangler.calls).toEqual(["applyReleaseMigrations", "deployRelease"]);
    expect(runtime.verifier.inputs).toEqual([]);
    assertNoSecrets(result);
  });

  it("reports updated components with a verification failure and final version", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
      versions: ["0.1.0", "0.2.0"],
      verifierResult: {
        ok: false,
        checks: [
          { id: "frontend", ok: true },
          {
            id: "health",
            ok: false,
            status: 503,
            detail: "health check failed",
          },
          { id: "auth-protection", ok: true },
          { id: "login", ok: true },
          { id: "session", ok: true },
          { id: "logout", ok: true },
        ],
      },
    });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());

    const result = await runtime.executor.confirmAndExecuteUpdate({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["worker", "assets", "migrations"],
    });

    expect(result.success).toBe(false);
    expect(result.error?.code).toBe("ONLINE_VERIFICATION_FAILED");
    expect(result.error?.message).toContain("health");
    expect(result.finalVersion).toBe("0.2.0");
    expect(result.components.every((item) => item.status === "updated")).toBe(true);
    expect(result.verification?.ok).toBe(false);
    expect(runtime.wrangler.calls).toEqual(["applyReleaseMigrations", "deployRelease"]);
    assertNoSecrets(result);
  });

  it("allows updating coupled optional Worker and Assets without touching unchanged migrations", async () => {
    const targetManifest = withAssetChange(
      withWorkerChange(createVersionedManifest(TARGET_VERSION)),
    );
    const runtime = createUpdateRuntime({ targetManifest, versions: ["0.1.0", "0.2.0"] });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());
    expect(plan.requiredComponents).toEqual([]);
    expect(plan.components.find((item) => item.id === "worker")).toMatchObject({
      changed: true,
      required: false,
      requires: ["assets"],
    });
    expect(plan.components.find((item) => item.id === "migrations")).toMatchObject({
      changed: false,
      required: false,
    });

    await expectSafeDeploymentError(
      () =>
        runtime.executor.confirmAndExecuteUpdate({
          planId: plan.planId,
          confirmed: true,
          selectedComponents: ["worker"],
        }),
      { code: "UPDATE_INCOMPATIBLE", secrets: ALL_SECRETS },
    );
    expect(runtime.wrangler.calls).toEqual([]);

    const result = await runtime.executor.confirmAndExecuteUpdate({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["worker", "assets"],
    });
    expect(result.success).toBe(true);
    expect(result.finalVersion).toBe("0.2.0");
    expect(result.components).toEqual([
      {
        id: "worker",
        status: "updated",
        detail: "已使用 Release Bundle 更新 Worker 后端",
      },
      {
        id: "assets",
        status: "updated",
        detail: "已更新前端页面与 Static Assets",
      },
      {
        id: "migrations",
        status: "no-update",
        detail: "Release Manifest 未检测到变化",
      },
    ]);
    expect(runtime.wrangler.calls).toEqual(["deployRelease"]);
    expect(runtime.wrangler.releaseMigrationInputs).toEqual([]);
  });

  it("allows updating migrations alone when only migrations changed", async () => {
    const added = addMigration(
      createVersionedManifest(TARGET_VERSION),
      "0002_update.sql",
      "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
    );
    const runtime = createUpdateRuntime({
      targetManifest: added.manifest,
      targetMigrations: new Map([["0002_update.sql", added.bytes]]),
      versions: ["0.1.0", "0.1.0"],
    });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());
    expect(plan.requiredComponents).toEqual([]);
    expect(plan.components.find((item) => item.id === "migrations")).toMatchObject({
      changed: true,
      required: false,
    });

    const result = await runtime.executor.confirmAndExecuteUpdate({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["migrations"],
    });

    expect(result.success).toBe(true);
    expect(result.finalVersion).toBe("0.1.0");
    expect(result.components).toEqual([
      { id: "worker", status: "no-update", detail: "Release Manifest 未检测到变化" },
      { id: "assets", status: "no-update", detail: "Release Manifest 未检测到变化" },
      {
        id: "migrations",
        status: "updated",
        detail: "已执行迁移：0002_update.sql",
        migrations: ["0002_update.sql"],
      },
    ]);
    expect(runtime.wrangler.calls).toEqual(["applyReleaseMigrations"]);
    expect(runtime.wrangler.releaseDeployInputs).toEqual([]);
    expect(runtime.verifier.inputs).toHaveLength(1);
  });

  it("requires explicit confirmation and matching plan, and clears pending update on cancel", async () => {
    const target = fullUpdateTarget();
    const runtime = createUpdateRuntime({
      targetManifest: target.manifest,
      targetMigrations: target.migrations,
    });
    const plan = await runtime.executor.prepareUpdatePlan(baseRequest());

    await expectSafeDeploymentError(
      () =>
        runtime.executor.confirmAndExecuteUpdate({
          planId: plan.planId,
          confirmed: false,
          selectedComponents: ["worker", "assets", "migrations"],
        }),
      { code: "CONFIRMATION_REQUIRED", secrets: ALL_SECRETS },
    );
    await expectSafeDeploymentError(
      () =>
        runtime.executor.confirmAndExecuteUpdate({
          planId: "wrong-plan",
          confirmed: true,
          selectedComponents: ["worker", "assets", "migrations"],
        }),
      { code: "PLAN_MISMATCH", secrets: ALL_SECRETS },
    );
    expect(runtime.wrangler.calls).toEqual([]);

    runtime.executor.cancelPendingUpdatePlan();
    await expectSafeDeploymentError(
      () =>
        runtime.executor.confirmAndExecuteUpdate({
          planId: plan.planId,
          confirmed: true,
          selectedComponents: ["worker", "assets", "migrations"],
        }),
      { code: "PLAN_NOT_FOUND", secrets: ALL_SECRETS },
    );
    expect(runtime.wrangler.calls).toEqual([]);
  });
});

describe("DeploymentPlan type usability", () => {
  it("exposes only sanitized plan fields", () => {
    const keys: Array<keyof DeploymentPlan> = [
      "planId",
      "createdAt",
      "worker",
      "database",
      "migrations",
      "origin",
      "secrets",
      "approvalRequirements",
      "warnings",
    ];
    expect(keys).toHaveLength(9);
  });
});
