import { describe, expect, it } from "vitest";

import { DeploymentExecutor } from "../src/executor.js";
import { startLocalExecutorServer } from "../src/local-server.js";
import type { LocalExecutorServer } from "../src/local-server.js";
import {
  MockCloudflareApi,
  MockDeployedVersion,
  MockOnlineVerifier,
  MockReleaseCatalog,
  MockWrangler,
  TEST_ACCOUNT_ID,
  TEST_API_TOKEN,
  TEST_WORKBENCH_PASSWORD,
  createMockRelease,
} from "./fakes.js";
import type { DeploymentPlan, UpdatePlan, UpdateResult } from "../src/types.js";
import {
  addMigration,
  createVersionedManifest,
  TARGET_VERSION,
  withAssetChange,
  withWorkerChange,
} from "./update-fixtures.js";

const SECRETS = [TEST_API_TOKEN, TEST_WORKBENCH_PASSWORD] as const;

function createExecutor(): DeploymentExecutor {
  return new DeploymentExecutor({
    cloudflare: new MockCloudflareApi({}),
    wrangler: new MockWrangler({}),
    onlineVerifier: new MockOnlineVerifier({}),
  });
}

async function jsonRequest(
  server: LocalExecutorServer,
  path: string,
  init: {
    readonly method?: string;
    readonly token?: string | null;
    readonly origin?: string;
    readonly body?: unknown;
    readonly rawBody?: string;
  } = {},
): Promise<{ readonly response: Response; readonly payload: unknown }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const token = init.token === undefined ? server.accessToken : init.token;
  if (token !== null) {
    headers["x-deploy-wizard-token"] = token;
  }
  if (init.origin !== undefined) {
    headers.Origin = init.origin;
  }
  const method = init.method ?? "POST";
  const body = init.rawBody ?? (init.body !== undefined ? JSON.stringify(init.body) : undefined);
  const response = await fetch(`${server.url}${path}`, {
    method,
    headers,
    ...(body !== undefined && method !== "GET" ? { body } : {}),
  });
  const payload: unknown = await response.json().catch(() => undefined);
  return { response, payload };
}

async function withServer(
  action: (server: LocalExecutorServer, executor: DeploymentExecutor) => Promise<void>,
): Promise<void> {
  const executor = createExecutor();
  const server = await startLocalExecutorServer({ executor });
  try {
    await action(server, executor);
  } finally {
    await server.close();
  }
}

