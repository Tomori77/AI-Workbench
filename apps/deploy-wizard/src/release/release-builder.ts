import type { Dirent, Stats } from "node:fs";
import { copyFile, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { extname, join, relative, resolve, sep } from "node:path";

import { WORKBENCH_PASSWORD_HASH_SECRET } from "../types.js";
import { parseJsonc } from "../wrangler-config.js";
import {
  assetArchivePath,
  bundleFileName,
  migrationArchivePath,
  RELEASE_CHECKSUMS_FILE,
  RELEASE_MANIFEST_FILE,
  RELEASE_WIZARD_FILE,
  verifyReleaseArtifacts,
  workerArchivePath,
} from "./artifact.js";
import { formatChecksums, sha256Hex } from "./checksums.js";
import { ReleaseError } from "./errors.js";
import { parseReleaseManifest } from "./manifest.js";
import { isSafeAssetPath, isSafeRelativePath } from "./paths.js";
import type {
  ReleaseAssetFile,
  ReleaseAssetsConfig,
  ReleaseManifest,
  ReleaseMigration,
  ReleaseRuntime,
  ReleaseWorkerModule,
} from "./types.js";
import { createZip, type ZipEntryInput } from "./zip.js";

const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const MAX_FILE_SIZE = 100 * 1024 * 1024;
const MAX_WIZARD_SIZE = 256 * 1024 * 1024;
const MAX_FILES = 2000;
const EXCLUDED_SEGMENTS = new Set([".git", "node_modules", "local", "__tests__", "tests", "test"]);
const FORBIDDEN_VAR_NAME =
  /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWORD_HASH|API_KEY|ACCOUNT_ID|PRIVATE_KEY)(?:_|$)/i;
const FORBIDDEN_FILE_NAMES = new Set([".DS_Store", "Thumbs.db"]);

export interface BuildReleaseOptions {
  readonly repoRoot: string;
  readonly tag: string;
  readonly commitSha: string;
  readonly builtAt?: string;
  readonly workerOutputDir?: string;
  readonly webAssetsDir?: string;
  readonly migrationsDir?: string;
  readonly mainModule?: string;
  readonly wizardExePath: string;
  readonly outputDir: string;
}

export interface BuiltReleaseArtifacts {
  readonly manifest: ReleaseManifest;
  readonly outputDir: string;
  readonly manifestPath: string;
  readonly checksumsPath: string;
  readonly bundlePath: string;
  readonly wizardPath: string;
  readonly bundleSha256: string;
  readonly manifestSha256: string;
  readonly wizardSha256: string;
}

interface CollectedFile {
  readonly path: string;
  readonly data: Uint8Array;
}

interface ReleaseWranglerConfig {
  readonly name: string;
  readonly compatibilityDate: string;
  readonly compatibilityFlags: readonly string[];
  readonly assets: ReleaseAssetsConfig;
  readonly databaseBinding: string;
  readonly databaseName: string;
  readonly vars: Readonly<Record<string, string>>;
}

