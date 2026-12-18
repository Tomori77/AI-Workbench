const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_INVALID_CHARACTERS = /[<>:"|?*]/;

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (value.charCodeAt(index) <= 0x1f) {
      return true;
    }
  }
  return false;
}

/** Validates a relative POSIX-style path that is safe on Windows. */
export function isSafeRelativePath(value: string): boolean {
  if (typeof value !== "string" || value.length === 0 || value.length > 512) {
    return false;
  }
  if (value.includes("\\") || value.startsWith("/") || value.endsWith("/")) {
    return false;
  }
  if (
    /^[A-Za-z]:/.test(value) ||
    WINDOWS_INVALID_CHARACTERS.test(value) ||
    hasControlCharacter(value)
  ) {
    return false;
  }
  for (const segment of value.split("/")) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      return false;
    }
    if (segment.endsWith(" ") || segment.endsWith(".")) {
      return false;
    }
    if (WINDOWS_RESERVED_NAME.test(segment)) {
      return false;
    }
  }
  return true;
}

/** Validates a static asset URL path such as `/index.html`. */
export function isSafeAssetPath(value: string): boolean {
  if (typeof value !== "string" || !value.startsWith("/") || value.length < 2) {
    return false;
  }
  return isSafeRelativePath(value.slice(1));
}
