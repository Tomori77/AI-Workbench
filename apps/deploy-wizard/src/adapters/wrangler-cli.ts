import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";

import { DeploymentError } from "../errors.js";
import { resolveDefaultRepoRoot, resolveProjectPaths } from "../types.js";
import type {
  DeploymentProjectPaths,
  LocalWorkspaceInspection,
  WranglerDeployInput,
  WranglerMigrationInput,
  WranglerPort,
  WranglerReleaseDeployInput,
  WranglerReleaseMigrationInput,
  WranglerSecretInput,
} from "../types.js";
import { buildProductionWranglerConfig, loadBaseWranglerConfig } from "../wrangler-config.js";
import { createProcessRunner } from "./process-runner.js";
import type { CommandRequest, CommandResult, CommandRunner } from "./process-runner.js";

export interface WranglerCliAdapterOptions {
  readonly project?: DeploymentProjectPaths;
  readonly runCommand?: CommandRunner;
  readonly wranglerBinPath?: string;
  readonly tempDirRoot?: string;
  readonly platform?: NodeJS.Platform;
}

interface TempConfig {
  readonly configPath: string;
  readonly cleanup: () => Promise<void>;
}

const BUILD_TIMEOUT_MS = 300_000;
const COMMAND_TIMEOUT_MS = 300_000;
const FORBIDDEN_RELEASE_VAR_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWORD_HASH|API_KEY|ACCOUNT_ID|PRIVATE_KEY)(?:_|$)/i;

function safeReleasePath(root: string, relativePath: string): string {
  const cleaned = relativePath.replace(/^\/+/, "");
  const rootResolved = resolve(root);
  const target = resolve(rootResolved, cleaned);
  if (target !== rootResolved && !target.startsWith(`${rootResolved}${sep}`)) {
    throw new DeploymentError("WORKSPACE_ERROR", "Unsafe release file path");
  }
  return target;
}

export function resolveWranglerBinPath(): string {
  const require = createRequire(import.meta.url);
  let packageJsonPath: string;
  try {
    packageJsonPath = require.resolve("wrangler/package.json");
  } catch {
    throw new DeploymentError("WORKSPACE_ERROR", "Wrangler is not installed in this workspace");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  } catch {
    throw new DeploymentError("WORKSPACE_ERROR", "Unable to inspect the Wrangler installation");
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new DeploymentError("WORKSPACE_ERROR", "Unable to inspect the Wrangler installation");
  }
  const bin = (parsed as { bin?: unknown }).bin;
  let relative: string | undefined;
  if (typeof bin === "string") {
    relative = bin;
  } else if (typeof bin === "object" && bin !== null) {
    const value = (bin as { wrangler?: unknown }).wrangler;
    if (typeof value === "string") {
      relative = value;
    }
  }
  if (relative === undefined) {
    throw new DeploymentError("WORKSPACE_ERROR", "Unable to locate the Wrangler CLI entry point");
  }
  return resolve(dirname(packageJsonPath), relative);
}

/**
 * Uses the workspace's installed Wrangler CLI. Tokens/account IDs are passed
 * only through the child process environment; Worker secrets are passed only
 * through stdin. Temporary config files contain no credentials and are removed
 * after each command.
 */
export class WranglerCliAdapter implements WranglerPort {
  private readonly project: DeploymentProjectPaths;
  private readonly runCommand: CommandRunner;
  private readonly wranglerBinPath: string;
  private readonly tempDirRoot: string | undefined;
  private readonly platform: NodeJS.Platform;

  constructor(options: WranglerCliAdapterOptions = {}) {
    this.project = options.project ?? resolveProjectPaths(resolveDefaultRepoRoot());
    this.runCommand = options.runCommand ?? createProcessRunner();
    this.wranglerBinPath = options.wranglerBinPath ?? resolveWranglerBinPath();
    this.tempDirRoot = options.tempDirRoot;
    this.platform = options.platform ?? process.platform;
  }

  async inspectWorkspace(): Promise<LocalWorkspaceInspection> {
    const migrationFiles = await this.listMigrationFiles();
    return { migrationFiles };
  }

  async buildWorkspace(): Promise<void> {
    const request: CommandRequest =
      this.platform === "win32"
        ? {
            command: process.env.ComSpec ?? "cmd.exe",
            args: ["/d", "/s", "/c", "pnpm build"],
            cwd: this.project.repoRoot,
            env: this.safeEnvironment(),
            timeoutMs: BUILD_TIMEOUT_MS,
          }
        : {
            command: "pnpm",
            args: ["build"],
            cwd: this.project.repoRoot,
            env: this.safeEnvironment(),
            timeoutMs: BUILD_TIMEOUT_MS,
          };

    await this.execute(request, "BUILD_FAILED", "Workspace build failed", undefined);
  }

