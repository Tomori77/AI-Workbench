import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  bundleFileName,
  RELEASE_MANIFEST_FILE,
  RELEASE_WIZARD_FILE,
  verifyReleaseArtifacts,
  verifyReleaseBundle,
} from "../src/release/artifact.js";
import { formatChecksums, sha256Hex } from "../src/release/checksums.js";
import { ReleaseError } from "../src/release/errors.js";
import { parseReleaseManifest } from "../src/release/manifest.js";
import { createZip, DEFAULT_ZIP_LIMITS, parseZip, type ZipEntryInput } from "../src/release/zip.js";
import {
  createReleaseFixture,
  FIXTURE_COMMIT,
  FIXTURE_TAG,
  FIXTURE_VERSION,
  type ReleaseFixture,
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

function bytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

function viewOf(archive: Uint8Array): DataView {
  return new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
}

function centralOffsetOf(archive: Uint8Array): number {
  const view = viewOf(archive);
  const eocdOffset = archive.length - 22;
  expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
  return view.getUint32(eocdOffset + 16, true);
}

function patchCentralEntry(
  archive: Uint8Array,
  entryIndex: number,
  patch: (view: DataView, headerOffset: number, nameOffset: number) => void,
): Uint8Array {
  const copy = Uint8Array.from(archive);
  const view = viewOf(copy);
  let cursor = centralOffsetOf(copy);
  for (let index = 0; index < entryIndex; index += 1) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  patch(view, cursor, cursor + 46);
  return copy;
}

function patchLocalHeader(
  archive: Uint8Array,
  centralEntryIndex: number,
  patch: (view: DataView, headerOffset: number, nameOffset: number) => void,
): Uint8Array {
  const copy = Uint8Array.from(archive);
  const view = viewOf(copy);
  let cursor = centralOffsetOf(copy);
  for (let index = 0; index < centralEntryIndex; index += 1) {
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    cursor += 46 + nameLength + extraLength + commentLength;
  }
  const localOffset = view.getUint32(cursor + 42, true);
  patch(view, localOffset, localOffset + 30);
  return copy;
}

function writeAscii(view: DataView, offset: number, value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    view.setUint8(offset + index, value.charCodeAt(index));
  }
}

let fixture: ReleaseFixture;

beforeEach(async () => {
  fixture = await createReleaseFixture();
});

afterEach(async () => {
  await fixture.cleanup();
});

