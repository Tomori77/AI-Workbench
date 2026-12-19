import { z } from "zod";

export const AI_SETTINGS_PROVIDER_ID = "deepseek" as const;
export const AI_SETTINGS_DEFAULT_BASE_URL = "https://api.deepseek.com";
export const AI_SETTINGS_DEFAULT_MODELS = ["deepseek-chat"] as const;
export const AI_SETTINGS_MAX_MODELS = 20;

export const aiSettingsProviderSchema = z.literal(AI_SETTINGS_PROVIDER_ID);

export const aiSettingsBaseUrlSchema = z
  .string()
  .trim()
  .min(1, "Base URL is required")
  .max(512, "Base URL is too long")
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return (
          (url.protocol === "http:" || url.protocol === "https:") &&
          url.username.length === 0 &&
          url.password.length === 0 &&
          url.search.length === 0 &&
          url.hash.length === 0
        );
      } catch {
        return false;
      }
    },
    { message: "Base URL must be an http(s) URL without credentials, query or fragment" },
  );

export const aiSettingsModelsSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1, "Model id must not be blank")
      .max(128, "Model id is too long")
      .refine((value) => !/\s/.test(value), { message: "Model id must not contain whitespace" }),
  )
  .min(1, "At least one model is required")
  .max(AI_SETTINGS_MAX_MODELS, "Too many models")
  .superRefine((models, context) => {
    const seen = new Set<string>();
    models.forEach((model, index) => {
      const key = model.toLowerCase();
      if (seen.has(key)) {
        context.addIssue({
          code: "custom",
          path: [index],
          message: "Model ids must be unique",
        });
        return;
      }
      seen.add(key);
    });
  });

export const aiSettingsUpdateRequestSchema = z
  .object({
    apiKey: z.string().trim().min(1, "API key must not be blank").max(4096).optional(),
    baseUrl: aiSettingsBaseUrlSchema.optional(),
    models: aiSettingsModelsSchema.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.apiKey !== undefined || value.baseUrl !== undefined || value.models !== undefined,
    { message: "At least one setting is required" },
  );
export type AiSettingsUpdateRequest = z.infer<typeof aiSettingsUpdateRequestSchema>;

export const aiSettingsStatusSchema = z.object({
  provider: aiSettingsProviderSchema,
  configured: z.boolean(),
  baseUrl: z.string().min(1),
  models: z.array(z.string().min(1)),
  updatedAt: z.string().nullable(),
  needsReconfiguration: z.boolean().optional(),
});
export type AiSettingsStatus = z.infer<typeof aiSettingsStatusSchema>;