  async applyRemoteMigrations(input: WranglerMigrationInput): Promise<readonly string[]> {
    const config = await this.createProductionConfig({
      databaseId: input.databaseId,
      origin: "https://localhost",
      vars: {},
    });
    try {
      const request: CommandRequest = {
        command: process.execPath,
        args: [
          this.wranglerBinPath,
          "d1",
          "migrations",
          "apply",
          input.databaseName,
          "--remote",
          "--config",
          config.configPath,
        ],
        cwd: this.project.repoRoot,
        env: this.wranglerEnvironment(input),
        timeoutMs: COMMAND_TIMEOUT_MS,
      };
      await this.execute(request, "MIGRATIONS_FAILED", "Remote D1 migration failed", "migrations");
    } finally {
      await config.cleanup();
    }
    return this.listMigrationFiles();
  }

  async deployWorkerAndAssets(input: WranglerDeployInput): Promise<void> {
    const config = await this.createProductionConfig({
      databaseId: input.databaseId,
      origin: input.origin,
      vars: input.vars,
    });
    try {
      const request: CommandRequest = {
        command: process.execPath,
        args: [this.wranglerBinPath, "deploy", "--config", config.configPath],
        cwd: this.project.repoRoot,
        env: this.wranglerEnvironment(input),
        timeoutMs: COMMAND_TIMEOUT_MS,
      };
      await this.execute(request, "DEPLOY_FAILED", "Worker deployment failed", "deploy");
    } finally {
      await config.cleanup();
    }
  }

  async putWorkerSecret(input: WranglerSecretInput): Promise<void> {
    const config = await this.createProductionConfig({
      databaseId: input.databaseId,
      origin: "https://localhost",
      vars: {},
    });
    try {
      const request: CommandRequest = {
        command: process.execPath,
        args: [
          this.wranglerBinPath,
          "secret",
          "put",
          input.name,
          "--name",
          input.workerName,
          "--config",
          config.configPath,
        ],
        cwd: this.project.repoRoot,
        env: this.wranglerEnvironment(input),
        input: `${input.value}\n`,
        timeoutMs: COMMAND_TIMEOUT_MS,
      };
      await this.execute(
        request,
        "SECRET_SET_FAILED",
        `Failed to configure Worker secret: ${input.name}`,
        "secrets",
      );
    } finally {
      await config.cleanup();
    }
  }

  async applyReleaseMigrations(input: WranglerReleaseMigrationInput): Promise<readonly string[]> {
    const temp = await this.createTempDirectory("release-migrations");
    try {
      const migrationsDir = join(temp.directory, "migrations");
      await mkdir(migrationsDir, { recursive: true });
      for (const [name, bytes] of input.migrations) {
        const target = safeReleasePath(migrationsDir, name);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      const base = await loadBaseWranglerConfig(this.project.wranglerConfigPath);
      const config = buildProductionWranglerConfig(base, {
        project: this.project,
        databaseId: input.databaseId,
        origin: "https://localhost",
        vars: {},
      });
      config.name = input.workerName;
      config.d1_databases = [
        {
          binding: input.manifest.runtime.database_binding,
          database_name: input.manifest.runtime.database_name,
          database_id: input.databaseId,
          migrations_dir: migrationsDir,
        },
      ];
      const configPath = join(temp.directory, "wrangler.json");
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      const request: CommandRequest = {
        command: process.execPath,
        args: [
          this.wranglerBinPath,
          "d1",
          "migrations",
          "apply",
          input.manifest.runtime.database_name,
          "--remote",
          "--config",
          configPath,
        ],
        cwd: this.project.repoRoot,
        env: this.wranglerEnvironment(input),
        timeoutMs: COMMAND_TIMEOUT_MS,
      };
      await this.execute(request, "MIGRATIONS_FAILED", "Remote D1 migration failed", "migrations");
      return input.manifest.migrations.map((migration) => migration.name);
    } catch (error) {
      if (error instanceof DeploymentError) {
        throw error;
      }
      throw new DeploymentError("MIGRATIONS_FAILED", "Remote D1 migration failed", {
        step: "migrations",
      });
    } finally {
      await temp.cleanup();
    }
  }

  async deployRelease(input: WranglerReleaseDeployInput): Promise<void> {
    const temp = await this.createTempDirectory("release-deploy");
    try {
      const workerDir = join(temp.directory, "worker");
      const assetsDir = join(temp.directory, "assets");
      await mkdir(workerDir, { recursive: true });
      await mkdir(assetsDir, { recursive: true });
      for (const [modulePath, bytes] of input.bundle.workerModules) {
        const target = safeReleasePath(workerDir, modulePath);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      for (const [assetPath, bytes] of input.bundle.assets) {
        const target = safeReleasePath(assetsDir, assetPath);
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, bytes);
      }
      const mainPath = safeReleasePath(workerDir, input.manifest.worker.main_module);
      const vars: Record<string, string> = {
        ...input.manifest.runtime.vars,
        ...(input.vars ?? {}),
        APP_VERSION: input.manifest.releaseVersion,
        CORS_ORIGINS: input.origin,
      };
      for (const name of Object.keys(vars)) {
        if (FORBIDDEN_RELEASE_VAR_NAME.test(name)) {
          throw new DeploymentError(
            "INVALID_INPUT",
            "Secret values cannot be written to the Wrangler configuration",
          );
        }
      }
      const assetConfig: Record<string, unknown> = {
        directory: assetsDir,
        not_found_handling: input.manifest.assets.config.not_found_handling,
        run_worker_first: input.manifest.assets.config.run_worker_first,
        ...(input.manifest.assets.config.html_handling !== undefined
          ? { html_handling: input.manifest.assets.config.html_handling }
          : {}),
        ...(input.manifest.assets.config.base_path !== undefined
          ? { base_path: input.manifest.assets.config.base_path }
          : {}),
      };
      const config: Record<string, unknown> = {
        name: input.workerName,
        main: mainPath,
        compatibility_date: input.manifest.worker.compatibility_date,
        ...(input.manifest.worker.compatibility_flags.length > 0
          ? { compatibility_flags: [...input.manifest.worker.compatibility_flags] }
          : {}),
        no_bundle: true,
        keep_vars: true,
        assets: assetConfig,
        d1_databases: [
          {
            binding: input.manifest.runtime.database_binding,
            database_name: input.manifest.runtime.database_name,
            database_id: input.databaseId,
          },
        ],
        vars,
      };
      const configPath = join(temp.directory, "wrangler.json");
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      const request: CommandRequest = {
        command: process.execPath,
        args: [this.wranglerBinPath, "deploy", "--config", configPath],
        cwd: this.project.repoRoot,
        env: this.wranglerEnvironment(input),
        timeoutMs: COMMAND_TIMEOUT_MS,
      };
      await this.execute(request, "DEPLOY_FAILED", "Worker deployment failed", "deploy");
    } catch (error) {
      if (error instanceof DeploymentError) {
        throw error;
      }
      throw new DeploymentError("DEPLOY_FAILED", "Worker deployment failed", { step: "deploy" });
    } finally {
      await temp.cleanup();
    }
  }

  private async listMigrationFiles(): Promise<readonly string[]> {
    try {
      const entries = await readdir(this.project.migrationsDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".sql"))
        .map((entry) => entry.name)
        .sort();
    } catch {
      throw new DeploymentError("WORKSPACE_ERROR", "Unable to read D1 migration files");
    }
  }

