// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { mountWizard } from "../src/ui/app.js";
import type { WizardHandle } from "../src/ui/app.js";
import type { DeploymentPlan, DeploymentResult, UpdatePlan, UpdateResult } from "../src/types.js";

const INDEX_HTML = readFileSync(resolve(process.cwd(), "static/index.html"), "utf8");

const LOCAL_ACCESS_TOKEN = "local-wizard-access-token-ui-test";
const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const API_TOKEN = "cf-ui-test-token-never-render";
const WORKBENCH_PASSWORD = "workbench-password-ui-test";
const TEST_ORIGIN = "https://personal-ai-os.test.workers.dev";

interface CapturedRequest {
  readonly url: string;
  readonly init: RequestInit | undefined;
  readonly body: unknown;
  readonly headers: Headers;
}

type FetchHandler = (request: CapturedRequest) => Response | Promise<Response>;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFetch(handler: FetchHandler): {
  readonly fetchImpl: typeof fetch;
  readonly requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    let body: unknown;
    if (bodyText !== undefined) {
      try {
        body = JSON.parse(bodyText) as unknown;
      } catch {
        body = bodyText;
      }
    }
    const captured: CapturedRequest = {
      url,
      init,
      body,
      headers: new Headers(init?.headers),
    };
    requests.push(captured);
    return handler(captured);
  };
  return { fetchImpl, requests };
}

function makePlan(overrides: Partial<DeploymentPlan> = {}): DeploymentPlan {
  return {
    planId: "plan-ui-test-1",
    createdAt: "2026-12-18T00:00:00.000Z",
    worker: { name: "personal-ai-os", exists: false, action: "create" },
    database: { name: "personal-ai-os-db", exists: false, action: "create" },
    migrations: { files: ["0001_init.sql", "0002_auth.sql"] },
    origin: TEST_ORIGIN,
    secrets: ["WORKBENCH_PASSWORD_HASH"],
    approvalRequirements: [],
    warnings: [],
    ...overrides,
  };
}

function makeResult(overrides: Partial<DeploymentResult> = {}): DeploymentResult {
  return {
    success: true,
    origin: TEST_ORIGIN,
    workerName: "personal-ai-os",
    databaseName: "personal-ai-os-db",
    appliedMigrations: ["0001_init.sql", "0002_auth.sql"],
    secretsConfigured: ["WORKBENCH_PASSWORD_HASH"],
    verification: {
      ok: true,
      checks: [
        { id: "frontend", ok: true },
        { id: "health", ok: true },
        { id: "auth-protection", ok: true },
        { id: "login", ok: true },
        { id: "session", ok: true },
        { id: "logout", ok: true },
      ],
    },
    ...overrides,
  };
}

function makeUpdatePlan(overrides: Partial<UpdatePlan> = {}): UpdatePlan {
  return {
    planId: "update-plan-ui-test-1",
    createdAt: "2026-12-18T00:00:00.000Z",
    updateAvailable: true,
    origin: TEST_ORIGIN,
    workerName: "personal-ai-os",
    databaseName: "personal-ai-os-db",
    databaseId: "existing-db-id",
    currentVersion: "0.1.0",
    targetVersion: "0.2.0",
    releaseNotes: "## 更新说明\n\n- 修复线上验证\n- 新增版本更新",
    components: [
      {
        id: "worker",
        changed: true,
        required: true,
        requires: ["assets"],
        reason: "目标版本同时包含应用代码与数据库迁移",
        details: ["修改 Worker 模块：worker.js"],
      },
      {
        id: "assets",
        changed: true,
        required: true,
        requires: ["worker"],
        reason: "目标版本同时包含应用代码与数据库迁移",
        details: ["修改静态资源：/index.html"],
      },
      {
        id: "migrations",
        changed: true,
        required: true,
        requires: [],
        reason: "目标版本同时包含应用代码与数据库迁移",
        details: ["待执行数据库迁移：0002_update.sql"],
      },
    ],
    requiredComponents: ["worker", "assets", "migrations"],
    dependencyRules: [
      "Worker 后端与前端 Static Assets 由同一次 Wrangler deploy 原子发布，必须同时更新。",
      "目标版本同时包含应用代码与数据库迁移：Worker/前端与 D1 迁移必须一起更新，不能只更新其中一类。",
    ],
    migrationPreviews: [
      {
        name: "0002_update.sql",
        sql: "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
      },
    ],
    migrationImpact:
      "将在现有 D1 数据库上执行 1 个迁移文件（0002_update.sql）；不会重建数据库、删除数据或清空表。",
    actions: ["在现有 D1 数据库 personal-ai-os-db 上执行目标版本迁移：0002_update.sql"],
    nonActions: [
      "不会重建或删除 D1 数据库，不会清空现有数据。",
      "不会重新设置工作台密码，不会写入或修改 WORKBENCH_PASSWORD_HASH Secret。",
    ],
    warnings: [],
    ...overrides,
  };
}

