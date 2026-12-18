import type {
  ApprovalRequirement,
  DeploymentPlan,
  DeploymentRequest,
  DeploymentResult,
  DeploymentStepId,
  OnlineVerificationCheck,
} from "../types.js";

export interface WizardOptions {
  readonly fetch?: typeof fetch;
}

export interface WizardHandle {
  dispose(): void;
}

class WizardRequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "WizardRequestError";
    this.code = code;
  }
}

const STEP_ORDER: readonly DeploymentStepId[] = [
  "build",
  "database",
  "migrations",
  "deploy",
  "secrets",
  "verify",
];

const STEP_LABELS: Readonly<Record<DeploymentStepId, string>> = {
  build: "构建工作区",
  database: "准备 D1 数据库",
  migrations: "应用远程迁移",
  deploy: "部署 Worker 与静态资源",
  secrets: "配置 Secrets",
  verify: "线上验证",
};

const ERROR_STEP_BY_CODE: Readonly<Record<string, DeploymentStepId>> = {
  BUILD_FAILED: "build",
  D1_CREATE_FAILED: "database",
  MIGRATIONS_FAILED: "migrations",
  DEPLOY_FAILED: "deploy",
  SECRET_SET_FAILED: "secrets",
  ONLINE_VERIFICATION_FAILED: "verify",
};

const CHECK_LABELS: Readonly<Record<OnlineVerificationCheck["id"], string>> = {
  frontend: "前端页面",
  health: "健康检查",
  "auth-protection": "未认证保护",
  login: "登录",
  session: "Session",
  logout: "退出登录",
};

const REQUIREMENT_LABELS: Readonly<Record<ApprovalRequirement, string>> = {
  "update-existing-worker": "确认更新已存在的同名 Worker",
  "reuse-existing-database": "确认复用已存在的同名 D1 数据库（不会删除数据）",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function byId<T extends HTMLElement>(doc: Document, id: string): T {
  const element = doc.getElementById(id);
  if (element === null) {
    throw new Error(`Missing required wizard element: ${id}`);
  }
  return element as T;
}

function toWizardError(error: unknown): WizardRequestError {
  if (error instanceof WizardRequestError) {
    return error;
  }
  return new WizardRequestError("UNKNOWN_ERROR", "操作失败，请稍后重试");
}

function readApiError(payload: unknown): WizardRequestError {
  if (isRecord(payload) && isRecord(payload.error)) {
    const code =
      typeof payload.error.code === "string" && payload.error.code.length > 0
        ? payload.error.code
        : "REQUEST_FAILED";
    const message =
      typeof payload.error.message === "string" && payload.error.message.length > 0
        ? payload.error.message
        : "本地执行器请求失败";
    return new WizardRequestError(code, message);
  }
  return new WizardRequestError("REQUEST_FAILED", "本地执行器请求失败");
}

function parsePlanPayload(payload: unknown): DeploymentPlan {
  if (!isRecord(payload) || !isRecord(payload.plan)) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的部署计划");
  }
  const plan = payload.plan;
  if (
    typeof plan.planId !== "string" ||
    plan.planId.length === 0 ||
    !isRecord(plan.worker) ||
    typeof plan.worker.name !== "string" ||
    typeof plan.worker.exists !== "boolean" ||
    (plan.worker.action !== "create" && plan.worker.action !== "update") ||
    !isRecord(plan.database) ||
    typeof plan.database.name !== "string" ||
    typeof plan.database.exists !== "boolean" ||
    (plan.database.action !== "create" && plan.database.action !== "reuse") ||
    (plan.database.id !== undefined && typeof plan.database.id !== "string") ||
    !isRecord(plan.migrations) ||
    !isStringArray(plan.migrations.files) ||
    typeof plan.origin !== "string" ||
    !isStringArray(plan.secrets) ||
    !Array.isArray(plan.approvalRequirements) ||
    !plan.approvalRequirements.every(
      (requirement) =>
        requirement === "update-existing-worker" || requirement === "reuse-existing-database",
    ) ||
    !isStringArray(plan.warnings)
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的部署计划");
  }

  return {
    planId: plan.planId,
    createdAt: typeof plan.createdAt === "string" ? plan.createdAt : "",
    worker: {
      name: plan.worker.name,
      exists: plan.worker.exists,
      action: plan.worker.action,
    },
    database: {
      name: plan.database.name,
      exists: plan.database.exists,
      ...(typeof plan.database.id === "string" ? { id: plan.database.id } : {}),
      action: plan.database.action,
    },
    migrations: { files: [...plan.migrations.files] },
    origin: plan.origin,
    secrets: [...plan.secrets],
    approvalRequirements: [...plan.approvalRequirements] as ApprovalRequirement[],
    warnings: [...plan.warnings],
  };
}

