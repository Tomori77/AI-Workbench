import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { DeploymentError } from "../errors.js";
import { resolveDefaultRepoRoot, resolveProjectPaths } from "../types.js";
import type {
  DeploymentProjectPaths,
  LocalWorkspaceInspection,
  WranglerDeployInput,
  WranglerMigrationInput,
  WranglerPort,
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
