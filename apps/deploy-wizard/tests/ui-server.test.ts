import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { DeploymentExecutor } from "../src/executor.js";
import { startLocalExecutorServer } from "../src/local-server.js";
import type { LocalExecutorServer } from "../src/local-server.js";
import { MockCloudflareApi, MockOnlineVerifier, MockWrangler } from "./fakes.js";

function createExecutor(): DeploymentExecutor {
  return new DeploymentExecutor({
    cloudflare: new MockCloudflareApi({}),
    wrangler: new MockWrangler({}),
    onlineVerifier: new MockOnlineVerifier({}),
  });
}

let activeServer: LocalExecutorServer | undefined;

afterEach(async () => {
  if (activeServer !== undefined) {
    await activeServer.close();
    activeServer = undefined;
  }
});

describe("Deployment wizard static UI serving", () => {
  it("serves the independent static page on 127.0.0.1 with token injection and strict browser headers", async () => {
    const server = await startLocalExecutorServer({ executor: createExecutor() });
    activeServer = server;

    const response = await fetch(`${server.url}/`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    const csp = response.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");

    const html = await response.text();
    expect(html).toContain(
      `<meta name="deploy-wizard-access-token" content="${server.accessToken}" />`,
    );
    expect(html).not.toContain("__DEPLOY_WIZARD_ACCESS_TOKEN__");
    expect(server.url).not.toContain(server.accessToken);
    expect(html).toContain('id="deploy-form"');
    expect(html).toContain('src="/ui/main.js"');
    expect(html).toContain('href="/ui/styles.css"');
    expect(html).not.toMatch(/(?:src|href)="https?:\/\//i);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("onclick=");
    expect(html).not.toContain("localStorage.setItem");
    expect(html).not.toContain("sessionStorage.setItem");

    const styles = await fetch(`${server.url}/ui/styles.css`);
    expect(styles.status).toBe(200);
    expect(styles.headers.get("content-type")).toBe("text/css; charset=utf-8");
    expect(styles.headers.get("cache-control")).toBe("no-store");
    const css = await styles.text();
    expect(css).not.toContain("@import");
    expect(css).not.toContain("url(");

    const mainScript = await fetch(`${server.url}/ui/main.js`);
    expect(mainScript.status).toBe(200);
    expect(mainScript.headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    expect(mainScript.headers.get("cache-control")).toBe("no-store");
    const mainJs = await mainScript.text();
    expect(mainJs).toContain("mountWizard");

    const appScript = await fetch(`${server.url}/ui/app.js`);
    expect(appScript.status).toBe(200);
    const appJs = await appScript.text();
    expect(appJs).toContain("/api/deploy");
    expect(appJs).toContain("/api/cancel");
    expect(appJs).not.toContain("localStorage");
    expect(appJs).not.toContain("sessionStorage");
    expect(appJs).not.toContain("indexedDB");
    expect(appJs).not.toContain("document.cookie");
    expect(appJs).not.toContain("console.");
    expect(appJs).not.toContain("https://api.cloudflare.com");
    expect(appJs).not.toContain('fetch("http');

    const missing = await fetch(`${server.url}/ui/unknown.js`);
    expect(missing.status).toBe(404);
    expect((await missing.json()) as unknown).toMatchObject({
      error: { code: "NOT_FOUND" },
    });

    const postPage = await fetch(`${server.url}/`, { method: "POST" });
    expect(postPage.status).toBe(405);
    expect(postPage.headers.get("allow")).toBe("GET");
  });

  it("keeps API authentication intact after static route handling", async () => {
    const server = await startLocalExecutorServer({ executor: createExecutor() });
    activeServer = server;

    const unauthorized = await fetch(`${server.url}/api/cancel`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unauthorized.status).toBe(401);

    const authorized = await fetch(`${server.url}/api/cancel`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-deploy-wizard-token": server.accessToken,
      },
      body: "{}",
    });
    expect(authorized.status).toBe(200);
    expect(await authorized.json()).toEqual({ ok: true });
  });

  it("keeps the source static files free of injected tokens and external resources", () => {
    const indexHtml = readFileSync(
      fileURLToPath(new URL("../static/index.html", import.meta.url)),
      "utf8",
    );
    const stylesCss = readFileSync(
      fileURLToPath(new URL("../static/styles.css", import.meta.url)),
      "utf8",
    );
    const appSource = readFileSync(
      fileURLToPath(new URL("../src/ui/app.ts", import.meta.url)),
      "utf8",
    );

    expect(indexHtml).toContain("__DEPLOY_WIZARD_ACCESS_TOKEN__");
    expect(indexHtml).not.toMatch(/(?:src|href)="https?:\/\//i);
    expect(indexHtml).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/i);
    expect(indexHtml).not.toMatch(/\son[a-z]+\s*=/i);
    expect(stylesCss).not.toContain("@import");
    expect(stylesCss).not.toContain("url(");
    expect(appSource).not.toContain("localStorage");
    expect(appSource).not.toContain("sessionStorage");
    expect(appSource).not.toContain("indexedDB");
    expect(appSource).not.toContain("document.cookie");
    expect(appSource).not.toContain("console.");
  });
});
