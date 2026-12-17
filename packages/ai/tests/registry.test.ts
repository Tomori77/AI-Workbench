import { describe, expect, it } from "vitest";
import { AiProviderRegistry } from "../src/registry.js";
import { makeModel, createFakeProvider } from "./helpers/fake-provider.js";

describe("AiProviderRegistry", () => {
  it("registers static providers and discovers models by provider and ref", () => {
    const modelA = makeModel("alpha");
    const modelB = makeModel("alpha", { modelId: "second" });
    const modelC = makeModel("beta");
    const registry = new AiProviderRegistry([
      createFakeProvider({ id: "alpha", models: [modelA, modelB] }),
      createFakeProvider({ id: "beta", models: [modelC] }),
    ]);

    expect(registry.listProviders().map((provider) => provider.id)).toEqual(["alpha", "beta"]);
    expect(registry.listModels().map((model) => model.ref)).toEqual([
      "alpha:test-model",
      "alpha:second",
      "beta:test-model",
    ]);
    expect(registry.listModels("alpha").map((model) => model.ref)).toEqual([
      "alpha:test-model",
      "alpha:second",
    ]);
    expect(registry.listModels("missing")).toEqual([]);
    expect(registry.resolveModel("beta:test-model")?.provider.id).toBe("beta");
    expect(registry.resolveModel("beta:test-model")?.model).toEqual(modelC);
    expect(registry.resolveModel("missing:model")).toBeUndefined();
  });

  it("rejects duplicate provider ids", () => {
    const provider = createFakeProvider({ id: "dup" });
    expect(() => new AiProviderRegistry([provider, provider])).toThrow(
      'Duplicate AI provider id "dup"',
    );
  });

  it("rejects inconsistent model provider and ref values", () => {
    const wrongProvider = makeModel("other");
    expect(
      () =>
        new AiProviderRegistry([createFakeProvider({ id: "provider-a", models: [wrongProvider] })]),
    ).toThrow('belongs to provider "other" instead of "provider-a"');

    const wrongRef = { ...makeModel("provider-a"), ref: "provider-a:other" };
    expect(
      () => new AiProviderRegistry([createFakeProvider({ id: "provider-a", models: [wrongRef] })]),
    ).toThrow("must match providerId:modelId");
  });

  it("rejects duplicate model refs across providers", () => {
    const model = makeModel("provider-a");
    expect(
      () =>
        new AiProviderRegistry([
          createFakeProvider({ id: "provider-a", models: [model] }),
          createFakeProvider({ id: "provider-a", models: [model] }),
        ]),
    ).toThrow('Duplicate AI provider id "provider-a"');

    const duplicated = makeModel("provider-a", { modelId: "same" });
    expect(
      () =>
        new AiProviderRegistry([
          createFakeProvider({ id: "provider-a", models: [duplicated, duplicated] }),
        ]),
    ).toThrow('Duplicate AI model ref "provider-a:same"');
  });

  it("rejects empty provider ids", () => {
    expect(() => new AiProviderRegistry([createFakeProvider({ id: "   " })])).toThrow(
      "AI provider id must not be empty",
    );
  });
});