describe("LocalDeploymentServer", () => {
  it("listens only on 127.0.0.1 with a per-run access token", async () => {
    await withServer(async (server) => {
      expect(server.url).toBe(`http://127.0.0.1:${server.port}`);
      expect(server.accessToken.length).toBeGreaterThanOrEqual(32);
    });
  });

  it("rejects missing/wrong access token, foreign origin, wrong method, and unknown paths", async () => {
    await withServer(async (server) => {
      await jsonRequest(server, "/api/plan", {
        token: null,
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        },
      }).then(({ response, payload }) => {
        expect(response.status).toBe(401);
        expect(JSON.stringify(payload)).not.toContain(TEST_API_TOKEN);
      });

      await jsonRequest(server, "/api/plan", {
        token: "wrong",
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        },
      }).then(({ response, payload }) => {
        expect(response.status).toBe(401);
        expect(JSON.stringify(payload)).not.toContain(TEST_API_TOKEN);
      });

      await jsonRequest(server, "/api/plan", {
        origin: "https://evil.example",
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        },
      }).then(({ response }) => {
        expect(response.status).toBe(403);
      });

      await jsonRequest(server, "/api/plan", {
        origin: server.url,
        method: "GET",
      }).then(({ response }) => {
        expect(response.status).toBe(405);
      });

      await jsonRequest(server, "/api/arbitrary-proxy", {
        body: { url: "https://api.cloudflare.com/client/v4/user/tokens/verify" },
      }).then(({ response }) => {
        expect(response.status).toBe(404);
      });
    });
  });

  it("rejects invalid, missing, and oversized JSON request bodies safely", async () => {
    await withServer(async (server) => {
      await jsonRequest(server, "/api/plan", {
        rawBody: "{ invalid-body-marker",
      }).then(({ response, payload }) => {
        expect(response.status).toBe(400);
        expect(JSON.stringify(payload)).not.toContain("invalid-body-marker");
      });

      await jsonRequest(server, "/api/plan", { rawBody: "[]" }).then(({ response }) => {
        expect(response.status).toBe(400);
      });

      await jsonRequest(server, "/api/plan", {
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
        },
      }).then(({ response, payload }) => {
        expect(response.status).toBe(400);
        expect(JSON.stringify(payload)).not.toContain(TEST_API_TOKEN);
      });

      const oversized = JSON.stringify({
        accountId: TEST_ACCOUNT_ID,
        apiToken: TEST_API_TOKEN,
        workbenchPassword: TEST_WORKBENCH_PASSWORD,
        padding: "x".repeat(70 * 1024),
      });
      await jsonRequest(server, "/api/plan", { rawBody: oversized }).then(({ response }) => {
        expect(response.status).toBe(413);
      });
    });
  });

  it("runs plan -> explicit confirmation -> deploy through the local HTTP API without leaking secrets", async () => {
    await withServer(async (server) => {
      const planResponse = await jsonRequest(server, "/api/plan", {
        origin: server.url,
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        },
      });
      expect(planResponse.response.status).toBe(200);
      const planPayload = planResponse.payload as { readonly plan: DeploymentPlan };
      const plan = planPayload.plan;
      expect(plan.worker.action).toBe("create");
      expect(plan.database.action).toBe("create");
      expect(plan.secrets).toEqual(["WORKBENCH_PASSWORD_HASH"]);
      for (const secret of SECRETS) {
        expect(JSON.stringify(planPayload)).not.toContain(secret);
      }

      const premature = await jsonRequest(server, "/api/deploy", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: false,
          acceptedRequirements: [],
        },
      });
      expect(premature.response.status).toBe(400);
      expect(premature.payload).toMatchObject({
        error: { code: "CONFIRMATION_REQUIRED" },
      });
      expect(JSON.stringify(planPayload)).not.toContain(TEST_WORKBENCH_PASSWORD);

      const deployResponse = await jsonRequest(server, "/api/deploy", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        },
      });
      expect(deployResponse.response.status).toBe(200);
      const resultPayload = deployResponse.payload as {
        readonly result: {
          readonly success: boolean;
          readonly origin: string;
          readonly secretsConfigured: readonly string[];
          readonly verification: { readonly ok: boolean };
        };
      };
      expect(resultPayload.result).toMatchObject({
        success: true,
        secretsConfigured: ["WORKBENCH_PASSWORD_HASH"],
        verification: { ok: true },
      });
      for (const secret of SECRETS) {
        expect(JSON.stringify(resultPayload)).not.toContain(secret);
      }
      expect(JSON.stringify(resultPayload)).not.toContain("pbkdf2");

      // The same plan cannot be replayed.
      const replay = await jsonRequest(server, "/api/deploy", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: true,
          acceptedRequirements: [],
        },
      });
      expect(replay.response.status).toBe(409);
      expect(replay.payload).toMatchObject({ error: { code: "PLAN_NOT_FOUND" } });
    });
  });

  it("supports cancel and clears pending one-shot state on server close", async () => {
    const executor = createExecutor();
    const server = await startLocalExecutorServer({ executor });
    try {
      const planResponse = await jsonRequest(server, "/api/plan", {
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        },
      });
      const plan = (planResponse.payload as { readonly plan: DeploymentPlan }).plan;
      const cancel = await jsonRequest(server, "/api/cancel", { body: {} });
      expect(cancel.response.status).toBe(200);
      const afterCancel = await jsonRequest(server, "/api/deploy", {
        body: { planId: plan.planId, confirmed: true, acceptedRequirements: [] },
      });
      expect(afterCancel.response.status).toBe(409);
      expect(afterCancel.payload).toMatchObject({ error: { code: "PLAN_NOT_FOUND" } });

      const anotherPlanResponse = await jsonRequest(server, "/api/plan", {
        body: {
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workbenchPassword: TEST_WORKBENCH_PASSWORD,
        },
      });
      const anotherPlan = (anotherPlanResponse.payload as { readonly plan: DeploymentPlan }).plan;
      await server.close();
      await expect(
        executor.confirmAndExecute({
          planId: anotherPlan.planId,
          confirmed: true,
          acceptedRequirements: [],
        }),
      ).rejects.toMatchObject({ code: "PLAN_NOT_FOUND" });
    } finally {
      await server.close().catch(() => undefined);
    }
  });

  it("runs update plan -> selection validation -> confirmed update without leaking secrets", async () => {
    const added = addMigration(
      withAssetChange(withWorkerChange(createVersionedManifest(TARGET_VERSION))),
      "0002_update.sql",
      "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
    );
    const targetManifest = added.manifest;
    const currentManifest = createVersionedManifest();
    const downloaded = createMockRelease({
      manifest: targetManifest,
      migrations: new Map([["0002_update.sql", added.bytes]]),
    });
    const releaseCatalog = new MockReleaseCatalog({ currentManifest, downloaded });
    const deployedVersion = new MockDeployedVersion({ versions: ["0.1.0", "0.2.0"] });
    const executor = new DeploymentExecutor({
      cloudflare: new MockCloudflareApi({
        workerExists: true,
        d1Databases: [{ id: "existing-db-id", name: "personal-ai-os-db" }],
      }),
      wrangler: new MockWrangler({}),
      onlineVerifier: new MockOnlineVerifier({}),
      releaseCatalog,
      deployedVersion,
    });
    const server = await startLocalExecutorServer({ executor });
    try {
      const body = {
        accountId: TEST_ACCOUNT_ID,
        apiToken: TEST_API_TOKEN,
        workbenchPassword: TEST_WORKBENCH_PASSWORD,
      };
      const unauthorized = await jsonRequest(server, "/api/update/plan", {
        token: null,
        body,
      });
      expect(unauthorized.response.status).toBe(401);
      expect(JSON.stringify(unauthorized.payload)).not.toContain(TEST_API_TOKEN);

      const badOrigin = await jsonRequest(server, "/api/update/plan", {
        origin: "https://evil.example",
        body,
      });
      expect(badOrigin.response.status).toBe(403);

      const planResponse = await jsonRequest(server, "/api/update/plan", {
        origin: server.url,
        body,
      });
      expect(planResponse.response.status).toBe(200);
      const plan = (planResponse.payload as { readonly plan: UpdatePlan }).plan;
      expect(plan).toMatchObject({
        updateAvailable: true,
        currentVersion: "0.1.0",
        targetVersion: "0.2.0",
        requiredComponents: ["worker", "assets", "migrations"],
      });
      for (const secret of SECRETS) {
        expect(JSON.stringify(planResponse.payload)).not.toContain(secret);
      }

      const premature = await jsonRequest(server, "/api/update/execute", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: false,
          selectedComponents: ["worker", "assets", "migrations"],
        },
      });
      expect(premature.response.status).toBe(400);
      expect(premature.payload).toMatchObject({ error: { code: "CONFIRMATION_REQUIRED" } });

      const invalidSelection = await jsonRequest(server, "/api/update/execute", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: true,
          selectedComponents: ["worker"],
        },
      });
      expect(invalidSelection.response.status).toBe(400);
      expect(invalidSelection.payload).toMatchObject({
        error: { code: "UPDATE_INCOMPATIBLE" },
      });
      for (const secret of SECRETS) {
        expect(JSON.stringify(invalidSelection.payload)).not.toContain(secret);
      }

      const unknownComponent = await jsonRequest(server, "/api/update/execute", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: true,
          selectedComponents: ["worker", "unknown"],
        },
      });
      expect(unknownComponent.response.status).toBe(400);
      expect(unknownComponent.payload).toMatchObject({ error: { code: "INVALID_INPUT" } });

      const executeResponse = await jsonRequest(server, "/api/update/execute", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: true,
          selectedComponents: ["worker", "assets", "migrations"],
        },
      });
      expect(executeResponse.response.status).toBe(200);
      const result = (executeResponse.payload as { readonly result: UpdateResult }).result;
      expect(result).toMatchObject({
        success: true,
        currentVersion: "0.1.0",
        targetVersion: "0.2.0",
        finalVersion: "0.2.0",
      });
      expect(result.components.every((component) => component.status === "updated")).toBe(true);
      for (const secret of SECRETS) {
        expect(JSON.stringify(executeResponse.payload)).not.toContain(secret);
      }

      const replay = await jsonRequest(server, "/api/update/execute", {
        origin: server.url,
        body: {
          planId: plan.planId,
          confirmed: true,
          selectedComponents: ["worker", "assets", "migrations"],
        },
      });
      expect(replay.response.status).toBe(409);
      expect(replay.payload).toMatchObject({ error: { code: "PLAN_NOT_FOUND" } });

      const nextPlanResponse = await jsonRequest(server, "/api/update/plan", { body });
      const nextPlan = (nextPlanResponse.payload as { readonly plan: UpdatePlan }).plan;
      const cancel = await jsonRequest(server, "/api/update/cancel", { body: {} });
      expect(cancel.response.status).toBe(200);
      expect(cancel.payload).toEqual({ ok: true });
      const afterCancel = await jsonRequest(server, "/api/update/execute", {
        body: {
          planId: nextPlan.planId,
          confirmed: true,
          selectedComponents: ["worker", "assets", "migrations"],
        },
      });
      expect(afterCancel.response.status).toBe(409);
      expect(afterCancel.payload).toMatchObject({ error: { code: "PLAN_NOT_FOUND" } });
    } finally {
      await server.close();
    }
  });
});
