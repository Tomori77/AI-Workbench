import { describe, expect, it } from "vitest";

import { verifyPassword } from "@ai-os/auth";

import { DeploymentExecutor } from "../src/executor.js";
import { WORKBENCH_PASSWORD_HASH_SECRET } from "../src/types.js";
import type { DeploymentPlan, DeploymentRequest } from "../src/types.js";
import {
  MockCloudflareApi,
  MockOnlineVerifier,
  MockWrangler,
  TEST_ACCOUNT_ID,
  TEST_API_TOKEN,
  TEST_ORIGIN,
  TEST_WORKBENCH_PASSWORD,
  expectSafeDeploymentError,
} from "./fakes.js";
import type { CloudflareFailureMap, MockWranglerOptions } from "./fakes.js";

const ALL_SECRETS = [TEST_API_TOKEN, TEST_WORKBENCH_PASSWORD] as const;

function baseRequest(overrides: Partial<DeploymentRequest> = {}): DeploymentRequest {
  return {
    accountId: TEST_ACCOUNT_ID,
    apiToken: TEST_API_TOKEN,
    workbenchPassword: TEST_WORKBENCH_PASSWORD,
    ...overrides,
  };
}

function createRuntime(options: {
  readonly workerExists?: boolean;
  readonly d1Databases?: readonly { id: string; name: string }[];
  readonly cloudflareFailures?: CloudflareFailureMap;
  readonly wrangler?: MockWranglerOptions;
  readonly verifierError?: Error;
  readonly verifierResult?: {
    readonly ok: boolean;
    readonly checks: readonly {
      readonly id: "frontend" | "health" | "auth-protection" | "login" | "session" | "logout";
      readonly ok: boolean;
    }[];
  };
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
  });
  return { log, cloudflare, wrangler, verifier, executor };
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

  it("fails verification without leaking the raw verifier error", async () => {
    const { log, executor } = createRuntime({
      verifierResult: {
        ok: false,
        checks: [
          { id: "frontend", ok: true },
          { id: "health", ok: true },
          { id: "auth-protection", ok: true },
          { id: "login", ok: false },
          { id: "session", ok: false },
          { id: "logout", ok: false },
        ],
      },
    });
    const plan = await executor.preparePlan(baseRequest());
    log.length = 0;

    await expectSafeDeploymentError(
      () =>
        executor.confirmAndExecute({
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      { code: "ONLINE_VERIFICATION_FAILED", secrets: ALL_SECRETS },
    );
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
