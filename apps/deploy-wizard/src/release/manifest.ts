import { ReleaseError } from "./errors.js";
import { isSafeAssetPath, isSafeRelativePath } from "./paths.js";
import type {
  ReleaseAssetFile,
  ReleaseAssetsConfig,
  ReleaseManifest,
  ReleaseMigration,
  ReleaseRuntime,
  ReleaseWorker,
  ReleaseWorkerModule,
} from "./types.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const FORBIDDEN_VAR_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWORD_HASH|API_KEY|ACCOUNT_ID|PRIVATE_KEY)(?:_|$)/i;
const MAX_SIZE = 100 * 1024 * 1024;
const MAX_COLLECTION = 2000;

function invalid(message = "Invalid release manifest"): never {
  throw new ReleaseError("RELEASE_MANIFEST_INVALID", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function assertExactKeys(record: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) {
      invalid();
    }
  }
  for (const key of allowed) {
    if (!(key in record)) {
      invalid();
    }
  }
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isSize(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= MAX_SIZE;
}

function isSha256(value: unknown): value is string {
  return typeof value === "string" && SHA256_PATTERN.test(value);
}

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_COLLECTION &&
    value.every((item) => typeof item === "string")
  );
}

function parseWorkerModule(value: unknown): ReleaseWorkerModule {
  if (!isRecord(value)) {
    invalid();
  }
  assertExactKeys(value, ["path", "content_type", "size", "sha256"]);
  const { path, content_type: contentType, size, sha256 } = value;
  if (
    typeof path !== "string" ||
    !isSafeRelativePath(path) ||
    !isNonEmptyString(contentType) ||
    !isSize(size) ||
    !isSha256(sha256)
  ) {
    invalid();
  }
  return { path, content_type: contentType, size, sha256 };
}

function parseWorker(value: unknown): ReleaseWorker {
  if (!isRecord(value)) {
    invalid();
  }
  assertExactKeys(value, [
    "name",
    "main_module",
    "compatibility_date",
    "compatibility_flags",
    "modules",
  ]);
  const {
    name,
    main_module: mainModule,
    compatibility_date: compatibilityDate,
    compatibility_flags: compatibilityFlags,
    modules: rawModules,
  } = value;
  if (
    !isNonEmptyString(name) ||
    typeof mainModule !== "string" ||
    !isSafeRelativePath(mainModule) ||
    !isNonEmptyString(compatibilityDate) ||
    !isStringArray(compatibilityFlags) ||
    !Array.isArray(rawModules) ||
    rawModules.length === 0 ||
    rawModules.length > MAX_COLLECTION
  ) {
    invalid();
  }
  const modules = rawModules.map(parseWorkerModule);
  const seen = new Set<string>();
  for (const module of modules) {
    const key = module.path.toLowerCase();
    if (seen.has(key)) {
      invalid();
    }
    seen.add(key);
  }
  if (!seen.has(mainModule.toLowerCase())) {
    invalid();
  }
  return {
    name,
    main_module: mainModule,
    compatibility_date: compatibilityDate,
    compatibility_flags: [...compatibilityFlags],
    modules,
  };
}

function parseAssetsConfig(value: unknown): ReleaseAssetsConfig {
  if (!isRecord(value)) {
    invalid();
  }
  for (const key of Object.keys(value)) {
    if (!["not_found_handling", "run_worker_first", "html_handling", "base_path"].includes(key)) {
      invalid();
    }
  }
  const {
    not_found_handling: notFoundHandling,
    run_worker_first: runWorkerFirst,
    html_handling: htmlHandling,
    base_path: basePath,
  } = value;
  const runWorkerFirstValid =
    typeof runWorkerFirst === "boolean" ||
    (isStringArray(runWorkerFirst) && runWorkerFirst.every((item) => item.length > 0));
  if (
    !isNonEmptyString(notFoundHandling) ||
    !runWorkerFirstValid ||
    (htmlHandling !== undefined && !isNonEmptyString(htmlHandling)) ||
    (basePath !== undefined && !isNonEmptyString(basePath))
  ) {
    invalid();
  }
  return {
    not_found_handling: notFoundHandling,
    run_worker_first: Array.isArray(runWorkerFirst) ? [...runWorkerFirst] : runWorkerFirst,
    ...(htmlHandling !== undefined ? { html_handling: htmlHandling } : {}),
    ...(basePath !== undefined ? { base_path: basePath } : {}),
  };
}

function parseAssetFile(value: unknown): ReleaseAssetFile {
  if (!isRecord(value)) {
    invalid();
  }
  assertExactKeys(value, ["path", "content_type", "size", "sha256"]);
  const { path, content_type: contentType, size, sha256 } = value;
  if (
    typeof path !== "string" ||
    !isSafeAssetPath(path) ||
    !isNonEmptyString(contentType) ||
    !isSize(size) ||
    !isSha256(sha256)
  ) {
    invalid();
  }
  return { path, content_type: contentType, size, sha256 };
}

