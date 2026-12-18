import { z } from "zod";
import { apiErrorCodeSchema } from "./errors.js";

export const aiRoleSchema = z.enum(["system", "user", "assistant"]);
export type AiRole = z.infer<typeof aiRoleSchema>;

export const aiFinishReasonSchema = z.enum(["stop", "length", "content_filter", "unknown"]);
export type AiFinishReason = z.infer<typeof aiFinishReasonSchema>;

export const aiUsageSourceSchema = z.enum(["provider", "estimated"]);
export type AiUsageSource = z.infer<typeof aiUsageSourceSchema>;

export const aiModelRefSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => {
      const separator = value.indexOf(":");
      return separator > 0 && separator < value.length - 1 && !/\s/.test(value);
    },
    { message: "Model ref must use providerId:modelId format" },
  );

export interface AiChatLimits {
  readonly maxMessages: number;
  readonly maxMessageLength: number;
  readonly maxTotalLength: number;
  readonly maxRequestBytes: number;
}

export const DEFAULT_AI_CHAT_LIMITS: AiChatLimits = {
  maxMessages: 50,
  maxMessageLength: 16_000,
  maxTotalLength: 64_000,
  maxRequestBytes: 128 * 1024,
};

export const aiModelCapabilitiesSchema = z.object({
  streaming: z.boolean(),
  systemPrompt: z.boolean(),
  temperature: z.boolean(),
  jsonOutput: z.boolean(),
});
export type AiModelCapabilities = z.infer<typeof aiModelCapabilitiesSchema>;

export const aiProviderSchema = z.object({
  id: z.string().min(1),
});
export type AiProviderSummary = z.infer<typeof aiProviderSchema>;

export const aiProviderListResponseSchema = z.object({
  configured: z.boolean(),
  providers: z.array(aiProviderSchema),
});
export type AiProviderListResponse = z.infer<typeof aiProviderListResponseSchema>;

export const aiModelSchema = z
  .object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    ref: aiModelRefSchema,
    displayName: z.string().min(1).optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutputTokens: z.number().int().positive().optional(),
    capabilities: aiModelCapabilitiesSchema,
  })
  .refine((model) => model.ref === `${model.providerId}:${model.modelId}`, {
    message: "Model ref must equal providerId:modelId",
    path: ["ref"],
  });
export type AiModelSummary = z.infer<typeof aiModelSchema>;

export const aiModelListResponseSchema = z.object({
  configured: z.boolean(),
  models: z.array(aiModelSchema),
});
export type AiModelListResponse = z.infer<typeof aiModelListResponseSchema>;

export const aiChatMessageSchema = z.object({
  role: aiRoleSchema,
  content: z
    .string()
    .min(1)
    .max(DEFAULT_AI_CHAT_LIMITS.maxMessageLength)
    .refine((value) => value.trim().length > 0, {
      message: "Message content must not be blank",
    }),
});
export type AiChatMessage = z.infer<typeof aiChatMessageSchema>;

// Wire contract intentionally stays independent of @ai-os/ai to avoid a dependency
// cycle; apps/api maps explicitly between these schemas and the internal AI types.

export const aiChatResponseSchema = z.object({
  id: z.string().min(1).optional(),
  model: z.string().min(1),
  content: z.string(),
  finishReason: aiFinishReasonSchema,
  usage: z.object({
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    totalTokens: z.number().int().nonnegative(),
    source: aiUsageSourceSchema,
  }),
  metadata: z.object({
    providerId: z.string().min(1),
    modelId: z.string().min(1),
    requestId: z.string().min(1),
    durationMs: z.number().nonnegative(),
    attempts: z.number().int().positive(),
  }),
});
export type AiChatResponse = z.infer<typeof aiChatResponseSchema>;

export function createAiChatRequestSchema(
  overrides: Partial<
    Pick<AiChatLimits, "maxMessages" | "maxMessageLength" | "maxTotalLength">
  > = {},
) {
  const limits = { ...DEFAULT_AI_CHAT_LIMITS, ...overrides };
  const messageSchema = aiChatMessageSchema.extend({
    content: z
      .string()
      .min(1)
      .max(limits.maxMessageLength)
      .refine((value) => value.trim().length > 0, {
        message: "Message content must not be blank",
      }),
  });

  return z
    .object({
      model: aiModelRefSchema,
      messages: z.array(messageSchema).min(1).max(limits.maxMessages),
      temperature: z.number().min(0).optional(),
      maxOutputTokens: z.number().int().positive().optional(),
      stream: z.boolean().default(false),
    })
    .superRefine((request, context) => {
      const totalLength = request.messages.reduce(
        (sum, message) => sum + message.content.length,
        0,
      );
      if (totalLength > limits.maxTotalLength) {
        context.addIssue({
          code: "custom",
          path: ["messages"],
          message: `Total message content must not exceed ${limits.maxTotalLength} characters`,
        });
      }
    });
}

export const aiChatRequestSchema = createAiChatRequestSchema();
export type AiChatRequest = z.infer<typeof aiChatRequestSchema>;

export const aiSseStartEventSchema = z.object({
  type: z.literal("start"),
  requestId: z.string().min(1),
  model: z.string().min(1),
});
export type AiSseStartEvent = z.infer<typeof aiSseStartEventSchema>;

export const aiSseDeltaEventSchema = z.object({
  type: z.literal("delta"),
  text: z.string(),
});
export type AiSseDeltaEvent = z.infer<typeof aiSseDeltaEventSchema>;

export const aiSseUsageEventSchema = z.object({
  type: z.literal("usage"),
  usage: aiChatResponseSchema.shape.usage,
});
export type AiSseUsageEvent = z.infer<typeof aiSseUsageEventSchema>;

export const aiSseDoneEventSchema = z.object({
  type: z.literal("done"),
  finishReason: aiFinishReasonSchema,
  usage: aiChatResponseSchema.shape.usage,
  metadata: aiChatResponseSchema.shape.metadata,
});
export type AiSseDoneEvent = z.infer<typeof aiSseDoneEventSchema>;

export const aiSseErrorEventSchema = z.object({
  type: z.literal("error"),
  error: z.object({
    code: apiErrorCodeSchema,
    message: z.string().min(1),
  }),
});
export type AiSseErrorEvent = z.infer<typeof aiSseErrorEventSchema>;

export const aiSseEventSchema = z.discriminatedUnion("type", [
  aiSseStartEventSchema,
  aiSseDeltaEventSchema,
  aiSseUsageEventSchema,
  aiSseDoneEventSchema,
  aiSseErrorEventSchema,
]);
export type AiSseEvent = z.infer<typeof aiSseEventSchema>;
