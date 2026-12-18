import { deflateRawSync, inflateRawSync } from "node:zlib";

import { ReleaseError } from "./errors.js";
import { isSafeRelativePath } from "./paths.js";

const LOCAL_FILE_HEADER = 0x04034b50;
const CENTRAL_DIRECTORY_HEADER = 0x02014b50;
const END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const UTF8_FLAG = 0x0800;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = 0x2821; // 2000-01-01
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_REGULAR_FILE = 0o100000;
const UNIX_SYMLINK = 0o120000;
const UNIX_DIRECTORY = 0o040000;
const DOS_DIRECTORY_ATTRIBUTE = 0x10;
const MAX_COMMENT_LENGTH = 0xffff;

export interface ZipEntryInput {
  readonly path: string;
  readonly data: Uint8Array;
}

export interface ZipEntry {
  readonly path: string;
  readonly data: Uint8Array;
}

export interface ZipLimits {
  readonly maxEntries: number;
  readonly maxEntrySize: number;
  readonly maxTotalSize: number;
  readonly maxArchiveSize: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 2000,
  maxEntrySize: 100 * 1024 * 1024,
  maxTotalSize: 512 * 1024 * 1024,
  maxArchiveSize: 512 * 1024 * 1024,
};

const CRC32_TABLE = createCrc32Table();

function createCrc32Table(): Uint32Array {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}

