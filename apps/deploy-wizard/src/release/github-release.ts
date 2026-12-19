import {
  bundleFileName,
  RELEASE_CHECKSUMS_FILE,
  RELEASE_MANIFEST_FILE,
  RELEASE_WIZARD_FILE,
  verifyReleaseArtifacts,
} from "./artifact.js";
import { parseChecksums, verifyChecksum } from "./checksums.js";
import { ReleaseError } from "./errors.js";
import { assertManifestMatchesRelease, parseReleaseManifest } from "./manifest.js";
import type { ReleaseManifest, VerifiedReleaseBundle } from "./types.js";

export const RELEASE_REPOSITORY = {
  owner: "Tomori77",
  name: "AI-Workbench",
} as const;

export const RELEASE_REPOSITORY_SLUG = `${RELEASE_REPOSITORY.owner}/${RELEASE_REPOSITORY.name}`;

const API_HOSTS: readonly string[] = ["api.github.com"];
const ASSET_HOSTS: readonly string[] = [
  "github.com",
  "objects.githubusercontent.com",
  "release-assets.githubusercontent.com",
  "github-releases.githubusercontent.com",
];
const VERSION_PATTERN = /^\d+\.\d+\.\d+$/;
const COMMIT_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_REDIRECTS = 5;
const DEFAULT_MAX_METADATA_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHECKSUMS_BYTES = 64 * 1024;
const DEFAULT_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_BUNDLE_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_WIZARD_BYTES = 256 * 1024 * 1024;
const MAX_RELEASE_NOTES_LENGTH = 20_000;

export interface GitHubReleaseAsset {
  readonly name: string;
  readonly size: number;
  readonly browser_download_url: string;
}

export interface GitHubRelease {
  readonly tag_name: string;
  readonly draft: false;
  readonly prerelease: false;
  readonly target_commitish?: string;
  readonly assets: readonly GitHubReleaseAsset[];
}

export interface ReleaseExpectation {
  readonly tag: string;
  readonly version: string;
  readonly commitSha: string;
}

export interface ReleaseDownloadOptions extends ReleaseExpectation {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxMetadataBytes?: number;
  readonly maxChecksumsBytes?: number;
  readonly maxManifestBytes?: number;
  readonly maxBundleBytes?: number;
  readonly maxWizardBytes?: number;
  readonly includeWizard?: boolean;
}

export interface DownloadedRelease {
  readonly manifest: ReleaseManifest;
  readonly bundle: VerifiedReleaseBundle;
  readonly checksums: ReadonlyMap<string, string>;
  readonly wizard?: Uint8Array;
}

export interface LatestReleaseInfo {
  readonly tag: string;
  readonly version: string;
  readonly commitSha: string;
  /** Release notes from the GitHub Release body, bounded and never rendered as HTML. */
  readonly notes: string;
}

export interface LatestReleaseOptions {
  readonly fetchImpl?: typeof fetch;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxMetadataBytes?: number;
}

export interface ReleaseManifestDownloadOptions {
  readonly tag: string;
  readonly version: string;
  readonly fetchImpl?: typeof fetch;
  readonly token?: string;
  readonly timeoutMs?: number;
  readonly maxRedirects?: number;
  readonly maxChecksumsBytes?: number;
  readonly maxManifestBytes?: number;
}

interface StableReleaseMetadata {
  readonly tag: string;
  readonly version: string;
  readonly notes: string;
  readonly targetCommitish?: string;
  readonly assets: readonly GitHubReleaseAsset[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateReleaseExpectation(expected: ReleaseExpectation): void {
  if (
    typeof expected.version !== "string" ||
    !VERSION_PATTERN.test(expected.version) ||
    expected.tag !== `v${expected.version}`
  ) {
    throw new ReleaseError("RELEASE_INVALID", "Release tag and version are inconsistent");
  }
  if (typeof expected.commitSha !== "string" || !COMMIT_PATTERN.test(expected.commitSha)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid release commit SHA");
  }
}

function validateAllowedUrl(rawUrl: string, allowedHosts: readonly string[], label: string): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `Invalid ${label} URL`);
  }
  if (url.protocol !== "https:") {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} must use HTTPS`);
  }
  if (url.username !== "" || url.password !== "") {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} must not contain credentials`);
  }
  if (url.port !== "") {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} must use the default HTTPS port`);
  }
  if (!allowedHosts.includes(url.hostname.toLowerCase())) {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} host is not allowed`);
  }
  return url;
}

function apiUrl(path: string): string {
  return `https://api.github.com/repos/${RELEASE_REPOSITORY.owner}/${RELEASE_REPOSITORY.name}/${path}`;
}

