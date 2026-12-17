export type AiRole = "system" | "user" | "assistant";

export type AiFinishReason = "stop" | "length" | "content_filter" | "unknown";

export interface AiMessage {
  readonly role: AiRole;
  readonly content: string;
}

export interface AiModelCapabilities {
  readonly streaming: boolean;
  readonly systemPrompt: boolean;
  readonly temperature: boolean;
  readonly jsonOutput: boolean;
}

export interface AiModelDefinition {
  readonly id: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly capabilities: AiModelCapabilities;
}

export interface AiModel {
  readonly providerId: string;
  readonly modelId: string;
  readonly ref: string;
  readonly displayName?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly capabilities: AiModelCapabilities;
}

export interface AiRequest {
  readonly model: string;
  readonly messages: readonly AiMessage[];
  readonly temperature?: number;
  readonly maxOutputTokens?: number;
}

export interface AiProviderUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
}

export interface AiTokenUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly source: "provider" | "estimated";
}

export interface AiCallMetadata {
  readonly providerId: string;
  readonly modelId: string;
  readonly requestId: string;
  readonly durationMs: number;
  readonly attempts: number;
}

export interface AiResponse {
  readonly id?: string;
  readonly model: string;
  readonly content: string;
  readonly finishReason: AiFinishReason;
  readonly usage: AiTokenUsage;
  readonly metadata: AiCallMetadata;
}

export type AiStreamEvent =
  | {
      readonly type: "start";
      readonly requestId: string;
      readonly model: string;
    }
  | {
      readonly type: "delta";
      readonly text: string;
    }
  | {
      readonly type: "usage";
      readonly usage: AiTokenUsage;
    }
  | {
      readonly type: "done";
      readonly finishReason: AiFinishReason;
      readonly usage: AiTokenUsage;
      readonly metadata: AiCallMetadata;
    };

export interface AiCallOptions {
  readonly signal?: AbortSignal;
  readonly requestId?: string;
}

export interface AiProviderContext {
  readonly requestId: string;
  readonly signal: AbortSignal;
}

export interface AiProviderCompletion {
  readonly id?: string;
  readonly content: string;
  readonly finishReason: AiFinishReason;
  readonly usage?: AiProviderUsage;
}

export type AiProviderStreamEvent =
  | {
      readonly type: "connected";
    }
  | {
      readonly type: "delta";
      readonly text: string;
    }
  | {
      readonly type: "finish";
      readonly finishReason: AiFinishReason;
      readonly usage?: AiProviderUsage;
    };

export interface AiProviderHealth {
  readonly status: "ok" | "degraded";
  readonly details?: unknown;
}

export interface AiProviderInfo {
  readonly id: string;
  readonly models: readonly AiModel[];
}

export interface AiService {
  listProviders(): readonly AiProviderInfo[];
  listModels(providerId?: string): readonly AiModel[];
  complete(request: AiRequest, options?: AiCallOptions): Promise<AiResponse>;
  stream(request: AiRequest, options?: AiCallOptions): AsyncIterable<AiStreamEvent>;
}
