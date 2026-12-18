import { DeploymentError } from "../src/errors.js";
import type {
  CloudflareAccount,
  CloudflareApiContext,
  CloudflareApiPort,
  D1DatabaseResource,
  LocalWorkspaceInspection,
  OnlineVerificationInput,
  OnlineVerificationResult,
  OnlineVerifierPort,
  TokenVerification,
  WorkerResource,
  WranglerDeployInput,
  WranglerMigrationInput,
  WranglerPort,
  WranglerSecretInput,
} from "../src/types.js";

export const TEST_ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
export const TEST_API_TOKEN = "cf-test-token-should-never-leak-9f4a";
export const TEST_WORKBENCH_PASSWORD = "workbench-password-should-never-leak-8c2b";
export const TEST_ORIGIN = "https://personal-ai-os.test-subdomain.workers.dev";

export interface CloudflareFailureMap {
  verifyToken?: Error;
  checkAccount?: Error;
  getWorker?: Error;
  listD1Databases?: Error;
  createD1Database?: Error;
  getWorkersDevOrigin?: Error;
}

export interface MockCloudflareOptions {
  readonly log?: string[];
  readonly workerExists?: boolean;
  readonly d1Databases?: readonly D1DatabaseResource[];
  readonly workersDevOrigin?: string;
  readonly createdDatabaseId?: string;
  readonly failures?: CloudflareFailureMap;
}

export class MockCloudflareApi implements CloudflareApiPort {
  readonly calls: string[] = [];
  readonly createDatabaseCalls: Array<{ accountId: string; databaseName: string }> = [];
  readonly log: string[] | undefined;
  workerExists: boolean;
  d1Databases: D1DatabaseResource[];
  workersDevOrigin: string;
  createdDatabaseId: string;
  readonly failures: CloudflareFailureMap;
  verifiedToken: string | undefined;

  constructor(options: MockCloudflareOptions = {}) {
    this.log = options.log;
    this.workerExists = options.workerExists ?? false;
    this.d1Databases = [...(options.d1Databases ?? [])];
    this.workersDevOrigin = options.workersDevOrigin ?? TEST_ORIGIN;
    this.createdDatabaseId = options.createdDatabaseId ?? "11111111-2222-3333-4444-555555555555";
    this.failures = options.failures ?? {};
  }

  private record(name: string): void {
    this.calls.push(name);
    this.log?.push(`cloudflare.${name}`);
  }

  async verifyToken(apiToken: string): Promise<TokenVerification> {
    this.record("verifyToken");
    this.verifiedToken = apiToken;
    if (this.failures.verifyToken !== undefined) {
      throw this.failures.verifyToken;
    }
    return { active: true };
  }

  async checkAccount(context: CloudflareApiContext): Promise<CloudflareAccount> {
    this.record("checkAccount");
    if (this.failures.checkAccount !== undefined) {
      throw this.failures.checkAccount;
    }
    return { accountId: context.accountId, name: "Test Account" };
  }

  async getWorker(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<WorkerResource> {
    this.record("getWorker");
    if (this.failures.getWorker !== undefined) {
      throw this.failures.getWorker;
    }
    return { workerName: context.workerName, exists: this.workerExists };
  }

  async listD1Databases(context: CloudflareApiContext): Promise<readonly D1DatabaseResource[]> {
    this.record("listD1Databases");
    void context;
    if (this.failures.listD1Databases !== undefined) {
      throw this.failures.listD1Databases;
    }
    return this.d1Databases.map((database) => ({ ...database }));
  }

  async createD1Database(
    context: CloudflareApiContext & { readonly databaseName: string },
  ): Promise<D1DatabaseResource> {
    this.record("createD1Database");
    this.createDatabaseCalls.push({
      accountId: context.accountId,
      databaseName: context.databaseName,
    });
    if (this.failures.createD1Database !== undefined) {
      throw this.failures.createD1Database;
    }
    const created = { id: this.createdDatabaseId, name: context.databaseName };
    this.d1Databases.push(created);
    return created;
  }

  async getWorkersDevOrigin(
    context: CloudflareApiContext & { readonly workerName: string },
  ): Promise<string> {
    this.record("getWorkersDevOrigin");
    void context;
    if (this.failures.getWorkersDevOrigin !== undefined) {
      throw this.failures.getWorkersDevOrigin;
    }
    return this.workersDevOrigin;
  }
}

export interface MockWranglerOptions {
  readonly log?: string[];
  readonly migrationFiles?: readonly string[];
  readonly buildError?: Error;
  readonly migrationsError?: Error;
  readonly deployError?: Error;
  readonly secretErrors?: Readonly<Record<string, Error>>;
}

export class MockWrangler implements WranglerPort {
  readonly calls: string[] = [];
  readonly log: string[] | undefined;
  migrationFiles: string[];
  buildCount = 0;
  migrationInputs: WranglerMigrationInput[] = [];
  deployInputs: WranglerDeployInput[] = [];
  secretInputs: WranglerSecretInput[] = [];
  readonly buildError: Error | undefined;
  readonly migrationsError: Error | undefined;
  readonly deployError: Error | undefined;
  readonly secretErrors: Readonly<Record<string, Error>>;

