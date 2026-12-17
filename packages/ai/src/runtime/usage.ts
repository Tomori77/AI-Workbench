import type { AiMessage, AiProviderUsage, AiTokenUsage } from "../types.js";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

export function parseProviderUsage(raw: unknown): AiProviderUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const { inputTokens, outputTokens, totalTokens } = raw;
  if (
    !isValidNonNegativeInteger(inputTokens) ||
    !isValidNonNegativeInteger(outputTokens) ||
    !isValidNonNegativeInteger(totalTokens)
  ) {
    return undefined;
  }
  if (totalTokens !== inputTokens + outputTokens) {
    return undefined;
  }
  return { inputTokens, outputTokens, totalTokens };
}

export function estimateTextTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

export function messagesToInputText(messages: readonly AiMessage[]): string {
  return messages.map((message) => message.content).join("\n");
}

export function estimateUsage(inputText: string, outputText: string): AiTokenUsage {
  const inputTokens = estimateTextTokens(inputText);
  const outputTokens = estimateTextTokens(outputText);
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    source: "estimated",
  };
}

/**
 * Uses provider-reported usage only when all three fields are valid; otherwise
 * estimates all fields so provider and estimated values are never mixed.
 */
export function normalizeUsage(raw: unknown, inputText: string, outputText: string): AiTokenUsage {
  const providerUsage = parseProviderUsage(raw);
  if (providerUsage === undefined) {
    return estimateUsage(inputText, outputText);
  }
  return {
    inputTokens: providerUsage.inputTokens,
    outputTokens: providerUsage.outputTokens,
    totalTokens: providerUsage.totalTokens,
    source: "provider",
  };
}
