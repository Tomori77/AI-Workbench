import { sha256Hex } from "../src/release/checksums.js";
import type { ReleaseManifest, ReleaseMigration } from "../src/release/types.js";
import { createValidManifest } from "./release-fixtures.js";

export const BASE_VERSION = "0.1.0";
export const TARGET_VERSION = "0.2.0";
export const BASE_COMMIT = "0123456789abcdef0123456789abcdef01234567";
export const TARGET_COMMIT = "2222222222222222222222222222222222222222";

function cloneManifest(manifest: ReleaseManifest): ReleaseManifest {
  return {
    ...manifest,
    worker: {
      ...manifest.worker,
      compatibility_flags: [...manifest.worker.compatibility_flags],
      modules: manifest.worker.modules.map((module) => ({ ...module })),
    },
    assets: {
      config: {
        ...manifest.assets.config,
        ...(Array.isArray(manifest.assets.config.run_worker_first)
          ? { run_worker_first: [...manifest.assets.config.run_worker_first] }
          : {}),
      },
      files: manifest.assets.files.map((file) => ({ ...file })),
    },
    migrations: manifest.migrations.map((migration) => ({ ...migration })),
    runtime: {
      ...manifest.runtime,
      vars: { ...manifest.runtime.vars },
      secret_names: [...manifest.runtime.secret_names],
    },
  };
}

export function createVersionedManifest(
  version: string = BASE_VERSION,
  commitSha: string = version === BASE_VERSION ? BASE_COMMIT : TARGET_COMMIT,
): ReleaseManifest {
  const manifest = cloneManifest(createValidManifest());
  return {
    ...manifest,
    releaseTag: `v${version}`,
    releaseVersion: version,
    commitSha,
    runtime: {
      ...manifest.runtime,
      vars: {
        ...manifest.runtime.vars,
        APP_VERSION: version,
      },
    },
  };
}

export function withWorkerChange(manifest: ReleaseManifest): ReleaseManifest {
  const next = cloneManifest(manifest);
  const [first, ...rest] = next.worker.modules;
  if (first === undefined) {
    throw new Error("Manifest has no worker modules");
  }
  return {
    ...next,
    worker: {
      ...next.worker,
      modules: [
        {
          ...first,
          sha256: "b".repeat(64),
          size: first.size + 1,
        },
        ...rest,
      ],
    },
  };
}

export function withAssetChange(manifest: ReleaseManifest): ReleaseManifest {
  const next = cloneManifest(manifest);
  const [first, ...rest] = next.assets.files;
  if (first === undefined) {
    throw new Error("Manifest has no asset files");
  }
  return {
    ...next,
    assets: {
      ...next.assets,
      files: [
        {
          ...first,
          sha256: "c".repeat(64),
          size: first.size + 1,
        },
        ...rest,
      ],
    },
  };
}

export function addMigration(
  manifest: ReleaseManifest,
  name: string,
  sql: string,
): { readonly manifest: ReleaseManifest; readonly bytes: Uint8Array } {
  const next = cloneManifest(manifest);
  const bytes = new TextEncoder().encode(sql);
  const migration: ReleaseMigration = {
    name,
    size: bytes.length,
    sha256: sha256Hex(bytes),
  };
  return {
    manifest: {
      ...next,
      migrations: [...next.migrations, migration],
    },
    bytes,
  };
}
