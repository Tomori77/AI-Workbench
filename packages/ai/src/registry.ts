import type { AiProvider } from "./provider.js";
import type { AiModel, AiProviderInfo } from "./types.js";

export interface ResolvedModel {
  readonly provider: AiProvider;
  readonly model: AiModel;
}

export class AiProviderRegistry {
  private readonly providers: readonly AiProvider[];
  private readonly providerInfos: readonly AiProviderInfo[];
  private readonly modelIndex = new Map<string, ResolvedModel>();

  constructor(providers: readonly AiProvider[]) {
    const seenProviders = new Set<string>();
    const normalizedInfos: AiProviderInfo[] = [];

    for (const provider of providers) {
      const providerId = provider.id.trim();
      if (providerId.length === 0) {
        throw new Error("AI provider id must not be empty");
      }
      if (providerId !== provider.id) {
        throw new Error(`AI provider id "${provider.id}" must not contain surrounding whitespace`);
      }
      if (seenProviders.has(providerId)) {
        throw new Error(`Duplicate AI provider id "${providerId}"`);
      }
      seenProviders.add(providerId);

      const models = provider.models.map((model) => {
        validateModel(provider.id, model);
        const key = model.ref;
        if (this.modelIndex.has(key)) {
          throw new Error(`Duplicate AI model ref "${key}"`);
        }
        this.modelIndex.set(key, { provider, model });
        return model;
      });

      normalizedInfos.push({ id: provider.id, models });
    }

    this.providers = [...providers];
    this.providerInfos = normalizedInfos;
  }

  listProviders(): readonly AiProviderInfo[] {
    return this.providerInfos;
  }

  listModels(providerId?: string): readonly AiModel[] {
    if (providerId === undefined) {
      return this.providerInfos.flatMap((provider) => provider.models);
    }
    return this.providerInfos.find((provider) => provider.id === providerId)?.models ?? [];
  }

  resolveModel(ref: string): ResolvedModel | undefined {
    return this.modelIndex.get(ref);
  }

  get providersList(): readonly AiProvider[] {
    return this.providers;
  }
}

function validateModel(providerId: string, model: AiModel): void {
  if (model.providerId !== providerId) {
    throw new Error(
      `AI model "${model.ref}" belongs to provider "${model.providerId}" instead of "${providerId}"`,
    );
  }
  if (model.modelId.trim().length === 0) {
    throw new Error(`AI provider "${providerId}" has a model with an empty id`);
  }
  const expectedRef = `${model.providerId}:${model.modelId}`;
  if (model.ref !== expectedRef) {
    throw new Error(`AI model ref "${model.ref}" must match providerId:modelId ("${expectedRef}")`);
  }
}
