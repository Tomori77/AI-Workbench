import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { parseChecksums, sha256Hex } from "../src/release/checksums.js";
import { ReleaseError } from "../src/release/errors.js";
import { parseReleaseManifest } from "../src/release/manifest.js";
import { buildReleaseArtifacts } from "../src/release/release-builder.js";
import { parseZip } from "../src/release/zip.js";
import {
  createReleaseFixture,
  FIXTURE_BUILT_AT,
  FIXTURE_COMMIT,
  FIXTURE_ENV_SECRET,
  FIXTURE_LOCAL_SECRET,
  FIXTURE_TAG,
  FIXTURE_VERSION,
  type ReleaseFixture,
} from "./release-fixtures.js";

async function expectBuildError(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReleaseError);
    expect((error as ReleaseError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ReleaseError ${code}`);
}

function containsBytes(haystack: Uint8Array, needle: string): boolean {
  return Buffer.from(haystack).includes(Buffer.from(needle, "utf8"));
}

let fixture: ReleaseFixture;

beforeEach(async () => {
  fixture = await createReleaseFixture();
});

afterEach(async () => {
  await fixture.cleanup();
});

describe("release builder", () => {
  it("builds a multi-module manifest, deterministic bundle, checksums, and wizard copy", async () => {
    const manifest = parseReleaseManifest(
      JSON.parse(new TextDecoder().decode(fixture.manifestBytes)),
    );

    expect(manifest.releaseTag).toBe(FIXTURE_TAG);
    expect(manifest.releaseVersion).toBe(FIXTURE_VERSION);
    expect(manifest.commitSha).toBe(FIXTURE_COMMIT);
    expect(manifest.builtAt).toBe(FIXTURE_BUILT_AT);
    expect(manifest.worker.name).toBe("personal-ai-os");
    expect(manifest.worker.main_module).toBe("worker.js");
    expect(manifest.worker.compatibility_flags).toEqual(["nodejs_compat"]);
    expect(manifest.worker.modules.map((module) => module.path)).toEqual(["chunk.js", "worker.js"]);
    expect(
      manifest.worker.modules.every(
        (module) => module.content_type === "application/javascript+module",
      ),
    ).toBe(true);
    expect(manifest.assets.config).toEqual({
      not_found_handling: "single-page-application",
      run_worker_first: ["/api/*"],
    });
    expect(manifest.assets.files.map((file) => file.path)).toEqual([
      "/assets/index-abc.css",
      "/assets/index-abc.js",
      "/index.html",
    ]);
    expect(manifest.migrations.map((migration) => migration.name)).toEqual([
      "0001_init.sql",
      "0002_auth.sql",
    ]);
    expect(manifest.runtime).toEqual({
      database_binding: "DB",
      database_name: "personal-ai-os-db",
      vars: {
        APP_VERSION: "0.1.0",
        CORS_ORIGINS: "http://localhost:8787",
        LOG_LEVEL: "info",
      },
      secret_names: ["WORKBENCH_PASSWORD_HASH"],
    });

    const zipEntries = parseZip(fixture.bundleBytes);
    expect(zipEntries.map((entry) => entry.path)).toEqual([
      "assets/assets/index-abc.css",
      "assets/assets/index-abc.js",
      "assets/index.html",
      "migrations/0001_init.sql",
      "migrations/0002_auth.sql",
      "worker/chunk.js",
      "worker/worker.js",
    ]);
    expect(zipEntries.some((entry) => entry.path.endsWith(".map"))).toBe(false);
    expect(zipEntries.some((entry) => entry.path.includes("local/"))).toBe(false);
    expect(zipEntries.some((entry) => entry.path.endsWith(".test.js"))).toBe(false);
    expect(zipEntries.some((entry) => entry.path.endsWith("README.md"))).toBe(false);

    for (const output of [fixture.bundleBytes, fixture.manifestBytes, fixture.checksumsBytes]) {
      expect(containsBytes(output, FIXTURE_ENV_SECRET)).toBe(false);
      expect(containsBytes(output, FIXTURE_LOCAL_SECRET)).toBe(false);
    }

    const checksums = parseChecksums(new TextDecoder().decode(fixture.checksumsBytes));
    expect([...checksums.keys()]).toEqual([
      "deploy-manifest.json",
      `personal-ai-os-${FIXTURE_VERSION}-bundle.zip`,
      "deploy-wizard.exe",
    ]);
    expect(checksums.get("deploy-manifest.json")).toBe(sha256Hex(fixture.manifestBytes));
    expect(checksums.get(`personal-ai-os-${FIXTURE_VERSION}-bundle.zip`)).toBe(
      sha256Hex(fixture.bundleBytes),
    );
    expect(checksums.get("deploy-wizard.exe")).toBe(sha256Hex(fixture.wizardBytes));

    const copiedWizard = await readFile(fixture.artifact.wizardPath);
    expect(new Uint8Array(copiedWizard)).toEqual(fixture.wizardBytes);
    expect(fixture.artifact.bundleSha256).toBe(sha256Hex(fixture.bundleBytes));
    expect(fixture.artifact.manifestSha256).toBe(sha256Hex(fixture.manifestBytes));

    const secondOutputDir = join(fixture.repoRoot, "release-artifacts-second");
    const second = await buildReleaseArtifacts({
      repoRoot: fixture.repoRoot,
      tag: FIXTURE_TAG,
      commitSha: FIXTURE_COMMIT,
      builtAt: FIXTURE_BUILT_AT,
      wizardExePath: fixture.wizardPath,
      outputDir: secondOutputDir,
    });
    expect(second.bundleSha256).toBe(fixture.artifact.bundleSha256);
    expect(second.manifestSha256).toBe(fixture.artifact.manifestSha256);
    expect(second.wizardSha256).toBe(fixture.artifact.wizardSha256);
  });

  it("supports an explicit main module and rejects missing or mismatched inputs", async () => {
    const explicitMain = await buildReleaseArtifacts({
      repoRoot: fixture.repoRoot,
      tag: FIXTURE_TAG,
      commitSha: FIXTURE_COMMIT,
      builtAt: FIXTURE_BUILT_AT,
      mainModule: "chunk.js",
      wizardExePath: fixture.wizardPath,
      outputDir: join(fixture.repoRoot, "explicit-main"),
    });
    expect(explicitMain.manifest.worker.main_module).toBe("chunk.js");

    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: "v0.2.0",
          commitSha: FIXTURE_COMMIT,
          wizardExePath: fixture.wizardPath,
          outputDir: join(fixture.repoRoot, "bad-tag"),
        }),
      "RELEASE_BUILD_FAILED",
    );
    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: FIXTURE_TAG,
          commitSha: "short",
          wizardExePath: fixture.wizardPath,
          outputDir: join(fixture.repoRoot, "bad-commit"),
        }),
      "RELEASE_BUILD_FAILED",
    );
    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: FIXTURE_TAG,
          commitSha: FIXTURE_COMMIT,
          mainModule: "missing.js",
          wizardExePath: fixture.wizardPath,
          outputDir: join(fixture.repoRoot, "bad-main"),
        }),
      "RELEASE_BUILD_FAILED",
    );
    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: FIXTURE_TAG,
          commitSha: FIXTURE_COMMIT,
          wizardExePath: join(fixture.repoRoot, "missing.exe"),
          outputDir: join(fixture.repoRoot, "bad-wizard"),
        }),
      "RELEASE_BUILD_FAILED",
    );
  });

  it("rejects secret variables, version drift, and missing required build files", async () => {
    const wranglerPath = join(fixture.repoRoot, "wrangler.jsonc");
    const originalWrangler = await readFile(wranglerPath, "utf8");

    await writeFile(
      wranglerPath,
      originalWrangler.replace(
        '"LOG_LEVEL": "info"',
        '"LOG_LEVEL": "info",\n    "DEEPSEEK_API_KEY": "sk-should-not-ship"',
      ),
    );
    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: FIXTURE_TAG,
          commitSha: FIXTURE_COMMIT,
          wizardExePath: fixture.wizardPath,
          outputDir: join(fixture.repoRoot, "secret-var"),
        }),
      "RELEASE_BUILD_FAILED",
    );

    await writeFile(
      wranglerPath,
      originalWrangler.replace('"APP_VERSION": "0.1.0"', '"APP_VERSION": "9.9.9"'),
    );
    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: FIXTURE_TAG,
          commitSha: FIXTURE_COMMIT,
          wizardExePath: fixture.wizardPath,
          outputDir: join(fixture.repoRoot, "version-drift"),
        }),
      "RELEASE_BUILD_FAILED",
    );
    await writeFile(wranglerPath, originalWrangler);

    const indexPath = join(fixture.webDir, "index.html");
    await rm(indexPath);
    await expectBuildError(
      () =>
        buildReleaseArtifacts({
          repoRoot: fixture.repoRoot,
          tag: FIXTURE_TAG,
          commitSha: FIXTURE_COMMIT,
          wizardExePath: fixture.wizardPath,
          outputDir: join(fixture.repoRoot, "missing-index"),
        }),
      "RELEASE_BUILD_FAILED",
    );
  });
});
