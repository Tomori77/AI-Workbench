import {
  AiStreamApiError,
  AiStreamInterruptedError,
  AiStreamProtocolError,
  ApiClientError,
  SseParseError,
} from "@ai-os/api-client";
import { DEFAULT_AI_CHAT_LIMITS, type AiChatRequest, type AiModelSummary } from "@ai-os/shared";
import { describe, expect, it } from "vitest";
import {
  buildChatRequest,
  buildRequestMessages,
  createMessageId,
  createTurnId,
  isAbortError,
  isSessionExpiredError,
  mapCatalogError,
  mapChatError,
  resolveCatalogSelection,
  validateChatRequest,
  type ChatMessage,
} from "./ai-chat";

function user(id: string, turnId: string, content: string): ChatMessage {
  return { id, turnId, role: "user", content, status: "completed" };
}

function assistant(
  id: string,
  turnId: string,
  content: string,
  status: ChatMessage["status"] = "completed",
): ChatMessage {
  return { id, turnId, role: "assistant", content, status };
}

function model(providerId: string, modelId: string, streaming = true): AiModelSummary {
  return {
    providerId,
    modelId,
    ref: `${providerId}:${modelId}`,
    capabilities: {
      streaming,
      systemPrompt: true,
      temperature: true,
      jsonOutput: false,
    },
  };
}

describe("chat message ids", () => {
  it("creates unique prefixed turn and message ids", () => {
    const turnOne = createTurnId();
    const turnTwo = createTurnId();
    const messageOne = createMessageId();
    const messageTwo = createMessageId();

    expect(turnOne).not.toBe(turnTwo);
    expect(messageOne).not.toBe(messageTwo);
    expect(turnOne.startsWith("turn_")).toBe(true);
    expect(messageOne.startsWith("message_")).toBe(true);
  });
});

