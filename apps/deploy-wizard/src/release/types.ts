export interface ReleaseWorkerModule {
  readonly path: string;
  readonly content_type: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ReleaseWorker {
  readonly name: string;
  readonly main_module: string;
  readonly compatibility_date: string;
  readonly compatibility_flags: readonly string[];
  readonly modules: readonly ReleaseWorkerModule[];
}

export interface ReleaseAssetFile {
  readonly path: string;
  readonly content_type: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ReleaseAssetsConfig {
  readonly not_found_handling: string;
  readonly run_worker_first: boolean | readonly string[];
  readonly html_handling?: string;
  readonly base_path?: string;
}

export interface ReleaseAssets {
  readonly config: ReleaseAssetsConfig;
  readonly files: readonly ReleaseAssetFile[];
}

export interface ReleaseMigration {
  readonly name: string;
  readonly size: number;
  readonly sha256: string;
}

export interface ReleaseRuntime {
  readonly database_binding: string;
  readonly database_name: string;
  readonly vars: Readonly<Record<string, string>>;
  readonly secret_names: readonly string[];
}

export interface ReleaseManifest {
  readonly schemaVersion: 1;
  readonly releaseTag: string;
  readonly releaseVersion: string;
  readonly commitSha: string;
  readonly builtAt: string;
  readonly worker: ReleaseWorker;
  readonly assets: ReleaseAssets;
  readonly migrations: readonly ReleaseMigration[];
  readonly runtime: ReleaseRuntime;
}

export interface VerifiedReleaseBundle {
  readonly manifest: ReleaseManifest;
  readonly workerModules: ReadonlyMap<string, Uint8Array>;
  readonly assets: ReadonlyMap<string, Uint8Array>;
  readonly migrations: ReadonlyMap<string, Uint8Array>;
}