function makeUpdateResult(overrides: Partial<UpdateResult> = {}): UpdateResult {
  return {
    success: true,
    origin: TEST_ORIGIN,
    workerName: "personal-ai-os",
    databaseName: "personal-ai-os-db",
    currentVersion: "0.1.0",
    targetVersion: "0.2.0",
    finalVersion: "0.2.0",
    components: [
      { id: "worker", status: "updated", detail: "已使用 Release Bundle 更新 Worker 后端" },
      { id: "assets", status: "updated", detail: "已更新前端页面与 Static Assets" },
      {
        id: "migrations",
        status: "updated",
        detail: "已执行迁移：0002_update.sql",
        migrations: ["0002_update.sql"],
      },
    ],
    verification: {
      ok: true,
      checks: [
        { id: "frontend", ok: true },
        { id: "health", ok: true },
        { id: "auth-protection", ok: true },
        { id: "login", ok: true },
        { id: "session", ok: true },
        { id: "logout", ok: true },
      ],
    },
    warnings: [],
    ...overrides,
  };
}

const handles: WizardHandle[] = [];

function setup(handler: FetchHandler): {
  readonly fetchImpl: typeof fetch;
  readonly requests: CapturedRequest[];
} {
  const parsed = new DOMParser().parseFromString(INDEX_HTML, "text/html");
  document.head.innerHTML = `<meta name="deploy-wizard-access-token" content="${LOCAL_ACCESS_TOKEN}" />`;
  document.body.innerHTML = parsed.body.innerHTML;
  const fake = createFetch(handler);
  handles.push(mountWizard(document, { fetch: fake.fetchImpl }));
  return fake;
}

function byId<T extends HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (element === null) {
    throw new Error(`Missing element: ${id}`);
  }
  return element as T;
}

function fillForm(
  options: {
    readonly accountId?: string;
    readonly apiToken?: string;
    readonly password?: string;
    readonly confirm?: string;
  } = {},
): void {
  byId<HTMLInputElement>("account-id").value = options.accountId ?? ACCOUNT_ID;
  byId<HTMLInputElement>("api-token").value = options.apiToken ?? API_TOKEN;
  byId<HTMLInputElement>("workbench-password").value = options.password ?? WORKBENCH_PASSWORD;
  byId<HTMLInputElement>("workbench-password-confirm").value =
    options.confirm ?? WORKBENCH_PASSWORD;
}

function submitPlan(): void {
  byId<HTMLFormElement>("deploy-form").dispatchEvent(
    new Event("submit", { bubbles: true, cancelable: true }),
  );
}

async function waitFor(assertion: () => void): Promise<void> {
  await vi.waitFor(assertion, { timeout: 1000, interval: 5 });
}

function assertSensitiveFieldsEmpty(): void {
  expect(byId<HTMLInputElement>("account-id").value).toBe("");
  expect(byId<HTMLInputElement>("api-token").value).toBe("");
  expect(byId<HTMLInputElement>("workbench-password").value).toBe("");
  expect(byId<HTMLInputElement>("workbench-password-confirm").value).toBe("");
}

afterEach(() => {
  while (handles.length > 0) {
    handles.pop()?.dispose();
  }
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.cookie = "";
  vi.restoreAllMocks();
});

