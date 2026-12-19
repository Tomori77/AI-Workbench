import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

import { WranglerCliAdapter, resolveWranglerBinPath } from "../src/adapters/wrangler-cli.js";
import { resolveDefaultRepoRoot, resolveProjectPaths } from "../src/types.js";
import type {
  CommandRequest,
  CommandResult,
  CommandRunner,
} from "../src/adapters/process-runner.js";
import {
  TEST_ACCOUNT_ID,
  TEST_API_TOKEN,
  TEST_WORKBENCH_PASSWORD,
  expectSafeDeploymentError,
} from "./fakes.js";
import { addMigration, createVersionedManifest, TARGET_VERSION } from "./update-fixtures.js";

const project = resolveProjectPaths(resolveDefaultRepoRoot());

interface CapturedCommand {
  readonly request: CommandRequest;
  readonly configPath: string | undefined;
  readonly config: Record<string, unknown> | undefined;
  readonly configText: string | undefined;
}

function createRunner(
  handler: (request: CommandRequest) => CommandResult = () => ({
    exitCode: 0,
    stdout: "",
    stderr: "",
  }),
): { readonly runner: CommandRunner; readonly commands: CapturedCommand[] } {
  const commands: CapturedCommand[] = [];
  const runner: CommandRunner = async (request) => {
    const configIndex = request.args.indexOf("--config");
    const configPath = configIndex >= 0 ? request.args[configIndex + 1] : undefined;
    let config: Record<string, unknown> | undefined;
    let configText: string | undefined;
    if (configPath !== undefined && existsSync(configPath)) {
      configText = readFileSync(configPath, "utf8");
      config = JSON.parse(configText) as Record<string, unknown>;
    }
    commands.push({
      request,
      configPath,
      config,
      configText,
    });
    return handler(request);
  };
  return { runner, commands };
}

function createAdapter(runner: CommandRunner): WranglerCliAdapter {
  return new WranglerCliAdapter({
    project,
    runCommand: runner,
    wranglerBinPath: "/virtual/wrangler.js",
    platform: "linux",
  });
}

