import {
  AI_MODULE_ID,
  aiServiceToken,
  inspectAiModuleConfig,
  type AiModuleConfigInspection,
} from "@ai-os/ai";
import { ModuleRegistry, defineModule, type ModuleDefinition } from "@ai-os/core/runtime";
import { createLogger } from "@ai-os/logger";
import { describe, expect, it } from "vitest";
import {
  prepareAiModules,
  resolveAiService,
  type AiIntegrationLogger,
} from "../src/ai-integration.js";

const baseModule = defineModule({
  id: "base",
  name: "Base",
  version: "0.1.0",
});

const validModels = [
  {
    id: "test-model",
    capabilities: {
      streaming: true,
      systemPrompt: true,
      temperature: true,
      jsonOutput: false,
    },
  },
];

function createRecordingLogger(): {
  logger: AiIntegrationLogger;
  infos: Array<{ details: Record<string, unknown>; message: string }>;
  warns: Array<{ details: Record<string, unknown>; message: string }>;
} {
  const infos: Array<{ details: Record<string, unknown>; message: string }> = [];
  const warns: Array<{ details: Record<string, unknown>; message: string }> = [];
  return {
    logger: {
      info: (details, message) => {
        infos.push({ details, message });
      },
      warn: (details, message) => {
        warns.push({ details, message });
      },
    },
    infos,
    warns,
  };
}

describe("prepareAiModules", () => {
  it("skips the AI module and logs unconfigured status", () => {
    const recording = createRecordingLogger();

    const prepared = prepareAiModules(
      { DEEPSEEK_API_KEY: "", WORKBENCH_PASSWORD_HASH: "must-not-be-logged" },
      [baseModule],
      recording.logger,
    );

    expect(prepared.enabled).toBe(false);
    expect(prepared.inspection).toEqual({
      status: "unconfigured",
      reason: "missing_api_key_and_models",
    });
    expect(prepared.modules).toEqual([baseModule]);
    expect(recording.warns).toHaveLength(0);
    expect(recording.infos).toEqual([
      {
        details: { aiModule: "unconfigured", reason: "missing_api_key_and_models" },
        message: "AI module disabled: not configured",
      },
    ]);
    expect(JSON.stringify(recording.infos)).not.toContain("must-not-be-logged");
  });

  it("appends the AI module and logs configured status without secrets", () => {
    const recording = createRecordingLogger();
    const secret = "test-api-key";

    const prepared = prepareAiModules(
      {
        DEEPSEEK_API_KEY: secret,
        DEEPSEEK_MODELS: JSON.stringify(validModels),
      },
      [baseModule],
      recording.logger,
    );

    expect(prepared.enabled).toBe(true);
    expect(prepared.inspection).toEqual({ status: "configured" });
    expect(prepared.modules.map((module) => module.id)).toEqual(["base", AI_MODULE_ID]);
    expect(recording.warns).toHaveLength(0);
    expect(recording.infos).toEqual([
      {
        details: { aiModule: "configured" },
        message: "AI module enabled",
      },
    ]);
    expect(JSON.stringify(recording.infos)).not.toContain(secret);
  });

  it("skips the AI module and logs sanitized warning for invalid config", () => {
    const recording = createRecordingLogger();
    const secret = "test-secret-key";

    const prepared = prepareAiModules(
      {
        DEEPSEEK_API_KEY: secret,
        DEEPSEEK_MODELS: "not-json",
        DEEPSEEK_BASE_URL: "ftp://invalid.example",
      },
      [baseModule],
      recording.logger,
    );

    expect(prepared.enabled).toBe(false);
    expect(prepared.inspection.status).toBe("invalid");
    expect(prepared.modules).toEqual([baseModule]);
    expect(recording.infos).toHaveLength(0);
    expect(recording.warns).toHaveLength(1);
    expect(recording.warns[0]?.details).toEqual({
      aiModule: "invalid",
      fields: expect.arrayContaining(["DEEPSEEK_MODELS", "DEEPSEEK_BASE_URL"]),
    });
    const serialized = JSON.stringify(recording.warns);
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain("not-json");
    expect(serialized).not.toContain("ftp://invalid.example");
  });
});

describe("resolveAiService", () => {
  it("resolves the AI service after ModuleRegistry initialization and returns undefined when disabled", async () => {
    const logger = createLogger({ name: "ai-integration-test", level: "silent" });
    const baseModules: readonly ModuleDefinition<unknown>[] = [baseModule];
    const configuredEnv = {
      DEEPSEEK_API_KEY: "test-api-key",
      DEEPSEEK_MODELS: JSON.stringify(validModels),
    };
    const configuredRegistry = new ModuleRegistry({ logger, env: configuredEnv });
    const configured = prepareAiModules(configuredEnv, baseModules, logger);
    await configuredRegistry.initialize(configured.modules);

    const service = resolveAiService(configuredRegistry, configured);
    expect(service).toBeDefined();
    expect(service?.listModels().map((model) => model.ref)).toEqual(["deepseek:test-model"]);
    expect(configuredRegistry.resolve(aiServiceToken, AI_MODULE_ID)).toBe(service);
    await configuredRegistry.start();
    await configuredRegistry.stop();

    const unconfiguredRegistry = new ModuleRegistry({ logger, env: {} });
    const unconfigured = prepareAiModules({}, baseModules, logger);
    await unconfiguredRegistry.initialize(unconfigured.modules);
    expect(resolveAiService(unconfiguredRegistry, unconfigured)).toBeUndefined();
    expect(inspectAiModuleConfig({})).toEqual<AiModuleConfigInspection>({
      status: "unconfigured",
      reason: "missing_api_key_and_models",
    });
  });
});
