import { createServiceToken, defineModule } from "@ai-os/core/runtime";
import type { ModuleDefinition, ModuleHealth } from "@ai-os/core/runtime";
import { aiModuleConfigSchema, type AiModuleConfig } from "./config.js";
import { createDeepSeekProvider } from "./providers/deepseek.js";
import { createAiRuntime, type AiRuntime } from "./service.js";
import type { AiService } from "./types.js";

export const AI_MODULE_ID = "ai";
export const aiServiceToken = createServiceToken<AiService>("ai.service");

export function createAiModule(): ModuleDefinition<AiModuleConfig> {
  let runtime: AiRuntime | undefined;
  let configured = false;

  return defineModule<AiModuleConfig>({
    id: AI_MODULE_ID,
    name: "AI",
    version: "0.1.0",
    description: "Unified AI provider service with DeepSeek adapter.",
    configSchema: aiModuleConfigSchema,

    register(context) {
      const config = context.config;
      const apiKey = config.DEEPSEEK_API_KEY?.trim();
      const modelDefinitions = config.DEEPSEEK_MODELS ?? [];
      const hasApiKey = apiKey !== undefined && apiKey.length > 0;

      const providers = hasApiKey
        ? [
            createDeepSeekProvider({
              apiKey,
              ...(config.DEEPSEEK_BASE_URL !== undefined
                ? { baseUrl: config.DEEPSEEK_BASE_URL }
                : {}),
              models: modelDefinitions,
            }),
          ]
        : [];

      configured = hasApiKey && modelDefinitions.length > 0;
      runtime = createAiRuntime({
        providers,
        logger: context.logger,
        configured,
        timeoutMs: config.AI_REQUEST_TIMEOUT_MS,
        streamIdleTimeoutMs: config.AI_STREAM_IDLE_TIMEOUT_MS,
        maxRetries: config.AI_MAX_RETRIES,
      });

      context.provide(aiServiceToken, runtime.service);
    },

    async start() {
      if (runtime === undefined) {
        throw new Error("AI module has not been registered");
      }
      await runtime.start();
    },

    async stop() {
      if (runtime !== undefined) {
        await runtime.stop();
      }
    },

    async healthCheck(): Promise<ModuleHealth> {
      if (runtime === undefined) {
        return { status: "degraded", details: { reason: "not_initialized" } };
      }
      if (!configured) {
        return { status: "degraded", details: { reason: "not_configured" } };
      }
      return runtime.healthCheck();
    },
  });
}
