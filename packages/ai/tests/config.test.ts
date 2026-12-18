import { describe, expect, it } from "vitest";
import {
  DEFAULT_AI_MAX_RETRIES,
  DEFAULT_AI_REQUEST_TIMEOUT_MS,
  DEFAULT_AI_STREAM_IDLE_TIMEOUT_MS,
  aiModuleConfigSchema,
  parseDeepSeekModels,
} from "../src/config.js";
import { AiError, isAiError, isRetryableAiErrorCode } from "../src/errors.js";
import { inspectAiModuleConfig } from "../src/index.js";

const modelDefinition = {
  id: "configured-model",
  displayName: "Configured Model",
  contextWindow: 8192,
  maxOutputTokens: 2048,
  capabilities: {
    streaming: true,
    systemPrompt: true,
    temperature: true,
    jsonOutput: false,
  },
};

describe("aiModuleConfigSchema", () => {
  it("applies defaults when optional values are absent", () => {
    const config = aiModuleConfigSchema.parse({});

    expect(config.DEEPSEEK_API_KEY).toBeUndefined();
    expect(config.DEEPSEEK_BASE_URL).toBeUndefined();
    expect(config.DEEPSEEK_MODELS).toBeUndefined();
    expect(config.AI_REQUEST_TIMEOUT_MS).toBe(DEFAULT_AI_REQUEST_TIMEOUT_MS);
    expect(config.AI_STREAM_IDLE_TIMEOUT_MS).toBe(DEFAULT_AI_STREAM_IDLE_TIMEOUT_MS);
    expect(config.AI_MAX_RETRIES).toBe(DEFAULT_AI_MAX_RETRIES);
  });

  it("trims optional strings and treats blank values as absent", () => {
    const config = aiModuleConfigSchema.parse({
      DEEPSEEK_API_KEY: "  key-value  ",
      DEEPSEEK_BASE_URL: "   ",
    });

    expect(config.DEEPSEEK_API_KEY).toBe("key-value");
    expect(config.DEEPSEEK_BASE_URL).toBeUndefined();
  });

  it("parses configured model descriptions from JSON", () => {
    const config = aiModuleConfigSchema.parse({
      DEEPSEEK_MODELS: JSON.stringify([modelDefinition]),
      AI_REQUEST_TIMEOUT_MS: "1500",
      AI_STREAM_IDLE_TIMEOUT_MS: "2500",
      AI_MAX_RETRIES: "0",
    });

    expect(config.DEEPSEEK_MODELS).toEqual([modelDefinition]);
    expect(config.AI_REQUEST_TIMEOUT_MS).toBe(1500);
    expect(config.AI_STREAM_IDLE_TIMEOUT_MS).toBe(2500);
    expect(config.AI_MAX_RETRIES).toBe(0);
  });

  it("rejects invalid model JSON, base URLs, and invalid timeouts", () => {
    expect(aiModuleConfigSchema.safeParse({ DEEPSEEK_MODELS: "not-json" }).success).toBe(false);
    expect(
      aiModuleConfigSchema.safeParse({ DEEPSEEK_MODELS: JSON.stringify([{ id: "" }]) }).success,
    ).toBe(false);
    expect(
      aiModuleConfigSchema.safeParse({ DEEPSEEK_BASE_URL: "ftp://example.test" }).success,
    ).toBe(false);
    expect(aiModuleConfigSchema.safeParse({ AI_REQUEST_TIMEOUT_MS: "0" }).success).toBe(false);
    expect(aiModuleConfigSchema.safeParse({ AI_MAX_RETRIES: "-1" }).success).toBe(false);
  });

  it("rejects model definitions with duplicate ids during config parsing", () => {
    const duplicateCases = [
      [modelDefinition, { ...modelDefinition, id: "configured-model" }],
      [modelDefinition, { ...modelDefinition, id: "  configured-model  " }],
      [modelDefinition, { ...modelDefinition, id: "  CONFIGURED-MODEL  " }],
    ];

    for (const models of duplicateCases) {
      const result = aiModuleConfigSchema.safeParse({
        DEEPSEEK_MODELS: JSON.stringify(models),
      });

      expect(result.success).toBe(false);
      if (!result.success) {
        expect(result.error.issues[0]).toMatchObject({
          path: ["DEEPSEEK_MODELS", 1, "id"],
          message: expect.stringContaining("Duplicate model id"),
        });
      }
      expect(() => parseDeepSeekModels(JSON.stringify(models))).toThrow("Duplicate model id");
    }
  });

  it("exposes a model parser that does not hardcode models", () => {
    expect(parseDeepSeekModels(undefined)).toEqual([]);
    expect(parseDeepSeekModels(JSON.stringify([modelDefinition]))).toEqual([modelDefinition]);
    expect(() => parseDeepSeekModels("{")).toThrow("DEEPSEEK_MODELS must be valid JSON");
  });
});

