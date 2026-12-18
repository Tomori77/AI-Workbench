import { afterEach, describe, expect, it } from "vitest";

import { DeploymentError } from "../src/errors.js";
import {
  startLocalExecutorServer,
  type EmbeddedStaticAssets,
  type LocalDeploymentExecutor,
  type LocalExecutorServer,
} from "../src/local-server.js";

const ACCESS_TOKEN = "sea-test-local-access-token";
const STATIC_ASSETS: EmbeddedStaticAssets = {
  "/": {
    contentType: "text/html; charset=utf-8",
    body: '<!doctype html><meta name="deploy-wizard-access-token" content="__DEPLOY_WIZARD_ACCESS_TOKEN__" /><script type="module" src="/ui/main.js"></script>',
  },
  "/index.html": {
    contentType: "text/html; charset=utf-8",
    body: '<!doctype html><meta name="deploy-wizard-access-token" content="__DEPLOY_WIZARD_ACCESS_TOKEN__" />',
  },
  "/ui/styles.css": { contentType: "text/css; charset=utf-8", body: "body { color: #111; }" },
  "/ui/main.js": { contentType: "text/javascript; charset=utf-8", body: "console.log('main');" },
  "/ui/app.js": { contentType: "text/javascript; charset=utf-8", body: "console.log('app');" },
};

function createStageOneExecutor(): LocalDeploymentExecutor {
  const unavailable = (): Promise<never> =>
    Promise.reject(new DeploymentError("NOT_IMPLEMENTED", "Stage 1 only", { httpStatus: 501 }));
  return {
    preparePlan: unavailable,
    confirmAndExecute: unavailable,
    cancelPendingPlan: () => undefined,
  };
}

let activeServer: LocalExecutorServer | undefined;

afterEach(async () => {
  if (activeServer !== undefined) {
    await activeServer.close();
    activeServer = undefined;
  }
});

describe("embedded SEA local server", () => {
  it("serves embedded UI assets with token injection and no filesystem dependency", async () => {
    const server = await startLocalExecutorServer({
      executor: createStageOneExecutor(),
      accessToken: ACCESS_TOKEN,
      staticAssets: STATIC_ASSETS,
    });
    activeServer = server;

    const htmlResponse = await fetch(`${server.url}/`);
    expect(htmlResponse.status).toBe(200);
    expect(htmlResponse.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await htmlResponse.text();
    expect(html).toContain(`content="${ACCESS_TOKEN}"`);
    expect(html).not.toContain("__DEPLOY_WIZARD_ACCESS_TOKEN__");

    for (const [path, contentType] of [
      ["/ui/styles.css", "text/css; charset=utf-8"],
      ["/ui/main.js", "text/javascript; charset=utf-8"],
      ["/ui/app.js", "text/javascript; charset=utf-8"],
    ] as const) {
      const response = await fetch(`${server.url}${path}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(contentType);
    }

    const unknown = await fetch(`${server.url}/ui/missing.js`);
    expect(unknown.status).toBe(404);
  });

  it("requires the local access token for protected endpoints", async () => {
    const server = await startLocalExecutorServer({
      executor: createStageOneExecutor(),
      accessToken: ACCESS_TOKEN,
      staticAssets: STATIC_ASSETS,
    });
    activeServer = server;

    const unauthorized = await fetch(`${server.url}/api/plan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        accountId: "account",
        apiToken: "token",
        workbenchPassword: "password",
      }),
    });
    expect(unauthorized.status).toBe(401);

    const authorized = await fetch(`${server.url}/api/plan`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-deploy-wizard-token": ACCESS_TOKEN,
      },
      body: JSON.stringify({
        accountId: "account",
        apiToken: "token",
        workbenchPassword: "password",
      }),
    });
    expect(authorized.status).toBe(501);
    expect(await authorized.json()).toMatchObject({
      error: { code: "NOT_IMPLEMENTED" },
    });
  });

  it("shuts down only after authenticated /api/shutdown", async () => {
    let shutdownCalls = 0;
    const server = await startLocalExecutorServer({
      executor: createStageOneExecutor(),
      accessToken: ACCESS_TOKEN,
      staticAssets: STATIC_ASSETS,
      onShutdown: () => {
        shutdownCalls += 1;
      },
    });
    activeServer = server;

    const unauthorized = await fetch(`${server.url}/api/shutdown`, { method: "POST" });
    expect(unauthorized.status).toBe(401);
    expect(shutdownCalls).toBe(0);

    const authorized = await fetch(`${server.url}/api/shutdown`, {
      method: "POST",
      headers: { "x-deploy-wizard-token": ACCESS_TOKEN },
    });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toEqual({ ok: true });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
    expect(shutdownCalls).toBe(1);
  });
});