describe("buildRequestMessages", () => {
  it("includes completed non-empty turns in order and appends the new user message", () => {
    const history: ChatMessage[] = [
      user("u1", "t1", "first"),
      assistant("a1", "t1", "first reply"),
      user("u2", "t2", "second"),
      assistant("a2", "t2", "second reply"),
    ];

    expect(buildRequestMessages(history, "third")).toEqual([
      { role: "user", content: "first" },
      { role: "assistant", content: "first reply" },
      { role: "user", content: "second" },
      { role: "assistant", content: "second reply" },
      { role: "user", content: "third" },
    ]);
  });

  it("excludes failed, cancelled, pending, streaming, empty, and incomplete turns", () => {
    const history: ChatMessage[] = [
      user("u1", "t1", "ok"),
      assistant("a1", "t1", "ok reply"),
      user("u2", "t2", "failed"),
      assistant("a2", "t2", "partial", "error"),
      user("u3", "t3", "stopped"),
      assistant("a3", "t3", "partial stop", "cancelled"),
      user("u4", "t4", "pending"),
      assistant("a4", "t4", "", "pending"),
      user("u5", "t5", "streaming"),
      assistant("a5", "t5", "partial", "streaming"),
      user("u6", "t6", "empty reply"),
      assistant("a6", "t6", "   ", "completed"),
      user("u7", "t7", "missing assistant"),
      assistant("a8", "t8", "orphan assistant"),
    ];

    expect(buildRequestMessages(history, "next")).toEqual([
      { role: "user", content: "ok" },
      { role: "assistant", content: "ok reply" },
      { role: "user", content: "next" },
    ]);
  });

  it("never emits a trailing orphan assistant or system message", () => {
    const history: ChatMessage[] = [
      assistant("a1", "t1", "orphan", "completed"),
      user("u2", "t2", "paired"),
      assistant("a2", "t2", "reply", "completed"),
    ];
    const result = buildRequestMessages(history, "new");

    expect(result.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
    expect(result.every((message) => message.role !== "system")).toBe(true);
  });

  it("pairs messages by turnId even when transcript order is interleaved", () => {
    const history: ChatMessage[] = [
      user("u1", "t1", "first question"),
      user("u2", "t2", "second question"),
      assistant("a1", "t1", "first answer"),
      assistant("a2", "t2", "second answer"),
    ];

    expect(buildRequestMessages(history, "third")).toEqual([
      { role: "user", content: "first question" },
      { role: "assistant", content: "first answer" },
      { role: "user", content: "second question" },
      { role: "assistant", content: "second answer" },
      { role: "user", content: "third" },
    ]);
  });
});

describe("chat request validation", () => {
  const baseRequest: AiChatRequest = {
    model: "deepseek:deepseek-chat",
    messages: [{ role: "user", content: "hello" }],
    stream: true,
  };

  it("builds a valid streaming request with shared schema types", () => {
    const result = buildChatRequest("deepseek:deepseek-chat", [], "hello");
    expect(result).toEqual({
      ok: true,
      request: baseRequest,
    });
  });

  it("rejects empty and blank message content", () => {
    expect(validateChatRequest({ ...baseRequest, messages: [] })).toEqual({
      ok: false,
      message: "请输入消息内容。",
    });
    expect(
      validateChatRequest({ ...baseRequest, messages: [{ role: "user", content: "   " }] }),
    ).toEqual({
      ok: false,
      message: "消息内容不能为空白。",
    });
  });

  it("rejects model references that fail the shared schema", () => {
    const result = validateChatRequest({ ...baseRequest, model: "invalid-model" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.message).toBe("请求参数无效，请检查消息内容和模型选择。");
    }
  });

  it("enforces the shared message count, per-message, and total length limits", () => {
    const tooMany = Array.from({ length: DEFAULT_AI_CHAT_LIMITS.maxMessages + 1 }, (_, i) => ({
      role: "user" as const,
      content: `m${i}`,
    }));
    const countResult = validateChatRequest({ ...baseRequest, messages: tooMany });
    expect(countResult.ok).toBe(false);
    if (!countResult.ok) {
      expect(countResult.message).toContain(String(DEFAULT_AI_CHAT_LIMITS.maxMessages));
    }

    const tooLongContent = "a".repeat(DEFAULT_AI_CHAT_LIMITS.maxMessageLength + 1);
    const lengthResult = validateChatRequest({
      ...baseRequest,
      messages: [{ role: "user", content: tooLongContent }],
    });
    expect(lengthResult.ok).toBe(false);
    if (!lengthResult.ok) {
      expect(lengthResult.message).toContain(String(DEFAULT_AI_CHAT_LIMITS.maxMessageLength));
    }

    const perMessage = Math.ceil((DEFAULT_AI_CHAT_LIMITS.maxTotalLength + 1) / 5);
    const totalMessages = Array.from({ length: 5 }, (_, i) => ({
      role: "user" as const,
      content: String(i).repeat(perMessage),
    }));
    const totalResult = validateChatRequest({ ...baseRequest, messages: totalMessages });
    expect(totalResult.ok).toBe(false);
    if (!totalResult.ok) {
      expect(totalResult.message).toContain(String(DEFAULT_AI_CHAT_LIMITS.maxTotalLength));
    }
  });

  it("rejects Chinese and JSON-escaped request bodies over maxRequestBytes while character limits pass", () => {
    const multibyte = "中".repeat(15_000);
    const multibyteMessages = [
      { role: "user" as const, content: multibyte },
      { role: "assistant" as const, content: multibyte },
      { role: "user" as const, content: multibyte },
    ];
    expect(
      multibyteMessages.reduce((total, message) => total + message.content.length, 0),
    ).toBeLessThanOrEqual(DEFAULT_AI_CHAT_LIMITS.maxTotalLength);
    expect(
      multibyteMessages.every(
        (message) => message.content.length <= DEFAULT_AI_CHAT_LIMITS.maxMessageLength,
      ),
    ).toBe(true);

    const multibyteResult = validateChatRequest({
      ...baseRequest,
      messages: multibyteMessages,
    });
    expect(multibyteResult.ok).toBe(false);
    if (!multibyteResult.ok) {
      expect(multibyteResult.message).toContain(String(DEFAULT_AI_CHAT_LIMITS.maxRequestBytes));
    }

    const escaped = "\u0001".repeat(11_000);
    const escapedMessages = [
      { role: "user" as const, content: escaped },
      { role: "assistant" as const, content: escaped },
    ];
    expect(
      escapedMessages.reduce((total, message) => total + message.content.length, 0),
    ).toBeLessThanOrEqual(DEFAULT_AI_CHAT_LIMITS.maxTotalLength);
    expect(
      new TextEncoder().encode(JSON.stringify({ ...baseRequest, messages: escapedMessages }))
        .byteLength,
    ).toBeGreaterThan(DEFAULT_AI_CHAT_LIMITS.maxRequestBytes);

    const escapedResult = validateChatRequest({
      ...baseRequest,
      messages: escapedMessages,
    });
    expect(escapedResult.ok).toBe(false);
    if (!escapedResult.ok) {
      expect(escapedResult.message).toContain(String(DEFAULT_AI_CHAT_LIMITS.maxRequestBytes));
    }
  });
});

describe("resolveCatalogSelection", () => {
  const providers = [{ id: "deepseek" }, { id: "openai" }];
  const models = [
    model("deepseek", "non-streaming", false),
    model("deepseek", "deepseek-chat", true),
    model("openai", "gpt-4o", true),
  ];

  it("selects the first provider and first streaming model by default", () => {
    expect(resolveCatalogSelection(providers, models, null, null)).toEqual({
      providerId: "deepseek",
      modelRef: "deepseek:deepseek-chat",
    });
  });

  it("preserves an existing provider and streaming model on refresh", () => {
    expect(resolveCatalogSelection(providers, models, "openai", "openai:gpt-4o")).toEqual({
      providerId: "openai",
      modelRef: "openai:gpt-4o",
    });
  });

  it("falls back when the previous model disappears or is no longer streaming", () => {
    expect(resolveCatalogSelection(providers, models, "deepseek", "deepseek:missing")).toEqual({
      providerId: "deepseek",
      modelRef: "deepseek:deepseek-chat",
    });
    expect(
      resolveCatalogSelection(providers, models, "deepseek", "deepseek:non-streaming"),
    ).toEqual({
      providerId: "deepseek",
      modelRef: "deepseek:deepseek-chat",
    });
  });

  it("returns no model when a provider has no streaming models", () => {
    expect(
      resolveCatalogSelection([{ id: "local" }], [model("local", "plain", false)], null, null),
    ).toEqual({ providerId: "local", modelRef: null });
  });

  it("returns empty selection when there are no providers", () => {
    expect(resolveCatalogSelection([], models, "deepseek", "deepseek:deepseek-chat")).toEqual({
      providerId: null,
      modelRef: null,
    });
  });
});

describe("AI error mapping", () => {
  it("treats only HTTP 401 as Session expiry", () => {
    expect(isSessionExpiredError(new ApiClientError({ message: "no", status: 401 }))).toBe(true);
    expect(isSessionExpiredError(new ApiClientError({ message: "no", status: 403 }))).toBe(false);
    expect(isSessionExpiredError(new ApiClientError({ message: "no", status: 503 }))).toBe(false);
    expect(isSessionExpiredError(new AiStreamApiError("UNAUTHORIZED", "raw"))).toBe(false);
    expect(isSessionExpiredError(new Error("Unauthorized"))).toBe(false);
  });

  it("maps HTTP, stream, and network errors to safe Chinese messages", () => {
    expect(mapChatError(new ApiClientError({ message: "raw", status: 401 }))).toBe(
      "登录状态已失效，请重新登录。",
    );
    expect(mapChatError(new ApiClientError({ message: "raw", status: 429 }))).toBe(
      "请求过于频繁，请稍后重试。",
    );
    expect(mapChatError(new ApiClientError({ message: "raw", status: 400 }))).toBe(
      "请求无效，请检查消息内容或模型选择。",
    );
    expect(mapChatError(new ApiClientError({ message: "raw", status: 503 }))).toBe(
      "AI 服务暂不可用，请稍后重试。",
    );
    expect(mapChatError(new AiStreamApiError("SERVICE_UNAVAILABLE", "provider secret"))).toBe(
      "AI 服务暂不可用，请稍后重试。",
    );
    expect(mapChatError(new AiStreamApiError("UNAUTHORIZED", "provider secret"))).toBe(
      "请求失败，请稍后重试。",
    );
    expect(mapChatError(new AiStreamInterruptedError("raw network"))).toBe(
      "连接中断，已保留已生成内容。",
    );
    expect(mapChatError(new SseParseError("raw parse"))).toBe("连接中断，已保留已生成内容。");
    expect(mapChatError(new AiStreamProtocolError("raw protocol"))).toBe(
      "响应格式异常，已保留已生成内容。",
    );
    expect(mapChatError(new Error("provider stack"))).toBe("生成失败，请稍后重试。");
    expect(mapCatalogError(new ApiClientError({ message: "raw", status: 503 }))).toBe(
      "AI 服务暂不可用，请稍后重试。",
    );
    expect(mapCatalogError(new Error("Failed to fetch"))).toBe(
      "无法加载 AI 服务信息，请检查网络连接后重试。",
    );
  });

  it("detects AbortError by name only", () => {
    const abortError = new Error("aborted");
    abortError.name = "AbortError";
    expect(isAbortError(abortError)).toBe(true);
    expect(isAbortError(new Error("aborted"))).toBe(false);
    expect(isAbortError(null)).toBe(false);
  });
});