  private safeEnvironment(): Record<string, string> {
    return {
      WRANGLER_SEND_METRICS: "false",
      NO_COLOR: "1",
    };
  }

  private wranglerEnvironment(input: {
    readonly accountId: string;
    readonly apiToken: string;
  }): Record<string, string> {
    return {
      ...this.safeEnvironment(),
      CLOUDFLARE_ACCOUNT_ID: input.accountId,
      CLOUDFLARE_API_TOKEN: input.apiToken,
      CI: "true",
    };
  }

  private async createTempDirectory(prefix: string): Promise<{
    readonly directory: string;
    readonly cleanup: () => Promise<void>;
  }> {
    let directory: string;
    try {
      directory = await mkdtemp(join(this.tempDirRoot ?? tmpdir(), `ai-os-${prefix}-`));
    } catch {
      throw new DeploymentError(
        "WORKSPACE_ERROR",
        "Unable to create a temporary deployment config",
      );
    }
    return {
      directory,
      cleanup: async () => {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }

  private async createProductionConfig(input: {
    readonly databaseId: string;
    readonly origin: string;
    readonly vars: Readonly<Record<string, string>>;
  }): Promise<TempConfig> {
    const base = await loadBaseWranglerConfig(this.project.wranglerConfigPath);
    const config = buildProductionWranglerConfig(base, {
      project: this.project,
      databaseId: input.databaseId,
      origin: input.origin,
      vars: input.vars,
    });

    let directory: string;
    try {
      directory = await mkdtemp(join(this.tempDirRoot ?? tmpdir(), "ai-os-deploy-wizard-"));
    } catch {
      throw new DeploymentError(
        "WORKSPACE_ERROR",
        "Unable to create a temporary deployment config",
      );
    }

    const configPath = join(directory, "wrangler.json");
    try {
      await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
    } catch {
      await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      throw new DeploymentError("WORKSPACE_ERROR", "Unable to write a temporary deployment config");
    }

    return {
      configPath,
      cleanup: async () => {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      },
    };
  }

  private async execute(
    request: CommandRequest,
    failureCode: "BUILD_FAILED" | "MIGRATIONS_FAILED" | "DEPLOY_FAILED" | "SECRET_SET_FAILED",
    failureMessage: string,
    step: "migrations" | "deploy" | "secrets" | undefined,
  ): Promise<CommandResult> {
    let result: CommandResult;
    try {
      result = await this.runCommand(request);
    } catch {
      throw new DeploymentError(failureCode, failureMessage, {
        ...(step !== undefined ? { step } : {}),
      });
    }
    if (result.exitCode !== 0) {
      throw new DeploymentError(failureCode, failureMessage, {
        ...(step !== undefined ? { step } : {}),
      });
    }
    return result;
  }
}
