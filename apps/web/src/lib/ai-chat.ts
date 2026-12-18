import {
  AiStreamApiError,
  AiStreamInterruptedError,
  AiStreamProtocolError,
  ApiClientError,
  SseParseError,
} from "@ai-os/api-client";
import {
  DEFAULT_AI_CHAT_LIMITS,
  aiChatRequestSchema,
  type AiChatMessage,
  type AiChatRequest,
  type AiModelSummary,
  type AiProviderSummary,
} from "@ai-os/shared";

export type AssistantMessageStatus = "pending" | "streaming" | "completed" | "error" | "cancelled";

export interface UserChatMessage {
  readonly id: string;
  readonly turnId: string;
  readonly role: "user";
  readonly content: string;
  readonly status: "completed";
}

export interface AssistantChatMessage {
  readonly id: string;
  readonly turnId: string;
  readonly role: "assistant";
  readonly content: string;
  readonly status: AssistantMessageStatus;
  readonly errorMessage?: string;
}

export type ChatMessage = UserChatMessage | AssistantChatMessage;

export interface ValidChatRequest {
  readonly ok: true;
  readonly request: AiChatRequest;
}

export interface InvalidChatRequest {
  readonly ok: false;
  readonly message: string;
}

export type ChatRequestValidation = ValidChatRequest | InvalidChatRequest;

export interface CatalogSelection {
  readonly providerId: string | null;
  readonly modelRef: string | null;
}

export function resolveCatalogSelection(
  providers: readonly AiProviderSummary[],
  models: readonly AiModelSummary[],
  previousProviderId: string | null,
  previousModelRef: string | null,
): CatalogSelection {
  const providerId = providers.some((provider) => provider.id === previousProviderId)
    ? previousProviderId
    : (providers[0]?.id ?? null);
  if (providerId === null) {
    return { providerId: null, modelRef: null };
  }
  const streamingModels = models.filter(
    (model) => model.providerId === providerId && model.capabilities.streaming,
  );
  const keptModel = streamingModels.find((model) => model.ref === previousModelRef);
  return {
    providerId,
    modelRef: keptModel?.ref ?? streamingModels[0]?.ref ?? null,
  };
}

let fallbackIdCounter = 0;

