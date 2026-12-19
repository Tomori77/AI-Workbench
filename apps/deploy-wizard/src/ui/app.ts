import type {
  ApprovalRequirement,
  DeploymentPlan,
  DeploymentRequest,
  DeploymentResult,
  DeploymentStepId,
  OnlineVerificationCheck,
  UpdateComponent,
  UpdateComponentId,
  UpdateComponentResult,
  UpdateComponentStatus,
  UpdateMigrationPreview,
  UpdatePlan,
  UpdateResult,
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

type WizardMode = "deploy" | "update";

const UPDATE_COMPONENT_IDS: readonly UpdateComponentId[] = ["worker", "assets", "migrations"];

const UPDATE_COMPONENT_LABELS: Readonly<Record<UpdateComponentId, string>> = {
  worker: "Worker 后端",
  assets: "前端页面和 Static Assets",
  migrations: "D1 数据库迁移",
};

const UPDATE_COMPONENT_STATUS_LABELS: Readonly<Record<UpdateComponentStatus, string>> = {
  updated: "已更新",
  "no-update": "无需更新",
  skipped: "已跳过",
  failed: "更新失败",
};

const UPDATE_COMPONENT_STATUS_BADGES: Readonly<Record<UpdateComponentStatus, string>> = {
  updated: "badge badge-ok",
  "no-update": "badge badge-muted",
  skipped: "badge badge-warn",
  failed: "badge badge-danger",
};

function isUpdateComponentId(value: unknown): value is UpdateComponentId {
  return typeof value === "string" && UPDATE_COMPONENT_IDS.includes(value as UpdateComponentId);
}

function isUpdateComponentStatus(value: unknown): value is UpdateComponentStatus {
  return value === "updated" || value === "no-update" || value === "skipped" || value === "failed";
}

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

function parseUpdateComponent(value: unknown): UpdateComponent {
  if (
    !isRecord(value) ||
    !isUpdateComponentId(value.id) ||
    typeof value.changed !== "boolean" ||
    typeof value.required !== "boolean" ||
    !Array.isArray(value.requires) ||
    !value.requires.every(isUpdateComponentId) ||
    (value.reason !== undefined && typeof value.reason !== "string") ||
    !isStringArray(value.details)
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新计划");
  }
  return {
    id: value.id,
    changed: value.changed,
    required: value.required,
    requires: [...value.requires],
    ...(typeof value.reason === "string" ? { reason: value.reason } : {}),
    details: [...value.details],
  };
}

function parseUpdatePlanPayload(payload: unknown): UpdatePlan {
  if (!isRecord(payload) || !isRecord(payload.plan)) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新计划");
  }
  const plan = payload.plan;
  if (
    typeof plan.planId !== "string" ||
    plan.planId.length === 0 ||
    typeof plan.updateAvailable !== "boolean" ||
    typeof plan.origin !== "string" ||
    typeof plan.workerName !== "string" ||
    typeof plan.databaseName !== "string" ||
    typeof plan.databaseId !== "string" ||
    typeof plan.currentVersion !== "string" ||
    typeof plan.targetVersion !== "string" ||
    typeof plan.releaseNotes !== "string" ||
    !Array.isArray(plan.components) ||
    !Array.isArray(plan.requiredComponents) ||
    !plan.requiredComponents.every(isUpdateComponentId) ||
    !isStringArray(plan.dependencyRules) ||
    !Array.isArray(plan.migrationPreviews) ||
    !plan.migrationPreviews.every(
      (preview) =>
        isRecord(preview) && typeof preview.name === "string" && typeof preview.sql === "string",
    ) ||
    typeof plan.migrationImpact !== "string" ||
    !isStringArray(plan.actions) ||
    !isStringArray(plan.nonActions) ||
    !isStringArray(plan.warnings)
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新计划");
  }
  const components = plan.components.map(parseUpdateComponent);
  if (
    components.length !== UPDATE_COMPONENT_IDS.length ||
    !UPDATE_COMPONENT_IDS.every((id) => components.some((component) => component.id === id))
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新计划");
  }
  const migrationPreviews: UpdateMigrationPreview[] = plan.migrationPreviews.map((preview) => ({
    name: (preview as { readonly name: string }).name,
    sql: (preview as { readonly sql: string }).sql,
  }));
  return {
    planId: plan.planId,
    createdAt: typeof plan.createdAt === "string" ? plan.createdAt : "",
    updateAvailable: plan.updateAvailable,
    origin: plan.origin,
    workerName: plan.workerName,
    databaseName: plan.databaseName,
    databaseId: plan.databaseId,
    currentVersion: plan.currentVersion,
    targetVersion: plan.targetVersion,
    releaseNotes: plan.releaseNotes,
    components,
    requiredComponents: [...plan.requiredComponents],
    dependencyRules: [...plan.dependencyRules],
    migrationPreviews,
    migrationImpact: plan.migrationImpact,
    actions: [...plan.actions],
    nonActions: [...plan.nonActions],
    warnings: [...plan.warnings],
  };
}

