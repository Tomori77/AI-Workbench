import { createLogger } from "@ai-os/logger";
import {
  ModuleRegistry,
  ServiceAccessDeniedError,
  defineModule,
  type ModuleDefinition,
} from "@ai-os/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { aiServiceToken, createAiModule } from "../src/index.js";
import type { AiService } from "../src/types.js";

const logger = createLogger({ name: "ai-module-test", level: "silent" });

const configuredModels = [
  {
    id: "custom-configured-model",
    displayName: "Custom Model",
    contextWindow: 8192,
    maxOutputTokens: 2048,
    capabilities: {
      streaming: true,
      systemPrompt: true,
      temperature: true,
      jsonOutput: false,
    },
  },
];

function createConsumer(): {
  readonly module: ModuleDefinition;
  readonly getService: () => AiService;
} {
  let service: AiService | undefined;
  const module = defineModule({
    id: "consumer",
    name: "Consumer",
    version: "1.0.0",
    dependsOn: ["ai"],
    register(context) {
      service = context.resolve(aiServiceToken);
    },
  });
  return {
    module,
    getService: () => {
      if (service === undefined) {
        throw new Error("consumer has not resolved the AI service");
      }
      return service;
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("createAiModule", () => {
  it("degrades without API key: no providers, no models, degraded health, CONFIG on calls", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("network must not be called");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const consumer = createConsumer();
    const registry = new ModuleRegistry({ logger, env: {} });
    await registry.initialize([createAiModule(), consumer.module]);
    await registry.start();

    const service = consumer.getService();
    expect(service.listProviders()).toEqual([]);
    expect(service.listModels()).toEqual([]);
    expect(await registry.checkHealth()).toMatchObject({
      ai: { status: "degraded", details: { reason: "not_configured" } },
    });

    await expect(
      service.complete({
        model: "deepseek:anything",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({
      code: "CONFIG",
      metadata: { attempts: 0 },
    });
    expect(() =>
      service.stream({
        model: "deepseek:anything",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).toThrow(expect.objectContaining({ code: "CONFIG" }));
    expect(fetchSpy).not.toHaveBeenCalled();

    await registry.stop();
    expect(registry.state).toBe("stopped");
  });

  it("registers models from config, provides service to dependents and checks health locally", async () => {
    const fetchSpy = vi.fn(async () => {
      throw new Error("health must not call the network");
    });
    vi.stubGlobal("fetch", fetchSpy);

    const consumer = createConsumer();
    const registry = new ModuleRegistry({
      logger,
      env: {
        DEEPSEEK_API_KEY: "test-api-key",
        DEEPSEEK_MODELS: JSON.stringify(configuredModels),
        AI_REQUEST_TIMEOUT_MS: "1000",
        AI_STREAM_IDLE_TIMEOUT_MS: "1000",
        AI_MAX_RETRIES: "1",
      },
    });
    await registry.initialize([createAiModule(), consumer.module]);
    await registry.start();

    const service = consumer.getService();
    expect(service.listProviders().map((provider) => provider.id)).toEqual(["deepseek"]);
    expect(service.listModels().map((model) => model.ref)).toEqual([
      "deepseek:custom-configured-model",
    ]);
    expect(service.listModels()[0]).toMatchObject({
      providerId: "deepseek",
      modelId: "custom-configured-model",
      displayName: "Custom Model",
      contextWindow: 8192,
      maxOutputTokens: 2048,
    });
    expect(JSON.stringify(service.listProviders())).not.toContain("test-api-key");

    expect(await registry.checkHealth()).toMatchObject({
      ai: { status: "ok", details: { providers: { deepseek: "ok" } } },
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(registry.resolve(aiServiceToken, "consumer")).toBe(service);
    expect(() => registry.resolve(aiServiceToken, "unrelated")).toThrow(ServiceAccessDeniedError);

    await registry.stop();
    await expect(
      service.complete({
        model: "deepseek:custom-configured-model",
        messages: [{ role: "user", content: "hi" }],
      }),
    ).rejects.toMatchObject({ code: "PROVIDER_UNAVAILABLE" });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("fails initialization with ModuleConfigError on invalid model JSON", async () => {
    const registry = new ModuleRegistry({
      logger,
      env: {
        DEEPSEEK_API_KEY: "test-api-key",
        DEEPSEEK_MODELS: "not-json",
      },
    });

    await expect(registry.initialize([createAiModule()])).rejects.toThrow(
      "Invalid configuration for module",
    );
    expect(registry.state).toBe("idle");
  });

  it("reports degraded health when key exists but no models are configured", async () => {
    const registry = new ModuleRegistry({
      logger,
      env: { DEEPSEEK_API_KEY: "test-api-key" },
    });
    await registry.initialize([createAiModule()]);
    await registry.start();

    expect(await registry.checkHealth()).toMatchObject({
      ai: { status: "degraded", details: { reason: "not_configured" } },
    });
    await registry.stop();
  });

  it("reports degraded health before start and after stopped state", async () => {
    const registry = new ModuleRegistry({ logger, env: {} });
    await registry.initialize([createAiModule()]);
    expect(await registry.checkHealth()).toMatchObject({
      ai: { status: "degraded", details: { reason: "not_configured" } },
    });
    await registry.start();
    await registry.stop();
    expect(registry.state).toBe("stopped");
  });
});