describe("release zip", () => {
  it("creates deterministic archives and parses entries sorted by path", () => {
    const entries: ZipEntryInput[] = [
      { path: "z.txt", data: bytes("last") },
      { path: "a/b.txt", data: bytes("nested") },
      { path: "a/a.txt", data: bytes("first") },
    ];
    const first = createZip(entries);
    const second = createZip([...entries].reverse());
    expect(Buffer.from(first).equals(Buffer.from(second))).toBe(true);

    const parsed = parseZip(first);
    expect(parsed.map((entry) => entry.path)).toEqual(["a/a.txt", "a/b.txt", "z.txt"]);
    expect(new TextDecoder().decode(parsed[0]?.data)).toBe("first");
  });

  it("rejects unsafe input paths and duplicates when creating an archive", () => {
    expectReleaseError(
      () => createZip([{ path: "../escape.txt", data: bytes("x") }]),
      "RELEASE_ARCHIVE_UNSAFE",
    );
    expectReleaseError(
      () => createZip([{ path: "/absolute.txt", data: bytes("x") }]),
      "RELEASE_ARCHIVE_UNSAFE",
    );
    expectReleaseError(
      () =>
        createZip([
          { path: "a.txt", data: bytes("1") },
          { path: "A.TXT", data: bytes("2") },
        ]),
      "RELEASE_ARCHIVE_UNSAFE",
    );
  });

  it("rejects traversal, absolute, duplicate, symlink, directory, and encrypted entries", () => {
    const traversal = patchCentralEntry(
      createZip([{ path: "aa/x.txt", data: bytes("x") }]),
      0,
      (view, _header, name) => {
        writeAscii(view, name, "../x.txt");
      },
    );
    expectReleaseError(() => parseZip(traversal), "RELEASE_ARCHIVE_UNSAFE");

    const absolute = patchCentralEntry(
      createZip([{ path: "ab/x.txt", data: bytes("x") }]),
      0,
      (view, _header, name) => {
        writeAscii(view, name, "/a/x.txt");
      },
    );
    expectReleaseError(() => parseZip(absolute), "RELEASE_ARCHIVE_UNSAFE");

    const duplicate = patchCentralEntry(
      createZip([
        { path: "a.txt", data: bytes("1") },
        { path: "b.txt", data: bytes("2") },
      ]),
      1,
      (view, _header, name) => {
        writeAscii(view, name, "A.TXT");
      },
    );
    expectReleaseError(() => parseZip(duplicate), "RELEASE_ARCHIVE_UNSAFE");

    const symlink = patchCentralEntry(
      createZip([{ path: "a.txt", data: bytes("1") }]),
      0,
      (view, header) => {
        view.setUint32(header + 38, (0o120777 << 16) >>> 0, true);
      },
    );
    expectReleaseError(() => parseZip(symlink), "RELEASE_ARCHIVE_UNSAFE");

    const directory = patchCentralEntry(
      createZip([{ path: "a.txt", data: bytes("1") }]),
      0,
      (view, header) => {
        view.setUint32(header + 38, 0x10, true);
      },
    );
    expectReleaseError(() => parseZip(directory), "RELEASE_ARCHIVE_UNSAFE");

    const encrypted = patchCentralEntry(
      createZip([{ path: "a.txt", data: bytes("1") }]),
      0,
      (view, header) => {
        view.setUint16(header + 8, 0x0801, true);
      },
    );
    expectReleaseError(() => parseZip(encrypted), "RELEASE_ARCHIVE_INVALID");
  });

  it("rejects corrupted, truncated, and appended archives", () => {
    const archive = createZip([{ path: "a.txt", data: bytes("hello release") }]);
    const view = viewOf(archive);
    const nameLength = view.getUint16(26, true);
    const dataOffset = 30 + nameLength;
    const corrupted = Uint8Array.from(archive);
    const corruptedView = viewOf(corrupted);
    corruptedView.setUint8(dataOffset, (corruptedView.getUint8(dataOffset) ^ 0xff) & 0xff);
    expectReleaseError(() => parseZip(corrupted), "RELEASE_ARCHIVE_INVALID");

    expectReleaseError(
      () => parseZip(archive.subarray(0, archive.length - 4)),
      "RELEASE_ARCHIVE_INVALID",
    );

    const appended = new Uint8Array(archive.length + 1);
    appended.set(archive, 0);
    appended[archive.length] = 0;
    expectReleaseError(() => parseZip(appended), "RELEASE_ARCHIVE_INVALID");

    const centralOffset = centralOffsetOf(archive);
    const hidden = new Uint8Array(archive.length + 1);
    hidden.set(archive.subarray(0, centralOffset), 0);
    hidden[centralOffset] = 0;
    hidden.set(archive.subarray(centralOffset), centralOffset + 1);
    expectReleaseError(() => parseZip(hidden), "RELEASE_ARCHIVE_INVALID");
  });

  it("rejects local and central directory mismatches", () => {
    const archive = createZip([
      { path: "a.txt", data: bytes("1") },
      { path: "b.txt", data: bytes("2") },
    ]);
    const mismatch = patchLocalHeader(archive, 0, (view, _header, name) => {
      writeAscii(view, name, "b.txt");
    });
    expectReleaseError(() => parseZip(mismatch), "RELEASE_ARCHIVE_INVALID");
  });

  it("rejects entries that exceed size, count, and total limits", () => {
    const archive = createZip([{ path: "a.txt", data: bytes("0123456789") }]);
    expectReleaseError(
      () => parseZip(archive, { ...DEFAULT_ZIP_LIMITS, maxEntrySize: 5 }),
      "RELEASE_ARCHIVE_INVALID",
    );
    expectReleaseError(
      () => parseZip(archive, { ...DEFAULT_ZIP_LIMITS, maxTotalSize: 5 }),
      "RELEASE_ARCHIVE_INVALID",
    );
    expectReleaseError(
      () => parseZip(archive, { ...DEFAULT_ZIP_LIMITS, maxArchiveSize: 10 }),
      "RELEASE_ARCHIVE_INVALID",
    );
    expectReleaseError(
      () => parseZip(archive, { ...DEFAULT_ZIP_LIMITS, maxEntries: 0 }),
      "RELEASE_ARCHIVE_INVALID",
    );

    const large = new Uint8Array(1000);
    const bombLike = createZip([{ path: "zeros.bin", data: large }]);
    const declaredSmall = patchCentralEntry(bombLike, 0, (view, header) => {
      view.setUint32(header + 24, 10, true);
    });
    const both = patchLocalHeader(declaredSmall, 0, (view, header) => {
      view.setUint32(header + 22, 10, true);
    });
    expectReleaseError(() => parseZip(both), "RELEASE_ARCHIVE_INVALID");
  });
});

