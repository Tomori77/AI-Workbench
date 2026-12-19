import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  bundleFileName,
  RELEASE_CHECKSUMS_FILE,
  RELEASE_MANIFEST_FILE,
  RELEASE_WIZARD_FILE,
} from "../src/release/artifact.js";
import { formatChecksums, sha256Hex } from "../src/release/checksums.js";
import { ReleaseError } from "../src/release/errors.js";
import {
  downloadReleaseArtifacts,
  downloadReleaseManifest,
  fetchLatestStableRelease,
  parseGitHubRelease,
} from "../src/release/github-release.js";
import {
  createReleaseFixture,
  FIXTURE_COMMIT,
  FIXTURE_TAG,
  FIXTURE_VERSION,
  type ReleaseFixture,
} from "./release-fixtures.js";

const API_RELEASE_URL = `https://api.github.com/repos/Tomori77/AI-Workbench/releases/tags/${FIXTURE_TAG}`;
const API_LATEST_URL = "https://api.github.com/repos/Tomori77/AI-Workbench/releases/latest";
const API_COMMIT_URL = `https://api.github.com/repos/Tomori77/AI-Workbench/commits/${FIXTURE_TAG}`;
const ASSET_BASE_URL = `https://github.com/Tomori77/AI-Workbench/releases/download/${FIXTURE_TAG}`;
const REDIRECT_BASE_URL = "https://release-assets.githubusercontent.com/release";

interface MockOptions {
  readonly release?: unknown;
  readonly latest?: unknown;
  readonly commit?: unknown;
  readonly assetData?: Readonly<Record<string, Uint8Array>>;
  readonly assetResponse?: (name: string, data: Uint8Array) => Response;
  readonly extraResponses?: Readonly<Record<string, () => Response>>;
  readonly releaseStatus?: number;
  readonly latestStatus?: number;
  readonly commitStatus?: number;
  readonly releaseBody?: string;
  readonly latestBody?: string;
}

function defaultAssetData(fixture: ReleaseFixture): Record<string, Uint8Array> {
  return {
    [RELEASE_CHECKSUMS_FILE]: fixture.checksumsBytes,
    [RELEASE_MANIFEST_FILE]: fixture.manifestBytes,
    [bundleFileName(FIXTURE_VERSION)]: fixture.bundleBytes,
    [RELEASE_WIZARD_FILE]: fixture.wizardBytes,
  };
}

function releaseMetadata(assetData: Readonly<Record<string, Uint8Array>>): Record<string, unknown> {
  return {
    tag_name: FIXTURE_TAG,
    draft: false,
    prerelease: false,
    assets: Object.entries(assetData).map(([name, data]) => ({
      name,
      size: data.length,
      browser_download_url: `${ASSET_BASE_URL}/${name}`,
    })),
  };
}

