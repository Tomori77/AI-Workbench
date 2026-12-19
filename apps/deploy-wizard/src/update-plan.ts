import type { ReleaseManifest, ReleaseMigration } from "./release/types.js";
import type { UpdateComponent, UpdateComponentId, UpdateMigrationPreview } from "./types.js";

export const UPDATE_COMPONENT_LABELS: Readonly<Record<UpdateComponentId, string>> = {
  worker: "Worker 后端",
  assets: "前端页面和 Static Assets",
  migrations: "D1 数据库迁移",
};

export const UPDATE_NON_ACTIONS: readonly string[] = [
  "不会重建或删除 D1 数据库，不会清空现有数据。",
  "不会重新设置工作台密码，不会写入或修改 WORKBENCH_PASSWORD_HASH Secret。",
  "不会读取、覆盖或清除 DeepSeek API Key 及其他现有 Secrets 和用户配置。",
  "不会执行本地构建，直接使用已校验的 Release Bundle。",
  "不会修改未选中的组件。",
  "不会执行 Git 操作。",
];

const UPDATE_COMPONENT_ORDER: readonly UpdateComponentId[] = ["worker", "assets", "migrations"];
const VERSION_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const MAX_MIGRATION_PREVIEW_CHARS = 4000;
const MAX_MIGRATION_PREVIEWS = 5;

export interface UpdatePlanDetails {
  readonly components: readonly UpdateComponent[];
  readonly requiredComponents: readonly UpdateComponentId[];
  readonly dependencyRules: readonly string[];
  readonly migrationPreviews: readonly UpdateMigrationPreview[];
  readonly pendingMigrations: readonly string[];
  readonly migrationImpact: string;
  readonly actions: readonly string[];
  readonly nonActions: readonly string[];
  readonly warnings: readonly string[];
  readonly hasChanges: boolean;
}

export interface UpdateSelectionValidation {
  readonly ok: boolean;
  readonly selected?: readonly UpdateComponentId[];
  readonly code?: "UPDATE_SELECTION_INVALID" | "UPDATE_INCOMPATIBLE";
  readonly message?: string;
}

export function compareVersions(left: string, right: string): number {
  const leftMatch = VERSION_PATTERN.exec(left);
  const rightMatch = VERSION_PATTERN.exec(right);
  if (leftMatch === null || rightMatch === null) {
    throw new Error("Invalid semantic version");
  }
  for (let index = 1; index <= 3; index += 1) {
    const leftPart = Number(leftMatch[index]);
    const rightPart = Number(rightMatch[index]);
    if (leftPart !== rightPart) {
      return leftPart < rightPart ? -1 : 1;
    }
  }
  return 0;
}

function workerDiff(
  current: ReleaseManifest | undefined,
  target: ReleaseManifest,
): { readonly changed: boolean; readonly details: string[] } {
  if (current === undefined) {
    return {
      changed: true,
      details: ["当前版本 Release Manifest 不可用，无法证明 Worker 未变化；按目标版本更新。"],
    };
  }
  const configChanged =
    current.worker.name !== target.worker.name ||
    current.worker.main_module !== target.worker.main_module ||
    current.worker.compatibility_date !== target.worker.compatibility_date ||
    JSON.stringify(current.worker.compatibility_flags) !==
      JSON.stringify(target.worker.compatibility_flags);
  const currentModules = new Map(current.worker.modules.map((module) => [module.path, module]));
  const targetModules = new Map(target.worker.modules.map((module) => [module.path, module]));
  const added = target.worker.modules
    .filter((module) => !currentModules.has(module.path))
    .map((module) => module.path);
  const removed = current.worker.modules
    .filter((module) => !targetModules.has(module.path))
    .map((module) => module.path);
  const changed = target.worker.modules
    .filter((module) => {
      const previous = currentModules.get(module.path);
      return (
        previous !== undefined &&
        (previous.sha256 !== module.sha256 ||
          previous.size !== module.size ||
          previous.content_type !== module.content_type)
      );
    })
    .map((module) => module.path);

  const details: string[] = [];
  if (configChanged) {
    details.push("Worker 配置（名称、入口或兼容性）有变化。");
  }
  if (added.length > 0) {
    details.push(`新增 Worker 模块：${added.join(", ")}`);
  }
  if (changed.length > 0) {
    details.push(`修改 Worker 模块：${changed.join(", ")}`);
  }
  if (removed.length > 0) {
    details.push(`移除 Worker 模块：${removed.join(", ")}`);
  }
  if (details.length === 0) {
    return { changed: false, details: ["Release Manifest 中 Worker 未变化。"] };
  }
  return { changed: true, details };
}

