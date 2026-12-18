import {
  constantTimeEqual,
  decodeBase64Url,
  encodeBase64Url,
  randomBytes,
  utf8Encoder,
} from "./encoding.js";
import { AuthError } from "./errors.js";

export const PASSWORD_HASH_ALGORITHM = "pbkdf2-sha256";
export const PASSWORD_HASH_VERSION = 1;
// Local workerd benchmark: 100k iterations adds ~38ms per request, which risks
// the Workers Free 10ms CPU budget; 10k adds ~4-6ms while staying conservative.
export const DEFAULT_PBKDF2_ITERATIONS = 10_000;
export const PASSWORD_SALT_BYTES = 16;
export const PASSWORD_HASH_BYTES = 32;
const MAX_PBKDF2_ITERATIONS = 10_000_000;

export interface PasswordHashOptions {
  readonly iterations?: number;
  readonly salt?: Uint8Array;
}

export interface ParsedPasswordHash {
  readonly algorithm: typeof PASSWORD_HASH_ALGORITHM;
  readonly version: typeof PASSWORD_HASH_VERSION;
  readonly iterations: number;
  readonly salt: Uint8Array;
  readonly hash: Uint8Array;
}

function validateIterations(iterations: number): number {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new AuthError("AUTH_UNAVAILABLE");
  }
  return iterations;
}

export function parsePasswordHash(encoded: string): ParsedPasswordHash {
  const parts = encoded.split("$");
  if (parts.length !== 5) {
    throw new AuthError("AUTH_UNAVAILABLE");
  }
  const [algorithm, versionPart, iterationsPart, saltPart, hashPart] = parts;
  if (
    algorithm !== PASSWORD_HASH_ALGORITHM ||
    versionPart !== `v=${PASSWORD_HASH_VERSION}` ||
    iterationsPart === undefined ||
    !iterationsPart.startsWith("i=") ||
    saltPart === undefined ||
    hashPart === undefined
  ) {
    throw new AuthError("AUTH_UNAVAILABLE");
  }

  const iterations = Number(iterationsPart.slice(2));
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > MAX_PBKDF2_ITERATIONS) {
    throw new AuthError("AUTH_UNAVAILABLE");
  }

  try {
    const salt = decodeBase64Url(saltPart);
    const hash = decodeBase64Url(hashPart);
    if (salt.length !== PASSWORD_SALT_BYTES || hash.length !== PASSWORD_HASH_BYTES) {
      throw new AuthError("AUTH_UNAVAILABLE");
    }
    return {
      algorithm: PASSWORD_HASH_ALGORITHM,
      version: PASSWORD_HASH_VERSION,
      iterations,
      salt,
      hash,
    };
  } catch (error) {
    if (error instanceof AuthError) {
      throw error;
    }
    throw new AuthError("AUTH_UNAVAILABLE", { cause: error });
  }
}

async function derivePasswordBits(
  password: string,
  salt: Uint8Array,
  iterations: number,
): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    utf8Encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const saltBytes = new Uint8Array(salt);
  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      hash: "SHA-256",
      salt: saltBytes,
      iterations,
    },
    keyMaterial,
    PASSWORD_HASH_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function hashPassword(
  password: string,
  options: PasswordHashOptions = {},
): Promise<string> {
  if (password.length === 0) {
    throw new Error("Password must not be empty");
  }
  const iterations = validateIterations(options.iterations ?? DEFAULT_PBKDF2_ITERATIONS);
  const salt = options.salt ?? randomBytes(PASSWORD_SALT_BYTES);
  if (salt.length !== PASSWORD_SALT_BYTES) {
    throw new Error(`Password salt must be ${PASSWORD_SALT_BYTES} bytes`);
  }
  const hash = await derivePasswordBits(password, salt, iterations);
  return `${PASSWORD_HASH_ALGORITHM}$v=${PASSWORD_HASH_VERSION}$i=${iterations}$${encodeBase64Url(salt)}$${encodeBase64Url(hash)}`;
}

export async function verifyPassword(password: string, encodedHash: string): Promise<boolean> {
  const parsed = parsePasswordHash(encodedHash);
  if (password.length === 0) {
    return false;
  }
  const hash = await derivePasswordBits(password, parsed.salt, parsed.iterations);
  return constantTimeEqual(hash, parsed.hash);
}