describe("inspectAiModuleConfig", () => {
  it("distinguishes unconfigured reasons", () => {
    expect(inspectAiModuleConfig({})).toEqual({
      status: "unconfigured",
      reason: "missing_api_key_and_models",
    });
    expect(inspectAiModuleConfig({ DEEPSEEK_API_KEY: "test-key" })).toEqual({
      status: "unconfigured",
      reason: "missing_models",
    });
    expect(inspectAiModuleConfig({ DEEPSEEK_MODELS: JSON.stringify([modelDefinition]) })).toEqual({
      status: "unconfigured",
      reason: "missing_api_key",
    });
    expect(inspectAiModuleConfig({ DEEPSEEK_API_KEY: "   ", DEEPSEEK_MODELS: "[]" })).toEqual({
      status: "unconfigured",
      reason: "missing_api_key_and_models",
    });
  });

  it("reports configured only when key and at least one model are valid", () => {
    expect(
      inspectAiModuleConfig({
        DEEPSEEK_API_KEY: "test-key",
        DEEPSEEK_MODELS: JSON.stringify([modelDefinition]),
      }),
    ).toEqual({ status: "configured" });
  });

  it("reports invalid config with field paths and without config values", () => {
    const secret = "test-secret-key";
    const result = inspectAiModuleConfig({
      DEEPSEEK_API_KEY: secret,
      DEEPSEEK_BASE_URL: "ftp://invalid.example",
      AI_REQUEST_TIMEOUT_MS: "0",
    });

    expect(result.status).toBe("invalid");
    if (result.status === "invalid") {
      expect(result.issues.map((issue) => issue.path)).toEqual(
        expect.arrayContaining(["DEEPSEEK_BASE_URL", "AI_REQUEST_TIMEOUT_MS"]),
      );
      expect(JSON.stringify(result)).not.toContain(secret);
    }
    expect(inspectAiModuleConfig({ DEEPSEEK_MODELS: "not-json" }).status).toBe("invalid");
  });
});

describe("AiError", () => {
  it("is a proper Error subclass with default retryability", () => {
    const error = new AiError({
      code: "RATE_LIMIT",
      message: "too many requests",
      metadata: { requestId: "req-1", attempts: 1 },
      statusCode: 429,
      retryAfterMs: 1200,
    });

    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AiError);
    expect(isAiError(error)).toBe(true);
    expect(error.name).toBe("AiError");
    expect(error.code).toBe("RATE_LIMIT");
    expect(error.retryable).toBe(true);
    expect(error.metadata).toEqual({ requestId: "req-1", attempts: 1 });
    expect(error.statusCode).toBe(429);
    expect(error.retryAfterMs).toBe(1200);
  });

  it("supports retryable overrides and preserves cause", () => {
    const cause = new Error("root cause");
    const error = new AiError({
      code: "UNKNOWN",
      message: "custom",
      retryable: true,
      cause,
    });

    expect(error.retryable).toBe(true);
    expect(error.cause).toBe(cause);
    expect(isRetryableAiErrorCode("AUTH")).toBe(false);
    expect(isRetryableAiErrorCode("TIMEOUT")).toBe(true);
  });

  it("does not treat plain errors as AiError", () => {
    expect(isAiError(new Error("plain"))).toBe(false);
  });
});