  constructor(options: MockWranglerOptions = {}) {
    this.log = options.log;
    this.migrationFiles = [...(options.migrationFiles ?? ["0001_auth.sql", "0002_ai.sql"])];
    this.buildError = options.buildError;
    this.migrationsError = options.migrationsError;
    this.deployError = options.deployError;
    this.secretErrors = options.secretErrors ?? {};
  }

  private record(name: string): void {
    this.calls.push(name);
    this.log?.push(`wrangler.${name}`);
  }

  async inspectWorkspace(): Promise<LocalWorkspaceInspection> {
    this.record("inspectWorkspace");
    return { migrationFiles: [...this.migrationFiles] };
  }

  async buildWorkspace(): Promise<void> {
    this.record("buildWorkspace");
    this.buildCount += 1;
    if (this.buildError !== undefined) {
      throw this.buildError;
    }
  }

  async applyRemoteMigrations(input: WranglerMigrationInput): Promise<readonly string[]> {
    this.record("applyRemoteMigrations");
    this.migrationInputs.push({ ...input });
    if (this.migrationsError !== undefined) {
      throw this.migrationsError;
    }
    return [...this.migrationFiles];
  }

  async deployWorkerAndAssets(input: WranglerDeployInput): Promise<void> {
    this.record("deployWorkerAndAssets");
    this.deployInputs.push({
      ...input,
      vars: { ...input.vars },
    });
    if (this.deployError !== undefined) {
      throw this.deployError;
    }
  }

  async putWorkerSecret(input: WranglerSecretInput): Promise<void> {
    this.record(`putWorkerSecret:${input.name}`);
    this.secretInputs.push({ ...input });
    const failure = this.secretErrors[input.name];
    if (failure !== undefined) {
      throw failure;
    }
  }
}

export interface MockVerifierOptions {
  readonly log?: string[];
  readonly result?: OnlineVerificationResult;
  readonly error?: Error;
}

export class MockOnlineVerifier implements OnlineVerifierPort {
  readonly log: string[] | undefined;
  inputs: OnlineVerificationInput[] = [];
  result: OnlineVerificationResult | undefined;
  readonly error: Error | undefined;

  constructor(options: MockVerifierOptions = {}) {
    this.log = options.log;
    this.result = options.result;
    this.error = options.error;
  }

  async verify(input: OnlineVerificationInput): Promise<OnlineVerificationResult> {
    this.inputs.push({ ...input });
    this.log?.push("verifier.verify");
    if (this.error !== undefined) {
      throw this.error;
    }
    if (this.result !== undefined) {
      return this.result;
    }
    return {
      ok: true,
      checks: [
        { id: "frontend", ok: true },
        { id: "health", ok: true },
        { id: "auth-protection", ok: true },
        { id: "login", ok: true },
        { id: "session", ok: true },
        { id: "logout", ok: true },
      ],
    };
  }
}

export async function expectSafeDeploymentError(
  action: () => Promise<unknown>,
  expected: { code?: string; secrets?: readonly string[]; contains?: string },
): Promise<DeploymentError> {
  try {
    await action();
  } catch (error) {
    if (!(error instanceof DeploymentError)) {
      throw error;
    }
    if (expected.code !== undefined) {
      if (error.code !== expected.code) {
        throw new Error(`Expected error code ${expected.code}, got ${error.code}`, {
          cause: error,
        });
      }
    }
    if (expected.contains !== undefined && !error.message.includes(expected.contains)) {
      throw new Error(`Expected error message to contain ${expected.contains}`, { cause: error });
    }
    const serialized = JSON.stringify({
      code: error.code,
      message: error.message,
      step: error.step,
      stack: error.stack,
      name: error.name,
    });
    for (const secret of expected.secrets ?? []) {
      if (serialized.includes(secret)) {
        throw new Error("DeploymentError leaked a secret", { cause: error });
      }
    }
    return error;
  }
  throw new Error("Expected deployment error was not thrown");
}