function createMock(
  fixture: ReleaseFixture,
  options: MockOptions = {},
): { readonly fetchImpl: typeof fetch; readonly calls: string[] } {
  const assetData = options.assetData ?? defaultAssetData(fixture);
  const release = options.release ?? releaseMetadata(assetData);
  const commit = options.commit ?? { sha: FIXTURE_COMMIT };
  const calls: string[] = [];
  const fetchImpl = (async (input: RequestInfo | URL) => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    calls.push(url);
    const extra = options.extraResponses?.[url];
    if (extra !== undefined) {
      return extra();
    }
    if (url === API_LATEST_URL) {
      const status = options.latestStatus ?? 200;
      if (status !== 200) {
        return new Response(null, { status });
      }
      return new Response(options.latestBody ?? JSON.stringify(options.latest ?? release), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === API_RELEASE_URL) {
      const status = options.releaseStatus ?? 200;
      if (status !== 200) {
        return new Response(null, { status });
      }
      return new Response(options.releaseBody ?? JSON.stringify(release), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url === API_COMMIT_URL) {
      const status = options.commitStatus ?? 200;
      if (status !== 200) {
        return new Response(null, { status });
      }
      return new Response(JSON.stringify(commit), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.startsWith(`${ASSET_BASE_URL}/`)) {
      const name = decodeURIComponent(url.slice(ASSET_BASE_URL.length + 1));
      const data = assetData[name];
      if (data === undefined) {
        return new Response(null, { status: 404 });
      }
      if (options.assetResponse !== undefined) {
        return options.assetResponse(name, data);
      }
      return new Response(null, {
        status: 302,
        headers: { location: `${REDIRECT_BASE_URL}/${encodeURIComponent(name)}` },
      });
    }
    if (url.startsWith(`${REDIRECT_BASE_URL}/`)) {
      const name = decodeURIComponent(url.slice(REDIRECT_BASE_URL.length + 1));
      const data = assetData[name];
      if (data === undefined) {
        return new Response(null, { status: 404 });
      }
      return new Response(Buffer.from(data), { status: 200 });
    }
    return new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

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

async function expectDownloadError(fn: () => Promise<unknown>, code: string): Promise<void> {
  try {
    await fn();
  } catch (error) {
    expect(error).toBeInstanceOf(ReleaseError);
    expect((error as ReleaseError).code).toBe(code);
    return;
  }
  throw new Error(`Expected ReleaseError ${code}`);
}

let fixture: ReleaseFixture;

beforeAll(async () => {
  fixture = await createReleaseFixture();
});

afterAll(async () => {
  await fixture.cleanup();
});

describe("GitHub release download validation", () => {
  it("downloads and verifies the manifest, bundle, and optional wizard through validated redirects", async () => {
    const { fetchImpl, calls } = createMock(fixture);
    const result = await downloadReleaseArtifacts({
      tag: FIXTURE_TAG,
      version: FIXTURE_VERSION,
      commitSha: FIXTURE_COMMIT,
      fetchImpl,
      includeWizard: true,
    });
    expect(result.manifest.releaseTag).toBe(FIXTURE_TAG);
    expect(result.bundle.workerModules.has("worker.js")).toBe(true);
    expect(result.wizard).toEqual(fixture.wizardBytes);
    expect(result.checksums.get(RELEASE_MANIFEST_FILE)).toBe(sha256Hex(fixture.manifestBytes));
    expect(calls[0]).toBe(API_RELEASE_URL);
    expect(calls[1]).toBe(API_COMMIT_URL);
    expect(calls.some((url) => url.startsWith(ASSET_BASE_URL))).toBe(true);
    expect(calls.some((url) => url.startsWith(REDIRECT_BASE_URL))).toBe(true);
  });

  it("rejects non-stable release metadata, drafts, prereleases, and mismatched metadata", async () => {
    const assetData = defaultAssetData(fixture);
    const draft = createMock(fixture, { release: { ...releaseMetadata(assetData), draft: true } });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: draft.fetchImpl,
        }),
      "RELEASE_INVALID",
    );
    const prerelease = createMock(fixture, {
      release: { ...releaseMetadata(assetData), prerelease: true },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: prerelease.fetchImpl,
        }),
      "RELEASE_INVALID",
    );
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: "v0.1.0-beta.1",
          version: "0.1.0-beta.1",
          commitSha: FIXTURE_COMMIT,
          fetchImpl: createMock(fixture).fetchImpl,
        }),
      "RELEASE_INVALID",
    );
    const wrongTag = createMock(fixture, {
      release: { ...releaseMetadata(assetData), tag_name: "v0.2.0" },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: wrongTag.fetchImpl,
        }),
      "RELEASE_INVALID",
    );
    const wrongTarget = createMock(fixture, {
      release: { ...releaseMetadata(assetData), target_commitish: "f".repeat(40) },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: wrongTarget.fetchImpl,
        }),
      "RELEASE_INVALID",
    );
    const wrongCommit = createMock(fixture, { commit: { sha: "f".repeat(40) } });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: wrongCommit.fetchImpl,
        }),
      "RELEASE_INVALID",
    );
  });

  it("rejects missing, duplicate, and unexpected release assets", () => {
    const assetData = defaultAssetData(fixture);
    const metadata = releaseMetadata(assetData);
    const assets = metadata.assets as Record<string, unknown>[];
    expectReleaseError(
      () =>
        parseGitHubRelease(
          { ...metadata, assets: assets.filter((asset) => asset.name !== RELEASE_MANIFEST_FILE) },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_INVALID",
    );
    expectReleaseError(
      () =>
        parseGitHubRelease(
          {
            ...metadata,
            assets: [
              ...assets,
              {
                name: "extra.txt",
                size: 1,
                browser_download_url: `${ASSET_BASE_URL}/extra.txt`,
              },
            ],
          },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_INVALID",
    );
    expectReleaseError(
      () =>
        parseGitHubRelease(
          { ...metadata, assets: [...assets, assets[0]] },
          { tag: FIXTURE_TAG, version: FIXTURE_VERSION, commitSha: FIXTURE_COMMIT },
        ),
      "RELEASE_INVALID",
    );
  });

  it("rejects non-HTTPS, non-GitHub, wrong-repository, and unsafe redirect URLs", async () => {
    const assetData = defaultAssetData(fixture);
    const baseMetadata = releaseMetadata(assetData);
    const mutateManifestUrl = (url: string): unknown => ({
      ...baseMetadata,
      assets: (baseMetadata.assets as Record<string, unknown>[]).map((asset) =>
        asset.name === RELEASE_MANIFEST_FILE ? { ...asset, browser_download_url: url } : asset,
      ),
    });

    for (const badUrl of [
      `http://github.com/Tomori77/AI-Workbench/releases/download/${FIXTURE_TAG}/${RELEASE_MANIFEST_FILE}`,
      `https://github.com/Other/Repo/releases/download/${FIXTURE_TAG}/${RELEASE_MANIFEST_FILE}`,
      `https://objects.githubusercontent.com/Tomori77/AI-Workbench/releases/download/${FIXTURE_TAG}/${RELEASE_MANIFEST_FILE}`,
      `https://github.com/Tomori77/AI-Workbench/releases/download/${FIXTURE_TAG}/${RELEASE_MANIFEST_FILE}?token=bad`,
    ]) {
      const { fetchImpl } = createMock(fixture, { release: mutateManifestUrl(badUrl) });
      await expectDownloadError(
        () =>
          downloadReleaseArtifacts({
            tag: FIXTURE_TAG,
            version: FIXTURE_VERSION,
            commitSha: FIXTURE_COMMIT,
            fetchImpl,
          }),
        "RELEASE_DOWNLOAD_FAILED",
      );
    }

    for (const location of [
      `http://release-assets.githubusercontent.com/release/${RELEASE_CHECKSUMS_FILE}`,
      `https://evil.example/release/${RELEASE_CHECKSUMS_FILE}`,
      `https://user:pass@release-assets.githubusercontent.com/release/${RELEASE_CHECKSUMS_FILE}`,
      `https://release-assets.githubusercontent.com:8443/release/${RELEASE_CHECKSUMS_FILE}`,
    ]) {
      const mock = createMock(fixture, {
        assetResponse: () => new Response(null, { status: 302, headers: { location } }),
      });
      await expectDownloadError(
        () =>
          downloadReleaseArtifacts({
            tag: FIXTURE_TAG,
            version: FIXTURE_VERSION,
            commitSha: FIXTURE_COMMIT,
            fetchImpl: mock.fetchImpl,
          }),
        "RELEASE_DOWNLOAD_FAILED",
      );
      expect(mock.calls.some((url) => url.startsWith("https://evil.example"))).toBe(false);
    }

    const chained = createMock(fixture, {
      assetResponse: () =>
        new Response(null, {
          status: 302,
          headers: { location: "https://objects.githubusercontent.com/hop1" },
        }),
      extraResponses: {
        "https://objects.githubusercontent.com/hop1": () =>
          new Response(null, {
            status: 302,
            headers: {
              location: `https://release-assets.githubusercontent.com/release/${RELEASE_CHECKSUMS_FILE}`,
            },
          }),
      },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: chained.fetchImpl,
          maxRedirects: 1,
        }),
      "RELEASE_DOWNLOAD_FAILED",
    );
  });

  it("rejects tampered artifacts, bad checksums, and size-limit violations", async () => {
    const assetData = defaultAssetData(fixture);
    const bundleName = bundleFileName(FIXTURE_VERSION);

    const tamperedManifest = Uint8Array.from(fixture.manifestBytes);
    tamperedManifest[0] = (tamperedManifest[0] ?? 0) ^ 0xff;
    const manifestMock = createMock(fixture, {
      assetData: { ...assetData, [RELEASE_MANIFEST_FILE]: tamperedManifest },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: manifestMock.fetchImpl,
        }),
      "RELEASE_CHECKSUM_MISMATCH",
    );

    const tamperedBundle = Uint8Array.from(fixture.bundleBytes);
    tamperedBundle[0] = (tamperedBundle[0] ?? 0) ^ 0xff;
    const bundleMock = createMock(fixture, {
      assetData: { ...assetData, [bundleName]: tamperedBundle },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: bundleMock.fetchImpl,
        }),
      "RELEASE_CHECKSUM_MISMATCH",
    );

    const tamperedWizard = Uint8Array.from(fixture.wizardBytes);
    tamperedWizard[0] = (tamperedWizard[0] ?? 0) ^ 0xff;
    const wizardMock = createMock(fixture, {
      assetData: { ...assetData, [RELEASE_WIZARD_FILE]: tamperedWizard },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: wizardMock.fetchImpl,
          includeWizard: true,
        }),
      "RELEASE_CHECKSUM_MISMATCH",
    );

    const badChecksums = new TextEncoder().encode("not a checksums file");
    const checksumsMock = createMock(fixture, {
      assetData: { ...assetData, [RELEASE_CHECKSUMS_FILE]: badChecksums },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: checksumsMock.fetchImpl,
        }),
      "RELEASE_INVALID",
    );

    const wrongVersionManifest = new TextEncoder().encode(
      JSON.stringify({
        ...JSON.parse(new TextDecoder().decode(fixture.manifestBytes)),
        releaseVersion: "0.2.0",
        releaseTag: "v0.2.0",
      }),
    );
    const wrongVersionChecksums = new TextEncoder().encode(
      formatChecksums([
        { name: RELEASE_MANIFEST_FILE, sha256: sha256Hex(wrongVersionManifest) },
        { name: bundleName, sha256: sha256Hex(fixture.bundleBytes) },
        { name: RELEASE_WIZARD_FILE, sha256: sha256Hex(fixture.wizardBytes) },
      ]),
    );
    const wrongVersionMock = createMock(fixture, {
      assetData: {
        ...assetData,
        [RELEASE_MANIFEST_FILE]: wrongVersionManifest,
        [RELEASE_CHECKSUMS_FILE]: wrongVersionChecksums,
      },
    });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: wrongVersionMock.fetchImpl,
        }),
      "RELEASE_INVALID",
    );

    const metadata = releaseMetadata(assetData);
    const oversizedAsset = {
      ...metadata,
      assets: (metadata.assets as Record<string, unknown>[]).map((asset) =>
        asset.name === RELEASE_MANIFEST_FILE
          ? { ...asset, size: fixture.manifestBytes.length + 1 }
          : asset,
      ),
    };
    const sizeMismatchMock = createMock(fixture, { release: oversizedAsset });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: sizeMismatchMock.fetchImpl,
        }),
      "RELEASE_DOWNLOAD_FAILED",
    );

    const streamLimitMetadata = {
      ...metadata,
      assets: (metadata.assets as Record<string, unknown>[]).map((asset) =>
        asset.name === RELEASE_MANIFEST_FILE ? { ...asset, size: 5 } : asset,
      ),
    };
    const streamLimitMock = createMock(fixture, { release: streamLimitMetadata });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: streamLimitMock.fetchImpl,
          maxManifestBytes: 10,
        }),
      "RELEASE_DOWNLOAD_FAILED",
    );

    const { fetchImpl: apiErrorFetch } = createMock(fixture, { releaseStatus: 404 });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: apiErrorFetch,
        }),
      "RELEASE_DOWNLOAD_FAILED",
    );

    const { fetchImpl: invalidJsonFetch } = createMock(fixture, { releaseBody: "{invalid" });
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: invalidJsonFetch,
        }),
      "RELEASE_INVALID",
    );

    const { fetchImpl: metadataLimitFetch } = createMock(fixture);
    await expectDownloadError(
      () =>
        downloadReleaseArtifacts({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          commitSha: FIXTURE_COMMIT,
          fetchImpl: metadataLimitFetch,
          maxMetadataBytes: 5,
        }),
      "RELEASE_DOWNLOAD_FAILED",
    );
  });
});

