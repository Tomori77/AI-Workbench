// @vitest-environment jsdom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { mountWizard } from "../src/ui/app.js";
import type { WizardHandle } from "../src/ui/app.js";
import type { DeploymentPlan, DeploymentResult } from "../src/types.js";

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