function assetsDiff(
  current: ReleaseManifest | undefined,
  target: ReleaseManifest,
): { readonly changed: boolean; readonly details: string[] } {
  if (current === undefined) {
    return {
      changed: true,
      details: [
        "当前版本 Release Manifest 不可用，无法证明 Static Assets 未变化；按目标版本更新。",
      ],
    };
  }
  const configChanged =
    JSON.stringify(current.assets.config) !== JSON.stringify(target.assets.config);
  const currentFiles = new Map(current.assets.files.map((file) => [file.path, file]));
  const targetFiles = new Map(target.assets.files.map((file) => [file.path, file]));
  const added = target.assets.files
    .filter((file) => !currentFiles.has(file.path))
    .map((file) => file.path);
  const removed = current.assets.files
    .filter((file) => !targetFiles.has(file.path))
    .map((file) => file.path);
  const changed = target.assets.files
    .filter((file) => {
      const previous = currentFiles.get(file.path);
      return (
        previous !== undefined &&
        (previous.sha256 !== file.sha256 ||
          previous.size !== file.size ||
          previous.content_type !== file.content_type)
      );
    })
    .map((file) => file.path);

  const details: string[] = [];
  if (configChanged) {
    details.push("Static Assets 配置有变化。");
  }
  if (added.length > 0) {
    details.push(`新增静态资源：${added.join(", ")}`);
  }
  if (changed.length > 0) {
    details.push(`修改静态资源：${changed.join(", ")}`);
  }
  if (removed.length > 0) {
    details.push(`移除静态资源：${removed.join(", ")}`);
  }
  if (details.length === 0) {
    return { changed: false, details: ["Release Manifest 中前端页面与 Static Assets 未变化。"] };
  }
  return { changed: true, details };
}

function migrationsDiff(
  current: ReleaseManifest | undefined,
  target: ReleaseManifest,
): {
  readonly changed: boolean;
  readonly pending: readonly ReleaseMigration[];
  readonly details: string[];
  readonly warnings: string[];
} {
  if (current === undefined) {
    if (target.migrations.length === 0) {
      return {
        changed: false,
        pending: [],
        details: ["目标版本不包含数据库迁移。"],
        warnings: [],
      };
    }
    return {
      changed: true,
      pending: target.migrations,
      details: [
        `目标版本包含 ${target.migrations.length} 个数据库迁移文件（当前版本 Manifest 不可用，Wrangler 会跳过已应用迁移）：${target.migrations.map((item) => item.name).join(", ")}`,
      ],
      warnings: [],
    };
  }
  const currentMigrations = new Map(current.migrations.map((item) => [item.name, item]));
  const pending = target.migrations.filter((item) => {
    const previous = currentMigrations.get(item.name);
    return previous === undefined || previous.sha256 !== item.sha256 || previous.size !== item.size;
  });
  const removed = current.migrations
    .filter((item) => !target.migrations.some((candidate) => candidate.name === item.name))
    .map((item) => item.name);
  const details: string[] = [];
  const warnings: string[] = [];
  if (pending.length > 0) {
    details.push(`待执行数据库迁移：${pending.map((item) => item.name).join(", ")}`);
  }
  if (removed.length > 0) {
    warnings.push(`目标版本移除了迁移文件（不会自动回滚数据库）：${removed.join(", ")}`);
  }
  if (details.length === 0) {
    details.push("Release Manifest 中数据库迁移未变化。");
  }
  return { changed: pending.length > 0, pending, details, warnings };
}