function assertAssetDownloadUrl(asset: GitHubReleaseAsset, tag: string): URL {
  const url = validateAllowedUrl(asset.browser_download_url, ASSET_HOSTS, "Release asset");
  if (url.hostname.toLowerCase() !== "github.com") {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", "Release asset must be hosted on github.com");
  }
  const expectedPath = `/${RELEASE_REPOSITORY.owner}/${RELEASE_REPOSITORY.name}/releases/download/${tag}/${asset.name}`;
  if (url.pathname !== expectedPath || url.search !== "" || url.hash !== "") {
    throw new ReleaseError(
      "RELEASE_DOWNLOAD_FAILED",
      "Release asset URL does not match repository",
    );
  }
  return url;
}

function requestHeaders(token: string | undefined, accept: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: accept,
    "User-Agent": "ai-os-deploy-wizard",
  };
  if (token !== undefined && token.length > 0) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

async function fetchWithValidatedRedirects(
  fetchImpl: typeof fetch,
  initialUrl: URL,
  allowedHosts: readonly string[],
  headers: Record<string, string>,
  timeoutMs: number,
  maxRedirects: number,
  label: string,
): Promise<Response> {
  let currentUrl = initialUrl;
  for (let redirect = 0; redirect <= maxRedirects; redirect += 1) {
    let response: Response;
    try {
      response = await fetchImpl(currentUrl.toString(), {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} request failed`);
    }
    if (REDIRECT_STATUSES.has(response.status)) {
      const location = response.headers.get("location");
      if (location === null || location.length === 0) {
        throw new ReleaseError(
          "RELEASE_DOWNLOAD_FAILED",
          `${label} redirect is missing a location`,
        );
      }
      if (redirect === maxRedirects) {
        throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} has too many redirects`);
      }
      let next: URL;
      try {
        next = new URL(location, currentUrl);
      } catch {
        throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} redirect URL is invalid`);
      }
      currentUrl = validateAllowedUrl(next.toString(), allowedHosts, `${label} redirect`);
      continue;
    }
    if (response.status < 200 || response.status >= 300) {
      throw new ReleaseError(
        "RELEASE_DOWNLOAD_FAILED",
        `${label} request returned HTTP ${response.status}`,
      );
    }
    return response;
  }
  throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} has too many redirects`);
}

async function readBoundedBody(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Uint8Array> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (!Number.isFinite(declared) || declared < 0) {
      throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} has an invalid size`);
    }
    if (declared > maxBytes) {
      throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} exceeds the size limit`);
    }
  }
  if (response.body === null) {
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(await response.arrayBuffer());
    } catch {
      throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} download failed`);
    }
    if (bytes.length > maxBytes) {
      throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} exceeds the size limit`);
    }
    return bytes;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value !== undefined) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} exceeds the size limit`);
        }
        chunks.push(value);
      }
    }
  } catch (error) {
    if (error instanceof ReleaseError) {
      throw error;
    }
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${label} download failed`);
  } finally {
    reader.releaseLock();
  }
  const output = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    output.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return output;
}

async function fetchJson(
  fetchImpl: typeof fetch,
  url: URL,
  options: {
    readonly token?: string;
    readonly timeoutMs: number;
    readonly maxRedirects: number;
    readonly maxBytes: number;
    readonly label: string;
  },
): Promise<unknown> {
  const response = await fetchWithValidatedRedirects(
    fetchImpl,
    url,
    API_HOSTS,
    requestHeaders(options.token, "application/vnd.github+json"),
    options.timeoutMs,
    options.maxRedirects,
    options.label,
  );
  const bytes = await readBoundedBody(response, options.maxBytes, options.label);
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new ReleaseError("RELEASE_INVALID", `${options.label} is not valid JSON`);
  }
}