describe("release bundle and artifact verification", () => {
  it("verifies a built release bundle and artifacts", async () => {
    const manifest = parseReleaseManifest(
      JSON.parse(new TextDecoder().decode(fixture.manifestBytes)),
    );
    const bundle = verifyReleaseBundle(fixture.bundleBytes, manifest);
    expect([...bundle.workerModules.keys()]).toEqual(["chunk.js", "worker.js"]);
    expect([...bundle.assets.keys()]).toEqual([
      "/assets/index-abc.css",
      "/assets/index-abc.js",
      "/index.html",
    ]);
    expect([...bundle.migrations.keys()]).toEqual(["0001_init.sql", "0002_auth.sql"]);

    const verified = verifyReleaseArtifacts(
      {
        manifest: fixture.manifestBytes,
        checksums: fixture.checksumsBytes,
        bundle: fixture.bundleBytes,
      },
      { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
    );
    expect(verified.manifest.releaseVersion).toBe(FIXTURE_VERSION);
    expect(verified.bundle.workerModules.has("worker.js")).toBe(true);
  });

  it("rejects extra, missing, modified, and size-mismatched bundle files", async () => {
    const manifest = parseReleaseManifest(
      JSON.parse(new TextDecoder().decode(fixture.manifestBytes)),
    );
    const archiveEntries = parseZip(fixture.bundleBytes);

    const extra = createZip([
      ...archiveEntries.map((entry) => ({ path: entry.path, data: entry.data })),
      { path: "worker/extra.js", data: bytes("extra") },
    ]);
    expectReleaseError(() => verifyReleaseBundle(extra, manifest), "RELEASE_ARCHIVE_INVALID");

    const missing = createZip(
      archiveEntries
        .filter((entry) => entry.path !== "worker/chunk.js")
        .map((entry) => ({ path: entry.path, data: entry.data })),
    );
    expectReleaseError(() => verifyReleaseBundle(missing, manifest), "RELEASE_ARCHIVE_INVALID");

    const modified = createZip(
      archiveEntries.map((entry) =>
        entry.path === "worker/chunk.js"
          ? { path: entry.path, data: bytes("export const chunk = 2;\n") }
          : { path: entry.path, data: entry.data },
      ),
    );
    expectReleaseError(() => verifyReleaseBundle(modified, manifest), "RELEASE_CHECKSUM_MISMATCH");

    const changedSize = createValidManifestWithSize(manifest, 1);
    expectReleaseError(
      () => verifyReleaseBundle(fixture.bundleBytes, changedSize),
      "RELEASE_ARCHIVE_INVALID",
    );
  });

  it("rejects bad checksums, invalid manifests, unexpected files, and release mismatches", async () => {
    const manifest = parseReleaseManifest(
      JSON.parse(new TextDecoder().decode(fixture.manifestBytes)),
    );
    const bundleName = bundleFileName(FIXTURE_VERSION);

    expectReleaseError(
      () =>
        verifyReleaseArtifacts(
          {
            manifest: fixture.manifestBytes,
            checksums: bytes(
              `${"0".repeat(64)}  ${RELEASE_MANIFEST_FILE}\n${sha256Hex(fixture.bundleBytes)}  ${bundleName}\n${sha256Hex(fixture.wizardBytes)}  ${RELEASE_WIZARD_FILE}\n`,
            ),
            bundle: fixture.bundleBytes,
          },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_CHECKSUM_MISMATCH",
    );

    const tamperedManifest = bytes(
      JSON.stringify({ ...manifest, releaseVersion: "0.2.0", releaseTag: "v0.2.0" }),
    );
    const tamperedChecksums = bytes(
      formatChecksums([
        { name: RELEASE_MANIFEST_FILE, sha256: sha256Hex(tamperedManifest) },
        { name: bundleName, sha256: sha256Hex(fixture.bundleBytes) },
        { name: RELEASE_WIZARD_FILE, sha256: sha256Hex(fixture.wizardBytes) },
      ]),
    );
    expectReleaseError(
      () =>
        verifyReleaseArtifacts(
          { manifest: tamperedManifest, checksums: tamperedChecksums, bundle: fixture.bundleBytes },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_INVALID",
    );

    const invalidManifest = bytes("{not json");
    const invalidChecksums = bytes(
      formatChecksums([
        { name: RELEASE_MANIFEST_FILE, sha256: sha256Hex(invalidManifest) },
        { name: bundleName, sha256: sha256Hex(fixture.bundleBytes) },
        { name: RELEASE_WIZARD_FILE, sha256: sha256Hex(fixture.wizardBytes) },
      ]),
    );
    expectReleaseError(
      () =>
        verifyReleaseArtifacts(
          { manifest: invalidManifest, checksums: invalidChecksums, bundle: fixture.bundleBytes },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_MANIFEST_INVALID",
    );

    const unexpectedChecksums = bytes(
      formatChecksums([
        { name: RELEASE_MANIFEST_FILE, sha256: sha256Hex(fixture.manifestBytes) },
        { name: bundleName, sha256: sha256Hex(fixture.bundleBytes) },
        { name: "extra.txt", sha256: sha256Hex("x") },
      ]),
    );
    expectReleaseError(
      () =>
        verifyReleaseArtifacts(
          {
            manifest: fixture.manifestBytes,
            checksums: unexpectedChecksums,
            bundle: fixture.bundleBytes,
          },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_INVALID",
    );

    const missingChecksum = bytes(
      formatChecksums([
        { name: RELEASE_MANIFEST_FILE, sha256: sha256Hex(fixture.manifestBytes) },
        { name: bundleName, sha256: sha256Hex(fixture.bundleBytes) },
      ]),
    );
    expectReleaseError(
      () =>
        verifyReleaseArtifacts(
          {
            manifest: fixture.manifestBytes,
            checksums: missingChecksum,
            bundle: fixture.bundleBytes,
          },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_INVALID",
    );
  });
});

function createValidManifestWithSize(
  manifest: ReturnType<typeof parseReleaseManifest>,
  delta: number,
): ReturnType<typeof parseReleaseManifest> {
  const chunk = manifest.worker.modules.find((module) => module.path === "chunk.js");
  if (chunk === undefined) {
    throw new Error("fixture chunk missing");
  }
  return {
    ...manifest,
    worker: {
      ...manifest.worker,
      modules: manifest.worker.modules.map((module) =>
        module.path === "chunk.js" ? { ...module, size: module.size + delta } : module,
      ),
    },
  };
}
