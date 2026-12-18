export type ReleaseErrorCode =
  | "RELEASE_INVALID"
  | "RELEASE_NOT_FOUND"
  | "RELEASE_DOWNLOAD_FAILED"
  | "RELEASE_CHECKSUM_MISMATCH"
  | "RELEASE_MANIFEST_INVALID"
  | "RELEASE_ARCHIVE_INVALID"
  | "RELEASE_ARCHIVE_UNSAFE"
  | "RELEASE_BUILD_FAILED";

/**
 * Safe release/artifact error. Messages must never include credentials,
 * response bodies, or unbounded remote content.
 */
export class ReleaseError extends Error {
  readonly code: ReleaseErrorCode;

  constructor(code: ReleaseErrorCode, message: string) {
    super(message);
    this.name = "ReleaseError";
    this.code = code;
  }
}

export function isReleaseError(error: unknown): error is ReleaseError {
  return error instanceof ReleaseError;
}
