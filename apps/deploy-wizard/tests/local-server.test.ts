import { describe, expect, it } from "vitest";

import { DeploymentExecutor } from "../src/executor.js";
import { startLocalExecutorServer } from "../src/local-server.js";
import type { LocalExecutorServer } from "../src/local-server.js";
import {
  MockCloudflareApi,
  MockOnlineVerifier,
  MockWrangler,
  TEST_ACCOUNT_ID,
  TEST_API_TOKEN,
  TEST_WORKBENCH_PASSWORD,
} from "./fakes.js";
import type { DeploymentPlan } from "../src/types.js";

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
});
