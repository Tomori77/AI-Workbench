import { describe, expect, it } from "vitest";
import { estimateUsage, normalizeUsage, parseProviderUsage } from "../src/runtime/usage.js";
import { computeRetryDelayMs, createDelay } from "../src/runtime/retry.js";

describe("token usage", () => {
  it("accepts valid provider usage without mixing", () => {
    const raw = { inputTokens: 3, outputTokens: 4, totalTokens: 7 };
    expect(parseProviderUsage(raw)).toEqual(raw);
    expect(normalizeUsage(raw, "input text", "output text")).toEqual({
      inputTokens: 3,
      outputTokens: 4,
      totalTokens: 7,
      source: "provider",
    });
  });

  it("accepts zero values", () => {
    expect(normalizeUsage({ inputTokens: 0, outputTokens: 0, totalTokens: 0 }, "a", "b")).toEqual({
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      source: "provider",
    });
  });

  it("estimates all fields when any field is missing or invalid", () => {
    const input = "12345678";
    const output = "1234";
    const estimated = estimateUsage(input, output);
    expect(estimated.source).toBe("estimated");
    expect(estimated.inputTokens).toBe(2);
    expect(estimated.outputTokens).toBe(1);
    expect(estimated.totalTokens).toBe(3);

    const invalidUsages: unknown[] = [
      undefined,
      null,
      {},
      { inputTokens: 2, outputTokens: 1 },
      { inputTokens: 2, outputTokens: 1, totalTokens: 4 },
      { inputTokens: -1, outputTokens: 1, totalTokens: 0 },
      { inputTokens: 1.5, outputTokens: 1, totalTokens: 2.5 },
      { inputTokens: "2", outputTokens: 1, totalTokens: 3 },
      { inputTokens: 2, outputTokens: Number.NaN, totalTokens: Number.NaN },
      {
        inputTokens: Number.MAX_SAFE_INTEGER + 1,
        outputTokens: 0,
        totalTokens: Number.MAX_SAFE_INTEGER + 1,
      },
      {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: Number.MAX_SAFE_INTEGER + 1,
      },
    ];

    for (const raw of invalidUsages) {
      expect(normalizeUsage(raw, input, output)).toEqual(estimated);
    }
  });

  it("estimates all fields when provider usage exceeds safe integer range", () => {
    const input = "12345678";
    const output = "1234";
    const oversized = Number.MAX_SAFE_INTEGER + 1;

    expect(
      normalizeUsage(
        { inputTokens: 1, outputTokens: oversized - 1, totalTokens: oversized },
        input,
        output,
      ),
    ).toEqual(estimateUsage(input, output));
  });
});

describe("retry delay", () => {
  it("uses capped exponential backoff with optional jitter", () => {
    expect(computeRetryDelayMs(1, { baseDelayMs: 500, jitterMs: 0 })).toBe(500);
    expect(computeRetryDelayMs(2, { baseDelayMs: 500, jitterMs: 0 })).toBe(1000);
    expect(computeRetryDelayMs(10, { baseDelayMs: 500, maxDelayMs: 5000, jitterMs: 0 })).toBe(5000);
  });

  it("uses Retry-After capped by max delay", () => {
    expect(computeRetryDelayMs(1, { retryAfterMs: 1200, maxDelayMs: 5000 })).toBe(1200);
    expect(computeRetryDelayMs(1, { retryAfterMs: 9000, maxDelayMs: 5000 })).toBe(5000);
  });

  it("creates cancellable delays", async () => {
    const delay = createDelay(1);
    await expect(delay.promise).resolves.toBe("elapsed");
    const cancelled = createDelay(10000);
    cancelled.cancel();
  });
});
