import { describe, expect, it } from "vitest";

import {
  buildUpdatePlanDetails,
  compareVersions,
  UPDATE_NON_ACTIONS,
  validateUpdateSelection,
} from "../src/update-plan.js";
import type { UpdateComponentId } from "../src/types.js";
import {
  addMigration,
  createVersionedManifest,
  TARGET_VERSION,
  withAssetChange,
  withWorkerChange,
} from "./update-fixtures.js";

function component(details: ReturnType<typeof buildUpdatePlanDetails>, id: UpdateComponentId) {
  const found = details.components.find((item) => item.id === id);
  if (found === undefined) {
    throw new Error(`Missing component ${id}`);
  }
  return found;
}

describe("Version update planning", () => {
  it("compares semantic versions numerically", () => {
    expect(compareVersions("0.1.0", "0.2.0")).toBe(-1);
    expect(compareVersions("0.10.0", "0.9.9")).toBe(1);
    expect(compareVersions("1.2.3", "1.2.3")).toBe(0);
    expect(() => compareVersions("v1.2.3", "1.2.3")).toThrow();
  });

  it("reports no changes when the current and target manifests are identical", () => {
    const current = createVersionedManifest();
    const target = createVersionedManifest();
    const details = buildUpdatePlanDetails({
      current,
      target,
      targetMigrations: new Map(),
    });

    expect(details.hasChanges).toBe(false);
    expect(details.components.every((item) => !item.changed && !item.required)).toBe(true);
    expect(details.requiredComponents).toEqual([]);
    expect(details.migrationPreviews).toEqual([]);
    expect(details.nonActions).toEqual(UPDATE_NON_ACTIONS);
    expect(details.actions.join("\n")).toContain("无需执行更新");
  });

  it("detects worker changes from manifest module hashes, not version numbers", () => {
    const current = createVersionedManifest(TARGET_VERSION);
    const target = withWorkerChange(createVersionedManifest(TARGET_VERSION));
    const details = buildUpdatePlanDetails({
      current,
      target,
      targetMigrations: new Map(),
    });

    const worker = component(details, "worker");
    expect(worker.changed).toBe(true);
    expect(worker.required).toBe(false);
    expect(worker.requires).toEqual([]);
    expect(worker.details.join("\n")).toContain("修改 Worker 模块");
    expect(component(details, "assets").changed).toBe(false);
    expect(component(details, "migrations").changed).toBe(false);
    expect(details.hasChanges).toBe(true);
  });

  it("couples changed Worker and Static Assets because one Wrangler deploy publishes both", () => {
    const current = createVersionedManifest();
    let target = withWorkerChange(createVersionedManifest(TARGET_VERSION));
    target = withAssetChange(target);
    const details = buildUpdatePlanDetails({
      current,
      target,
      targetMigrations: new Map(),
    });

    const worker = component(details, "worker");
    const assets = component(details, "assets");
    expect(worker.changed).toBe(true);
    expect(assets.changed).toBe(true);
    expect(worker.requires).toEqual(["assets"]);
    expect(assets.requires).toEqual(["worker"]);
    expect(worker.required).toBe(false);
    expect(assets.required).toBe(false);
    expect(worker.reason).toContain("同一次 Wrangler deploy");
    expect(details.dependencyRules.join("\n")).toContain("必须同时更新");

    expect(validateUpdateSelection(details.components, ["worker"])).toMatchObject({
      ok: false,
      code: "UPDATE_INCOMPATIBLE",
    });
    expect(validateUpdateSelection(details.components, ["assets"])).toMatchObject({
      ok: false,
      code: "UPDATE_INCOMPATIBLE",
    });
    expect(validateUpdateSelection(details.components, ["worker", "assets"])).toMatchObject({
      ok: true,
      selected: ["worker", "assets"],
    });
  });

  it("marks all changed components required when app code and database migrations change together", () => {
    const current = createVersionedManifest();
    const added = addMigration(
      withAssetChange(withWorkerChange(createVersionedManifest(TARGET_VERSION))),
      "0002_update.sql",
      "ALTER TABLE items ADD COLUMN title TEXT;\n",
    );
    const target = added.manifest;
    const targetMigrations = new Map<string, Uint8Array>([
      ["0001_init.sql", new TextEncoder().encode("CREATE TABLE items (id TEXT PRIMARY KEY);\n")],
      ["0002_update.sql", added.bytes],
    ]);
    const details = buildUpdatePlanDetails({ current, target, targetMigrations });

    expect(details.requiredComponents).toEqual(["worker", "assets", "migrations"]);
    expect(details.components.every((item) => item.changed && item.required)).toBe(true);
    expect(component(details, "migrations").details.join("\n")).toContain("0002_update.sql");
    expect(details.migrationPreviews).toEqual([
      {
        name: "0002_update.sql",
        sql: "ALTER TABLE items ADD COLUMN title TEXT;\n",
      },
    ]);
    expect(details.migrationImpact).toContain("0002_update.sql");
    expect(details.migrationImpact).toContain("不会重建数据库");

    expect(validateUpdateSelection(details.components, ["worker", "assets"])).toMatchObject({
      ok: false,
      code: "UPDATE_SELECTION_INVALID",
    });
    expect(validateUpdateSelection(details.components, ["migrations"])).toMatchObject({
      ok: false,
      code: "UPDATE_SELECTION_INVALID",
    });
    expect(
      validateUpdateSelection(details.components, ["worker", "assets", "migrations"]),
    ).toMatchObject({ ok: true });
  });

  it("allows selecting migrations alone when only migrations changed", () => {
    const current = createVersionedManifest();
    const added = addMigration(
      createVersionedManifest(TARGET_VERSION),
      "0002_update.sql",
      "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
    );
    const details = buildUpdatePlanDetails({
      current,
      target: added.manifest,
      targetMigrations: new Map([["0002_update.sql", added.bytes]]),
    });

    const migrations = component(details, "migrations");
    expect(migrations.changed).toBe(true);
    expect(migrations.required).toBe(false);
    expect(component(details, "worker").changed).toBe(false);
    expect(component(details, "assets").changed).toBe(false);
    expect(details.dependencyRules.join("\n")).toContain("仅数据库迁移有变化");
    expect(validateUpdateSelection(details.components, ["migrations"])).toMatchObject({
      ok: true,
      selected: ["migrations"],
    });
    expect(validateUpdateSelection(details.components, ["worker"])).toMatchObject({
      ok: false,
      code: "UPDATE_SELECTION_INVALID",
    });
    expect(validateUpdateSelection(details.components, [])).toMatchObject({
      ok: false,
      code: "UPDATE_SELECTION_INVALID",
    });
  });

  it("treats all target components as changed when the current manifest is unavailable", () => {
    const added = addMigration(
      withAssetChange(withWorkerChange(createVersionedManifest(TARGET_VERSION))),
      "0002_update.sql",
      "CREATE TABLE notes (id TEXT PRIMARY KEY);\n",
    );
    const details = buildUpdatePlanDetails({
      current: undefined,
      target: added.manifest,
      targetMigrations: new Map([["0002_update.sql", added.bytes]]),
    });

    expect(details.components.every((item) => item.changed && item.required)).toBe(true);
    expect(details.warnings.join("\n")).toContain("没有可用的 Release Manifest");
    expect(details.dependencyRules.join("\n")).toContain("无法证明组件未变化");
    expect(details.migrationPreviews[0]?.name).toBe("0002_update.sql");
  });

  it("does not mark migrations changed when the target has no migrations and the current manifest is unavailable", () => {
    const target = withAssetChange(withWorkerChange(createVersionedManifest(TARGET_VERSION)));
    const noMigrations = { ...target, migrations: [] };
    const details = buildUpdatePlanDetails({
      current: undefined,
      target: noMigrations,
      targetMigrations: new Map(),
    });

    expect(component(details, "worker").changed).toBe(true);
    expect(component(details, "assets").changed).toBe(true);
    expect(component(details, "migrations").changed).toBe(false);
    expect(details.migrationImpact).toContain("不会执行 D1 迁移");
  });
});