function createChatId(prefix: "turn" | "message"): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  if (typeof uuid === "string" && uuid.length > 0) {
    return `${prefix}_${uuid}`;
  }
  fallbackIdCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${fallbackIdCounter}`;
}

export function createTurnId(): string {
  return createChatId("turn");
}

export function createMessageId(): string {
  return createChatId("message");
}

/**
 * Builds the wire message list from completed user/assistant turn pairs only.
 * Failed, cancelled, pending, streaming, and empty-reply turns stay in the UI
 * transcript but are excluded from future model context.
 */
export function buildRequestMessages(
  history: readonly ChatMessage[],
  newUserContent: string,
): AiChatMessage[] {
  const turns = new Map<string, { user?: UserChatMessage; assistant?: AssistantChatMessage }>();
  const turnOrder: string[] = [];

  for (const message of history) {
    let turn = turns.get(message.turnId);
    if (turn === undefined) {
      turn = {};
      turns.set(message.turnId, turn);
      turnOrder.push(message.turnId);
    }
    if (message.role === "user") {
      turn.user ??= message;
    } else {
      turn.assistant ??= message;
    }
  }

  const messages: AiChatMessage[] = [];
  for (const turnId of turnOrder) {
    const turn = turns.get(turnId);
    if (turn?.user === undefined || turn.assistant === undefined) {
      continue;
    }
    if (
      turn.assistant.status !== "completed" ||
      turn.assistant.content.trim().length === 0 ||
      turn.user.content.trim().length === 0
    ) {
      continue;
    }
    messages.push(
      { role: "user", content: turn.user.content },
      { role: "assistant", content: turn.assistant.content },
    );
  }

  messages.push({ role: "user", content: newUserContent });
  return messages;
}

export function validateChatRequest(candidate: AiChatRequest): ChatRequestValidation {
  const { messages } = candidate;
  const limits = DEFAULT_AI_CHAT_LIMITS;

  if (messages.length === 0) {
    return { ok: false, message: "请输入消息内容。" };
  }
  if (messages.length > limits.maxMessages) {
    return {
      ok: false,
      message: `消息数量超过上限（最多 ${limits.maxMessages} 条），请刷新页面开始新对话。`,
    };
  }
  const overlongMessage = messages.find(
    (message) => message.content.length > limits.maxMessageLength,
  );
  if (overlongMessage !== undefined) {
    return {
      ok: false,
      message: `单条消息不能超过 ${limits.maxMessageLength} 个字符。`,
    };
  }
  const totalLength = messages.reduce((total, message) => total + message.content.length, 0);
  if (totalLength > limits.maxTotalLength) {
    return {
      ok: false,
      message: `对话内容总长度超过上限（最多 ${limits.maxTotalLength} 个字符），请刷新页面开始新对话。`,
    };
  }
  const requestBytes = new TextEncoder().encode(JSON.stringify(candidate)).byteLength;
  if (requestBytes > limits.maxRequestBytes) {
    return {
      ok: false,
      message: `请求体超过上限（最多 ${limits.maxRequestBytes} 字节），请精简对话内容后重试。`,
    };
  }

  const parsed = aiChatRequestSchema.safeParse(candidate);
  if (!parsed.success) {
    if (messages.some((message) => message.content.trim().length === 0)) {
      return { ok: false, message: "消息内容不能为空白。" };
    }
    return { ok: false, message: "请求参数无效，请检查消息内容和模型选择。" };
  }
  return { ok: true, request: parsed.data };
}

export function buildChatRequest(
  modelRef: string,
  history: readonly ChatMessage[],
  newUserContent: string,
): ChatRequestValidation {
  return validateChatRequest({
    model: modelRef,
    messages: buildRequestMessages(history, newUserContent),
    stream: true,
  });
}

export function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "name" in error &&
    (error as { readonly name?: unknown }).name === "AbortError"
  );
}

/**
 * Only a real workbench HTTP 401 means the Session is invalid. AI Provider
 * authentication failures are mapped by the server to 503, and stream error
 * events use AI/API error codes rather than the Session middleware.
 */
export function isSessionExpiredError(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 401;
}

function mapHttpStatus(status: number): string {
  if (status === 401) {
    return "登录状态已失效，请重新登录。";
  }
  if (status === 429) {
    return "请求过于频繁，请稍后重试。";
  }
  if (status === 400) {
    return "请求无效，请检查消息内容或模型选择。";
  }
  if (status === 503) {
    return "AI 服务暂不可用，请稍后重试。";
  }
  return "请求失败，请稍后重试。";
}

function mapApiClientError(error: ApiClientError): string {
  return mapHttpStatus(error.status);
}

function mapStreamApiError(error: AiStreamApiError): string {
  switch (error.code) {
    case "TOO_MANY_REQUESTS":
      return "请求过于频繁，请稍后重试。";
    case "BAD_REQUEST":
      return "请求无效，请检查消息内容或模型选择。";
    case "SERVICE_UNAVAILABLE":
      return "AI 服务暂不可用，请稍后重试。";
    case "UNAUTHORIZED":
      // Not treated as workbench Session expiry: the server maps real Session
      // failures to HTTP 401 before the SSE stream starts.
      return "请求失败，请稍后重试。";
    default:
      return "生成失败，请稍后重试。";
  }
}

export function mapCatalogError(error: unknown): string {
  if (error instanceof ApiClientError) {
    return mapApiClientError(error);
  }
  return "无法加载 AI 服务信息，请检查网络连接后重试。";
}

export function mapChatError(error: unknown): string {
  if (error instanceof ApiClientError) {
    return mapApiClientError(error);
  }
  if (error instanceof AiStreamApiError) {
    return mapStreamApiError(error);
  }
  if (error instanceof AiStreamInterruptedError || error instanceof SseParseError) {
    return "连接中断，已保留已生成内容。";
  }
  if (error instanceof AiStreamProtocolError) {
    return "响应格式异常，已保留已生成内容。";
  }
  return "生成失败，请稍后重试。";
}