describe("Deployment wizard page", () => {
  it("reads and removes the local access token meta, validates form input, and ignores browser storage", async () => {
    const storageSet = vi.spyOn(Storage.prototype, "setItem");
    const { requests } = setup(() => jsonResponse({ plan: makePlan() }));

    expect(document.querySelector('meta[name="deploy-wizard-access-token"]')).toBeNull();
    expect(document.getElementById("deepseek-api-key")).toBeNull();
    expect(document.getElementById("deepseek-models")).toBeNull();
    expect(document.getElementById("plan-ai")).toBeNull();
    expect(byId<HTMLElement>("form-section").textContent).toContain("工作台自行填写");
    expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    expect(byId<HTMLElement>("plan-section").hidden).toBe(true);

    submitPlan();
    expect(byId<HTMLDivElement>("alert").hidden).toBe(false);
    expect(byId<HTMLDivElement>("alert").textContent).toContain("请填写");
    expect(requests).toHaveLength(0);

    fillForm({ confirm: `${WORKBENCH_PASSWORD}-different` });
    submitPlan();
    expect(byId<HTMLDivElement>("alert").textContent).toContain("两次输入的工作台密码不一致");
    expect(requests).toHaveLength(0);

    fillForm();
    byId<HTMLButtonElement>("clear-form-button").click();
    assertSensitiveFieldsEmpty();
    expect(storageSet).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
  });

  it("sends preflight data, clears sensitive inputs, renders existing-resource approvals, and requires approval before deploy", async () => {
    const storageSet = vi.spyOn(Storage.prototype, "setItem");
    const plan = makePlan({
      worker: { name: "personal-ai-os", exists: true, action: "update" },
      database: {
        name: "personal-ai-os-db",
        exists: true,
        id: "existing-db-id",
        action: "reuse",
      },
      approvalRequirements: ["update-existing-worker", "reuse-existing-database"],
      warnings: ["An existing Worker with the same name was found; deployment will update it."],
    });
    const result = makeResult();
    const { requests } = setup((request) => {
      if (request.url === "/api/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/deploy") {
        return jsonResponse({ result });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    fillForm();
    submitPlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("plan-section").hidden).toBe(false);
    });

    expect(requests).toHaveLength(1);
    const planRequest = requests[0];
    expect(planRequest?.url).toBe("/api/plan");
    expect(planRequest?.init?.method).toBe("POST");
    expect(planRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(planRequest?.headers.get("content-type")).toBe("application/json");
    expect(planRequest?.url).not.toContain(API_TOKEN);
    expect(planRequest?.body).toEqual({
      accountId: ACCOUNT_ID,
      apiToken: API_TOKEN,
      workbenchPassword: WORKBENCH_PASSWORD,
    });

    assertSensitiveFieldsEmpty();
    expect(byId<HTMLElement>("plan-worker").textContent).toContain("已存在");
    expect(byId<HTMLElement>("plan-worker").textContent).toContain("更新");
    expect(byId<HTMLElement>("plan-database").textContent).toContain("复用");
    expect(byId<HTMLElement>("plan-database").textContent).toContain("existing-db-id");
    expect(byId<HTMLElement>("plan-warnings").textContent).toContain("existing Worker");
    expect(byId<HTMLElement>("plan-secrets").textContent).toContain("WORKBENCH_PASSWORD_HASH");
    expect(byId<HTMLElement>("plan-secrets").textContent).not.toContain("DEEPSEEK");

    const approvals = Array.from(
      byId<HTMLDivElement>("plan-approvals").querySelectorAll<HTMLInputElement>(
        "input[data-requirement]",
      ),
    );
    expect(approvals.map((input) => input.dataset.requirement)).toEqual([
      "update-existing-worker",
      "reuse-existing-database",
    ]);
    const deployButton = byId<HTMLButtonElement>("deploy-button");
    const confirm = byId<HTMLInputElement>("confirm-plan");
    expect(deployButton.disabled).toBe(true);

    confirm.checked = true;
    confirm.dispatchEvent(new Event("change", { bubbles: true }));
    expect(deployButton.disabled).toBe(true);

    approvals[0]!.checked = true;
    approvals[0]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(deployButton.disabled).toBe(true);

    approvals[1]!.checked = true;
    approvals[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(deployButton.disabled).toBe(false);

    approvals[1]!.checked = false;
    approvals[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    expect(deployButton.disabled).toBe(true);

    approvals[1]!.checked = true;
    approvals[1]!.dispatchEvent(new Event("change", { bubbles: true }));
    deployButton.click();
    await waitFor(() => {
      expect(byId<HTMLElement>("result-section").hidden).toBe(false);
    });

    expect(requests).toHaveLength(2);
    const deployRequest = requests[1];
    expect(deployRequest?.url).toBe("/api/deploy");
    expect(deployRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(deployRequest?.body).toEqual({
      planId: plan.planId,
      confirmed: true,
      acceptedRequirements: ["update-existing-worker", "reuse-existing-database"],
    });
    expect(JSON.stringify(deployRequest?.body)).not.toContain(API_TOKEN);
    expect(JSON.stringify(deployRequest?.body)).not.toContain(WORKBENCH_PASSWORD);

    expect(byId<HTMLElement>("result-title").textContent).toBe("部署成功");
    expect(byId<HTMLAnchorElement>("result-origin").textContent).toBe(TEST_ORIGIN);
    expect(byId<HTMLAnchorElement>("result-origin").getAttribute("href")).toBe(TEST_ORIGIN);
    expect(byId<HTMLElement>("revoke-reminder").hidden).toBe(false);
    expect(byId<HTMLElement>("revoke-reminder").textContent).toContain("撤销");
    expect(byId<HTMLElement>("plan-section").hidden).toBe(true);
    for (const item of Array.from(
      byId<HTMLOListElement>("progress-steps").querySelectorAll<HTMLLIElement>("li[data-step]"),
    )) {
      expect(item.dataset.state).toBe("done");
    }
    expect(document.body.textContent).not.toContain(API_TOKEN);
    expect(document.body.textContent).not.toContain(WORKBENCH_PASSWORD);

    byId<HTMLButtonElement>("clear-state-button").click();
    expect(byId<HTMLElement>("result-section").hidden).toBe(true);
    expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    assertSensitiveFieldsEmpty();
    expect(storageSet).not.toHaveBeenCalled();
  });

  it("cancels a pending plan through /api/cancel and clears form, plan, and sensitive state", async () => {
    const plan = makePlan();
    const { requests } = setup((request) => {
      if (request.url === "/api/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/cancel") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    fillForm();
    submitPlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("plan-section").hidden).toBe(false);
    });
    expect(byId<HTMLElement>("form-section").hidden).toBe(true);

    byId<HTMLButtonElement>("cancel-plan-button").click();
    await waitFor(() => {
      expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    });

    expect(requests).toHaveLength(2);
    expect(requests[1]?.url).toBe("/api/cancel");
    expect(requests[1]?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(requests[1]?.body).toEqual({});
    expect(byId<HTMLElement>("plan-section").hidden).toBe(true);
    expect(byId<HTMLElement>("progress-section").hidden).toBe(true);
    expect(byId<HTMLElement>("result-section").hidden).toBe(true);
    expect(byId<HTMLDivElement>("alert").dataset.kind).toBe("info");
    expect(byId<HTMLDivElement>("alert").textContent).toContain("已取消");
    assertSensitiveFieldsEmpty();
  });

  it("shows progress while deploy is pending and maps a failed deploy step with sanitized errors", async () => {
    let resolveDeploy: ((response: Response) => void) | undefined;
    const plan = makePlan();
    const { requests } = setup((request) => {
      if (request.url === "/api/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/deploy") {
        return new Promise<Response>((resolvePromise) => {
          resolveDeploy = resolvePromise;
        });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    fillForm();
    submitPlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("plan-section").hidden).toBe(false);
    });
    const confirm = byId<HTMLInputElement>("confirm-plan");
    confirm.checked = true;
    confirm.dispatchEvent(new Event("change", { bubbles: true }));
    byId<HTMLButtonElement>("deploy-button").click();
    await waitFor(() => {
      expect(byId<HTMLElement>("progress-section").hidden).toBe(false);
    });

    expect(requests[1]?.body).toEqual({
      planId: plan.planId,
      confirmed: true,
      acceptedRequirements: [],
    });
    expect(byId<HTMLElement>("progress-status").textContent).toContain("部署执行中");
    expect(byId<HTMLElement>("plan-section").hidden).toBe(true);
    expect(byId<HTMLButtonElement>("deploy-button").disabled).toBe(true);

    resolveDeploy?.(
      jsonResponse(
        {
          error: { code: "MIGRATIONS_FAILED", message: "Remote D1 migration failed" },
        },
        500,
      ),
    );
    await waitFor(() => {
      expect(byId<HTMLElement>("result-section").hidden).toBe(false);
    });

    expect(requests).toHaveLength(2);
    expect(byId<HTMLElement>("result-title").textContent).toBe("部署失败");
    expect(byId<HTMLElement>("result-message").textContent).toBe("Remote D1 migration failed");
    expect(byId<HTMLElement>("result-code").textContent).toBe("MIGRATIONS_FAILED");
    expect(byId<HTMLElement>("result-origin-box").hidden).toBe(true);
    expect(byId<HTMLElement>("revoke-reminder").hidden).toBe(false);

    const stepState = (step: string): string | undefined =>
      byId<HTMLOListElement>("progress-steps").querySelector<HTMLLIElement>(
        `li[data-step="${step}"]`,
      )?.dataset.state;
    expect(stepState("build")).toBe("done");
    expect(stepState("database")).toBe("done");
    expect(stepState("migrations")).toBe("failed");
    expect(stepState("deploy")).toBe("skipped");
    expect(stepState("secrets")).toBe("skipped");
    expect(stepState("verify")).toBe("skipped");
    assertSensitiveFieldsEmpty();

    byId<HTMLButtonElement>("clear-state-button").click();
    expect(byId<HTMLElement>("result-section").hidden).toBe(true);
    expect(byId<HTMLElement>("progress-section").hidden).toBe(true);
    expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    assertSensitiveFieldsEmpty();
  });

  it("clears sensitive inputs and shows a safe message on preflight or network failure", async () => {
    const { requests } = setup((request) => {
      if (request.url === "/api/plan") {
        return jsonResponse(
          {
            error: { code: "TOKEN_INVALID", message: "Cloudflare API token is invalid or expired" },
          },
          400,
        );
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    fillForm();
    submitPlan();
    await waitFor(() => {
      expect(byId<HTMLDivElement>("alert").hidden).toBe(false);
      expect(byId<HTMLDivElement>("alert").textContent).toContain("invalid or expired");
    });
    expect(requests).toHaveLength(1);
    assertSensitiveFieldsEmpty();
    expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    expect(byId<HTMLElement>("plan-section").hidden).toBe(true);
    expect(document.body.textContent).not.toContain(API_TOKEN);
    expect(document.body.textContent).not.toContain(WORKBENCH_PASSWORD);

    const network = setup(() => {
      throw new Error(`network failure ${API_TOKEN}`);
    });
    fillForm();
    submitPlan();
    await waitFor(() => {
      expect(byId<HTMLDivElement>("alert").textContent).toContain("无法连接本地部署执行器");
    });
    expect(network.requests).toHaveLength(1);
    assertSensitiveFieldsEmpty();
    expect(document.body.textContent).not.toContain(API_TOKEN);
  });

  it("sends an authenticated shutdown request when the close button is clicked", async () => {
    const { requests } = setup(() => jsonResponse({ ok: true }));

    byId<HTMLButtonElement>("shutdown-wizard-button").click();
    await waitFor(() => {
      expect(requests.some((request) => request.url === "/api/shutdown")).toBe(true);
    });
    const shutdownRequest = requests.find((request) => request.url === "/api/shutdown");
    expect(shutdownRequest?.init?.method).toBe("POST");
    expect(shutdownRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(byId<HTMLDivElement>("alert").textContent).toContain("正在退出");
  });

  it("cancels a pending plan when the page is hidden or closed", async () => {
    const plan = makePlan();
    const { requests } = setup((request) => {
      if (request.url === "/api/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/cancel") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    fillForm();
    submitPlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("plan-section").hidden).toBe(false);
    });
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(() => {
      expect(requests.some((request) => request.url === "/api/cancel")).toBe(true);
    });
    const cancelRequest = requests.find((request) => request.url === "/api/cancel");
    expect(cancelRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(cancelRequest?.init?.keepalive).toBe(true);
    assertSensitiveFieldsEmpty();
  });
});

describe("Version update UI", () => {
  function fillUpdateForm(): void {
    byId<HTMLInputElement>("update-account-id").value = ACCOUNT_ID;
    byId<HTMLInputElement>("update-api-token").value = API_TOKEN;
    byId<HTMLInputElement>("update-workbench-password").value = WORKBENCH_PASSWORD;
  }

  function submitUpdatePlan(): void {
    byId<HTMLFormElement>("update-form").dispatchEvent(
      new Event("submit", { bubbles: true, cancelable: true }),
    );
  }

  function assertUpdateSensitiveFieldsEmpty(): void {
    expect(byId<HTMLInputElement>("update-account-id").value).toBe("");
    expect(byId<HTMLInputElement>("update-api-token").value).toBe("");
    expect(byId<HTMLInputElement>("update-workbench-password").value).toBe("");
  }

  it("switches between deploy and update modes without browser storage", async () => {
    const storageSet = vi.spyOn(Storage.prototype, "setItem");
    setup(() => jsonResponse({ ok: true }));

    expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    expect(byId<HTMLElement>("update-form-section").hidden).toBe(true);

    byId<HTMLButtonElement>("mode-update-button").click();
    expect(byId<HTMLElement>("update-form-section").hidden).toBe(false);
    expect(byId<HTMLElement>("form-section").hidden).toBe(true);
    expect(byId<HTMLButtonElement>("mode-update-button").dataset.active).toBe("true");

    byId<HTMLButtonElement>("mode-deploy-button").click();
    expect(byId<HTMLElement>("form-section").hidden).toBe(false);
    expect(byId<HTMLElement>("update-form-section").hidden).toBe(true);
    expect(storageSet).not.toHaveBeenCalled();
    expect(document.cookie).toBe("");
  });

  it("renders an update plan, locks required components, and executes only after confirmation", async () => {
    const plan = makeUpdatePlan();
    const result = makeUpdateResult();
    const { requests } = setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/update/execute") {
        return jsonResponse({ result });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    submitUpdatePlan();
    expect(byId<HTMLDivElement>("alert").hidden).toBe(false);
    expect(requests).toHaveLength(0);

    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-plan-section").hidden).toBe(false);
    });

    expect(requests).toHaveLength(1);
    const planRequest = requests[0];
    expect(planRequest?.url).toBe("/api/update/plan");
    expect(planRequest?.init?.method).toBe("POST");
    expect(planRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(planRequest?.body).toEqual({
      accountId: ACCOUNT_ID,
      apiToken: API_TOKEN,
      workbenchPassword: WORKBENCH_PASSWORD,
    });
    assertUpdateSensitiveFieldsEmpty();

    expect(byId<HTMLElement>("update-current-version").textContent).toBe("0.1.0");
    expect(byId<HTMLElement>("update-target-version").textContent).toBe("0.2.0");
    expect(byId<HTMLElement>("update-release-notes").textContent).toContain("修复线上验证");
    expect(byId<HTMLElement>("update-origin").textContent).toBe(TEST_ORIGIN);
    expect(byId<HTMLElement>("update-resources").textContent).toContain("existing-db-id");
    expect(byId<HTMLElement>("update-migration-impact").textContent).toContain("0002_update.sql");
    expect(byId<HTMLElement>("update-migration-previews").textContent).toContain(
      "CREATE TABLE notes",
    );
    expect(byId<HTMLElement>("update-actions").textContent).toContain("0002_update.sql");
    expect(byId<HTMLElement>("update-non-actions").textContent).toContain(
      "不会重建或删除 D1 数据库",
    );
    expect(byId<HTMLElement>("update-dependencies").textContent).toContain("必须同时更新");
    expect(byId<HTMLElement>("update-required-components").textContent).toBe(
      "Worker 后端、前端页面和 Static Assets、D1 数据库迁移",
    );
    expect(byId<HTMLElement>("update-selected-components").textContent).toContain(
      "将要更新的组件：Worker 后端、前端页面和 Static Assets、D1 数据库迁移",
    );

    const componentCards = Array.from(
      byId<HTMLDivElement>("update-components").querySelectorAll<HTMLElement>(".update-component"),
    );
    expect(componentCards.map((card) => card.dataset.component)).toEqual([
      "worker",
      "assets",
      "migrations",
    ]);
    expect(componentCards.every((card) => card.dataset.changed === "true")).toBe(true);
    expect(byId<HTMLDivElement>("update-components").textContent).toContain("必须更新");
    expect(byId<HTMLDivElement>("update-components").textContent).toContain("必需");
    expect(byId<HTMLDivElement>("update-components").textContent).toContain("worker.js");

    const checkboxes = Array.from(
      byId<HTMLDivElement>("update-components").querySelectorAll<HTMLInputElement>(
        'input[type="checkbox"]',
      ),
    );
    expect(checkboxes).toHaveLength(3);
    expect(checkboxes.every((checkbox) => checkbox.checked && checkbox.disabled)).toBe(true);

    const executeButton = byId<HTMLButtonElement>("update-execute-button");
    expect(executeButton.disabled).toBe(true);
    const confirm = byId<HTMLInputElement>("update-confirm-plan");
    confirm.checked = true;
    confirm.dispatchEvent(new Event("change", { bubbles: true }));
    expect(executeButton.disabled).toBe(false);

    executeButton.click();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-result-section").hidden).toBe(false);
    });

    expect(requests).toHaveLength(2);
    const executeRequest = requests[1];
    expect(executeRequest?.url).toBe("/api/update/execute");
    expect(executeRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(executeRequest?.body).toEqual({
      planId: plan.planId,
      confirmed: true,
      selectedComponents: ["worker", "assets", "migrations"],
    });
    expect(JSON.stringify(executeRequest?.body)).not.toContain(API_TOKEN);
    expect(JSON.stringify(executeRequest?.body)).not.toContain(WORKBENCH_PASSWORD);

    expect(byId<HTMLElement>("update-result-title").textContent).toBe("版本更新成功");
    expect(byId<HTMLElement>("update-final-version").textContent).toBe("0.2.0");
    expect(byId<HTMLElement>("update-result-components").textContent).toContain("已更新");
    expect(byId<HTMLElement>("update-verification").textContent).toContain("前端页面: 通过");
    expect(byId<HTMLElement>("update-revoke-reminder").hidden).toBe(false);
    expect(document.body.textContent).not.toContain(API_TOKEN);
    expect(document.body.textContent).not.toContain(WORKBENCH_PASSWORD);

    byId<HTMLButtonElement>("update-clear-state-button").click();
    expect(byId<HTMLElement>("update-result-section").hidden).toBe(true);
    expect(byId<HTMLElement>("update-form-section").hidden).toBe(false);
    assertUpdateSensitiveFieldsEmpty();
  });

  it("shows unchanged components as 无需更新 and optional components as selectable", async () => {
    const plan = makeUpdatePlan({
      components: [
        {
          id: "worker",
          changed: true,
          required: false,
          requires: ["assets"],
          reason:
            "Worker 后端与前端 Static Assets 由同一次 Wrangler deploy 原子发布，必须同时更新。",
          details: ["修改 Worker 模块：worker.js"],
        },
        {
          id: "assets",
          changed: true,
          required: false,
          requires: ["worker"],
          reason:
            "Worker 后端与前端 Static Assets 由同一次 Wrangler deploy 原子发布，必须同时更新。",
          details: ["修改静态资源：/index.html"],
        },
        {
          id: "migrations",
          changed: false,
          required: false,
          requires: [],
          details: ["Release Manifest 中数据库迁移未变化。"],
        },
      ],
      requiredComponents: [],
      dependencyRules: [
        "Worker 后端与前端 Static Assets 由同一次 Wrangler deploy 原子发布，必须同时更新。",
      ],
      migrationPreviews: [],
      migrationImpact: "目标版本没有新的数据库迁移，不会执行 D1 迁移。",
      actions: ["使用已校验的 Release Bundle 更新 Worker 后端。"],
    });
    const { requests } = setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse({ plan });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-plan-section").hidden).toBe(false);
    });

    expect(byId<HTMLDivElement>("update-components").textContent).toContain("无需更新");
    expect(byId<HTMLDivElement>("update-components").textContent).toContain("可选更新");
    const workerBadges = Array.from(
      byId<HTMLDivElement>("update-components").querySelectorAll<HTMLElement>(
        '.update-component[data-component="worker"] .badge',
      ),
    ).map((badge) => badge.textContent);
    expect(workerBadges).toEqual(["可选更新"]);
    const migrationsBadges = Array.from(
      byId<HTMLDivElement>("update-components").querySelectorAll<HTMLElement>(
        '.update-component[data-component="migrations"] .badge',
      ),
    ).map((badge) => badge.textContent);
    expect(migrationsBadges).toEqual(["无需更新"]);

    const checkbox = (id: string): HTMLInputElement =>
      byId<HTMLDivElement>("update-components").querySelector<HTMLInputElement>(
        `input[data-component="${id}"]`,
      ) as HTMLInputElement;
    const worker = checkbox("worker");
    const assets = checkbox("assets");
    const migrations = checkbox("migrations");
    expect(worker.checked).toBe(true);
    expect(worker.disabled).toBe(false);
    expect(assets.checked).toBe(true);
    expect(migrations.checked).toBe(false);
    expect(migrations.disabled).toBe(true);

    const executeButton = byId<HTMLButtonElement>("update-execute-button");
    const confirm = byId<HTMLInputElement>("update-confirm-plan");
    confirm.checked = true;
    confirm.dispatchEvent(new Event("change", { bubbles: true }));
    expect(executeButton.disabled).toBe(false);

    worker.checked = false;
    worker.dispatchEvent(new Event("change", { bubbles: true }));
    expect(byId<HTMLElement>("update-selection-hint").hidden).toBe(false);
    expect(byId<HTMLElement>("update-selection-hint").textContent).toContain("必须同时选择");
    expect(byId<HTMLElement>("update-selected-components").textContent).toContain(
      "将要更新的组件：前端页面和 Static Assets",
    );
    expect(executeButton.disabled).toBe(true);

    worker.checked = true;
    worker.dispatchEvent(new Event("change", { bubbles: true }));
    expect(byId<HTMLElement>("update-selection-hint").hidden).toBe(true);
    expect(executeButton.disabled).toBe(false);

    assets.checked = false;
    assets.dispatchEvent(new Event("change", { bubbles: true }));
    expect(executeButton.disabled).toBe(true);
    expect(requests).toHaveLength(1);
  });

  it("shows per-component failures and skipped states without leaking secrets", async () => {
    const plan = makeUpdatePlan();
    const result = makeUpdateResult({
      success: false,
      finalVersion: "0.1.0",
      components: [
        { id: "worker", status: "skipped", detail: "数据库迁移失败，未执行部署" },
        { id: "assets", status: "skipped", detail: "数据库迁移失败，未执行部署" },
        { id: "migrations", status: "failed", detail: "Database migration failed" },
      ],
      verification: undefined,
      error: { code: "MIGRATIONS_FAILED", message: "Database migration failed" },
    });
    setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/update/execute") {
        return jsonResponse({ result });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-plan-section").hidden).toBe(false);
    });
    const confirm = byId<HTMLInputElement>("update-confirm-plan");
    confirm.checked = true;
    confirm.dispatchEvent(new Event("change", { bubbles: true }));
    byId<HTMLButtonElement>("update-execute-button").click();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-result-section").hidden).toBe(false);
    });

    expect(byId<HTMLElement>("update-result-title").textContent).toBe("版本更新失败");
    expect(byId<HTMLElement>("update-result-code").textContent).toBe("MIGRATIONS_FAILED");
    expect(byId<HTMLElement>("update-result-components").textContent).toContain("已跳过");
    expect(byId<HTMLElement>("update-result-components").textContent).toContain("更新失败");
    expect(byId<HTMLElement>("update-final-version").textContent).toBe("0.1.0");
    expect(byId<HTMLElement>("update-verification-block").hidden).toBe(true);
    assertUpdateSensitiveFieldsEmpty();
    expect(document.body.textContent).not.toContain(API_TOKEN);
    expect(document.body.textContent).not.toContain(WORKBENCH_PASSWORD);
  });

  it("shows a no-update plan without enabling execution", async () => {
    const plan = makeUpdatePlan({
      updateAvailable: false,
      currentVersion: "0.2.0",
      components: [
        { id: "worker", changed: false, required: false, requires: [], details: ["无需更新。"] },
        { id: "assets", changed: false, required: false, requires: [], details: ["无需更新。"] },
        {
          id: "migrations",
          changed: false,
          required: false,
          requires: [],
          details: ["无需更新。"],
        },
      ],
      requiredComponents: [],
      dependencyRules: [],
      migrationPreviews: [],
      migrationImpact: "当前无需执行数据库迁移。",
      actions: ["当前已是最新正式版本，无需执行更新。"],
      warnings: [],
    });
    setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse({ plan });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-plan-section").hidden).toBe(false);
    });

    expect(byId<HTMLDivElement>("update-components").textContent).toContain("无需更新");
    expect(byId<HTMLInputElement>("update-confirm-plan").disabled).toBe(true);
    expect(byId<HTMLButtonElement>("update-execute-button").disabled).toBe(true);
    expect(byId<HTMLElement>("update-actions").textContent).toContain("无需执行更新");
  });

  it("cancels a pending update plan and clears update inputs", async () => {
    const plan = makeUpdatePlan();
    const { requests } = setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/update/cancel") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-plan-section").hidden).toBe(false);
    });

    byId<HTMLButtonElement>("update-cancel-button").click();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-form-section").hidden).toBe(false);
    });

    expect(requests.map((request) => request.url)).toEqual([
      "/api/update/plan",
      "/api/update/cancel",
    ]);
    expect(byId<HTMLElement>("update-plan-section").hidden).toBe(true);
    expect(byId<HTMLDivElement>("alert").textContent).toContain("已取消");
    assertUpdateSensitiveFieldsEmpty();
  });

  it("clears sensitive inputs and shows a safe error when update planning fails", async () => {
    const { requests } = setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse(
          { error: { code: "UPDATE_CHECK_FAILED", message: "Release check failed" } },
          502,
        );
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLDivElement>("alert").textContent).toContain("Release check failed");
    });
    expect(requests).toHaveLength(1);
    assertUpdateSensitiveFieldsEmpty();
    expect(byId<HTMLElement>("update-form-section").hidden).toBe(false);
    expect(byId<HTMLElement>("update-plan-section").hidden).toBe(true);
    expect(document.body.textContent).not.toContain(API_TOKEN);
    expect(document.body.textContent).not.toContain(WORKBENCH_PASSWORD);
  });

  it("cancels a pending update plan when the page is hidden", async () => {
    const plan = makeUpdatePlan();
    const { requests } = setup((request) => {
      if (request.url === "/api/update/plan") {
        return jsonResponse({ plan });
      }
      if (request.url === "/api/update/cancel") {
        return jsonResponse({ ok: true });
      }
      return jsonResponse({ error: { code: "NOT_FOUND", message: "Not found" } }, 404);
    });

    byId<HTMLButtonElement>("mode-update-button").click();
    fillUpdateForm();
    submitUpdatePlan();
    await waitFor(() => {
      expect(byId<HTMLElement>("update-plan-section").hidden).toBe(false);
    });
    window.dispatchEvent(new Event("pagehide"));
    await waitFor(() => {
      expect(requests.some((request) => request.url === "/api/update/cancel")).toBe(true);
    });
    const cancelRequest = requests.find((request) => request.url === "/api/update/cancel");
    expect(cancelRequest?.headers.get("x-deploy-wizard-token")).toBe(LOCAL_ACCESS_TOKEN);
    expect(cancelRequest?.init?.keepalive).toBe(true);
    assertUpdateSensitiveFieldsEmpty();
  });
});