function buildFailed(message: string): never {
  throw new ReleaseError("RELEASE_BUILD_FAILED", message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function toPosixPath(value: string): string {
  return value.split(sep).join("/");
}

function isExcludedFileName(name: string): boolean {
  const lower = name.toLowerCase();
  if (FORBIDDEN_FILE_NAMES.has(name)) {
    return true;
  }
  if (name.startsWith(".")) {
    return true;
  }
  if (lower.endsWith(".map")) {
    return true;
  }
  if (
    lower.endsWith(".tmp") ||
    lower.endsWith(".temp") ||
    lower.endsWith(".swp") ||
    lower.endsWith(".bak") ||
    lower.endsWith(".log") ||
    lower.endsWith(".tsbuildinfo") ||
    name.endsWith("~")
  ) {
    return true;
  }
  if (/\.(?:test|spec)\.[^.]+$/i.test(name)) {
    return true;
  }
  if (lower === "readme.md") {
    return true;
  }
  return false;
}

function isExcludedRelativePath(relativePath: string): boolean {
  const segments = relativePath.split("/");
  for (const segment of segments) {
    if (EXCLUDED_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
    if (segment.toLowerCase().startsWith(".env")) {
      return true;
    }
    if (segment.toLowerCase().startsWith(".dev.vars")) {
      return true;
    }
  }
  const name = segments[segments.length - 1] ?? "";
  return isExcludedFileName(name);
}

async function collectDirectoryFiles(
  rootDir: string,
  options: {
    readonly include: (relativePath: string) => boolean;
    readonly label: string;
  },
): Promise<CollectedFile[]> {
  const root = resolve(rootDir);
  let rootStats: Stats;
  try {
    rootStats = await lstat(root);
  } catch {
    buildFailed(`${options.label} directory is missing`);
  }
  if (!rootStats.isDirectory() || rootStats.isSymbolicLink()) {
    buildFailed(`${options.label} directory is invalid`);
  }

  const files: CollectedFile[] = [];
  const walk = async (directory: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch {
      buildFailed(`Unable to read ${options.label} directory`);
    }
    entries.sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
    for (const entry of entries) {
      const fullPath = join(directory, entry.name);
      const stats = await lstat(fullPath);
      if (stats.isSymbolicLink()) {
        buildFailed(`${options.label} contains a symbolic link`);
      }
      const relativePath = toPosixPath(relative(root, fullPath));
      if (stats.isDirectory()) {
        if (!EXCLUDED_SEGMENTS.has(entry.name.toLowerCase())) {
          await walk(fullPath);
        }
        continue;
      }
      if (!stats.isFile()) {
        buildFailed(`${options.label} contains an unsupported file type`);
      }
      if (isExcludedRelativePath(relativePath) || !options.include(relativePath)) {
        continue;
      }
      if (stats.size > MAX_FILE_SIZE) {
        buildFailed(`${options.label} contains an oversized file`);
      }
      let data: Buffer;
      try {
        data = await readFile(fullPath);
      } catch {
        buildFailed(`Unable to read ${options.label} file`);
      }
      files.push({ path: relativePath, data: new Uint8Array(data) });
      if (files.length > MAX_FILES) {
        buildFailed(`${options.label} contains too many files`);
      }
    }
  };
  await walk(root);
  files.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  return files;
}

function workerContentType(path: string): string {
  const extension = extname(path).toLowerCase();
  if (extension === ".js" || extension === ".mjs") {
    return "application/javascript+module";
  }
  if (extension === ".wasm") {
    return "application/wasm";
  }
  if (extension === ".json") {
    return "application/json";
  }
  if (extension === ".txt") {
    return "text/plain; charset=utf-8";
  }
  return "application/octet-stream";
}

function assetContentType(path: string): string {
  const extension = extname(path).toLowerCase();
  switch (extension) {
    case ".html":
      return "text/html; charset=utf-8";
    case ".css":
      return "text/css; charset=utf-8";
    case ".js":
    case ".mjs":
      return "text/javascript; charset=utf-8";
    case ".json":
      return "application/json; charset=utf-8";
    case ".svg":
      return "image/svg+xml";
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".gif":
      return "image/gif";
    case ".webp":
      return "image/webp";
    case ".ico":
      return "image/x-icon";
    case ".woff":
      return "font/woff";
    case ".woff2":
      return "font/woff2";
    case ".ttf":
      return "font/ttf";
    case ".txt":
      return "text/plain; charset=utf-8";
    case ".xml":
      return "application/xml";
    case ".wasm":
      return "application/wasm";
    default:
      return "application/octet-stream";
  }
}

async function readRootVersion(repoRoot: string): Promise<string> {
  let source: string;
  try {
    source = await readFile(join(repoRoot, "package.json"), "utf8");
  } catch {
    buildFailed("Unable to read root package.json");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    buildFailed("Invalid root package.json");
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.version !== "string" ||
    !VERSION_PATTERN.test(parsed.version)
  ) {
    buildFailed("Root package.json has no valid version");
  }
  return parsed.version;
}

function parseAssetsConfig(value: unknown): ReleaseAssetsConfig {
  if (!isRecord(value)) {
    buildFailed("Wrangler configuration is missing assets");
  }
  const {
    not_found_handling: notFoundHandling,
    run_worker_first: runWorkerFirst,
    html_handling: htmlHandling,
    base_path: basePath,
  } = value;
  const runWorkerFirstValid =
    typeof runWorkerFirst === "boolean" ||
    (Array.isArray(runWorkerFirst) &&
      runWorkerFirst.length > 0 &&
      runWorkerFirst.every((item) => typeof item === "string" && item.length > 0));
  if (
    !isNonEmptyString(notFoundHandling) ||
    !runWorkerFirstValid ||
    (htmlHandling !== undefined && !isNonEmptyString(htmlHandling)) ||
    (basePath !== undefined && !isNonEmptyString(basePath))
  ) {
    buildFailed("Wrangler assets configuration is invalid");
  }
  return {
    not_found_handling: notFoundHandling,
    run_worker_first: Array.isArray(runWorkerFirst) ? [...runWorkerFirst] : runWorkerFirst,
    ...(htmlHandling !== undefined ? { html_handling: htmlHandling } : {}),
    ...(basePath !== undefined ? { base_path: basePath } : {}),
  };
}

async function readWranglerConfig(
  repoRoot: string,
  expectedVersion: string,
): Promise<ReleaseWranglerConfig> {
  let source: string;
  try {
    source = await readFile(join(repoRoot, "wrangler.jsonc"), "utf8");
  } catch {
    buildFailed("Unable to read wrangler.jsonc");
  }
  let parsed: unknown;
  try {
    parsed = parseJsonc(source);
  } catch {
    buildFailed("Invalid wrangler.jsonc");
  }
  if (!isRecord(parsed)) {
    buildFailed("Invalid wrangler.jsonc");
  }
  const {
    name,
    compatibility_date: compatibilityDate,
    compatibility_flags: compatibilityFlagsRaw,
    assets,
    d1_databases: databases,
    vars: varsRaw,
  } = parsed;
  if (!isNonEmptyString(name) || !isNonEmptyString(compatibilityDate)) {
    buildFailed("Wrangler worker configuration is invalid");
  }
  const compatibilityFlags: string[] = [];
  if (compatibilityFlagsRaw !== undefined) {
    if (
      !Array.isArray(compatibilityFlagsRaw) ||
      !compatibilityFlagsRaw.every((item) => typeof item === "string")
    ) {
      buildFailed("Wrangler compatibility_flags are invalid");
    }
    compatibilityFlags.push(...compatibilityFlagsRaw);
  }
  if (!Array.isArray(databases) || databases.length !== 1) {
    buildFailed("Wrangler configuration must contain exactly one D1 binding");
  }
  const database = databases[0];
  if (
    !isRecord(database) ||
    !isNonEmptyString(database.binding) ||
    !isNonEmptyString(database.database_name)
  ) {
    buildFailed("Wrangler D1 binding is invalid");
  }
  if (varsRaw !== undefined && !isRecord(varsRaw)) {
    buildFailed("Wrangler vars are invalid");
  }
  const vars: Record<string, string> = {};
  if (isRecord(varsRaw)) {
    for (const [key, value] of Object.entries(varsRaw)) {
      if (!isNonEmptyString(key) || typeof value !== "string") {
        buildFailed("Wrangler vars are invalid");
      }
      if (FORBIDDEN_VAR_NAME.test(key)) {
        buildFailed("Wrangler vars must not contain secrets");
      }
      vars[key] = value;
    }
  }
  if (vars.APP_VERSION !== undefined && vars.APP_VERSION !== expectedVersion) {
    buildFailed("APP_VERSION does not match the release version");
  }
  return {
    name,
    compatibilityDate,
    compatibilityFlags,
    assets: parseAssetsConfig(assets),
    databaseBinding: database.binding,
    databaseName: database.database_name,
    vars,
  };
}

function buildRuntime(config: ReleaseWranglerConfig): ReleaseRuntime {
  return {
    database_binding: config.databaseBinding,
    database_name: config.databaseName,
    vars: { ...config.vars },
    secret_names: [WORKBENCH_PASSWORD_HASH_SECRET],
  };
}

export async function buildReleaseArtifacts(
  options: BuildReleaseOptions,
): Promise<BuiltReleaseArtifacts> {
  const repoRoot = resolve(options.repoRoot);
  const version = await readRootVersion(repoRoot);
  if (
    typeof options.tag !== "string" ||
    options.tag !== `v${version}` ||
    !VERSION_PATTERN.test(version)
  ) {
    buildFailed("Release tag does not match root package version");
  }
  if (typeof options.commitSha !== "string" || !COMMIT_PATTERN.test(options.commitSha)) {
    buildFailed("Invalid release commit SHA");
  }
  const builtAt = options.builtAt ?? new Date().toISOString();
  if (Number.isNaN(Date.parse(builtAt))) {
    buildFailed("Invalid release build timestamp");
  }
  const wranglerConfig = await readWranglerConfig(repoRoot, version);

  const workerDir = resolve(
    options.workerOutputDir ?? join(repoRoot, ".wrangler", "release-worker"),
  );
  const webDir = resolve(options.webAssetsDir ?? join(repoRoot, "apps", "web", "dist"));
  const migrationsDir = resolve(
    options.migrationsDir ?? join(repoRoot, "packages", "database", "d1", "migrations"),
  );
  const mainModule = options.mainModule ?? "worker.js";
  if (!isSafeRelativePath(mainModule)) {
    buildFailed("Invalid Worker main module path");
  }

  const workerFiles = await collectDirectoryFiles(workerDir, {
    include: () => true,
    label: "Worker output",
  });
  if (workerFiles.length === 0) {
    buildFailed("Worker output directory is empty");
  }
  if (!workerFiles.some((file) => file.path === mainModule)) {
    buildFailed("Worker main module is missing from build output");
  }
  const workerModules: ReleaseWorkerModule[] = workerFiles.map((file) => ({
    path: file.path,
    content_type: workerContentType(file.path),
    size: file.data.length,
    sha256: sha256Hex(file.data),
  }));

  const assetFiles = await collectDirectoryFiles(webDir, {
    include: () => true,
    label: "Web assets",
  });
  if (assetFiles.length === 0) {
    buildFailed("Web assets directory is empty");
  }
  const assets: ReleaseAssetFile[] = assetFiles.map((file) => {
    const assetPath = `/${file.path}`;
    if (!isSafeAssetPath(assetPath)) {
      buildFailed("Unsafe Web asset path");
    }
    return {
      path: assetPath,
      content_type: assetContentType(file.path),
      size: file.data.length,
      sha256: sha256Hex(file.data),
    };
  });
  if (!assets.some((asset) => asset.path === "/index.html")) {
    buildFailed("Web assets are missing index.html");
  }

  const migrationFiles = await collectDirectoryFiles(migrationsDir, {
    include: (relativePath) => relativePath.toLowerCase().endsWith(".sql"),
    label: "Migrations",
  });
  const migrations: ReleaseMigration[] = migrationFiles.map((file) => {
    if (!isSafeRelativePath(file.path) || !file.path.toLowerCase().endsWith(".sql")) {
      buildFailed("Unsafe migration path");
    }
    return {
      name: file.path,
      size: file.data.length,
      sha256: sha256Hex(file.data),
    };
  });

  const manifest = parseReleaseManifest({
    schemaVersion: 1,
    releaseTag: options.tag,
    releaseVersion: version,
    commitSha: options.commitSha.toLowerCase(),
    builtAt,
    worker: {
      name: wranglerConfig.name,
      main_module: mainModule,
      compatibility_date: wranglerConfig.compatibilityDate,
      compatibility_flags: wranglerConfig.compatibilityFlags,
      modules: workerModules,
    },
    assets: {
      config: wranglerConfig.assets,
      files: assets,
    },
    migrations,
    runtime: buildRuntime(wranglerConfig),
  });

  const entries: ZipEntryInput[] = [
    ...workerFiles.map((file) => ({
      path: workerArchivePath(file.path),
      data: file.data,
    })),
    ...assetFiles.map((file) => ({
      path: assetArchivePath(`/${file.path}`),
      data: file.data,
    })),
    ...migrationFiles.map((file) => ({
      path: migrationArchivePath(file.path),
      data: file.data,
    })),
  ];
  const bundle = createZip(entries);
  const manifestBytes = new TextEncoder().encode(`${JSON.stringify(manifest, null, 2)}\n`);

  let wizardStats: Stats;
  try {
    wizardStats = await lstat(resolve(options.wizardExePath));
  } catch {
    buildFailed("Deploy wizard executable is missing");
  }
  if (!wizardStats.isFile() || wizardStats.isSymbolicLink()) {
    buildFailed("Deploy wizard executable is invalid");
  }
  if (wizardStats.size === 0 || wizardStats.size > MAX_WIZARD_SIZE) {
    buildFailed("Deploy wizard executable size is invalid");
  }
  let wizardBytes: Buffer;
  try {
    wizardBytes = await readFile(resolve(options.wizardExePath));
  } catch {
    buildFailed("Unable to read deploy wizard executable");
  }

  const checksumsText = formatChecksums([
    { name: RELEASE_MANIFEST_FILE, sha256: sha256Hex(manifestBytes) },
    { name: bundleFileName(version), sha256: sha256Hex(bundle) },
    { name: RELEASE_WIZARD_FILE, sha256: sha256Hex(wizardBytes) },
  ]);
  const checksumsBytes = new TextEncoder().encode(checksumsText);
  verifyReleaseArtifacts(
    { manifest: manifestBytes, checksums: checksumsBytes, bundle },
    { tag: options.tag, version, commitSha: options.commitSha },
  );

  const outputDir = resolve(options.outputDir);
  try {
    await mkdir(outputDir, { recursive: true });
    await writeFile(join(outputDir, RELEASE_MANIFEST_FILE), manifestBytes);
    await writeFile(join(outputDir, bundleFileName(version)), bundle);
    await writeFile(join(outputDir, RELEASE_CHECKSUMS_FILE), checksumsBytes);
    await copyFile(resolve(options.wizardExePath), join(outputDir, RELEASE_WIZARD_FILE));
  } catch {
    buildFailed("Unable to write release artifacts");
  }

  return {
    manifest,
    outputDir,
    manifestPath: join(outputDir, RELEASE_MANIFEST_FILE),
    checksumsPath: join(outputDir, RELEASE_CHECKSUMS_FILE),
    bundlePath: join(outputDir, bundleFileName(version)),
    wizardPath: join(outputDir, RELEASE_WIZARD_FILE),
    bundleSha256: sha256Hex(bundle),
    manifestSha256: sha256Hex(manifestBytes),
    wizardSha256: sha256Hex(wizardBytes),
  };
}
