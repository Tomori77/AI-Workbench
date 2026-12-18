import {
  AI_MODULE_ID,
  aiServiceToken,
  createAiModule,
  inspectAiModuleConfig,
  type AiModuleConfigInspection,
  type AiService,
} from "@ai-os/ai";
import type { ModuleDefinition, ModuleRegistry } from "@ai-os/core/runtime";

export interface AiIntegrationLogger {
  info(details: Record<string, unknown>, message: string): void;
  warn(details: Record<string, unknown>, message: string): void;
}

export interface PreparedAiModules {
  readonly inspection: AiModuleConfigInspection;
  readonly modules: readonly ModuleDefinition<unknown>[];
  readonly enabled: boolean;
}

/**
 * Classify AI config and append the AI module only when configuration is complete and valid.
 * Invalid configuration is logged with field paths only, never raw config values or secrets.
 */
export function prepareAiModules(
  env: Record<string, string | undefined>,
  baseModules: readonly ModuleDefinition<unknown>[],
  logger: AiIntegrationLogger,
): PreparedAiModules {
  const inspection = inspectAiModuleConfig(env);

  if (inspection.status === "configured") {
    logger.info({ aiModule: "configured" }, "AI module enabled");
    return {
      inspection,
      modules: [...baseModules, createAiModule()],
      enabled: true,
    };
  }

  if (inspection.status === "invalid") {
    logger.warn(
      {
        aiModule: "invalid",
        fields: inspection.issues.map((issue) => issue.path),
      },
      "AI module disabled: invalid configuration",
    );
  } else {
    logger.info(
      { aiModule: "unconfigured", reason: inspection.reason },
      "AI module disabled: not configured",
    );
  }

  return { inspection, modules: baseModules, enabled: false };
}

export function resolveAiService(
  registry: ModuleRegistry,
  prepared: PreparedAiModules,
): AiService | undefined {
  if (!prepared.enabled) {
    return undefined;
  }
  return registry.resolve(aiServiceToken, AI_MODULE_ID);
}
