import type {
  AiModel,
  AiProviderCompletion,
  AiProviderContext,
  AiProviderHealth,
  AiProviderStreamEvent,
  AiRequest,
} from "./types.js";

export interface AiProvider {
  readonly id: string;
  readonly models: readonly AiModel[];
  start?(): Promise<void>;
  stop?(): Promise<void>;
  healthCheck?(): Promise<AiProviderHealth>;
  complete(
    request: AiRequest,
    model: AiModel,
    context: AiProviderContext,
  ): Promise<AiProviderCompletion>;
  stream(
    request: AiRequest,
    model: AiModel,
    context: AiProviderContext,
  ): AsyncIterable<AiProviderStreamEvent>;
}
