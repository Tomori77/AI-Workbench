import { describe, expect, it } from "vitest";

import {
  formatChecksums,
  parseChecksums,
  sha256Hex,
  verifyChecksum,
} from "../src/release/checksums.js";
import { ReleaseError } from "../src/release/errors.js";
import { assertManifestMatchesRelease, parseReleaseManifest } from "../src/release/manifest.js";
import { isSafeAssetPath, isSafeRelativePath } from "../src/release/paths.js";
import {
  createValidManifest,
  FIXTURE_COMMIT,
  FIXTURE_TAG,
  FIXTURE_VERSION,
} from "./release-fixtures.js";

function expectReleaseError(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReleaseError);
    expect((error as ReleaseError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ReleaseError ${code}`);
}

describe("release manifest", () => {
  it("accepts a valid multi-module manifest", () => {
    const manifest = parseReleaseManifest(createValidManifest());
    expect(manifest.worker.main_module).toBe("worker.js");
    expect(manifest.worker.modules.map((module) => module.path)).toEqual(["worker.js", "chunk.js"]);
    expect(manifest.assets.files[0]?.path).toBe("/index.html");
    expect(manifest.runtime.secret_names).toEqual(["WORKBENCH_PASSWORD_HASH"]);
  });

  it("rejects a missing main_module and duplicate module paths", () => {
    const missingMain = createValidManifest();
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...missingMain,
          worker: { ...missingMain.worker, main_module: "missing.js" },
        }),
      "RELEASE_MANIFEST_INVALID",
    );

    const duplicate = createValidManifest();
    const first = duplicate.worker.modules[0];
    if (first === undefined) {
      throw new Error("fixture module missing");
    }
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...duplicate,
          worker: {
            ...duplicate.worker,
            modules: [first, { ...first, path: "WORKER.JS" }],
          },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
  });

  it("rejects extra or missing manifest keys and invalid release metadata", () => {
    const manifest = createValidManifest();
    expectReleaseError(
      () => parseReleaseManifest({ ...manifest, extra: true }),
      "RELEASE_MANIFEST_INVALID",
    );
    const { builtAt: _builtAt, ...withoutBuiltAt } = manifest;
    expectReleaseError(() => parseReleaseManifest(withoutBuiltAt), "RELEASE_MANIFEST_INVALID");
    expectReleaseError(
      () => parseReleaseManifest({ ...manifest, releaseTag: "v9.9.9" }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () => parseReleaseManifest({ ...manifest, releaseVersion: "0.1.0-beta.1" }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () => parseReleaseManifest({ ...manifest, commitSha: "not-a-sha" }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () => parseReleaseManifest({ ...manifest, builtAt: "not-a-date" }),
      "RELEASE_MANIFEST_INVALID",
    );
  });

  it("rejects unsafe paths and duplicate asset or migration entries", () => {
    const manifest = createValidManifest();
    const module = manifest.worker.modules[0];
    const asset = manifest.assets.files[0];
    const migration = manifest.migrations[0];
    if (module === undefined || asset === undefined || migration === undefined) {
      throw new Error("fixture entries missing");
    }
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          worker: {
            ...manifest.worker,
            modules: [{ ...module, path: "../worker.js" }],
          },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          assets: {
            ...manifest.assets,
            files: [{ ...asset, path: "index.html" }],
          },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          assets: {
            ...manifest.assets,
            files: [asset, { ...asset, path: "/INDEX.HTML" }],
          },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          migrations: [{ ...migration, name: "init.txt" }],
        }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          migrations: [migration, { ...migration, name: "0001_INIT.SQL" }],
        }),
      "RELEASE_MANIFEST_INVALID",
    );
  });

  it("rejects invalid runtime data", () => {
    const manifest = createValidManifest();
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          runtime: { ...manifest.runtime, vars: { APP_VERSION: 1 } },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          runtime: {
            ...manifest.runtime,
            vars: { DEEPSEEK_API_KEY: "sk-should-never-be-in-manifest" },
          },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
    expectReleaseError(
      () =>
        parseReleaseManifest({
          ...manifest,
          runtime: {
            ...manifest.runtime,
            secret_names: ["WORKBENCH_PASSWORD_HASH", "WORKBENCH_PASSWORD_HASH"],
          },
        }),
      "RELEASE_MANIFEST_INVALID",
    );
  });

  it("checks tag, version, and commit consistency", () => {
    const manifest = parseReleaseManifest(createValidManifest());
    expect(() =>
      assertManifestMatchesRelease(manifest, {
        tag: FIXTURE_TAG,
        version: FIXTURE_VERSION,
        commitSha: FIXTURE_COMMIT.toUpperCase(),
      }),
    ).not.toThrow();
    expectReleaseError(
      () => assertManifestMatchesRelease(manifest, { tag: "v0.2.0" }),
      "RELEASE_INVALID",
    );
    expectReleaseError(
      () => assertManifestMatchesRelease(manifest, { version: "0.2.0" }),
      "RELEASE_INVALID",
    );
    expectReleaseError(
      () =>
        assertManifestMatchesRelease(manifest, {
          commitSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        }),
      "RELEASE_INVALID",
    );
  });
});

describe("release path safety", () => {
  it("accepts safe relative and asset paths", () => {
    expect(isSafeRelativePath("worker.js")).toBe(true);
    expect(isSafeRelativePath("assets/index-abc.js")).toBe(true);
    expect(isSafeRelativePath("migrations/0001_init.sql")).toBe(true);
    expect(isSafeAssetPath("/index.html")).toBe(true);
    expect(isSafeAssetPath("/assets/index-abc.css")).toBe(true);
  });

  it("rejects traversal, absolute, Windows, and reserved paths", () => {
    for (const value of [
      "",
      ".",
      "..",
      "../secret",
      "a/../../secret",
      "/absolute",
      "C:/windows",
      "C:\\windows",
      "a\\b",
      "a//b",
      "a/",
      "con",
      "NUL.txt",
      "aux/file",
      "a/../b",
      "file.",
      "file ",
      "a:b",
      "a?b",
      "a*b",
      "a|b",
      "a<b",
      "a>b",
      "a\u0000b",
    ]) {
      expect(isSafeRelativePath(value), value).toBe(false);
    }
    for (const value of ["", "index.html", "/", "/../index.html", "/a/../../b", "//host"]) {
      expect(isSafeAssetPath(value), value).toBe(false);
    }
  });
});

describe("release checksums", () => {
  it("formats and parses checksums deterministically", () => {
    const hashA = sha256Hex("alpha");
    const hashB = sha256Hex("beta");
    const text = formatChecksums([
      { name: "deploy-manifest.json", sha256: hashA },
      { name: "bundle.zip", sha256: hashB },
    ]);
    expect(text).toBe(`${hashA}  deploy-manifest.json\n${hashB}  bundle.zip\n`);
    const parsed = parseChecksums(text);
    expect(parsed.get("deploy-manifest.json")).toBe(hashA);
    expect(parsed.get("bundle.zip")).toBe(hashB);
    expect(() => verifyChecksum(parsed, "deploy-manifest.json", "alpha")).not.toThrow();
  });

  it("rejects malformed, duplicate, missing, and mismatched checksums", () => {
    const hash = sha256Hex("alpha");
    expectReleaseError(() => parseChecksums(""), "RELEASE_INVALID");
    expectReleaseError(() => parseChecksums("not-a-checksum"), "RELEASE_INVALID");
    expectReleaseError(() => parseChecksums(`${hash}  ../escape.zip\n`), "RELEASE_INVALID");
    expectReleaseError(() => parseChecksums(`${hash}  a.zip\n${hash}  a.zip\n`), "RELEASE_INVALID");
    const parsed = parseChecksums(`${hash}  a.zip\n`);
    expectReleaseError(() => verifyChecksum(parsed, "missing.zip", "alpha"), "RELEASE_INVALID");
    expectReleaseError(() => verifyChecksum(parsed, "a.zip", "beta"), "RELEASE_CHECKSUM_MISMATCH");
  });
});