export function parseGitHubRelease(input: unknown, expected: ReleaseExpectation): GitHubRelease {
  validateReleaseExpectation(expected);
  if (!isRecord(input)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid GitHub release metadata");
  }
  const { tag_name: tagName, draft, prerelease, target_commitish: targetCommitish, assets } = input;
  if (draft !== false || prerelease !== false) {
    throw new ReleaseError("RELEASE_INVALID", "Only formal stable releases are supported");
  }
  if (typeof tagName !== "string" || tagName !== expected.tag) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release tag does not match");
  }
  if (
    typeof targetCommitish === "string" &&
    COMMIT_PATTERN.test(targetCommitish) &&
    targetCommitish.toLowerCase() !== expected.commitSha.toLowerCase()
  ) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release commit does not match");
  }
  if (!Array.isArray(assets)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid GitHub release assets");
  }
  const requiredNames = new Set([
    RELEASE_CHECKSUMS_FILE,
    RELEASE_MANIFEST_FILE,
    bundleFileName(expected.version),
    RELEASE_WIZARD_FILE,
  ]);
  const parsedAssets: GitHubReleaseAsset[] = [];
  const seen = new Set<string>();
  for (const item of assets) {
    if (!isRecord(item)) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid GitHub release asset");
    }
    const { name, size, browser_download_url: downloadUrl } = item;
    if (
      typeof name !== "string" ||
      !requiredNames.has(name) ||
      seen.has(name) ||
      typeof size !== "number" ||
      !Number.isInteger(size) ||
      size < 0 ||
      typeof downloadUrl !== "string"
    ) {
      throw new ReleaseError("RELEASE_INVALID", "Unexpected GitHub release asset");
    }
    seen.add(name);
    parsedAssets.push({ name, size, browser_download_url: downloadUrl });
  }
  if (seen.size !== requiredNames.size) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release is missing required assets");
  }
  return {
    tag_name: expected.tag,
    draft: false,
    prerelease: false,
    ...(typeof targetCommitish === "string" ? { target_commitish: targetCommitish } : {}),
    assets: parsedAssets,
  };
}

function parseStableReleaseMetadata(input: unknown): StableReleaseMetadata {
  if (!isRecord(input)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid GitHub release metadata");
  }
  const {
    tag_name: tagName,
    draft,
    prerelease,
    target_commitish: targetCommitish,
    assets,
    body,
  } = input;
  if (draft !== false || prerelease !== false) {
    throw new ReleaseError("RELEASE_INVALID", "Only formal stable releases are supported");
  }
  if (typeof tagName !== "string" || !tagName.startsWith("v")) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release tag is invalid");
  }
  const version = tagName.slice(1);
  if (!VERSION_PATTERN.test(version)) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release tag is invalid");
  }
  if (!Array.isArray(assets)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid GitHub release assets");
  }
  const requiredNames = new Set([
    RELEASE_CHECKSUMS_FILE,
    RELEASE_MANIFEST_FILE,
    bundleFileName(version),
    RELEASE_WIZARD_FILE,
  ]);
  const parsedAssets: GitHubReleaseAsset[] = [];
  const seen = new Set<string>();
  for (const item of assets) {
    if (!isRecord(item)) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid GitHub release asset");
    }
    const { name, size, browser_download_url: downloadUrl } = item;
    if (
      typeof name !== "string" ||
      !requiredNames.has(name) ||
      seen.has(name) ||
      typeof size !== "number" ||
      !Number.isInteger(size) ||
      size < 0 ||
      typeof downloadUrl !== "string"
    ) {
      throw new ReleaseError("RELEASE_INVALID", "Unexpected GitHub release asset");
    }
    const asset: GitHubReleaseAsset = { name, size, browser_download_url: downloadUrl };
    assertAssetDownloadUrl(asset, tagName);
    seen.add(name);
    parsedAssets.push(asset);
  }
  if (seen.size !== requiredNames.size) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release is missing required assets");
  }
  const notes = typeof body === "string" ? body.slice(0, MAX_RELEASE_NOTES_LENGTH) : "";
  return {
    tag: tagName,
    version,
    notes,
    ...(typeof targetCommitish === "string" ? { targetCommitish } : {}),
    assets: parsedAssets,
  };
}

async function resolveReleaseCommitSha(
  fetchImpl: typeof fetch,
  tag: string,
  options: {
    readonly token?: string;
    readonly timeoutMs: number;
    readonly maxRedirects: number;
  },
): Promise<string> {
  const data = await fetchJson(fetchImpl, new URL(apiUrl(`commits/${encodeURIComponent(tag)}`)), {
    ...(options.token !== undefined ? { token: options.token } : {}),
    timeoutMs: options.timeoutMs,
    maxRedirects: options.maxRedirects,
    maxBytes: DEFAULT_MAX_METADATA_BYTES,
    label: "Release commit",
  });
  if (!isRecord(data) || typeof data.sha !== "string" || !COMMIT_PATTERN.test(data.sha)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid release commit metadata");
  }
  return data.sha;
}

