import { describe, expect, it } from "vitest";
import {
  AuthError,
  DEFAULT_PBKDF2_ITERATIONS,
  hashPassword,
  parsePasswordHash,
  verifyPassword,
} from "../src/index.js";

describe("password hashing", () => {
  it("hashes and verifies a password with PBKDF2-HMAC-SHA256", async () => {
    const hash = await hashPassword("correct horse battery staple", { iterations: 1000 });

    expect(hash).toMatch(/^pbkdf2-sha256\$v=1\$i=1000\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    await expect(verifyPassword("correct horse battery staple", hash)).resolves.toBe(true);
    await expect(verifyPassword("wrong password", hash)).resolves.toBe(false);
  });

  it("uses a random salt for every hash", async () => {
    const first = await hashPassword("same password", { iterations: 1000 });
    const second = await hashPassword("same password", { iterations: 1000 });

    expect(first).not.toBe(second);
    const parsed = parsePasswordHash(first);
    expect(parsed.algorithm).toBe("pbkdf2-sha256");
    expect(parsed.version).toBe(1);
    expect(parsed.iterations).toBe(1000);
    expect(parsed.salt).toHaveLength(16);
    expect(parsed.hash).toHaveLength(32);
  });

  it("supports deterministic salt injection for tests", async () => {
    const salt = new Uint8Array(16).fill(7);
    const first = await hashPassword("password", { iterations: 1000, salt });
    const second = await hashPassword("password", { iterations: 1000, salt });

    expect(first).toBe(second);
  });

  it("rejects empty passwords", async () => {
    await expect(hashPassword("")).rejects.toThrow("Password must not be empty");
  });

  it("fails with a generic auth-unavailable error for malformed hashes", async () => {
    for (const malformed of [
      "",
      "plain-text-password",
      "pbkdf2-sha256$v=1$i=abc$c2FsdA$aGFzaA",
      "pbkdf2-sha256$v=1$i=1000$bad!$hash",
      "pbkdf2-sha256$v=1$i=1000$c2FsdA$aGFzaA",
    ]) {
      await expect(verifyPassword("password", malformed)).rejects.toMatchObject({
        name: "AuthError",
        code: "AUTH_UNAVAILABLE",
        status: 503,
      });
    }
    await expect(verifyPassword("password", "invalid")).rejects.toBeInstanceOf(AuthError);
  });

  it("keeps the default iteration count compatible with Workers Free CPU limits", () => {
    expect(DEFAULT_PBKDF2_ITERATIONS).toBe(10_000);
  });
});
