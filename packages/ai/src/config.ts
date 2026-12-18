import { z } from "zod";
import type { AiModelDefinition } from "./types.js";

export const DEFAULT_AI_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_AI_STREAM_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_AI_MAX_RETRIES = 2;

export const aiModelDefinitionSchema = z.object({
  id: z.string().trim().min(1),
  displayName: z.string().trim().min(1).optional(),
  contextWindow: z.number().int().positive().optional(),
  maxOutputTokens: z.number().int().positive().optional(),
  capabilities: z.object({
    streaming: z.boolean(),
    systemPrompt: z.boolean(),
    temperature: z.boolean(),
    jsonOutput: z.boolean(),
  }),
});

const modelDefinitionsSchema = z.array(aiModelDefinitionSchema).superRefine((models, context) => {
  const seenIds = new Map<string, number>();
  models.forEach((model, index) => {
    const normalizedId = model.id.trim().toLowerCase();
    if (seenIds.has(normalizedId)) {
      context.addIssue({
        code: "custom",
        path: [index, "id"],
        message: `Duplicate model id "${model.id}" (case-insensitive, surrounding whitespace ignored)`,
      });
      return;
    }
    seenIds.set(normalizedId, index);
  });
});

const optionalTrimmedStringSchema = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined) {
      return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const optionalBaseUrlSchema = optionalTrimmedStringSchema.refine(
  (value) => value === undefined || /^https?:\/\/\S+$/i.test(value),
  {
    message: "DEEPSEEK_BASE_URL must start with http:// or https://",
  },
);

const modelsJsonSchema = z
  .string()
  .optional()
  .transform((value, context) => {
    if (value === undefined || value.trim().length === 0) {
      return undefined;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      context.addIssue({
        code: "custom",
        message: "DEEPSEEK_MODELS must be valid JSON",
      });
      return undefined;
    }

    const result = modelDefinitionsSchema.safeParse(parsed);
    if (!result.success) {
      for (const issue of result.error.issues) {
        context.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
        });
      }
      return undefined;
    }
    return result.data;
  });

export const aiModuleConfigSchema = z.object({
  DEEPSEEK_API_KEY: optionalTrimmedStringSchema,
  DEEPSEEK_BASE_URL: optionalBaseUrlSchema,
  DEEPSEEK_MODELS: modelsJsonSchema,
  AI_REQUEST_TIMEOUT_MS: z.coerce.number().int().positive().default(DEFAULT_AI_REQUEST_TIMEOUT_MS),
  AI_STREAM_IDLE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(DEFAULT_AI_STREAM_IDLE_TIMEOUT_MS),
  AI_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(DEFAULT_AI_MAX_RETRIES),
});

export type AiModuleConfig = z.infer<typeof aiModuleConfigSchema>;
export type AiModuleConfigInput = z.input<typeof aiModuleConfigSchema>;

export type AiModuleConfigUnconfiguredReason =
  "missing_api_key" | "missing_models" | "missing_api_key_and_models";

export interface AiModuleConfigIssue {
  readonly path: string;
  readonly message: string;
}

export type AiModuleConfigInspection =
  | {
      readonly status: "unconfigured";
      readonly reason: AiModuleConfigUnconfiguredReason;
    }
  | { readonly status: "configured" }
  | { readonly status: "invalid"; readonly issues: readonly AiModuleConfigIssue[] };

/**
 * Classify AI configuration with the same rules used by createAiModule().
 * Invalid config is reported without exposing raw values or config objects.
 */
export function inspectAiModuleConfig(
  env: Record<string, string | undefined>,
): AiModuleConfigInspection {
  const parsed = aiModuleConfigSchema.safeParse(env);
  if (!parsed.success) {
    return {
      status: "invalid",
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)",
        message: issue.message,
      })),
    };
  }

  const hasApiKey = parsed.data.DEEPSEEK_API_KEY !== undefined;
  const hasModels = (parsed.data.DEEPSEEK_MODELS?.length ?? 0) > 0;

  if (hasApiKey && hasModels) {
    return { status: "configured" };
  }
  if (!hasApiKey && !hasModels) {
    return { status: "unconfigured", reason: "missing_api_key_and_models" };
  }
  return {
    status: "unconfigured",
    reason: hasApiKey ? "missing_models" : "missing_api_key",
  };
}

export function parseDeepSeekModels(value: string | undefined): AiModelDefinition[] {
  const result = modelsJsonSchema.safeParse(value);
  if (!result.success) {
    throw new Error(result.error.issues.map((issue) => issue.message).join("; "));
  }
  return result.data ?? [];
}
