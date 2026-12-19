import {
  downloadReleaseArtifacts,
  downloadReleaseManifest,
  fetchLatestStableRelease,
  type DownloadedRelease,
  type LatestReleaseInfo,
} from "../release/github-release.js";
import { isReleaseError } from "../release/errors.js";
import type { ReleaseManifest } from "../release/types.js";
import type { ReleaseCatalogPort } from "../types.js";
import { createRuntimeFetch } from "./proxy-fetch.js";

export interface GitHubReleaseCatalogOptions {
  readonly fetch?: typeof fetch;
  readonly token?: string;
}

/**
 * Reads public GitHub Release metadata and verifies release artifacts using
 * the existing Release Manifest / checksums / bundle validation pipeline.
 */
export class GitHubReleaseCatalog implements ReleaseCatalogPort {
  private readonly fetchImpl: typeof fetch;
  private readonly token: string | undefined;

  constructor(options: GitHubReleaseCatalogOptions = {}) {
    this.fetchImpl = options.fetch ?? createRuntimeFetch();
    this.token = options.token;
  }

  async getLatestRelease(): Promise<LatestReleaseInfo> {
    return fetchLatestStableRelease({
      fetchImpl: this.fetchImpl,
      ...(this.token !== undefined ? { token: this.token } : {}),
    });
  }

  async getReleaseManifest(version: string): Promise<ReleaseManifest | undefined> {
    try {
      return await downloadReleaseManifest({
        tag: `v${version}`,
        version,
        fetchImpl: this.fetchImpl,
        ...(this.token !== undefined ? { token: this.token } : {}),
      });
    } catch (error) {
      // A locally built first deployment may not have a published release yet.
      // Treat an unavailable historical manifest as "unknown", never as unchanged.
      if (isReleaseError(error)) {
        return undefined;
      }
      throw error;
    }
  }

  async downloadRelease(input: {
    readonly tag: string;
    readonly version: string;
    readonly commitSha: string;
  }): Promise<DownloadedRelease> {
    return downloadReleaseArtifacts({
      tag: input.tag,
      version: input.version,
      commitSha: input.commitSha,
      fetchImpl: this.fetchImpl,
      ...(this.token !== undefined ? { token: this.token } : {}),
    });
  }
}
