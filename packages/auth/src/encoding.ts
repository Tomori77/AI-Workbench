const BASE64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const BASE64URL_LOOKUP = new Map<string, number>(
  [...BASE64URL_ALPHABET].map((char, index) => [char, index]),
);
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]*$/;

export const utf8Encoder = new TextEncoder();

export function encodeBase64Url(bytes: Uint8Array): string {
  let output = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const first = bytes[index] ?? 0;
    const second = bytes[index + 1];
    const third = bytes[index + 2];
    output += BASE64URL_ALPHABET[first >> 2] ?? "";
    output += BASE64URL_ALPHABET[((first & 0x03) << 4) | ((second ?? 0) >> 4)] ?? "";
    if (second !== undefined) {
      output += BASE64URL_ALPHABET[((second & 0x0f) << 2) | ((third ?? 0) >> 6)] ?? "";
    }
    if (third !== undefined) {
      output += BASE64URL_ALPHABET[third & 0x3f] ?? "";
    }
  }
  return output;
}

export function decodeBase64Url(value: string): Uint8Array {
  if (value.length === 0) {
    return new Uint8Array();
  }
  if (!BASE64URL_PATTERN.test(value) || value.length % 4 === 1) {
    throw new Error("Invalid base64url value");
  }

  const outputLength = Math.floor((value.length * 6) / 8);
  const output = new Uint8Array(outputLength);
  let buffer = 0;
  let bits = 0;
  let outputIndex = 0;

  for (const char of value) {
    const decoded = BASE64URL_LOOKUP.get(char);
    if (decoded === undefined) {
      throw new Error("Invalid base64url value");
    }
    buffer = (buffer << 6) | decoded;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      output[outputIndex] = (buffer >> bits) & 0xff;
      outputIndex += 1;
    }
  }

  return output;
}

export function encodeHex(bytes: Uint8Array): string {
  let output = "";
  for (const byte of bytes) {
    output += byte.toString(16).padStart(2, "0");
  }
  return output;
}

export function constantTimeEqual(left: Uint8Array, right: Uint8Array): boolean {
  const length = Math.max(left.length, right.length);
  let difference = left.length ^ right.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  }
  return difference === 0;
}

export function randomBytes(length: number): Uint8Array {
  if (!Number.isInteger(length) || length <= 0) {
    throw new Error("Random byte length must be a positive integer");
  }
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}