function buildMigrationPreviews(
  pending: readonly ReleaseMigration[],
  targetMigrations: ReadonlyMap<string, Uint8Array>,
): readonly UpdateMigrationPreview[] {
  const previews: UpdateMigrationPreview[] = [];
  for (const migration of pending.slice(0, MAX_MIGRATION_PREVIEWS)) {
    const bytes = targetMigrations.get(migration.name);
    if (bytes === undefined) {
      continue;
    }
    let sql = new TextDecoder().decode(bytes);
    if (sql.length > MAX_MIGRATION_PREVIEW_CHARS) {
      sql = `${sql.slice(0, MAX_MIGRATION_PREVIEW_CHARS)}\n…（内容已截断）`;
    }
    previews.push({ name: migration.name, sql });
  }
  return previews;
}

export function buildUpdatePlanDetails(input: {
  readonly current: ReleaseManifest | undefined;
  readonly target: ReleaseManifest;
  readonly targetMigrations: ReadonlyMap<string, Uint8Array>;
}): UpdatePlanDetails {
  const worker = workerDiff(input.current, input.target);
  const assets = assetsDiff(input.current, input.target);
  const migrations = migrationsDiff(input.current, input.target);
  const appChanged = worker.changed || assets.changed;
  const migrationsChanged = migrations.changed;
  const allRequired = appChanged && migrationsChanged;
  const couplingReason =
    "Worker 后端与前端 Static Assets 由同一次 Wrangler deploy 原子发布，必须同时更新。";
  const compatibilityReason =
    "目标版本同时包含应用代码与数据库迁移；为避免 Worker/前端与数据库结构不兼容，必须一起更新。";

  const workerRequires: readonly UpdateComponentId[] =
    worker.changed && assets.changed ? ["assets"] : [];
  const assetsRequires: readonly UpdateComponentId[] =
    worker.changed && assets.changed ? ["worker"] : [];
  const workerReason =
    allRequired && worker.changed
      ? compatibilityReason
      : workerRequires.length > 0
        ? couplingReason
        : undefined;
  const assetsReason =
    allRequired && assets.changed
      ? compatibilityReason
      : assetsRequires.length > 0
        ? couplingReason
        : undefined;
  const migrationsReason = allRequired && migrationsChanged ? compatibilityReason : undefined;

  const componentMap: Record<UpdateComponentId, UpdateComponent> = {
    worker: {
      id: "worker",
      changed: worker.changed,
      required: allRequired && worker.changed,
      requires: workerRequires,
      ...(workerReason !== undefined ? { reason: workerReason } : {}),
      details: worker.details,
    },
    assets: {
      id: "assets",
      changed: assets.changed,
      required: allRequired && assets.changed,
      requires: assetsRequires,
      ...(assetsReason !== undefined ? { reason: assetsReason } : {}),
      details: assets.details,
    },
    migrations: {
      id: "migrations",
      changed: migrationsChanged,
      required: allRequired && migrationsChanged,
      requires: [],
      ...(migrationsReason !== undefined ? { reason: migrationsReason } : {}),
      details: migrations.details,
    },
  };
  const components = UPDATE_COMPONENT_ORDER.map((id) => componentMap[id]);

  const dependencyRules: string[] = [];
  if (worker.changed && assets.changed) {
    dependencyRules.push(couplingReason);
  }
  if (allRequired) {
    dependencyRules.push(
      "目标版本同时包含应用代码与数据库迁移：Worker/前端与 D1 迁移必须一起更新，不能只更新其中一类。",
    );
  } else if (migrationsChanged) {
    dependencyRules.push("仅数据库迁移有变化，可选择单独执行迁移；不会更新 Worker/前端。");
  }
  if (input.current === undefined) {
    dependencyRules.push(
      "当前版本 Release Manifest 不可用，无法证明组件未变化；目标版本包含的组件均按已变化处理。",
    );
  }

  const pendingMigrations = migrations.pending;
  const migrationPreviews = buildMigrationPreviews(pendingMigrations, input.targetMigrations);
  const migrationNames = pendingMigrations.map((item) => item.name);
  const migrationImpact =
    pendingMigrations.length > 0
      ? `将在现有 D1 数据库上执行 ${pendingMigrations.length} 个迁移文件（${migrationNames.join(", ")}）；Wrangler 会跳过已应用迁移；不会重建数据库、删除数据或清空表。`
      : "目标版本没有新的数据库迁移，不会执行 D1 迁移。";

  const actions: string[] = [];
  if (migrationsChanged) {
    actions.push(
      `在现有 D1 数据库 ${input.target.runtime.database_name} 上执行目标版本迁移：${migrationNames.join(", ") || "无待执行迁移"}`,
    );
  }
  if (worker.changed) {
    actions.push("使用已校验的 Release Bundle 更新 Worker 后端。");
  }
  if (assets.changed) {
    actions.push("使用已校验的 Release Bundle 更新前端页面与 Static Assets。");
  }
  if (!worker.changed && !assets.changed && !migrationsChanged) {
    actions.push("目标版本组件均无变化，无需执行更新。");
  }
  actions.push(
    "更新完成后执行线上验证（前端页面、健康检查、未认证保护、登录、Session、退出登录）。",
  );

  const nonActions = [...UPDATE_NON_ACTIONS];

  const warnings = [...migrations.warnings];
  if (input.current === undefined) {
    warnings.push(
      "当前版本没有可用的 Release Manifest，无法证明组件未变化；目标版本包含的组件按已变化处理。",
    );
  }

  return {
    components,
    requiredComponents: components
      .filter((component) => component.required)
      .map((component) => component.id),
    dependencyRules,
    migrationPreviews,
    pendingMigrations: migrationNames,
    migrationImpact,
    actions,
    nonActions,
    warnings,
    hasChanges: worker.changed || assets.changed || migrationsChanged,
  };
}