function parseAssets(value: unknown): ReleaseManifest["assets"] {
  if (!isRecord(value)) {
    invalid();
  }
  assertExactKeys(value, ["config", "files"]);
  const config = parseAssetsConfig(value.config);
  if (!Array.isArray(value.files) || value.files.length > MAX_COLLECTION) {
    invalid();
  }
  const files = value.files.map(parseAssetFile);
  const seen = new Set<string>();
  for (const file of files) {
    const key = file.path.toLowerCase();
    if (seen.has(key)) {
      invalid();
    }
    seen.add(key);
  }
  return { config, files };
}

function parseMigration(value: unknown): ReleaseMigration {
  if (!isRecord(value)) {
    invalid();
  }
  assertExactKeys(value, ["name", "size", "sha256"]);
  const { name, size, sha256 } = value;
  if (
    typeof name !== "string" ||
    !isSafeRelativePath(name) ||
    !name.toLowerCase().endsWith(".sql") ||
    !isSize(size) ||
    !isSha256(sha256)
  ) {
    invalid();
  }
  return { name, size, sha256 };
}

function parseMigrations(value: unknown): readonly ReleaseMigration[] {
  if (!Array.isArray(value) || value.length > MAX_COLLECTION) {
    invalid();
  }
  const migrations = value.map(parseMigration);
  const seen = new Set<string>();
  for (const migration of migrations) {
    const key = migration.name.toLowerCase();
    if (seen.has(key)) {
      invalid();
    }
    seen.add(key);
  }
  return migrations;
}

function parseRuntime(value: unknown): ReleaseRuntime {
  if (!isRecord(value)) {
    invalid();
  }
  assertExactKeys(value, ["database_binding", "database_name", "vars", "secret_names"]);
  const {
    database_binding: databaseBinding,
    database_name: databaseName,
    vars,
    secret_names: secretNames,
  } = value;
  if (
    !isNonEmptyString(databaseBinding) ||
    !isNonEmptyString(databaseName) ||
    !isRecord(vars) ||
    !isStringArray(secretNames)
  ) {
    invalid();
  }
  const normalizedVars: Record<string, string> = {};
  for (const [key, item] of Object.entries(vars)) {
    if (!isNonEmptyString(key) || typeof item !== "string" || FORBIDDEN_VAR_NAME.test(key)) {
      invalid();
    }
    normalizedVars[key] = item;
  }
  const seenSecrets = new Set<string>();
  for (const secretName of secretNames) {
    if (!isNonEmptyString(secretName) || seenSecrets.has(secretName)) {
      invalid();
    }
    seenSecrets.add(secretName);
  }
  return {
    database_binding: databaseBinding,
    database_name: databaseName,
    vars: normalizedVars,
    secret_names: [...secretNames],
  };
}

export function parseReleaseManifest(input: unknown): ReleaseManifest {
  if (!isRecord(input)) {
    invalid();
  }
  assertExactKeys(input, [
    "schemaVersion",
    "releaseTag",
    "releaseVersion",
    "commitSha",
    "builtAt",
    "worker",
    "assets",
    "migrations",
    "runtime",
  ]);
  const {
    schemaVersion,
    releaseTag,
    releaseVersion,
    commitSha,
    builtAt,
    worker,
    assets,
    migrations,
    runtime,
  } = input;
  if (
    schemaVersion !== 1 ||
    !isNonEmptyString(releaseTag) ||
    !isNonEmptyString(releaseVersion) ||
    !VERSION_PATTERN.test(releaseVersion) ||
    releaseTag !== `v${releaseVersion}` ||
    typeof commitSha !== "string" ||
    !COMMIT_PATTERN.test(commitSha) ||
    !isNonEmptyString(builtAt) ||
    Number.isNaN(Date.parse(builtAt))
  ) {
    invalid();
  }
  return {
    schemaVersion: 1,
    releaseTag,
    releaseVersion,
    commitSha,
    builtAt,
    worker: parseWorker(worker),
    assets: parseAssets(assets),
    migrations: parseMigrations(migrations),
    runtime: parseRuntime(runtime),
  };
}

export function assertManifestMatchesRelease(
  manifest: ReleaseManifest,
  expected: {
    readonly tag?: string;
    readonly version?: string;
    readonly commitSha?: string;
  },
): void {
  if (expected.tag !== undefined && manifest.releaseTag !== expected.tag) {
    throw new ReleaseError("RELEASE_INVALID", "Release tag does not match manifest");
  }
  if (expected.version !== undefined && manifest.releaseVersion !== expected.version) {
    throw new ReleaseError("RELEASE_INVALID", "Release version does not match manifest");
  }
  if (
    expected.commitSha !== undefined &&
    manifest.commitSha.toLowerCase() !== expected.commitSha.toLowerCase()
  ) {
    throw new ReleaseError("RELEASE_INVALID", "Release commit does not match manifest");
  }
}