describe("Latest stable release and manifest lookup", () => {
  it("reads the latest stable release version, commit, and bounded release notes", async () => {
    const assetData = defaultAssetData(fixture);
    const notes = "## 更新内容\n\n- 修复线上验证\n- 新增版本更新入口\n";
    const { fetchImpl, calls } = createMock(fixture, {
      latest: { ...releaseMetadata(assetData), body: notes },
    });

    const latest = await fetchLatestStableRelease({ fetchImpl });

    expect(latest).toEqual({
      tag: FIXTURE_TAG,
      version: FIXTURE_VERSION,
      commitSha: FIXTURE_COMMIT,
      notes,
    });
    expect(calls).toEqual([API_LATEST_URL, API_COMMIT_URL]);
  });

  it("truncates oversized release notes instead of rejecting the release", async () => {
    const assetData = defaultAssetData(fixture);
    const { fetchImpl } = createMock(fixture, {
      latest: { ...releaseMetadata(assetData), body: "x".repeat(25_000) },
    });

    const latest = await fetchLatestStableRelease({ fetchImpl });
    expect(latest.notes).toHaveLength(20_000);
  });

  it("rejects draft, prerelease, malformed, incomplete, and mismatched latest releases", async () => {
    const assetData = defaultAssetData(fixture);
    const base = releaseMetadata(assetData);
    const assets = base.assets as Record<string, unknown>[];

    for (const latest of [
      { ...base, draft: true },
      { ...base, prerelease: true },
      { ...base, tag_name: "v0.1.0-beta.1" },
      { ...base, tag_name: "latest" },
      { ...base, assets: assets.filter((asset) => asset.name !== RELEASE_MANIFEST_FILE) },
      { ...base, target_commitish: "f".repeat(40) },
    ]) {
      const { fetchImpl } = createMock(fixture, { latest });
      await expectDownloadError(() => fetchLatestStableRelease({ fetchImpl }), "RELEASE_INVALID");
    }

    const wrongCommit = createMock(fixture, {
      commit: { sha: "not-a-commit-sha" },
    });
    await expectDownloadError(
      () => fetchLatestStableRelease({ fetchImpl: wrongCommit.fetchImpl }),
      "RELEASE_INVALID",
    );

    const { fetchImpl: notFoundFetch } = createMock(fixture, { latestStatus: 404 });
    await expectDownloadError(
      () => fetchLatestStableRelease({ fetchImpl: notFoundFetch }),
      "RELEASE_DOWNLOAD_FAILED",
    );
  });

  it("downloads and verifies a historical release manifest without downloading the bundle", async () => {
    const { fetchImpl, calls } = createMock(fixture);

    const manifest = await downloadReleaseManifest({
      tag: FIXTURE_TAG,
      version: FIXTURE_VERSION,
      fetchImpl,
    });

    expect(manifest.releaseTag).toBe(FIXTURE_TAG);
    expect(manifest.releaseVersion).toBe(FIXTURE_VERSION);
    expect(manifest.commitSha).toBe(FIXTURE_COMMIT);
    expect(calls[0]).toBe(API_RELEASE_URL);
    expect(calls[calls.length - 1]).toBe(API_COMMIT_URL);
    expect(calls.some((url) => url.includes(RELEASE_MANIFEST_FILE))).toBe(true);
    expect(calls.some((url) => url.includes(RELEASE_CHECKSUMS_FILE))).toBe(true);
    expect(calls.some((url) => url.includes(bundleFileName(FIXTURE_VERSION)))).toBe(false);
    expect(calls.some((url) => url.includes(RELEASE_WIZARD_FILE))).toBe(false);
  });

  it("rejects inconsistent release expectations and tampered historical manifests", async () => {
    const { fetchImpl } = createMock(fixture);
    await expectDownloadError(
      () =>
        downloadReleaseManifest({
          tag: "v0.2.0",
          version: FIXTURE_VERSION,
          fetchImpl,
        }),
      "RELEASE_INVALID",
    );

    const assetData = defaultAssetData(fixture);
    const tamperedManifest = Uint8Array.from(fixture.manifestBytes);
    tamperedManifest[0] = (tamperedManifest[0] ?? 0) ^ 0xff;
    const { fetchImpl: tamperedFetch } = createMock(fixture, {
      assetData: { ...assetData, [RELEASE_MANIFEST_FILE]: tamperedManifest },
    });
    await expectDownloadError(
      () =>
        downloadReleaseManifest({
          tag: FIXTURE_TAG,
          version: FIXTURE_VERSION,
          fetchImpl: tamperedFetch,
        }),
      "RELEASE_CHECKSUM_MISMATCH",
    );
  });
});
