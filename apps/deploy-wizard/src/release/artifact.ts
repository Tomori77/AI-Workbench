import { parseChecksums, sha256Hex, verifyChecksum } from "./checksums.js";
import { ReleaseError } from "./errors.js";
import { assertManifestMatchesRelease, parseReleaseManifest } from "./manifest.js";
import type { ReleaseManifest, VerifiedReleaseBundle } from "./types.js";
import { parseZip } from "./zip.js";

export const RELEASE_MANIFEST_FILE = "deploy-manifest.json";
export const RELEASE_CHECKSUMS_FILE = "checksums.txt";
export const RELEASE_WIZARD_FILE = "deploy-wizard.exe";

const WORKER_PREFIX = "worker/";
const ASSETS_PREFIX = "assets/";
const MIGRATIONS_PREFIX = "migrations/";

interface ExpectedBundleFile {
  readonly kind: "worker" | "asset" | "migration";
  readonly key: string;
  readonly size: number;
  readonly sha256: string;
}

export function bundleFileName(version: string): string {
  return `personal-ai-os-${version}-bundle.zip`;
}

export function workerArchivePath(modulePath: string): string {
  return `${WORKER_PREFIX}${modulePath}`;
}

export function assetArchivePath(assetPath: string): string {
  return `${ASSETS_PREFIX}${assetPath.slice(1)}`;
}

export function migrationArchivePath(name: string): string {
  return `${MIGRATIONS_PREFIX}${name}`;
}

function collectExpectedFiles(manifest: ReleaseManifest): Map<string, ExpectedBundleFile> {
  const expected = new Map<string, ExpectedBundleFile>();
  const add = (archivePath: string, file: ExpectedBundleFile): void => {
    const key = archivePath.toLowerCase();
    if (expected.has(key)) {
      throw new ReleaseError("RELEASE_MANIFEST_INVALID", "Duplicate bundle path in manifest");
    }
    expected.set(key, file);
  };
  for (const module of manifest.worker.modules) {
    add(workerArchivePath(module.path), {
      kind: "worker",
      key: module.path,
      size: module.size,
      sha256: module.sha256,
    });
  }
  for (const file of manifest.assets.files) {
    add(assetArchivePath(file.path), {
      kind: "asset",
      key: file.path,
      size: file.size,
      sha256: file.sha256,
    });
  }
  for (const migration of manifest.migrations) {
    add(migrationArchivePath(migration.name), {
      kind: "migration",
      key: migration.name,
      size: migration.size,
      sha256: migration.sha256,
    });
  }
  return expected;
}

export function verifyReleaseBundle(
  archive: Uint8Array,
  manifest: ReleaseManifest,
): VerifiedReleaseBundle {
  const expected = collectExpectedFiles(manifest);
  const parsed = parseZip(archive);
  const workerModules = new Map<string, Uint8Array>();
  const assets = new Map<string, Uint8Array>();
  const migrations = new Map<string, Uint8Array>();

  const actualPaths = new Set<string>();
  for (const entry of parsed) {
    const key = entry.path.toLowerCase();
    actualPaths.add(key);
    const spec = expected.get(key);
    if (spec === undefined) {
      throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Unexpected file in release archive");
    }
    if (entry.data.length !== spec.size) {
      throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Release archive file size mismatch");
    }
    if (sha256Hex(entry.data) !== spec.sha256) {
      throw new ReleaseError("RELEASE_CHECKSUM_MISMATCH", "Release archive file checksum mismatch");
    }
    if (spec.kind === "worker") {
      workerModules.set(spec.key, entry.data);
    } else if (spec.kind === "asset") {
      assets.set(spec.key, entry.data);
    } else {
      migrations.set(spec.key, entry.data);
    }
  }

  for (const [archivePath, spec] of expected) {
    if (!actualPaths.has(archivePath)) {
      throw new ReleaseError(
        "RELEASE_ARCHIVE_INVALID",
        `Missing ${spec.kind} file in release archive`,
      );
    }
  }
  if (!workerModules.has(manifest.worker.main_module)) {
    throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Missing Worker main module");
  }

  return { manifest, workerModules, assets, migrations };
}

export interface ReleaseArtifactInput {
  readonly manifest: Uint8Array;
  readonly checksums: Uint8Array;
  readonly bundle: Uint8Array;
}

export interface ReleaseArtifactExpectation {
  readonly tag: string;
  readonly version: string;
  readonly commitSha: string;
}

export interface VerifiedReleaseArtifacts {
  readonly manifest: ReleaseManifest;
  readonly bundle: VerifiedReleaseBundle;
}

export function verifyReleaseArtifacts(
  input: ReleaseArtifactInput,
  expected: ReleaseArtifactExpectation,
): VerifiedReleaseArtifacts {
  let checksumText: string;
  try {
    checksumText = new TextDecoder("utf-8", { fatal: true }).decode(input.checksums);
  } catch {
    throw new ReleaseError("RELEASE_INVALID", "Invalid checksums file");
  }
  const checksums = parseChecksums(checksumText);
  const expectedBundleName = bundleFileName(expected.version);
  const allowed = new Set([RELEASE_MANIFEST_FILE, expectedBundleName, RELEASE_WIZARD_FILE]);
  for (const name of checksums.keys()) {
    if (!allowed.has(name)) {
      throw new ReleaseError("RELEASE_INVALID", "Unexpected entry in checksums file");
    }
  }
  for (const name of allowed) {
    if (!checksums.has(name)) {
      throw new ReleaseError("RELEASE_INVALID", "Missing required entry in checksums file");
    }
  }

  verifyChecksum(checksums, RELEASE_MANIFEST_FILE, input.manifest);
  verifyChecksum(checksums, expectedBundleName, input.bundle);

  let manifestInput: unknown;
  try {
    manifestInput = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(input.manifest));
  } catch {
    throw new ReleaseError("RELEASE_MANIFEST_INVALID", "Release manifest is not valid JSON");
  }
  const manifest = parseReleaseManifest(manifestInput);
  assertManifestMatchesRelease(manifest, {
    tag: expected.tag,
    version: expected.version,
    commitSha: expected.commitSha,
  });

  return { manifest, bundle: verifyReleaseBundle(input.bundle, manifest) };
}
