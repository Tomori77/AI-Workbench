import type { AiProvider } from "../../src/provider.js";
import type {
  AiModel,
  AiProviderCompletion,
  AiProviderContext,
  AiProviderHealth,
  AiProviderStreamEvent,
  AiRequest,
  AiStreamEvent,
} from "../../src/types.js";

export function makeModel(providerId = "fake", overrides: Partial<AiModel> = {}): AiModel {
  const modelId = overrides.modelId ?? "test-model";
  return {
    providerId,
    modelId,
    ref: `${providerId}:${modelId}`,
    displayName: overrides.displayName ?? "Test Model",
    contextWindow: overrides.contextWindow ?? 8192,
    maxOutputTokens: overrides.maxOutputTokens ?? 1024,
    capabilities: overrides.capabilities ?? {
      streaming: true,
      systemPrompt: true,
      temperature: true,
      jsonOutput: false,
    },
  };
}

export async function* streamFromEvents(
  events: readonly AiProviderStreamEvent[],
): AsyncGenerator<AiProviderStreamEvent> {
  for (const event of events) {
    yield event;
  }
}

export interface FakeProviderOptions {
  readonly id?: string;
  readonly models?: readonly AiModel[];
  readonly complete?: (
    request: AiRequest,
    model: AiModel,
    context: AiProviderContext,
  ) => Promise<AiProviderCompletion>;
  readonly stream?: (
    request: AiRequest,
    model: AiModel,
    context: AiProviderContext,
  ) => AsyncIterable<AiProviderStreamEvent>;
  readonly start?: () => Promise<void>;
  readonly stop?: () => Promise<void>;
  readonly healthCheck?: () => Promise<AiProviderHealth>;
}

export function createFakeProvider(options: FakeProviderOptions = {}): AiProvider {
  const id = options.id ?? "fake";
  return {
    id,
    models: options.models ?? [makeModel(id)],
    ...(options.start !== undefined ? { start: options.start } : {}),
    ...(options.stop !== undefined ? { stop: options.stop } : {}),
    ...(options.healthCheck !== undefined ? { healthCheck: options.healthCheck } : {}),
    complete:
      options.complete ??
      (async () => ({
        content: "ok",
        finishReason: "stop",
      })),
    stream:
      options.stream ??
      (() =>
        streamFromEvents([
          { type: "connected" },
          { type: "delta", text: "ok" },
          { type: "finish", finishReason: "stop" },
        ])),
  };
}

export async function collectStream(
  iterable: AsyncIterable<AiStreamEvent>,
): Promise<AiStreamEvent[]> {
  const events: AiStreamEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}

export async function collectProviderStream(
  iterable: AsyncIterable<AiProviderStreamEvent>,
): Promise<AiProviderStreamEvent[]> {
  const events: AiProviderStreamEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}