function parseDeployPayload(payload: unknown): DeploymentResult {
  if (!isRecord(payload) || !isRecord(payload.result)) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的部署结果");
  }
  const result = payload.result;
  if (
    result.success !== true ||
    typeof result.origin !== "string" ||
    typeof result.workerName !== "string" ||
    typeof result.databaseName !== "string" ||
    !isStringArray(result.appliedMigrations) ||
    !isStringArray(result.secretsConfigured) ||
    !isRecord(result.verification) ||
    result.verification.ok !== true ||
    !Array.isArray(result.verification.checks) ||
    !result.verification.checks.every(
      (check) =>
        isRecord(check) &&
        typeof check.id === "string" &&
        check.id in CHECK_LABELS &&
        typeof check.ok === "boolean",
    )
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的部署结果");
  }

  const checks: OnlineVerificationCheck[] = result.verification.checks.map((check) => ({
    id: (check as { readonly id: OnlineVerificationCheck["id"] }).id,
    ok: (check as { readonly ok: boolean }).ok,
  }));

  return {
    success: true,
    origin: result.origin,
    workerName: result.workerName,
    databaseName: result.databaseName,
    appliedMigrations: [...result.appliedMigrations],
    secretsConfigured: [...result.secretsConfigured],
    verification: { ok: true, checks },
  };
}

/**
 * Binds the independent static deployment wizard page to the local executor
 * HTTP API. All values live in closure/DOM memory only; this module never
 * uses browser storage, cookies, URL parameters, or third-party resources.
 */