function parseUpdateComponentResult(value: unknown): UpdateComponentResult {
  if (
    !isRecord(value) ||
    !isUpdateComponentId(value.id) ||
    !isUpdateComponentStatus(value.status) ||
    (value.detail !== undefined && typeof value.detail !== "string") ||
    (value.migrations !== undefined && !isStringArray(value.migrations))
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新结果");
  }
  return {
    id: value.id,
    status: value.status,
    ...(typeof value.detail === "string" ? { detail: value.detail } : {}),
    ...(value.migrations !== undefined ? { migrations: [...value.migrations] } : {}),
  };
}

function parseUpdateResultPayload(payload: unknown): UpdateResult {
  if (!isRecord(payload) || !isRecord(payload.result)) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新结果");
  }
  const result = payload.result;
  if (
    typeof result.success !== "boolean" ||
    typeof result.origin !== "string" ||
    typeof result.workerName !== "string" ||
    typeof result.databaseName !== "string" ||
    typeof result.currentVersion !== "string" ||
    typeof result.targetVersion !== "string" ||
    typeof result.finalVersion !== "string" ||
    !Array.isArray(result.components) ||
    !isStringArray(result.warnings) ||
    (result.error !== undefined &&
      (!isRecord(result.error) ||
        typeof result.error.code !== "string" ||
        typeof result.error.message !== "string")) ||
    (result.verification !== undefined &&
      (!isRecord(result.verification) ||
        typeof result.verification.ok !== "boolean" ||
        !Array.isArray(result.verification.checks) ||
        !result.verification.checks.every(
          (check) =>
            isRecord(check) &&
            typeof check.id === "string" &&
            check.id in CHECK_LABELS &&
            typeof check.ok === "boolean" &&
            (check.url === undefined || typeof check.url === "string") &&
            (check.status === undefined || typeof check.status === "number") &&
            (check.detail === undefined || typeof check.detail === "string"),
        )))
  ) {
    throw new WizardRequestError("INVALID_RESPONSE", "本地执行器返回了无效的更新结果");
  }

  const components = result.components.map(parseUpdateComponentResult);
  let verification: UpdateResult["verification"];
  if (isRecord(result.verification) && Array.isArray(result.verification.checks)) {
    const checks: OnlineVerificationCheck[] = result.verification.checks.map((check) => {
      const record = check as Record<string, unknown>;
      return {
        id: record.id as OnlineVerificationCheck["id"],
        ok: record.ok === true,
        ...(typeof record.url === "string" ? { url: record.url } : {}),
        ...(typeof record.status === "number" ? { status: record.status } : {}),
        ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
      };
    });
    verification = { ok: result.verification.ok === true, checks };
  }

  let error: UpdateResult["error"];
  if (isRecord(result.error)) {
    error = {
      code: typeof result.error.code === "string" ? result.error.code : "UPDATE_FAILED",
      message:
        typeof result.error.message === "string" && result.error.message.length > 0
          ? result.error.message
          : "版本更新失败",
    };
  }

  return {
    success: result.success,
    origin: result.origin,
    workerName: result.workerName,
    databaseName: result.databaseName,
    currentVersion: result.currentVersion,
    targetVersion: result.targetVersion,
    finalVersion: result.finalVersion,
    components,
    ...(verification !== undefined ? { verification } : {}),
    ...(error !== undefined ? { error } : {}),
    warnings: [...result.warnings],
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
  const modeDeployButton = byId<HTMLButtonElement>(doc, "mode-deploy-button");
  const modeUpdateButton = byId<HTMLButtonElement>(doc, "mode-update-button");
  const formSection = byId<HTMLElement>(doc, "form-section");
  const planSection = byId<HTMLElement>(doc, "plan-section");
  const progressSection = byId<HTMLElement>(doc, "progress-section");
  const resultSection = byId<HTMLElement>(doc, "result-section");

  const updateFormSection = byId<HTMLElement>(doc, "update-form-section");
  const updatePlanSection = byId<HTMLElement>(doc, "update-plan-section");
  const updateResultSection = byId<HTMLElement>(doc, "update-result-section");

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

  const updateForm = byId<HTMLFormElement>(doc, "update-form");
  const updateAccountIdInput = byId<HTMLInputElement>(doc, "update-account-id");
  const updateApiTokenInput = byId<HTMLInputElement>(doc, "update-api-token");
  const updateWorkbenchPasswordInput = byId<HTMLInputElement>(doc, "update-workbench-password");
  const updateCheckButton = byId<HTMLButtonElement>(doc, "update-check-button");
  const updateClearFormButton = byId<HTMLButtonElement>(doc, "update-clear-form-button");

  const updateCurrentVersion = byId<HTMLElement>(doc, "update-current-version");
  const updateTargetVersion = byId<HTMLElement>(doc, "update-target-version");
  const updateOrigin = byId<HTMLElement>(doc, "update-origin");
  const updateResources = byId<HTMLElement>(doc, "update-resources");
  const updateReleaseNotes = byId<HTMLElement>(doc, "update-release-notes");
  const updateComponents = byId<HTMLDivElement>(doc, "update-components");
  const updateSelectionHint = byId<HTMLElement>(doc, "update-selection-hint");
  const updateRequiredComponents = byId<HTMLElement>(doc, "update-required-components");
  const updateSelectedComponents = byId<HTMLElement>(doc, "update-selected-components");
  const updateDependenciesBlock = byId<HTMLElement>(doc, "update-dependencies-block");
  const updateDependencies = byId<HTMLUListElement>(doc, "update-dependencies");
  const updateMigrationImpact = byId<HTMLElement>(doc, "update-migration-impact");
  const updateMigrationPreviews = byId<HTMLDivElement>(doc, "update-migration-previews");
  const updateActions = byId<HTMLUListElement>(doc, "update-actions");
  const updateNonActions = byId<HTMLUListElement>(doc, "update-non-actions");
  const updateWarningsBlock = byId<HTMLElement>(doc, "update-warnings-block");
  const updateWarnings = byId<HTMLUListElement>(doc, "update-warnings");
  const updateConfirmPlanInput = byId<HTMLInputElement>(doc, "update-confirm-plan");
  const updateExecuteButton = byId<HTMLButtonElement>(doc, "update-execute-button");
  const updateCancelButton = byId<HTMLButtonElement>(doc, "update-cancel-button");

  const updateResultTitle = byId<HTMLElement>(doc, "update-result-title");
  const updateResultStatus = byId<HTMLElement>(doc, "update-result-status");
  const updateResultVersions = byId<HTMLElement>(doc, "update-result-versions");
  const updateFinalVersion = byId<HTMLElement>(doc, "update-final-version");
  const updateResultMessage = byId<HTMLElement>(doc, "update-result-message");
  const updateResultCode = byId<HTMLElement>(doc, "update-result-code");
  const updateResultComponents = byId<HTMLDivElement>(doc, "update-result-components");
  const updateVerificationBlock = byId<HTMLElement>(doc, "update-verification-block");
  const updateVerification = byId<HTMLUListElement>(doc, "update-verification");
  const updateResultWarningsBlock = byId<HTMLElement>(doc, "update-result-warnings-block");
  const updateResultWarnings = byId<HTMLUListElement>(doc, "update-result-warnings");
  const updateClearStateButton = byId<HTMLButtonElement>(doc, "update-clear-state-button");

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

  let mode: WizardMode = "deploy";
  let currentUpdatePlan: UpdatePlan | null = null;
  let selectedUpdateComponents = new Set<UpdateComponentId>();
  let planningUpdate = false;
  let updating = false;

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
    updateAccountIdInput.value = "";
    updateApiTokenInput.value = "";
    updateWorkbenchPasswordInput.value = "";
  }

  function clearUpdateSensitiveInputs(): void {
    updateAccountIdInput.value = "";
    updateApiTokenInput.value = "";
    updateWorkbenchPasswordInput.value = "";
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

  function setListItems(list: HTMLElement, items: readonly string[]): void {
    list.replaceChildren();
    for (const text of items) {
      const item = doc.createElement("li");
      item.textContent = text;
      list.append(item);
    }
  }

  function resetUpdatePlanState(): void {
    currentUpdatePlan = null;
    selectedUpdateComponents = new Set<UpdateComponentId>();
    updateComponents.replaceChildren();
    updateSelectionHint.hidden = true;
    updateSelectionHint.textContent = "";
    updateRequiredComponents.textContent = "";
    updateSelectedComponents.textContent = "";
    updateDependencies.replaceChildren();
    updateDependenciesBlock.hidden = true;
    updateMigrationPreviews.replaceChildren();
    updateActions.replaceChildren();
    updateNonActions.replaceChildren();
    updateWarnings.replaceChildren();
    updateWarningsBlock.hidden = true;
    updateConfirmPlanInput.checked = false;
    updateConfirmPlanInput.disabled = false;
    updateExecuteButton.disabled = true;
  }

  function resetUpdateResult(): void {
    updateResultTitle.textContent = "版本更新结果";
    updateResultStatus.textContent = "";
    updateResultVersions.textContent = "";
    updateFinalVersion.textContent = "";
    updateResultMessage.textContent = "";
    updateResultMessage.removeAttribute("data-kind");
    updateResultCode.hidden = true;
    updateResultCode.textContent = "";
    updateResultComponents.replaceChildren();
    updateVerification.replaceChildren();
    updateVerificationBlock.hidden = true;
    updateResultWarnings.replaceChildren();
    updateResultWarningsBlock.hidden = true;
  }

  function validateUpdateSelectionLocal(
    plan: UpdatePlan,
    selected: ReadonlySet<UpdateComponentId>,
  ): string | null {
    if (!plan.updateAvailable) {
      return "当前无需更新。";
    }
    if (selected.size === 0) {
      return "请至少选择一个需要更新的组件。";
    }
    const byId = new Map(plan.components.map((component) => [component.id, component]));
    for (const component of plan.components) {
      if (component.required && !selected.has(component.id)) {
        return `必须选择组件“${UPDATE_COMPONENT_LABELS[component.id]}”：${component.reason ?? "存在更新依赖"}`;
      }
    }
    for (const component of plan.components) {
      if (!selected.has(component.id)) {
        continue;
      }
      for (const requiredId of component.requires) {
        if (!selected.has(requiredId)) {
          return `选择“${UPDATE_COMPONENT_LABELS[component.id]}”时必须同时选择“${UPDATE_COMPONENT_LABELS[requiredId]}”：${component.reason ?? "存在更新依赖"}`;
        }
      }
    }
    const worker = byId.get("worker");
    const assets = byId.get("assets");
    const migrations = byId.get("migrations");
    const appChanged = (worker?.changed ?? false) || (assets?.changed ?? false);
    const migrationsChanged = migrations?.changed ?? false;
    if (appChanged && migrationsChanged) {
      const appSelected = selected.has("worker") || selected.has("assets");
      const migrationsSelected = selected.has("migrations");
      if (appSelected && !migrationsSelected) {
        return "Worker/前端与数据库迁移必须一起更新，不能跳过数据库迁移。";
      }
      if (migrationsSelected && !appSelected) {
        return "数据库迁移必须与 Worker/前端一起更新，不能只执行数据库迁移。";
      }
    }
    return null;
  }

  function updateSelectedComponentsSummary(): void {
    if (currentUpdatePlan === null) {
      updateSelectedComponents.textContent = "";
      return;
    }
    const labels = UPDATE_COMPONENT_IDS.filter((id) => selectedUpdateComponents.has(id)).map(
      (id) => UPDATE_COMPONENT_LABELS[id],
    );
    updateSelectedComponents.textContent =
      labels.length > 0 ? `将要更新的组件：${labels.join("、")}` : "将要更新的组件：无";
  }

  function updateUpdateButtonState(): void {
    if (currentUpdatePlan === null || planningUpdate || updating) {
      updateExecuteButton.disabled = true;
      updateSelectedComponentsSummary();
      return;
    }
    const validationError = validateUpdateSelectionLocal(
      currentUpdatePlan,
      selectedUpdateComponents,
    );
    updateSelectedComponentsSummary();
    updateSelectionHint.textContent = validationError ?? "";
    updateSelectionHint.hidden = validationError === null;
    updateExecuteButton.disabled = !(
      currentUpdatePlan.updateAvailable &&
      updateConfirmPlanInput.checked &&
      validationError === null
    );
  }

  function createBadge(text: string, className: string): HTMLSpanElement {
    const badge = doc.createElement("span");
    badge.className = className;
    badge.textContent = text;
    return badge;
  }

  function renderUpdateComponents(plan: UpdatePlan): void {
    updateComponents.replaceChildren();
    for (const component of plan.components) {
      const card = doc.createElement("div");
      card.className = "update-component";
      card.dataset.component = component.id;
      card.dataset.changed = String(component.changed);

      const head = doc.createElement("div");
      head.className = "update-component-head";
      const title = doc.createElement("label");
      title.className = "update-component-title";
      const checkbox = doc.createElement("input");
      checkbox.type = "checkbox";
      checkbox.dataset.component = component.id;
      checkbox.checked = selectedUpdateComponents.has(component.id);
      checkbox.disabled = !component.changed || component.required;
      checkbox.addEventListener("change", () => {
        if (checkbox.checked) {
          selectedUpdateComponents.add(component.id);
        } else {
          selectedUpdateComponents.delete(component.id);
        }
        updateUpdateButtonState();
      });
      const name = doc.createElement("span");
      name.textContent = UPDATE_COMPONENT_LABELS[component.id];
      title.append(checkbox, name);

      const badges = doc.createElement("div");
      badges.className = "update-component-badges";
      if (!component.changed) {
        badges.append(createBadge("无需更新", "badge badge-muted"));
      } else if (component.required) {
        badges.append(createBadge("必须更新", "badge badge-warn"));
        badges.append(createBadge("必需", "badge badge-danger"));
      } else {
        badges.append(createBadge("可选更新", "badge badge-ok"));
      }
      head.append(title, badges);
      card.append(head);

      if (component.details.length > 0) {
        const details = doc.createElement("ul");
        details.className = "update-component-details";
        setListItems(details, component.details);
        card.append(details);
      }
      if (component.reason !== undefined && component.reason.length > 0) {
        const reason = doc.createElement("p");
        reason.className = "update-component-reason";
        reason.textContent = `必需原因：${component.reason}`;
        card.append(reason);
      }
      updateComponents.append(card);
    }
  }

  function renderUpdatePlan(plan: UpdatePlan): void {
    currentUpdatePlan = plan;
    hideAlert();
    clearUpdateSensitiveInputs();

    updateCurrentVersion.textContent = plan.currentVersion;
    updateTargetVersion.textContent = plan.targetVersion;
    updateOrigin.textContent = plan.origin;
    updateResources.textContent = `${plan.workerName} / ${plan.databaseName}（${plan.databaseId}）`;
    updateReleaseNotes.textContent =
      plan.releaseNotes.trim().length > 0 ? plan.releaseNotes : "该版本未提供更新说明。";

    selectedUpdateComponents = new Set<UpdateComponentId>(
      plan.updateAvailable
        ? plan.components.filter((component) => component.changed).map((component) => component.id)
        : [],
    );
    renderUpdateComponents(plan);

    updateRequiredComponents.textContent =
      plan.requiredComponents.length > 0
        ? plan.requiredComponents.map((id) => UPDATE_COMPONENT_LABELS[id]).join("、")
        : plan.updateAvailable
          ? "无（已变化组件均为可选；存在联动限制的组件仍需同时选择）"
          : "无";

    setListItems(updateDependencies, plan.dependencyRules);
    updateDependenciesBlock.hidden = plan.dependencyRules.length === 0;

    updateMigrationImpact.textContent = plan.migrationImpact;
    updateMigrationPreviews.replaceChildren();
    for (const preview of plan.migrationPreviews) {
      const container = doc.createElement("div");
      container.className = "migration-preview";
      const heading = doc.createElement("div");
      heading.className = "migration-preview-name";
      heading.textContent = preview.name;
      const sql = doc.createElement("pre");
      sql.textContent = preview.sql;
      container.append(heading, sql);
      updateMigrationPreviews.append(container);
    }

    setListItems(updateActions, plan.actions);
    setListItems(updateNonActions, plan.nonActions);
    setListItems(updateWarnings, plan.warnings);
    updateWarningsBlock.hidden = plan.warnings.length === 0;

    updateConfirmPlanInput.checked = false;
    updateConfirmPlanInput.disabled = !plan.updateAvailable;
    updateCancelButton.disabled = false;
    updateExecuteButton.textContent = "确认并执行版本更新";
    updateFormSection.hidden = true;
    updateResultSection.hidden = true;
    updatePlanSection.hidden = false;
    updateUpdateButtonState();
  }

  function applyMode(nextMode: WizardMode): void {
    mode = nextMode;
    const isDeploy = mode === "deploy";
    modeDeployButton.dataset.active = String(isDeploy);
    modeDeployButton.setAttribute("aria-pressed", String(isDeploy));
    modeUpdateButton.dataset.active = String(!isDeploy);
    modeUpdateButton.setAttribute("aria-pressed", String(!isDeploy));
    formSection.hidden = !isDeploy;
    planSection.hidden = true;
    progressSection.hidden = true;
    resultSection.hidden = true;
    updateFormSection.hidden = isDeploy;
    updatePlanSection.hidden = true;
    updateResultSection.hidden = true;
  }

  function setMode(nextMode: WizardMode): void {
    if (planning || deploying || planningUpdate || updating || mode === nextMode) {
      return;
    }
    hideAlert();
    const hadDeployPlan = currentPlan !== null;
    const hadUpdatePlan = currentUpdatePlan !== null;
    clearPlanSections();
    resetUpdatePlanState();
    resetUpdateResult();
    resetProgress();
    clearSensitiveInputs();
    if (hadDeployPlan) {
      void postJson("/api/cancel", {}).catch(() => undefined);
    }
    if (hadUpdatePlan) {
      void postJson("/api/update/cancel", {}).catch(() => undefined);
    }
    applyMode(nextMode);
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

  function readUpdateFormRequest(): {
    readonly request?: DeploymentRequest;
    readonly error?: string;
  } {
    const accountId = updateAccountIdInput.value.trim();
    const apiToken = updateApiTokenInput.value.trim();
    const workbenchPassword = updateWorkbenchPasswordInput.value;
    if (accountId.length === 0 || apiToken.length === 0 || workbenchPassword.length === 0) {
      return { error: "请填写 Cloudflare Account ID、API Token 和工作台密码。" };
    }
    return { request: { accountId, apiToken, workbenchPassword } };
  }

  async function handleUpdatePlanSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (planningUpdate || updating) {
      return;
    }
    hideAlert();
    const formResult = readUpdateFormRequest();
    if (formResult.error !== undefined || formResult.request === undefined) {
      showAlert(formResult.error ?? "请检查更新信息。", "error");
      return;
    }

    planningUpdate = true;
    updateCheckButton.disabled = true;
    updateClearFormButton.disabled = true;
    updateCheckButton.textContent = "检查中…";
    try {
      const payload = await postJson("/api/update/plan", formResult.request);
      const plan = parseUpdatePlanPayload(payload);
      renderUpdatePlan(plan);
    } catch (error) {
      const safeError = toWizardError(error);
      clearUpdateSensitiveInputs();
      resetUpdatePlanState();
      resetUpdateResult();
      updateFormSection.hidden = false;
      updatePlanSection.hidden = true;
      updateResultSection.hidden = true;
      showAlert(safeError.message, "error");
    } finally {
      planningUpdate = false;
      updateCheckButton.disabled = false;
      updateClearFormButton.disabled = false;
      updateCheckButton.textContent = "检查并生成更新计划";
    }
  }

  function renderUpdateResult(result: UpdateResult): void {
    currentUpdatePlan = null;
    selectedUpdateComponents = new Set<UpdateComponentId>();
    updateResultTitle.textContent = result.success ? "版本更新成功" : "版本更新失败";
    updateResultStatus.textContent = result.success
      ? "版本更新已完成并通过线上验证。"
      : "版本更新未完成；已执行的操作不会自动回滚，未选中的组件不会被修改。";
    updateResultVersions.textContent = `${result.currentVersion} → ${result.targetVersion}`;
    updateFinalVersion.textContent = result.finalVersion.length > 0 ? result.finalVersion : "—";
    updateResultMessage.textContent = result.success
      ? "版本更新完成，工作台已更新。"
      : (result.error?.message ?? "版本更新失败");
    updateResultMessage.dataset.kind = result.success ? "success" : "error";
    if (result.error !== undefined) {
      updateResultCode.textContent = result.error.code;
      updateResultCode.hidden = false;
    } else {
      updateResultCode.textContent = "";
      updateResultCode.hidden = true;
    }

    updateResultComponents.replaceChildren();
    for (const id of UPDATE_COMPONENT_IDS) {
      const component: UpdateComponentResult = result.components.find(
        (candidate) => candidate.id === id,
      ) ?? {
        id,
        status: "skipped",
        detail: "未返回该组件结果",
      };
      const row = doc.createElement("div");
      row.className = "result-component";
      const info = doc.createElement("div");
      info.className = "result-component-info";
      const name = doc.createElement("span");
      name.className = "result-component-name";
      name.textContent = UPDATE_COMPONENT_LABELS[component.id];
      info.append(name);
      if (component.detail !== undefined && component.detail.length > 0) {
        const detail = doc.createElement("span");
        detail.className = "result-component-detail";
        detail.textContent = component.detail;
        info.append(detail);
      }
      if (component.migrations !== undefined && component.migrations.length > 0) {
        const migrations = doc.createElement("span");
        migrations.className = "result-component-detail mono";
        migrations.textContent = `已执行迁移：${component.migrations.join(", ")}`;
        info.append(migrations);
      }
      const badge = createBadge(
        UPDATE_COMPONENT_STATUS_LABELS[component.status],
        UPDATE_COMPONENT_STATUS_BADGES[component.status],
      );
      row.append(info, badge);
      updateResultComponents.append(row);
    }

    if (result.verification !== undefined) {
      const verificationItems = result.verification.checks.map((check) => {
        let text = `${CHECK_LABELS[check.id] ?? check.id}: ${check.ok ? "通过" : "未通过"}`;
        if (!check.ok && check.detail !== undefined && check.detail.length > 0) {
          text += `（${check.detail}）`;
        }
        return text;
      });
      setListItems(updateVerification, verificationItems);
      updateVerificationBlock.hidden = verificationItems.length === 0;
    } else {
      updateVerification.replaceChildren();
      updateVerificationBlock.hidden = true;
    }

    setListItems(updateResultWarnings, result.warnings);
    updateResultWarningsBlock.hidden = result.warnings.length === 0;

    updateConfirmPlanInput.checked = false;
    updateExecuteButton.disabled = true;
    updateCancelButton.disabled = false;
    updateFormSection.hidden = true;
    updatePlanSection.hidden = true;
    updateResultSection.hidden = false;
  }

  function showUpdateFailureResult(plan: UpdatePlan, error: WizardRequestError): void {
    const components: UpdateComponentResult[] = plan.components.map((component) => ({
      id: component.id,
      status: component.changed ? "skipped" : "no-update",
      detail: component.changed ? "未执行" : "Release Manifest 未检测到变化",
    }));
    renderUpdateResult({
      success: false,
      origin: plan.origin,
      workerName: plan.workerName,
      databaseName: plan.databaseName,
      currentVersion: plan.currentVersion,
      targetVersion: plan.targetVersion,
      finalVersion: plan.currentVersion,
      components,
      error: { code: error.code, message: error.message },
      warnings: plan.warnings,
    });
  }

  async function handleUpdateExecute(): Promise<void> {
    if (currentUpdatePlan === null || planningUpdate || updating) {
      return;
    }
    const plan = currentUpdatePlan;
    if (!plan.updateAvailable) {
      showAlert("当前无需更新。", "info");
      return;
    }
    const validationError = validateUpdateSelectionLocal(plan, selectedUpdateComponents);
    if (validationError !== null) {
      showAlert(validationError, "error");
      updateUpdateButtonState();
      return;
    }
    if (!updateConfirmPlanInput.checked) {
      showAlert("请先勾选确认更新计划。", "error");
      return;
    }
    const selectedComponents = UPDATE_COMPONENT_IDS.filter((id) =>
      selectedUpdateComponents.has(id),
    );
    if (selectedComponents.length === 0) {
      showAlert("请至少选择一个需要更新的组件。", "error");
      return;
    }

    hideAlert();
    updating = true;
    clearUpdateSensitiveInputs();
    updateExecuteButton.disabled = true;
    updateCancelButton.disabled = true;
    updateConfirmPlanInput.disabled = true;
    updateExecuteButton.textContent = "更新执行中…";
    try {
      const payload = await postJson("/api/update/execute", {
        planId: plan.planId,
        confirmed: true,
        selectedComponents,
      });
      const result = parseUpdateResultPayload(payload);
      renderUpdateResult(result);
    } catch (error) {
      const safeError = toWizardError(error);
      clearUpdateSensitiveInputs();
      showUpdateFailureResult(plan, safeError);
    } finally {
      updating = false;
      updateConfirmPlanInput.disabled = false;
      updateCancelButton.disabled = false;
      updateExecuteButton.textContent = "确认并执行版本更新";
      updateUpdateButtonState();
    }
  }

  async function handleUpdateCancel(): Promise<void> {
    if (planningUpdate || updating) {
      return;
    }
    hideAlert();
    updateCancelButton.disabled = true;
    let cancelError: WizardRequestError | undefined;
    try {
      await postJson("/api/update/cancel", {});
    } catch (error) {
      cancelError = toWizardError(error);
    }
    resetUpdatePlanState();
    resetUpdateResult();
    clearUpdateSensitiveInputs();
    updatePlanSection.hidden = true;
    updateResultSection.hidden = true;
    updateFormSection.hidden = mode !== "update";
    updateCancelButton.disabled = false;
    if (cancelError !== undefined) {
      showAlert(`已清空页面输入，但取消本地更新计划时出现问题：${cancelError.message}`, "error");
    } else {
      showAlert("已取消待确认的更新计划并清空敏感输入。", "info");
    }
  }

  function handleUpdateClearForm(): void {
    if (planningUpdate || updating) {
      return;
    }
    clearUpdateSensitiveInputs();
    hideAlert();
  }

  function handleUpdateClearState(): void {
    if (planningUpdate || updating) {
      return;
    }
    resetUpdatePlanState();
    resetUpdateResult();
    clearUpdateSensitiveInputs();
    hideAlert();
    updatePlanSection.hidden = true;
    updateResultSection.hidden = true;
    updateFormSection.hidden = mode !== "update";
    if (mode === "update") {
      updateAccountIdInput.focus();
    }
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

  modeDeployButton.addEventListener("click", () => {
    setMode("deploy");
  });
  modeUpdateButton.addEventListener("click", () => {
    setMode("update");
  });
  updateForm.addEventListener("submit", (event) => {
    void handleUpdatePlanSubmit(event);
  });
  updateClearFormButton.addEventListener("click", handleUpdateClearForm);
  updateConfirmPlanInput.addEventListener("change", updateUpdateButtonState);
  updateExecuteButton.addEventListener("click", () => {
    void handleUpdateExecute();
  });
  updateCancelButton.addEventListener("click", () => {
    void handleUpdateCancel();
  });
  updateClearStateButton.addEventListener("click", handleUpdateClearState);

  applyMode("deploy");

  const view = doc.defaultView;
  const handlePageHide = (): void => {
    const hadPendingPlan = currentPlan !== null || planning;
    const hadPendingUpdatePlan = currentUpdatePlan !== null || planningUpdate;
    clearPlanSections();
    resetUpdatePlanState();
    resetForm();
    clearUpdateSensitiveInputs();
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
    if (hadPendingUpdatePlan && accessToken.length > 0) {
      const tokenForCancel = accessToken;
      void fetchImpl("/api/update/cancel", {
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
      currentUpdatePlan = null;
      selectedUpdateComponents = new Set<UpdateComponentId>();
      accessToken = "";
    },
  };
}