export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < data.length; index += 1) {
    const byte = data[index] ?? 0;
    crc = (CRC32_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function archiveInvalid(message = "Invalid release archive"): never {
  throw new ReleaseError("RELEASE_ARCHIVE_INVALID", message);
}

function archiveUnsafe(message = "Unsafe release archive entry"): never {
  throw new ReleaseError("RELEASE_ARCHIVE_UNSAFE", message);
}

function comparePaths(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function createZip(entries: readonly ZipEntryInput[]): Uint8Array {
  if (entries.length === 0 || entries.length > DEFAULT_ZIP_LIMITS.maxEntries) {
    throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Invalid number of archive entries");
  }
  const sorted = [...entries].sort((left, right) => comparePaths(left.path, right.path));
  const seen = new Set<string>();
  let totalSize = 0;
  for (const entry of sorted) {
    if (!isSafeRelativePath(entry.path)) {
      archiveUnsafe();
    }
    const key = entry.path.toLowerCase();
    if (seen.has(key)) {
      archiveUnsafe("Duplicate archive entry");
    }
    seen.add(key);
    if (entry.data.length > DEFAULT_ZIP_LIMITS.maxEntrySize) {
      throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Archive entry is too large");
    }
    totalSize += entry.data.length;
    if (totalSize > DEFAULT_ZIP_LIMITS.maxTotalSize) {
      throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Archive is too large");
    }
  }

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.path, "utf8");
    const compressed = deflateRawSync(entry.data, { level: 9 });
    const useDeflate = compressed.length < entry.data.length;
    const payload = useDeflate ? compressed : Buffer.from(entry.data);
    const method = useDeflate ? METHOD_DEFLATE : METHOD_STORE;
    const checksum = crc32(entry.data);

    if (
      offset > 0xffffffff ||
      payload.length > 0xffffffff ||
      entry.data.length > 0xffffffff ||
      nameBytes.length > 0xffff
    ) {
      throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Archive exceeds ZIP limits");
    }

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(LOCAL_FILE_HEADER, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(UTF8_FLAG, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10);
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(CENTRAL_DIRECTORY_HEADER, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(UTF8_FLAG, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12);
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  if (offset > 0xffffffff || centralDirectory.length > 0xffffffff || sorted.length > 0xffff) {
    throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Archive exceeds ZIP limits");
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(END_OF_CENTRAL_DIRECTORY, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(sorted.length, 8);
  end.writeUInt16LE(sorted.length, 10);
  end.writeUInt32LE(centralDirectory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  const archive = Buffer.concat([...localParts, centralDirectory, end]);
  if (archive.length > DEFAULT_ZIP_LIMITS.maxArchiveSize) {
    throw new ReleaseError("RELEASE_ARCHIVE_INVALID", "Archive is too large");
  }
  return archive;
}

interface CentralEntry {
  readonly path: string;
  readonly method: number;
  readonly crc: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localOffset: number;
}

function findEndOfCentralDirectory(view: DataView): number {
  const minimumOffset = Math.max(0, view.byteLength - 22 - MAX_COMMENT_LENGTH);
  for (let offset = view.byteLength - 22; offset >= minimumOffset; offset -= 1) {
    if (view.getUint32(offset, true) === END_OF_CENTRAL_DIRECTORY) {
      const commentLength = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLength === view.byteLength) {
        return offset;
      }
    }
  }
  return archiveInvalid();
}

export function parseZip(archive: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipEntry[] {
  if (archive.length > limits.maxArchiveSize) {
    archiveInvalid("Archive is too large");
  }
  if (archive.length < 22) {
    archiveInvalid();
  }
  const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view);

  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (
    diskNumber !== 0 ||
    centralDisk !== 0 ||
    entriesOnDisk !== entryCount ||
    entryCount === 0xffff ||
    centralSize === 0xffffffff ||
    centralOffset === 0xffffffff
  ) {
    archiveInvalid("Unsupported multi-disk or ZIP64 archive");
  }
  if (entryCount === 0 || entryCount > limits.maxEntries) {
    archiveInvalid();
  }
  if (centralOffset + centralSize !== eocdOffset) {
    archiveInvalid();
  }

  const centralEntries: CentralEntry[] = [];
  const seen = new Set<string>();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > eocdOffset) {
      archiveInvalid();
    }
    if (view.getUint32(cursor, true) !== CENTRAL_DIRECTORY_HEADER) {
      archiveInvalid();
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const checksum = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const diskStart = view.getUint16(cursor + 34, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);

    const nameStart = cursor + 46;
    const nextCursor = nameStart + nameLength + extraLength + commentLength;
    if (nameLength === 0 || nextCursor > eocdOffset) {
      archiveInvalid();
    }
    if (
      diskStart !== 0 ||
      (flags & 0x0001) !== 0 ||
      (flags & 0x0040) !== 0 ||
      (flags & 0x2000) !== 0 ||
      (flags & 0x0008) !== 0 ||
      (flags & ~UTF8_FLAG) !== 0 ||
      (method !== METHOD_STORE && method !== METHOD_DEFLATE) ||
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      archiveInvalid("Unsupported archive entry");
    }

    let path: string;
    try {
      path = new TextDecoder("utf-8", { fatal: true }).decode(
        bytes.subarray(nameStart, nameStart + nameLength),
      );
    } catch {
      archiveUnsafe("Invalid archive entry name");
    }
    if (!isSafeRelativePath(path)) {
      archiveUnsafe();
    }
    const key = path.toLowerCase();
    if (seen.has(key)) {
      archiveUnsafe("Duplicate archive entry");
    }
    seen.add(key);

    const unixMode = (externalAttributes >>> 16) & 0xffff;
    const unixType = unixMode & UNIX_FILE_TYPE_MASK;
    if (
      path.endsWith("/") ||
      (externalAttributes & DOS_DIRECTORY_ATTRIBUTE) !== 0 ||
      unixType === UNIX_SYMLINK ||
      unixType === UNIX_DIRECTORY ||
      (unixType !== 0 && unixType !== UNIX_REGULAR_FILE)
    ) {
      archiveUnsafe("Unsupported archive entry type");
    }
    if (uncompressedSize > limits.maxEntrySize) {
      archiveInvalid("Archive entry is too large");
    }

    centralEntries.push({
      path,
      method,
      crc: checksum,
      compressedSize,
      uncompressedSize,
      localOffset,
    });
    cursor = nextCursor;
  }
  if (cursor !== eocdOffset) {
    archiveInvalid();
  }

  const entries: ZipEntry[] = [];
  const ranges: { start: number; end: number }[] = [];
  let totalSize = 0;
  for (const entry of centralEntries) {
    if (entry.localOffset + 30 > centralOffset) {
      archiveInvalid();
    }
    if (view.getUint32(entry.localOffset, true) !== LOCAL_FILE_HEADER) {
      archiveInvalid();
    }
    const localFlags = view.getUint16(entry.localOffset + 6, true);
    const localMethod = view.getUint16(entry.localOffset + 8, true);
    const localCrc = view.getUint32(entry.localOffset + 14, true);
    const localCompressedSize = view.getUint32(entry.localOffset + 18, true);
    const localUncompressedSize = view.getUint32(entry.localOffset + 22, true);
    const localNameLength = view.getUint16(entry.localOffset + 26, true);
    const localExtraLength = view.getUint16(entry.localOffset + 28, true);
    if (
      localFlags !== UTF8_FLAG ||
      localMethod !== entry.method ||
      localCrc !== entry.crc ||
      localCompressedSize !== entry.compressedSize ||
      localUncompressedSize !== entry.uncompressedSize
    ) {
      archiveInvalid();
    }
    const localNameStart = entry.localOffset + 30;
    const dataStart = localNameStart + localNameLength + localExtraLength;
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > centralOffset) {
      archiveInvalid();
    }
    const localName = bytes.toString("utf8", localNameStart, localNameStart + localNameLength);
    if (localName !== entry.path) {
      archiveInvalid();
    }

    const compressed = bytes.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (entry.method === METHOD_STORE) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        archiveInvalid();
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: entry.uncompressedSize });
      } catch {
        archiveInvalid("Archive entry could not be decompressed");
      }
    }
    if (data.length !== entry.uncompressedSize || crc32(data) !== entry.crc) {
      archiveInvalid("Archive entry checksum mismatch");
    }
    totalSize += data.length;
    if (totalSize > limits.maxTotalSize) {
      archiveInvalid("Archive is too large");
    }
    ranges.push({ start: entry.localOffset, end: dataEnd });
    entries.push({ path: entry.path, data: new Uint8Array(data) });
  }

  ranges.sort((left, right) => left.start - right.start);
  let expectedStart = 0;
  for (const range of ranges) {
    if (range.start !== expectedStart) {
      archiveInvalid();
    }
    expectedStart = range.end;
  }
  if (expectedStart !== centralOffset) {
    archiveInvalid();
  }

  entries.sort((left, right) => comparePaths(left.path, right.path));
  return entries;
}
