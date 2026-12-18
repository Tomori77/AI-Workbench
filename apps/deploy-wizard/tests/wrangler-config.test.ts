import { join } from "node:path";
import { tmpdir } from "node:os";

import { describe, expect, it } from "vitest";

import {
  buildProductionWranglerConfig,
  loadBaseWranglerConfig,
  parseJsonc,
} from "../src/wrangler-config.js";
import { resolveDefaultRepoRoot, resolveProjectPaths } from "../src/types.js";
import { expectSafeDeploymentError } from "./fakes.js";

const project = resolveProjectPaths(resolveDefaultRepoRoot());

describe("wrangler-config", () => {
  it("parses JSONC comments and trailing commas while preserving string contents", () => {
    const parsed = parseJsonc(`{
      // line comment
      "name": "personal-ai-os",
      "url": "https://example.test/a//b", /* block comment */
      "items": [1, 2,],
    }`);
    expect(parsed).toEqual({
      name: "personal-ai-os",
      url: "https://example.test/a//b",
      items: [1, 2],
    });
  });

  it("loads the real repository Wrangler configuration without credentials", async () => {
    const config = await loadBaseWranglerConfig(project.wranglerConfigPath);
    expect(config.name).toBe("personal-ai-os");
    expect(config.d1_databases).toHaveLength(1);
    expect(config.d1_databases?.[0]?.binding).toBe("DB");
  });

  it("builds a production config with absolute paths, database ID, and non-secret vars", () => {
    const base = {
      name: "personal-ai-os",
      main: "apps/api/src/worker.ts",
      assets: { directory: "./apps/web/dist", not_found_handling: "single-page-application" },
      d1_databases: [
        {
          binding: "DB",
          database_name: "personal-ai-os-db",
          migrations_dir: "packages/database/d1/migrations",
        },
      ],
      vars: { APP_VERSION: "old", LOG_LEVEL: "debug" },
    };
    const built = buildProductionWranglerConfig(base, {
      project,
      databaseId: "db-id",
      origin: "https://personal-ai-os.test.workers.dev",
      vars: { FEATURE_SETTING: "enabled" },
    });

    expect(built).toMatchObject({
      name: "personal-ai-os",
      main: project.workerMain,
      assets: {
        directory: project.webAssetsDir,
        not_found_handling: "single-page-application",
      },
      d1_databases: [
        {
          binding: "DB",
          database_name: "personal-ai-os-db",
          database_id: "db-id",
          migrations_dir: project.migrationsDir,
        },
      ],
      vars: {
        APP_VERSION: "0.1.0",
        CORS_ORIGINS: "https://personal-ai-os.test.workers.dev",
        LOG_LEVEL: "info",
        FEATURE_SETTING: "enabled",
      },
    });
  });

  it("refuses to write secret values into config and rejects invalid base configs", async () => {
    const base = await loadBaseWranglerConfig(project.wranglerConfigPath);

    await expectSafeDeploymentError(
      async () =>
        buildProductionWranglerConfig(base, {
          project,
          databaseId: "db-id",
          origin: "https://personal-ai-os.test.workers.dev",
          vars: { WORKBENCH_PASSWORD_HASH: "hash" },
        }),
      { code: "INVALID_INPUT" },
    );
    await expectSafeDeploymentError(
      async () =>
        buildProductionWranglerConfig(
          { ...base, d1_databases: [] },
          {
            project,
            databaseId: "db-id",
            origin: "https://personal-ai-os.test.workers.dev",
            vars: {},
          },
        ),
      { code: "WORKSPACE_ERROR" },
    );
    await expectSafeDeploymentError(
      () => loadBaseWranglerConfig(join(tmpdir(), "missing-ai-os-wrangler-config.jsonc")),
      { code: "WORKSPACE_ERROR", contains: "Unable to read" },
    );
  });
});
