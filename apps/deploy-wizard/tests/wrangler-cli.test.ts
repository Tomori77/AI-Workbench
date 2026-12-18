import { existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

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
});