describe("WranglerCliAdapter", () => {
  it("resolves the installed Wrangler CLI entry point", () => {
    const binPath = resolveWranglerBinPath();
    expect(binPath).toMatch(/wrangler(\.js)?$/i);
    expect(existsSync(binPath)).toBe(true);
  });

  it("inspects migration files in sorted order without running commands", async () => {
    const { runner, commands } = createRunner();
    const adapter = createAdapter(runner);

    const inspection = await adapter.inspectWorkspace();

    expect(inspection.migrationFiles.length).toBeGreaterThan(0);
    expect(inspection.migrationFiles.every((file) => file.endsWith(".sql"))).toBe(true);
    expect([...inspection.migrationFiles].sort()).toEqual([...inspection.migrationFiles]);
    expect(commands).toEqual([]);
  });

  it("runs the workspace build without secrets and maps failures to safe errors", async () => {
    const { runner, commands } = createRunner();
    const linuxAdapter = createAdapter(runner);
    await linuxAdapter.buildWorkspace();

    const linuxRequest = commands[0]?.request;
    expect(linuxRequest?.command).toBe("pnpm");
    expect(linuxRequest?.args).toEqual(["build"]);
    expect(linuxRequest?.cwd).toBe(project.repoRoot);
    expect(JSON.stringify(linuxRequest)).not.toContain(TEST_API_TOKEN);

    const windows = createRunner();
    const windowsAdapter = new WranglerCliAdapter({
      project,
      runCommand: windows.runner,
      wranglerBinPath: "/virtual/wrangler.js",
      platform: "win32",
    });
    await windowsAdapter.buildWorkspace();
    const windowsRequest = windows.commands[0]?.request;
    expect(windowsRequest?.args).toEqual(["/d", "/s", "/c", "pnpm build"]);
    expect(windowsRequest?.args.join(" ")).not.toContain(TEST_API_TOKEN);

    const failing = createRunner(() => ({
      exitCode: 1,
      stdout: `raw build output ${TEST_API_TOKEN}`,
      stderr: `raw build stderr ${TEST_WORKBENCH_PASSWORD}`,
    }));
    await expectSafeDeploymentError(() => createAdapter(failing.runner).buildWorkspace(), {
      code: "BUILD_FAILED",
      secrets: [TEST_API_TOKEN, TEST_WORKBENCH_PASSWORD],
    });
  });

  it("passes credentials via environment only and writes a temporary non-secret config for deploy", async () => {
    const { runner, commands } = createRunner();
    const adapter = createAdapter(runner);

    await adapter.deployWorkerAndAssets({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      databaseId: "deploy-db-id",
      origin: "https://personal-ai-os.test.workers.dev",
      vars: { FEATURE_SETTING: "enabled" },
    });

    expect(commands).toHaveLength(1);
    const captured = commands[0];
    if (captured === undefined) {
      throw new Error("missing command");
    }
    const request = captured.request;
    expect(request.command).toBe(process.execPath);
    expect(request.args).toEqual([
      "/virtual/wrangler.js",
      "deploy",
      "--config",
      captured.configPath,
    ]);
    expect(captured.configPath).toBeDefined();
    expect(request.env).toMatchObject({
      CLOUDFLARE_API_TOKEN: TEST_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      CI: "true",
      WRANGLER_SEND_METRICS: "false",
    });
    expect(request.args.join(" ")).not.toContain(TEST_API_TOKEN);
    expect(request.args.join(" ")).not.toContain(TEST_ACCOUNT_ID);
    expect(request.input).toBeUndefined();

    expect(captured.config).toMatchObject({
      name: "personal-ai-os",
      main: project.workerMain,
      assets: { directory: project.webAssetsDir },
      d1_databases: [
        {
          binding: "DB",
          database_name: "personal-ai-os-db",
          database_id: "deploy-db-id",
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
    expect(captured.configText).not.toContain(TEST_API_TOKEN);
    expect(captured.configText).not.toContain(TEST_ACCOUNT_ID);
    expect(captured.configText).not.toContain(TEST_WORKBENCH_PASSWORD);

    expect(captured.configPath).toBeDefined();
    expect(existsSync(dirname(captured.configPath ?? ""))).toBe(false);
  });

  it("runs remote D1 migrations with the resolved database ID and cleans temporary config", async () => {
    const { runner, commands } = createRunner();
    const adapter = createAdapter(runner);

    const applied = await adapter.applyRemoteMigrations({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      databaseName: "personal-ai-os-db",
      databaseId: "migration-db-id",
    });

    expect(applied.length).toBeGreaterThan(0);
    const captured = commands[0];
    if (captured === undefined) {
      throw new Error("missing command");
    }
    expect(captured.request.args).toEqual([
      "/virtual/wrangler.js",
      "d1",
      "migrations",
      "apply",
      "personal-ai-os-db",
      "--remote",
      "--config",
      captured.configPath,
    ]);
    expect(captured.request.env).toMatchObject({
      CLOUDFLARE_API_TOKEN: TEST_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      CI: "true",
    });
    expect(captured.config).toMatchObject({
      d1_databases: [
        {
          binding: "DB",
          database_id: "migration-db-id",
          migrations_dir: project.migrationsDir,
        },
      ],
    });
    expect(captured.configText).not.toContain(TEST_API_TOKEN);
    expect(existsSync(dirname(captured.configPath ?? ""))).toBe(false);

    const failing = createRunner(() => ({
      exitCode: 1,
      stdout: `raw migration output ${TEST_API_TOKEN}`,
      stderr: "raw stderr",
    }));
    const migrationError = await expectSafeDeploymentError(
      () =>
        createAdapter(failing.runner).applyRemoteMigrations({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          databaseName: "personal-ai-os-db",
          databaseId: "migration-db-id",
        }),
      { code: "MIGRATIONS_FAILED", secrets: [TEST_API_TOKEN] },
    );
    expect(migrationError.step).toBe("migrations");
    expect(existsSync(dirname(failing.commands[0]?.configPath ?? ""))).toBe(false);
  });

  it("passes Worker secrets only through stdin and never in arguments or config", async () => {
    const secretValue = "hash-or-key-value-should-never-appear-in-argv-or-config";
    const { runner, commands } = createRunner();
    const adapter = createAdapter(runner);

    await adapter.putWorkerSecret({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseId: "secret-db-id",
      name: "WORKBENCH_PASSWORD_HASH",
      value: secretValue,
    });

    const captured = commands[0];
    if (captured === undefined) {
      throw new Error("missing command");
    }
    expect(captured.request.args).toEqual([
      "/virtual/wrangler.js",
      "secret",
      "put",
      "WORKBENCH_PASSWORD_HASH",
      "--name",
      "personal-ai-os",
      "--config",
      captured.configPath,
    ]);
    expect(captured.request.input).toBe(`${secretValue}\n`);
    expect(captured.request.args.join(" ")).not.toContain(secretValue);
    expect(captured.configText).not.toContain(secretValue);
    expect(captured.configText).not.toContain(TEST_API_TOKEN);
    expect(captured.config).toMatchObject({
      d1_databases: [{ database_id: "secret-db-id" }],
    });
    expect(existsSync(dirname(captured.configPath ?? ""))).toBe(false);

    const failing = createRunner(() => ({
      exitCode: 1,
      stdout: `raw secret output ${secretValue}`,
      stderr: "raw stderr",
    }));
    const secretError = await expectSafeDeploymentError(
      () =>
        createAdapter(failing.runner).putWorkerSecret({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
          databaseId: "secret-db-id",
          name: "WORKBENCH_PASSWORD_HASH",
          value: secretValue,
        }),
      { code: "SECRET_SET_FAILED", secrets: [secretValue, TEST_API_TOKEN] },
    );
    expect(secretError.step).toBe("secrets");
  });

  it("applies release migrations from the verified bundle using the existing database ID", async () => {
    const migrationSql = "CREATE TABLE notes (id TEXT PRIMARY KEY);\n";
    const added = addMigration(
      createVersionedManifest(TARGET_VERSION),
      "0002_notes.sql",
      migrationSql,
    );
    const manifest = added.manifest;
    const migrations = new Map<string, Uint8Array>([
      ["0001_init.sql", new TextEncoder().encode("CREATE TABLE items (id TEXT PRIMARY KEY);\n")],
      ["0002_notes.sql", added.bytes],
    ]);
    const commands: CapturedCommand[] = [];
    let writtenMigration: string | undefined;
    let migrationsDir: string | undefined;
    const runner: CommandRunner = async (request) => {
      const configIndex = request.args.indexOf("--config");
      const configPath = configIndex >= 0 ? request.args[configIndex + 1] : undefined;
      const configText =
        configPath !== undefined && existsSync(configPath)
          ? readFileSync(configPath, "utf8")
          : undefined;
      const config =
        configText !== undefined ? (JSON.parse(configText) as Record<string, unknown>) : undefined;
      commands.push({ request, configPath, config, configText });
      const d1 = config?.d1_databases as Array<{ migrations_dir?: string }> | undefined;
      migrationsDir = d1?.[0]?.migrations_dir;
      if (migrationsDir !== undefined) {
        writtenMigration = readFileSync(join(migrationsDir, "0002_notes.sql"), "utf8");
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const adapter = createAdapter(runner);
    const applied = await adapter.applyReleaseMigrations({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseId: "existing-db-id",
      manifest,
      migrations,
    });

    expect(applied).toEqual(["0001_init.sql", "0002_notes.sql"]);
    expect(writtenMigration).toBe(migrationSql);
    expect(migrationsDir).toBeDefined();
    expect(existsSync(migrationsDir ?? "")).toBe(false);
    expect(commands).toHaveLength(1);
    const captured = commands[0];
    if (captured === undefined) {
      throw new Error("missing command");
    }
    expect(captured.request.args).toEqual([
      "/virtual/wrangler.js",
      "d1",
      "migrations",
      "apply",
      "personal-ai-os-db",
      "--remote",
      "--config",
      captured.configPath,
    ]);
    expect(captured.request.env).toMatchObject({
      CLOUDFLARE_API_TOKEN: TEST_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      CI: "true",
    });
    expect(captured.config).toMatchObject({
      name: "personal-ai-os",
      d1_databases: [
        {
          binding: "DB",
          database_name: "personal-ai-os-db",
          database_id: "existing-db-id",
        },
      ],
    });
    expect(captured.configText).not.toContain(TEST_API_TOKEN);
    expect(captured.configText).not.toContain(TEST_ACCOUNT_ID);

    const failing = createRunner(() => ({
      exitCode: 1,
      stdout: `raw output ${TEST_API_TOKEN}`,
      stderr: "raw stderr",
    }));
    const migrationError = await expectSafeDeploymentError(
      () =>
        createAdapter(failing.runner).applyReleaseMigrations({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
          databaseId: "existing-db-id",
          manifest,
          migrations,
        }),
      { code: "MIGRATIONS_FAILED", secrets: [TEST_API_TOKEN] },
    );
    expect(migrationError.step).toBe("migrations");
    expect(existsSync(dirname(failing.commands[0]?.configPath ?? ""))).toBe(false);

    const firstMigration = manifest.migrations[0];
    if (firstMigration === undefined) {
      throw new Error("missing fixture migration");
    }
    const unsafeManifest = {
      ...manifest,
      migrations: [{ ...firstMigration, name: "../escape.sql" }],
    };
    await expectSafeDeploymentError(
      () =>
        adapter.applyReleaseMigrations({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
          databaseId: "existing-db-id",
          manifest: unsafeManifest,
          migrations: new Map([["../escape.sql", new TextEncoder().encode("bad")]]),
        }),
      { code: "WORKSPACE_ERROR" },
    );
  });

  it("deploys a verified release bundle with keep_vars and without rewriting secrets", async () => {
    const manifest = createVersionedManifest(TARGET_VERSION);
    const workerBytes = new TextEncoder().encode(
      'export default { fetch() { return new Response("v0.2"); } };\n',
    );
    const assetBytes = new TextEncoder().encode("<!doctype html><title>v0.2</title>\n");
    const commands: CapturedCommand[] = [];
    let mainContent: string | undefined;
    let assetContent: string | undefined;
    let tempDir: string | undefined;
    const runner: CommandRunner = async (request) => {
      const configIndex = request.args.indexOf("--config");
      const configPath = configIndex >= 0 ? request.args[configIndex + 1] : undefined;
      const configText =
        configPath !== undefined && existsSync(configPath)
          ? readFileSync(configPath, "utf8")
          : undefined;
      const config =
        configText !== undefined ? (JSON.parse(configText) as Record<string, unknown>) : undefined;
      commands.push({ request, configPath, config, configText });
      if (configPath !== undefined) {
        tempDir = dirname(configPath);
      }
      const main = config?.main;
      if (typeof main === "string" && existsSync(main)) {
        mainContent = readFileSync(main, "utf8");
      }
      const assets = config?.assets as { directory?: string } | undefined;
      if (typeof assets?.directory === "string") {
        const indexPath = join(assets.directory, "index.html");
        if (existsSync(indexPath)) {
          assetContent = readFileSync(indexPath, "utf8");
        }
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    const adapter = createAdapter(runner);
    await adapter.deployRelease({
      accountId: TEST_ACCOUNT_ID,
      apiToken: TEST_API_TOKEN,
      workerName: "personal-ai-os",
      databaseName: "personal-ai-os-db",
      databaseId: "existing-db-id",
      origin: "https://personal-ai-os.test.workers.dev",
      manifest,
      bundle: {
        manifest,
        workerModules: new Map([["worker.js", workerBytes]]),
        assets: new Map([["/index.html", assetBytes]]),
        migrations: new Map(),
      },
      vars: {
        LOG_LEVEL: "debug",
        APP_VERSION: "9.9.9",
        CORS_ORIGINS: "https://should-be-overridden.example",
      },
    });

    expect(mainContent).toBe(new TextDecoder().decode(workerBytes));
    expect(assetContent).toBe(new TextDecoder().decode(assetBytes));
    expect(tempDir).toBeDefined();
    expect(existsSync(tempDir ?? "")).toBe(false);
    expect(commands).toHaveLength(1);
    const captured = commands[0];
    if (captured === undefined) {
      throw new Error("missing command");
    }
    expect(captured.request.args).toEqual([
      "/virtual/wrangler.js",
      "deploy",
      "--config",
      captured.configPath,
    ]);
    expect(captured.request.env).toMatchObject({
      CLOUDFLARE_API_TOKEN: TEST_API_TOKEN,
      CLOUDFLARE_ACCOUNT_ID: TEST_ACCOUNT_ID,
      CI: "true",
    });
    expect(captured.config).toMatchObject({
      name: "personal-ai-os",
      compatibility_date: manifest.worker.compatibility_date,
      compatibility_flags: [...manifest.worker.compatibility_flags],
      no_bundle: true,
      keep_vars: true,
      assets: {
        not_found_handling: manifest.assets.config.not_found_handling,
        run_worker_first: manifest.assets.config.run_worker_first,
      },
      d1_databases: [
        {
          binding: "DB",
          database_name: "personal-ai-os-db",
          database_id: "existing-db-id",
        },
      ],
      vars: {
        APP_VERSION: TARGET_VERSION,
        CORS_ORIGINS: "https://personal-ai-os.test.workers.dev",
        LOG_LEVEL: "debug",
      },
    });
    expect(captured.configText).not.toContain(TEST_API_TOKEN);
    expect(captured.configText).not.toContain(TEST_ACCOUNT_ID);
    expect(captured.configText).not.toContain(TEST_WORKBENCH_PASSWORD);
    expect(JSON.stringify(captured.config)).not.toContain("WORKBENCH_PASSWORD_HASH");

    const failing = createRunner(() => ({
      exitCode: 1,
      stdout: `raw deploy output ${TEST_API_TOKEN}`,
      stderr: "raw stderr",
    }));
    const deployError = await expectSafeDeploymentError(
      () =>
        createAdapter(failing.runner).deployRelease({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
          databaseName: "personal-ai-os-db",
          databaseId: "existing-db-id",
          origin: "https://personal-ai-os.test.workers.dev",
          manifest,
          bundle: {
            manifest,
            workerModules: new Map([["worker.js", workerBytes]]),
            assets: new Map([["/index.html", assetBytes]]),
            migrations: new Map(),
          },
        }),
      { code: "DEPLOY_FAILED", secrets: [TEST_API_TOKEN] },
    );
    expect(deployError.step).toBe("deploy");
    expect(existsSync(dirname(failing.commands[0]?.configPath ?? ""))).toBe(false);

    await expectSafeDeploymentError(
      () =>
        adapter.deployRelease({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
          databaseName: "personal-ai-os-db",
          databaseId: "existing-db-id",
          origin: "https://personal-ai-os.test.workers.dev",
          manifest,
          bundle: {
            manifest,
            workerModules: new Map([["worker.js", workerBytes]]),
            assets: new Map([["/index.html", assetBytes]]),
            migrations: new Map(),
          },
          vars: { DEEPSEEK_API_KEY: "forbidden-secret-value" },
        }),
      { code: "INVALID_INPUT" },
    );

    await expectSafeDeploymentError(
      () =>
        adapter.deployRelease({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
          databaseName: "personal-ai-os-db",
          databaseId: "existing-db-id",
          origin: "https://personal-ai-os.test.workers.dev",
          manifest: { ...manifest, worker: { ...manifest.worker, main_module: "../escape.js" } },
          bundle: {
            manifest,
            workerModules: new Map([["worker.js", workerBytes]]),
            assets: new Map([["/index.html", assetBytes]]),
            migrations: new Map(),
          },
        }),
      { code: "WORKSPACE_ERROR" },
    );
  });
});