export function validateUpdateSelection(
  components: readonly UpdateComponent[],
  selectedInput: readonly UpdateComponentId[],
): UpdateSelectionValidation {
  const byId = new Map(components.map((component) => [component.id, component]));
  const selected: UpdateComponentId[] = [];
  for (const id of selectedInput) {
    const component = byId.get(id);
    if (component === undefined) {
      return {
        ok: false,
        code: "UPDATE_SELECTION_INVALID",
        message: `未知的更新组件：${String(id)}`,
      };
    }
    if (!component.changed) {
      return {
        ok: false,
        code: "UPDATE_SELECTION_INVALID",
        message: `组件“${UPDATE_COMPONENT_LABELS[id]}”无需更新，不能选择。`,
      };
    }
    if (!selected.includes(id)) {
      selected.push(id);
    }
  }
  if (selected.length === 0) {
    return {
      ok: false,
      code: "UPDATE_SELECTION_INVALID",
      message: "请至少选择一个需要更新的组件。",
    };
  }
  for (const component of components) {
    if (component.required && !selected.includes(component.id)) {
      return {
        ok: false,
        code: "UPDATE_SELECTION_INVALID",
        message: `必须选择组件“${UPDATE_COMPONENT_LABELS[component.id]}”：${component.reason ?? "存在更新依赖"}`,
      };
    }
    if (!selected.includes(component.id)) {
      continue;
    }
    for (const requiredId of component.requires) {
      if (!selected.includes(requiredId)) {
        return {
          ok: false,
          code: "UPDATE_INCOMPATIBLE",
          message: `选择“${UPDATE_COMPONENT_LABELS[component.id]}”时必须同时选择“${UPDATE_COMPONENT_LABELS[requiredId]}”：${component.reason ?? "存在更新依赖"}`,
        };
      }
    }
  }

  const worker = byId.get("worker");
  const assets = byId.get("assets");
  const migrations = byId.get("migrations");
  const appChanged = (worker?.changed ?? false) || (assets?.changed ?? false);
  const migrationsChanged = migrations?.changed ?? false;
  if (appChanged && migrationsChanged) {
    const appSelected = selected.includes("worker") || selected.includes("assets");
    const migrationsSelected = selected.includes("migrations");
    if (appSelected && !migrationsSelected) {
      return {
        ok: false,
        code: "UPDATE_INCOMPATIBLE",
        message: "Worker/前端与数据库迁移必须一起更新，不能跳过数据库迁移。",
      };
    }
    if (migrationsSelected && !appSelected) {
      return {
        ok: false,
        code: "UPDATE_INCOMPATIBLE",
        message: "数据库迁移必须与 Worker/前端一起更新，不能只执行数据库迁移。",
      };
    }
  }

  return { ok: true, selected };
}