export function mountWizard(doc: Document, options: WizardOptions = {}): WizardHandle {
  const meta = doc.querySelector('meta[name="deploy-wizard-access-token"]');
  let accessToken = meta?.getAttribute("content")?.trim() ?? "";
  meta?.remove();

  const fetchImpl: typeof fetch = options.fetch ?? globalThis.fetch;

  const alertBox = byId<HTMLDivElement>(doc, "alert");
  const formSection = byId<HTMLElement>(doc, "form-section");
  const planSection = byId<HTMLElement>(doc, "plan-section");
  const progressSection = byId<HTMLElement>(doc, "progress-section");
  const resultSection = byId<HTMLElement>(doc, "result-section");

  const form = byId<HTMLFormElement>(doc, "deploy-form");
  const accountIdInput = byId<HTMLInputElement>(doc, "account-id");
  const apiTokenInput = byId<HTMLInputElement>(doc, "api-token");
  const workbenchPasswordInput = byId<HTMLInputElement>(doc, "workbench-password");
  const workbenchPasswordConfirmInput = byId<HTMLInputElement>(doc, "workbench-password-confirm");

  const planButton = byId<HTMLButtonElement>(doc, "plan-button");
  const clearFormButton = byId<HTMLButtonElement>(doc, "clear-form-button");
  const planOrigin = byId<HTMLElement>(doc, "plan-origin");
  const planWorker = byId<HTMLElement>(doc, "plan-worker");
  const planDatabase = byId<HTMLElement>(doc, "plan-database");
  const planSecrets = byId<HTMLElement>(doc, "plan-secrets");
  const planMigrations = byId<HTMLElement>(doc, "plan-migrations");
  const planWarningsBlock = byId<HTMLElement>(doc, "plan-warnings-block");
  const planWarnings = byId<HTMLUListElement>(doc, "plan-warnings");
  const planApprovalsBlock = byId<HTMLElement>(doc, "plan-approvals-block");
  const planApprovals = byId<HTMLDivElement>(doc, "plan-approvals");
  const confirmPlanInput = byId<HTMLInputElement>(doc, "confirm-plan");
  const deployButton = byId<HTMLButtonElement>(doc, "deploy-button");
  const cancelPlanButton = byId<HTMLButtonElement>(doc, "cancel-plan-button");

  const progressStatus = byId<HTMLElement>(doc, "progress-status");
  const progressSteps = byId<HTMLOListElement>(doc, "progress-steps");

  const resultTitle = byId<HTMLElement>(doc, "result-title");
  const resultStatus = byId<HTMLElement>(doc, "result-status");
  const resultOriginBox = byId<HTMLElement>(doc, "result-origin-box");
  const resultOriginLink = byId<HTMLAnchorElement>(doc, "result-origin");
  const resultMessage = byId<HTMLElement>(doc, "result-message");
  const resultCode = byId<HTMLElement>(doc, "result-code");
  const resultDetails = byId<HTMLDivElement>(doc, "result-details");
  const revokeReminder = byId<HTMLElement>(doc, "revoke-reminder");
  const clearStateButton = byId<HTMLButtonElement>(doc, "clear-state-button");
  const shutdownButton = doc.getElementById("shutdown-wizard-button");

  const stepElements = new Map<
    DeploymentStepId,
    { readonly item: HTMLLIElement; readonly label: HTMLElement }
  >();
  for (const item of Array.from(progressSteps.querySelectorAll<HTMLLIElement>("li[data-step]"))) {
    const step = item.dataset.step;
    const label = item.querySelector<HTMLElement>(".step-state");
    if (step !== undefined && STEP_ORDER.includes(step as DeploymentStepId) && label !== null) {
      stepElements.set(step as DeploymentStepId, { item, label });
    }
  }

  let currentPlan: DeploymentPlan | null = null;
  let planning = false;
  let deploying = false;

  function showAlert(message: string, kind: "error" | "info"): void {
    alertBox.textContent = message;
    alertBox.dataset.kind = kind;
    alertBox.hidden = false;
  }

  function hideAlert(): void {
    alertBox.hidden = true;
    alertBox.textContent = "";
    alertBox.removeAttribute("data-kind");
  }

  function clearSensitiveInputs(): void {
    accountIdInput.value = "";
    apiTokenInput.value = "";
    workbenchPasswordInput.value = "";
    workbenchPasswordConfirmInput.value = "";
  }

  function resetForm(): void {
    clearSensitiveInputs();
  }

  function resetProgress(): void {
    progressSection.dataset.state = "idle";
    progressStatus.textContent = "准备执行部署…";
    for (const step of STEP_ORDER) {
      const element = stepElements.get(step);
      if (element !== undefined) {
        element.item.dataset.state = "pending";
        element.label.textContent = "等待";
      }
    }
  }

  function getApprovalCheckboxes(): HTMLInputElement[] {
    return Array.from(planApprovals.querySelectorAll<HTMLInputElement>("input[data-requirement]"));
  }

  function updateDeployButtonState(): void {
    if (currentPlan === null || planning || deploying) {
      deployButton.disabled = true;
      return;
    }
    const approvalCheckboxes = getApprovalCheckboxes();
    const allApproved = approvalCheckboxes.every((checkbox) => checkbox.checked);
    deployButton.disabled = !(confirmPlanInput.checked && allApproved);
  }

  function clearPlanSections(): void {
    planSection.hidden = true;
    confirmPlanInput.checked = false;
    planApprovals.replaceChildren();
    planWarnings.replaceChildren();
    planWarningsBlock.hidden = true;
    planApprovalsBlock.hidden = true;
    currentPlan = null;
  }

  function renderPlan(plan: DeploymentPlan): void {
    currentPlan = plan;
    hideAlert();
    clearSensitiveInputs();

    planOrigin.textContent = plan.origin;
    planWorker.textContent = plan.worker.exists
      ? `${plan.worker.name} · 已存在，将更新（需确认）`
      : `${plan.worker.name} · 将新建`;
    if (plan.database.exists) {
      const id = plan.database.id !== undefined ? `，ID: ${plan.database.id}` : "";
      planDatabase.textContent = `${plan.database.name} · 已存在，将复用${id}（不删除数据）`;
    } else {
      planDatabase.textContent = `${plan.database.name} · 将新建`;
    }
    planSecrets.textContent = plan.secrets.length > 0 ? plan.secrets.join("、") : "无";
    planMigrations.textContent =
      plan.migrations.files.length > 0 ? plan.migrations.files.join("、") : "无迁移文件";

    planWarnings.replaceChildren();
    if (plan.warnings.length > 0) {
      for (const warning of plan.warnings) {
        const item = doc.createElement("li");
        item.textContent = warning;
        planWarnings.append(item);
      }
      planWarningsBlock.hidden = false;
    } else {
      planWarningsBlock.hidden = true;
    }

    planApprovals.replaceChildren();
    if (plan.approvalRequirements.length > 0) {
      for (const requirement of plan.approvalRequirements) {
        const label = doc.createElement("label");
        label.className = "checkbox-label";
        const checkbox = doc.createElement("input");
        checkbox.type = "checkbox";
        checkbox.dataset.requirement = requirement;
        checkbox.value = requirement;
        checkbox.addEventListener("change", updateDeployButtonState);
        const text = doc.createElement("span");
        text.textContent = `${REQUIREMENT_LABELS[requirement]}（${requirement}）`;
        label.append(checkbox, text);
        planApprovals.append(label);
      }
      planApprovalsBlock.hidden = false;
    } else {
      planApprovalsBlock.hidden = true;
    }

    confirmPlanInput.checked = false;
    deployButton.disabled = true;
    cancelPlanButton.disabled = false;
    formSection.hidden = true;
    resultSection.hidden = true;
    progressSection.hidden = true;
    planSection.hidden = false;
  }

  async function postJson(path: string, body: unknown): Promise<unknown> {
    let response: Response;
    try {
      response = await fetchImpl(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-deploy-wizard-token": accessToken,
        },
        body: JSON.stringify(body),
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
      });
    } catch {
      throw new WizardRequestError("NETWORK_ERROR", "无法连接本地部署执行器，请确认执行器仍在运行");
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      throw readApiError(payload);
    }
    if (!isRecord(payload)) {
      throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效响应");
    }
    return payload;
  }

  function readFormRequest(): { readonly request?: DeploymentRequest; readonly error?: string } {
    const accountId = accountIdInput.value.trim();
    const apiToken = apiTokenInput.value.trim();
    const workbenchPassword = workbenchPasswordInput.value;
    const passwordConfirm = workbenchPasswordConfirmInput.value;

    if (accountId.length === 0 || apiToken.length === 0 || workbenchPassword.length === 0) {
      return { error: "请填写 Cloudflare Account ID、API Token 和工作台密码。" };
    }
    if (workbenchPassword !== passwordConfirm) {
      return { error: "两次输入的工作台密码不一致。" };
    }

    const request: DeploymentRequest = {
      accountId,
      apiToken,
      workbenchPassword,
    };
    return { request };
  }

  async function handlePlanSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (planning || deploying) {
      return;
    }
    hideAlert();
    const formResult = readFormRequest();
    if (formResult.error !== undefined || formResult.request === undefined) {
      showAlert(formResult.error ?? "请检查部署信息。", "error");
      return;
    }

    planning = true;
    planButton.disabled = true;
    clearFormButton.disabled = true;
    planButton.textContent = "预检中…";
    try {
      const payload = await postJson("/api/plan", formResult.request);
      const plan = parsePlanPayload(payload);
      renderPlan(plan);
    } catch (error) {
      const safeError = toWizardError(error);
      clearSensitiveInputs();
      clearPlanSections();
      formSection.hidden = false;
      planSection.hidden = true;
      showAlert(safeError.message, "error");
    } finally {
      planning = false;
      planButton.disabled = false;
      clearFormButton.disabled = false;
      planButton.textContent = "开始预检并生成计划";
    }
  }

  function setStepState(
    step: DeploymentStepId,
    state: "pending" | "running" | "done" | "failed" | "skipped",
    label: string,
  ): void {
    const element = stepElements.get(step);
    if (element !== undefined) {
      element.item.dataset.state = state;
      element.label.textContent = label;
    }
  }

  function markProgressRunning(): void {
    progressSection.dataset.state = "running";
    progressStatus.textContent = "部署执行中：本地执行器正在按固定顺序执行全部步骤…";
    for (const step of STEP_ORDER) {
      setStepState(step, "pending", "等待");
    }
  }

  function markProgressSuccess(): void {
    progressSection.dataset.state = "done";
    progressStatus.textContent = "部署完成，全部步骤已完成。";
    for (const step of STEP_ORDER) {
      setStepState(step, "done", "完成");
    }
  }

  function markProgressFailure(errorCode: string): void {
    const failedStep = ERROR_STEP_BY_CODE[errorCode];
    progressSection.dataset.state = "failed";
    if (failedStep === undefined) {
      progressStatus.textContent = "部署请求失败，未进入或未完成部署步骤。";
      for (const step of STEP_ORDER) {
        setStepState(step, "skipped", "未执行");
      }
      return;
    }
    const failedIndex = STEP_ORDER.indexOf(failedStep);
    progressStatus.textContent = `部署失败，已停止在“${STEP_LABELS[failedStep]}”阶段；后续步骤未执行。`;
    for (const step of STEP_ORDER) {
      const index = STEP_ORDER.indexOf(step);
      if (index < failedIndex) {
        setStepState(step, "done", "完成");
      } else if (step === failedStep) {
        setStepState(step, "failed", "失败");
      } else {
        setStepState(step, "skipped", "跳过");
      }
    }
  }

  function appendDetailCard(title: string, items: readonly string[], emptyText: string): void {
    const card = doc.createElement("div");
    card.className = "detail-card";
    const heading = doc.createElement("h3");
    heading.textContent = title;
    const list = doc.createElement("ul");
    list.className = "detail-list";
    if (items.length === 0) {
      const item = doc.createElement("li");
      item.textContent = emptyText;
      list.append(item);
    } else {
      for (const text of items) {
        const item = doc.createElement("li");
        item.textContent = text;
        list.append(item);
      }
    }
    card.append(heading, list);
    resultDetails.append(card);
  }

  function showSuccessResult(result: DeploymentResult): void {
    resultTitle.textContent = "部署成功";
    resultStatus.textContent = "部署已完成并通过线上验证。";
    resultOriginBox.hidden = false;
    resultOriginLink.textContent = result.origin;
    if (result.origin.startsWith("https://")) {
      resultOriginLink.href = result.origin;
    } else {
      resultOriginLink.removeAttribute("href");
    }
    resultMessage.textContent = "部署完成，工作台已上线。";
    resultMessage.dataset.kind = "success";
    resultCode.hidden = true;
    resultCode.textContent = "";

    resultDetails.replaceChildren();
    appendDetailCard("已应用迁移", result.appliedMigrations, "无迁移文件");
    appendDetailCard("已配置 Secrets", result.secretsConfigured, "无");
    appendDetailCard(
      "线上验证",
      result.verification.checks.map(
        (check) => `${CHECK_LABELS[check.id] ?? check.id}: ${check.ok ? "通过" : "未通过"}`,
      ),
      "无验证项",
    );

    revokeReminder.hidden = false;
    resultSection.hidden = false;
    progressSection.hidden = false;
    formSection.hidden = true;
    planSection.hidden = true;
    resetForm();
  }

  function showFailureResult(error: WizardRequestError): void {
    resultTitle.textContent = "部署失败";
    resultStatus.textContent = "部署未完成；后续步骤已停止，已创建资源不会被自动删除。";
    resultOriginBox.hidden = true;
    resultOriginLink.removeAttribute("href");
    resultOriginLink.textContent = "";
    resultMessage.textContent = error.message;
    resultMessage.dataset.kind = "error";
    resultCode.textContent = error.code;
    resultCode.hidden = false;
    resultDetails.replaceChildren();
    revokeReminder.hidden = false;
    resultSection.hidden = false;
    progressSection.hidden = false;
    formSection.hidden = true;
    planSection.hidden = true;
    resetForm();
  }

  async function handleDeploy(): Promise<void> {
    if (currentPlan === null || planning || deploying) {
      return;
    }
    const plan = currentPlan;
    const approvalCheckboxes = getApprovalCheckboxes();
    if (!confirmPlanInput.checked) {
      showAlert("请先勾选确认部署计划。", "error");
      return;
    }
    if (!approvalCheckboxes.every((checkbox) => checkbox.checked)) {
      showAlert("请先确认所有同名资源处理要求。", "error");
      return;
    }
    const acceptedRequirements = plan.approvalRequirements.filter((requirement) =>
      approvalCheckboxes.some(
        (checkbox) => checkbox.dataset.requirement === requirement && checkbox.checked,
      ),
    );
    if (acceptedRequirements.length !== plan.approvalRequirements.length) {
      showAlert("同名资源审批信息不完整，请重新核对部署计划。", "error");
      return;
    }

    hideAlert();
    deploying = true;
    currentPlan = null;
    clearSensitiveInputs();
    planSection.hidden = true;
    formSection.hidden = true;
    resultSection.hidden = true;
    progressSection.hidden = false;
    cancelPlanButton.disabled = true;
    deployButton.disabled = true;
    markProgressRunning();

    try {
      const payload = await postJson("/api/deploy", {
        planId: plan.planId,
        confirmed: true,
        acceptedRequirements,
      });
      const result = parseDeployPayload(payload);
      markProgressSuccess();
      showSuccessResult(result);
    } catch (error) {
      const safeError = toWizardError(error);
      markProgressFailure(safeError.code);
      clearSensitiveInputs();
      showFailureResult(safeError);
    } finally {
      deploying = false;
      updateDeployButtonState();
    }
  }

  async function handleCancelPlan(): Promise<void> {
    if (planning || deploying) {
      return;
    }
    hideAlert();
    cancelPlanButton.disabled = true;
    let cancelError: WizardRequestError | undefined;
    try {
      await postJson("/api/cancel", {});
    } catch (error) {
      cancelError = toWizardError(error);
    }
    clearPlanSections();
    resetForm();
    resetProgress();
    planSection.hidden = true;
    progressSection.hidden = true;
    resultSection.hidden = true;
    formSection.hidden = false;
    if (cancelError !== undefined) {
      showAlert(`已清空页面输入，但取消本地计划时出现问题：${cancelError.message}`, "error");
    } else {
      showAlert("已取消待确认计划并清空敏感输入。", "info");
    }
  }

  function handleClearState(): void {
    if (planning || deploying) {
      return;
    }
    clearPlanSections();
    resetForm();
    resetProgress();
    resultDetails.replaceChildren();
    resultOriginLink.removeAttribute("href");
    resultOriginLink.textContent = "";
    resultOriginBox.hidden = true;
    resultCode.hidden = true;
    resultCode.textContent = "";
    resultMessage.textContent = "";
    resultMessage.removeAttribute("data-kind");
    hideAlert();
    planSection.hidden = true;
    progressSection.hidden = true;
    resultSection.hidden = true;
    formSection.hidden = false;
    updateDeployButtonState();
    accountIdInput.focus();
  }

  function handleClearForm(): void {
    if (planning || deploying) {
      return;
    }
    resetForm();
    hideAlert();
  }

  function handleShutdown(): void {
    if (planning || deploying || accessToken.length === 0) {
      return;
    }
    const tokenForShutdown = accessToken;
    void fetchImpl("/api/shutdown", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-deploy-wizard-token": tokenForShutdown,
      },
      body: "{}",
      credentials: "omit",
      cache: "no-store",
      redirect: "error",
    }).catch(() => undefined);
    showAlert("部署器正在退出，可关闭此页面。", "info");
  }

  form.addEventListener("submit", (event) => {
    void handlePlanSubmit(event);
  });
  clearFormButton.addEventListener("click", handleClearForm);
  confirmPlanInput.addEventListener("change", updateDeployButtonState);
  deployButton.addEventListener("click", () => {
    void handleDeploy();
  });
  cancelPlanButton.addEventListener("click", () => {
    void handleCancelPlan();
  });
  clearStateButton.addEventListener("click", handleClearState);
  shutdownButton?.addEventListener("click", handleShutdown);

  const view = doc.defaultView;
  const handlePageHide = (): void => {
    const hadPendingPlan = currentPlan !== null || planning;
    clearPlanSections();
    resetForm();
    if (hadPendingPlan && accessToken.length > 0) {
      const tokenForCancel = accessToken;
      void fetchImpl("/api/cancel", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-deploy-wizard-token": tokenForCancel,
        },
        body: "{}",
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        keepalive: true,
      }).catch(() => undefined);
    }
    accessToken = "";
  };
  view?.addEventListener("pagehide", handlePageHide);

  if (accessToken.length === 0) {
    showAlert("本地访问令牌缺失，请重新打开向导页面。", "error");
  }

  return {
    dispose(): void {
      view?.removeEventListener("pagehide", handlePageHide);
      shutdownButton?.removeEventListener("click", handleShutdown);
      clearSensitiveInputs();
      currentPlan = null;
      accessToken = "";
    },
  };
}