export async function fetchLatestStableRelease(
  options: LatestReleaseOptions = {},
): Promise<LatestReleaseInfo> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const shared = {
    ...(options.token !== undefined ? { token: options.token } : {}),
    timeoutMs,
    maxRedirects,
  };
  const data = await fetchJson(fetchImpl, new URL(apiUrl("releases/latest")), {
    ...shared,
    maxBytes: options.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
    label: "Latest GitHub release",
  });
  const metadata = parseStableReleaseMetadata(data);
  const commitSha = await resolveReleaseCommitSha(fetchImpl, metadata.tag, shared);
  if (
    metadata.targetCommitish !== undefined &&
    COMMIT_PATTERN.test(metadata.targetCommitish) &&
    metadata.targetCommitish.toLowerCase() !== commitSha.toLowerCase()
  ) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release commit does not match");
  }
  return {
    tag: metadata.tag,
    version: metadata.version,
    commitSha,
    notes: metadata.notes,
  };
}

export async function downloadReleaseManifest(
  options: ReleaseManifestDownloadOptions,
): Promise<ReleaseManifest> {
  if (
    typeof options.version !== "string" ||
    !VERSION_PATTERN.test(options.version) ||
    options.tag !== `v${options.version}`
  ) {
    throw new ReleaseError("RELEASE_INVALID", "Release tag and version are inconsistent");
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const shared = {
    ...(options.token !== undefined ? { token: options.token } : {}),
    timeoutMs,
    maxRedirects,
  };
  const data = await fetchJson(
    fetchImpl,
    new URL(apiUrl(`releases/tags/${encodeURIComponent(options.tag)}`)),
    {
      ...shared,
      maxBytes: DEFAULT_MAX_METADATA_BYTES,
      label: "GitHub release",
    },
  );
  const metadata = parseStableReleaseMetadata(data);
  if (metadata.tag !== options.tag || metadata.version !== options.version) {
    throw new ReleaseError("RELEASE_INVALID", "GitHub release tag does not match");
  }
  const assets = new Map(metadata.assets.map((asset) => [asset.name, asset]));
  const getAsset = (name: string): GitHubReleaseAsset => {
    const asset = assets.get(name);
    if (asset === undefined) {
      throw new ReleaseError("RELEASE_INVALID", "GitHub release is missing required assets");
    }
    return asset;
  };
  const checksumsBytes = await downloadAsset(
    fetchImpl,
    getAsset(RELEASE_CHECKSUMS_FILE),
    options.tag,
    options.maxChecksumsBytes ?? DEFAULT_MAX_CHECKSUMS_BYTES,
    { ...shared, label: "Release checksums" },
  );
  let checksums: ReadonlyMap<string, string>;
  try {
    checksums = parseChecksums(new TextDecoder("utf-8", { fatal: true }).decode(checksumsBytes));
  } catch (error) {
    if (error instanceof ReleaseError) {
      throw error;
    }
    throw new ReleaseError("RELEASE_INVALID", "Invalid checksums file");
  }
  const manifestBytes = await downloadAsset(
    fetchImpl,
    getAsset(RELEASE_MANIFEST_FILE),
    options.tag,
    options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES,
    { ...shared, label: "Release manifest" },
  );
  verifyChecksum(checksums, RELEASE_MANIFEST_FILE, manifestBytes);
  let manifestInput: unknown;
  try {
    manifestInput = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    throw new ReleaseError("RELEASE_MANIFEST_INVALID", "Release manifest is not valid JSON");
  }
  const manifest = parseReleaseManifest(manifestInput);
  assertManifestMatchesRelease(manifest, {
    tag: options.tag,
    version: options.version,
  });
  await verifyReleaseCommit(
    fetchImpl,
    { tag: options.tag, version: options.version, commitSha: manifest.commitSha },
    shared,
  );
  return manifest;
}

export async function verifyReleaseCommit(
  fetchImpl: typeof fetch,
  expected: ReleaseExpectation,
  options: {
    readonly token?: string;
    readonly timeoutMs?: number;
    readonly maxRedirects?: number;
  } = {},
): Promise<string> {
  const data = await fetchJson(
    fetchImpl,
    new URL(apiUrl(`commits/${encodeURIComponent(expected.tag)}`)),
    {
      ...(options.token !== undefined ? { token: options.token } : {}),
      timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
      maxRedirects: options.maxRedirects ?? DEFAULT_MAX_REDIRECTS,
      maxBytes: DEFAULT_MAX_METADATA_BYTES,
      label: "Release commit",
    },
  );
  if (!isRecord(data) || typeof data.sha !== "string" || !COMMIT_PATTERN.test(data.sha)) {
    throw new ReleaseError("RELEASE_INVALID", "Invalid release commit metadata");
  }
  if (data.sha.toLowerCase() !== expected.commitSha.toLowerCase()) {
    throw new ReleaseError("RELEASE_INVALID", "Release commit does not match");
  }
  return data.sha;
}

async function downloadAsset(
  fetchImpl: typeof fetch,
  asset: GitHubReleaseAsset,
  tag: string,
  maxBytes: number,
  options: {
    readonly token?: string;
    readonly timeoutMs: number;
    readonly maxRedirects: number;
    readonly label: string;
  },
): Promise<Uint8Array> {
  if (asset.size > maxBytes) {
    throw new ReleaseError("RELEASE_DOWNLOAD_FAILED", `${options.label} exceeds the size limit`);
  }
  const url = assertAssetDownloadUrl(asset, tag);
  const response = await fetchWithValidatedRedirects(
    fetchImpl,
    url,
    ASSET_HOSTS,
    requestHeaders(options.token, "application/octet-stream"),
    options.timeoutMs,
    options.maxRedirects,
    options.label,
  );
  const bytes = await readBoundedBody(response, maxBytes, options.label);
  if (bytes.length !== asset.size) {
    throw new ReleaseError(
      "RELEASE_DOWNLOAD_FAILED",
      `${options.label} size does not match release metadata`,
    );
  }
  return bytes;
}

export async function downloadReleaseArtifacts(
  options: ReleaseDownloadOptions,
): Promise<DownloadedRelease> {
  validateReleaseExpectation(options);
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const shared = {
    ...(options.token !== undefined ? { token: options.token } : {}),
    timeoutMs,
    maxRedirects,
  };
  const expected: ReleaseExpectation = {
    tag: options.tag,
    version: options.version,
    commitSha: options.commitSha,
  };

  const releaseData = await fetchJson(
    fetchImpl,
    new URL(apiUrl(`releases/tags/${encodeURIComponent(options.tag)}`)),
    {
      ...shared,
      maxBytes: options.maxMetadataBytes ?? DEFAULT_MAX_METADATA_BYTES,
      label: "GitHub release",
    },
  );
  const release = parseGitHubRelease(releaseData, expected);
  await verifyReleaseCommit(fetchImpl, expected, shared);

  const assets = new Map(release.assets.map((asset) => [asset.name, asset]));
  const getAsset = (name: string): GitHubReleaseAsset => {
    const asset = assets.get(name);
    if (asset === undefined) {
      throw new ReleaseError("RELEASE_INVALID", "GitHub release is missing required assets");
    }
    return asset;
  };

  const checksumsBytes = await downloadAsset(
    fetchImpl,
    getAsset(RELEASE_CHECKSUMS_FILE),
    options.tag,
    options.maxChecksumsBytes ?? DEFAULT_MAX_CHECKSUMS_BYTES,
    { ...shared, label: "Release checksums" },
  );
  let checksums: ReadonlyMap<string, string>;
  try {
    checksums = parseChecksums(new TextDecoder("utf-8", { fatal: true }).decode(checksumsBytes));
  } catch (error) {
    if (error instanceof ReleaseError) {
      throw error;
    }
    throw new ReleaseError("RELEASE_INVALID", "Invalid checksums file");
  }

  const manifestBytes = await downloadAsset(
    fetchImpl,
    getAsset(RELEASE_MANIFEST_FILE),
    options.tag,
    options.maxManifestBytes ?? DEFAULT_MAX_MANIFEST_BYTES,
    { ...shared, label: "Release manifest" },
  );
  verifyChecksum(checksums, RELEASE_MANIFEST_FILE, manifestBytes);

  const bundleName = bundleFileName(options.version);
  const bundleBytes = await downloadAsset(
    fetchImpl,
    getAsset(bundleName),
    options.tag,
    options.maxBundleBytes ?? DEFAULT_MAX_BUNDLE_BYTES,
    { ...shared, label: "Release bundle" },
  );
  const verified = verifyReleaseArtifacts(
    { manifest: manifestBytes, checksums: checksumsBytes, bundle: bundleBytes },
    expected,
  );

  let wizard: Uint8Array | undefined;
  if (options.includeWizard === true) {
    wizard = await downloadAsset(
      fetchImpl,
      getAsset(RELEASE_WIZARD_FILE),
      options.tag,
      options.maxWizardBytes ?? DEFAULT_MAX_WIZARD_BYTES,
      { ...shared, label: "Deploy wizard" },
    );
    verifyChecksum(checksums, RELEASE_WIZARD_FILE, wizard);
  }

  return {
    manifest: verified.manifest,
    bundle: verified.bundle,
    checksums,
    ...(wizard !== undefined ? { wizard } : {}),
  };
}
