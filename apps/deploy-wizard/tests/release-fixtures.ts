import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sha256Hex } from "../src/release/checksums.js";
import {
  buildReleaseArtifacts,
  type BuiltReleaseArtifacts,
} from "../src/release/release-builder.js";
import type { ReleaseManifest } from "../src/release/types.js";

export const FIXTURE_TAG = "v0.1.0";
export const FIXTURE_VERSION = "0.1.0";
export const FIXTURE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const FIXTURE_BUILT_AT = "2026-01-02T03:04:05.000Z";
export const FIXTURE_ENV_SECRET = "sk-fixture-secret-do-not-ship";
export const FIXTURE_LOCAL_SECRET = "fixture-local-database-password";

export interface ReleaseFixture {
  readonly repoRoot: string;
  readonly workerDir: string;
  readonly webDir: string;
  readonly migrationsDir: string;
  readonly wizardPath: string;
  readonly outputDir: string;
  readonly artifact: BuiltReleaseArtifacts;
  readonly manifestBytes: Uint8Array;
  readonly bundleBytes: Uint8Array;
  readonly checksumsBytes: Uint8Array;
  readonly wizardBytes: Uint8Array;
  readonly cleanup: () => Promise<void>;
}

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

export function createValidManifest(): ReleaseManifest {
  const workerMain = bytes('export default { fetch() { return new Response("ok"); } };\n');
  const workerChunk = bytes("export const chunk = 1;\n");
  const indexHtml = bytes("<!doctype html><title>Fixture</title>\n");
  const migration = bytes("CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY);\n");
  return {
    schemaVersion: 1,
    releaseTag: FIXTURE_TAG,
    releaseVersion: FIXTURE_VERSION,
    commitSha: FIXTURE_COMMIT,
    builtAt: FIXTURE_BUILT_AT,
    worker: {
      name: "personal-ai-os",
      main_module: "worker.js",
      compatibility_date: "2026-01-01",
      compatibility_flags: ["nodejs_compat"],
      modules: [
        {
          path: "worker.js",
          content_type: "application/javascript+module",
          size: workerMain.length,
          sha256: sha256Hex(workerMain),
        },
        {
          path: "chunk.js",
          content_type: "application/javascript+module",
          size: workerChunk.length,
          sha256: sha256Hex(workerChunk),
        },
      ],
    },
    assets: {
      config: {
        not_found_handling: "single-page-application",
        run_worker_first: ["/api/*"],
      },
      files: [
        {
          path: "/index.html",
          content_type: "text/html; charset=utf-8",
          size: indexHtml.length,
          sha256: sha256Hex(indexHtml),
        },
      ],
    },
    migrations: [
      {
        name: "0001_init.sql",
        size: migration.length,
        sha256: sha256Hex(migration),
      },
    ],
    runtime: {
      database_binding: "DB",
      database_name: "personal-ai-os-db",
      vars: {
        APP_VERSION: FIXTURE_VERSION,
        CORS_ORIGINS: "http://localhost:8787",
        LOG_LEVEL: "info",
      },
      secret_names: ["WORKBENCH_PASSWORD_HASH"],
    },
  };
}

export async function createReleaseFixture(): Promise<ReleaseFixture> {
  const repoRoot = await mkdtemp(join(tmpdir(), "ai-os-release-"));
  const workerDir = join(repoRoot, ".wrangler", "release-worker");
  const webDir = join(repoRoot, "apps", "web", "dist");
  const migrationsDir = join(repoRoot, "packages", "database", "d1", "migrations");
  const outputDir = join(repoRoot, "release-artifacts");
  const wizardPath = join(repoRoot, "deploy-wizard.exe");

  await mkdir(workerDir, { recursive: true });
  await mkdir(join(webDir, "assets"), { recursive: true });
  await mkdir(join(webDir, "local"), { recursive: true });
  await mkdir(migrationsDir, { recursive: true });

  await writeFile(
    join(repoRoot, "package.json"),
    JSON.stringify({ name: "fixture", version: FIXTURE_VERSION }, null, 2),
  );
  await writeFile(
    join(repoRoot, "wrangler.jsonc"),
    `{
  // Fixture configuration with JSONC comments and trailing commas.
  "name": "personal-ai-os",
  "main": "apps/api/src/worker.ts",
  "compatibility_date": "2026-01-01",
  "compatibility_flags": ["nodejs_compat"],
  "assets": {
    "directory": "./apps/web/dist",
    "not_found_handling": "single-page-application",
    "run_worker_first": ["/api/*"],
  },
  "d1_databases": [
    {
      "binding": "DB",
      "database_name": "personal-ai-os-db",
      "migrations_dir": "packages/database/d1/migrations",
    },
  ],
  "vars": {
    "APP_VERSION": "0.1.0",
    "CORS_ORIGINS": "http://localhost:8787",
    "LOG_LEVEL": "info",
  },
}
`,
  );

  await writeFile(
    join(workerDir, "worker.js"),
    'export default { fetch() { return new Response("ok"); } };\n',
  );
  await writeFile(join(workerDir, "chunk.js"), "export const chunk = 1;\n");
  await writeFile(join(workerDir, "worker.js.map"), '{"version":3,"sources":["secret.ts"]}');
  await writeFile(join(workerDir, "README.md"), "wrangler dry run output\n");

  await writeFile(join(webDir, "index.html"), "<!doctype html><title>Fixture</title>\n");
  await writeFile(join(webDir, "assets", "index-abc.js"), "console.log('fixture');\n");
  await writeFile(join(webDir, "assets", "index-abc.css"), "body { color: #111; }\n");
  await writeFile(join(webDir, "assets", "index-abc.js.map"), '{"version":3}');
  await writeFile(join(webDir, "assets", "app.test.js"), "throw new Error('test source');\n");
  await writeFile(join(webDir, ".env"), `DEEPSEEK_API_KEY=${FIXTURE_ENV_SECRET}\n`);
  await writeFile(join(webDir, "local", "DATABASES.md"), FIXTURE_LOCAL_SECRET);
  await writeFile(join(webDir, "README.md"), "web assets readme\n");

  await writeFile(
    join(migrationsDir, "0001_init.sql"),
    "CREATE TABLE items (id TEXT PRIMARY KEY);\n",
  );
  await writeFile(
    join(migrationsDir, "0002_auth.sql"),
    "CREATE TABLE sessions (id TEXT PRIMARY KEY);\n",
  );
  await writeFile(join(migrationsDir, "README.md"), "migrations readme\n");
  await writeFile(join(migrationsDir, "notes.txt"), "not a migration\n");

  const wizardBytes = bytes("MZ-fixture-deploy-wizard-binary");
  await writeFile(wizardPath, wizardBytes);

  const artifact = await buildReleaseArtifacts({
    repoRoot,
    tag: FIXTURE_TAG,
    commitSha: FIXTURE_COMMIT,
    builtAt: FIXTURE_BUILT_AT,
    wizardExePath: wizardPath,
    outputDir,
  });

  const [manifestBytes, bundleBytes, checksumsBytes] = await Promise.all([
    readFile(artifact.manifestPath),
    readFile(artifact.bundlePath),
    readFile(artifact.checksumsPath),
  ]);

  return {
    repoRoot,
    workerDir,
    webDir,
    migrationsDir,
    wizardPath,
    outputDir,
    artifact,
    manifestBytes: new Uint8Array(manifestBytes),
    bundleBytes: new Uint8Array(bundleBytes),
    checksumsBytes: new Uint8Array(checksumsBytes),
    wizardBytes,
    cleanup: () => rm(repoRoot, { recursive: true, force: true }),
  };
}
