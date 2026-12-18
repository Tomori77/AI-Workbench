import { createHash } from "node:crypto";

import { ReleaseError } from "./errors.js";

const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const CHECKSUM_LINE = /^([0-9a-f]{64}) [ *]([^\r\n]+)$/;

export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

export function parseChecksums(text: string): ReadonlyMap<string, string> {
  const entries = new Map<string, string>();
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    if (line.length === 0) {
      continue;
    }
    const match = CHECKSUM_LINE.exec(line);
    if (match === null) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid checksums file");
    }
    const hash = match[1];
    const name = match[2];
    if (
      hash === undefined ||
      name === undefined ||
      !SHA256_PATTERN.test(hash) ||
      name.length === 0 ||
      name.includes("/") ||
      name.includes("\\") ||
      name === "." ||
      name === ".." ||
      name.includes("\u0000")
    ) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid checksums file");
    }
    if (entries.has(name)) {
      throw new ReleaseError("RELEASE_INVALID", "Duplicate checksum entry");
    }
    entries.set(name, hash);
  }
  if (entries.size === 0) {
    throw new ReleaseError("RELEASE_INVALID", "Checksums file is empty");
  }
  return entries;
}

export function formatChecksums(
  entries: readonly { readonly name: string; readonly sha256: string }[],
): string {
  const seen = new Set<string>();
  let output = "";
  for (const entry of entries) {
    if (
      !SHA256_PATTERN.test(entry.sha256) ||
      entry.name.length === 0 ||
      entry.name.includes("/") ||
      entry.name.includes("\\") ||
      seen.has(entry.name)
    ) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid checksum entry");
    }
    seen.add(entry.name);
    output += `${entry.sha256}  ${entry.name}\n`;
  }
  return output;
}

export function verifyChecksum(
  checksums: ReadonlyMap<string, string>,
  name: string,
  data: Uint8Array | string,
): void {
  const expected = checksums.get(name);
  if (expected === undefined) {
    throw new ReleaseError("RELEASE_INVALID", `Missing checksum for ${name}`);
  }
  if (sha256Hex(data) !== expected) {
    throw new ReleaseError("RELEASE_CHECKSUM_MISMATCH", `Checksum mismatch for ${name}`);
  }
}
