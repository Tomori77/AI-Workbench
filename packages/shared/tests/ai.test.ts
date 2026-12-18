import { describe, expect, it } from "vitest";
import {
  DEFAULT_AI_CHAT_LIMITS,
  aiChatRequestSchema,
  aiChatResponseSchema,
  aiModelListResponseSchema,
  aiProviderListResponseSchema,
  aiSseEventSchema,
  createAiChatRequestSchema,
} from "../src/index.js";

const validRequest = {
  model: "deepseek:deepseek-chat",
  messages: [{ role: "user", content: "hello" }],
};

const validModel = {
  providerId: "deepseek",
  modelId: "deepseek-chat",
  ref: "deepseek:deepseek-chat",
  displayName: "DeepSeek Chat",
  contextWindow: 65536,
  maxOutputTokens: 8192,
  capabilities: {
    streaming: true,
    systemPrompt: true,
    temperature: true,
    jsonOutput: true,
  },
};

const validUsage = {
  inputTokens: 3,
  outputTokens: 2,
  totalTokens: 5,
  source: "provider",
};

const validMetadata = {
  providerId: "deepseek",
  modelId: "deepseek-chat",
  requestId: "req-1",
  durationMs: 12,
  attempts: 1,
};

describe("AI shared schemas", () => {
  it("validates chat requests and defaults stream to false", () => {
    const parsed = aiChatRequestSchema.parse(validRequest);
    expect(parsed).toEqual({ ...validRequest, stream: false });
    expect(DEFAULT_AI_CHAT_LIMITS.maxMessages).toBeGreaterThan(0);
    expect(DEFAULT_AI_CHAT_LIMITS.maxRequestBytes).toBeGreaterThan(
      DEFAULT_AI_CHAT_LIMITS.maxTotalLength,
    );
  });

  it("rejects invalid chat request inputs", () => {
    expect(aiChatRequestSchema.safeParse({ ...validRequest, model: "no-colon" }).success).toBe(
      false,
    );
    expect(aiChatRequestSchema.safeParse({ ...validRequest, messages: [] }).success).toBe(false);
    expect(
      aiChatRequestSchema.safeParse({
        ...validRequest,
        messages: [{ role: "invalid", content: "hello" }],
      }).success,
    ).toBe(false);
    expect(
      aiChatRequestSchema.safeParse({
        ...validRequest,
        messages: [{ role: "user", content: "   " }],
      }).success,
    ).toBe(false);
    expect(aiChatRequestSchema.safeParse({ ...validRequest, temperature: -1 }).success).toBe(false);
    expect(aiChatRequestSchema.safeParse({ ...validRequest, maxOutputTokens: 0 }).success).toBe(
      false,
    );
  });

  it("enforces configurable message count, message length, and total content limits", () => {
    const schema = createAiChatRequestSchema({
      maxMessages: 2,
      maxMessageLength: 5,
      maxTotalLength: 6,
    });

    expect(
      schema.safeParse({
        model: "deepseek:deepseek-chat",
        messages: [
          { role: "user", content: "12345" },
          { role: "assistant", content: "1" },
        ],
      }).success,
    ).toBe(true);
    expect(
      schema.safeParse({
        model: "deepseek:deepseek-chat",
        messages: [
          { role: "user", content: "123" },
          { role: "user", content: "456" },
          { role: "user", content: "7" },
        ],
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        model: "deepseek:deepseek-chat",
        messages: [{ role: "user", content: "123456" }],
      }).success,
    ).toBe(false);
    expect(
      schema.safeParse({
        model: "deepseek:deepseek-chat",
        messages: [
          { role: "user", content: "1234" },
          { role: "user", content: "5678" },
        ],
      }).success,
    ).toBe(false);
  });

  it("validates provider and model list responses and model ref consistency", () => {
    expect(aiProviderListResponseSchema.parse({ configured: false, providers: [] })).toEqual({
      configured: false,
      providers: [],
    });
    expect(
      aiProviderListResponseSchema.parse({ configured: true, providers: [{ id: "deepseek" }] }),
    ).toEqual({ configured: true, providers: [{ id: "deepseek" }] });

    expect(aiModelListResponseSchema.parse({ configured: true, models: [validModel] })).toEqual({
      configured: true,
      models: [validModel],
    });
    expect(
      aiModelListResponseSchema.safeParse({
        configured: true,
        models: [{ ...validModel, ref: "other:deepseek-chat" }],
      }).success,
    ).toBe(false);
  });

  it("validates non-streaming chat responses", () => {
    const response = {
      model: "deepseek:deepseek-chat",
      content: "hi",
      finishReason: "stop",
      usage: validUsage,
      metadata: validMetadata,
    };
    expect(aiChatResponseSchema.parse(response)).toEqual(response);
    expect(aiChatResponseSchema.safeParse({ ...response, finishReason: "weird" }).success).toBe(
      false,
    );
    expect(
      aiChatResponseSchema.safeParse({ ...response, usage: { ...validUsage, source: "raw" } })
        .success,
    ).toBe(false);
  });

  it("validates all SSE event variants and rejects invalid events", () => {
    const events = [
      { type: "start", requestId: "req-1", model: "deepseek:deepseek-chat" },
      { type: "delta", text: "hello" },
      { type: "usage", usage: validUsage },
      {
        type: "done",
        finishReason: "stop",
        usage: validUsage,
        metadata: validMetadata,
      },
      { type: "error", error: { code: "SERVICE_UNAVAILABLE", message: "AI unavailable" } },
    ];

    for (const event of events) {
      expect(aiSseEventSchema.parse(event)).toEqual(event);
    }
    expect(
      aiSseEventSchema.safeParse({
        type: "error",
        error: { code: "PROVIDER_AUTH", message: "nope" },
      }).success,
    ).toBe(false);
    expect(aiSseEventSchema.safeParse({ type: "unknown" }).success).toBe(false);
  });
});
