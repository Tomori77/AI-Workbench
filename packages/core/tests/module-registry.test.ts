import { createLogger } from "@ai-os/logger";
import { describe, expect, it, vi } from "vitest";
import {
  createServiceToken,
  defineModule,
  ModuleRegistry,
  ServiceContainer,
  type ModuleDefinition,
} from "../src/index.js";

const logger = createLogger({ name: "core-test", level: "silent" });

describe("ServiceContainer", () => {
  it("provides and resolves typed services", () => {
    const token = createServiceToken<{ answer: number }>("answer");
    const container = new ServiceContainer();
    container.provide("module-a", token, { answer: 42 });
    expect(container.resolve(token, "module-a")).toEqual({ answer: 42 });
    expect(container.has(token, "module-a")).toBe(true);
    expect(container.list()).toEqual(["answer"]);
  });

  it("rejects duplicate registration", () => {
    const token = createServiceToken<string>("duplicate");
    const container = new ServiceContainer();
    container.provide("module-a", token, "first");
    expect(() => container.provide("module-b", token, "second")).toThrow(
      'Service "duplicate" is already provided',
    );
  });

  it("throws when resolving an unregistered token", () => {
    const token = createServiceToken<string>("missing");
    const container = new ServiceContainer();
    expect(() => container.resolve(token, "module-a")).toThrow(
      'Service "missing" is not registered',
    );
  });

  it("rejects empty token ids", () => {
    expect(() => createServiceToken<string>("   ")).toThrow("Service token id must not be empty");
  });
});

describe("ModuleRegistry", () => {
  it("registers modules in dependency order", async () => {
    const calls: string[] = [];
    const modules: ModuleDefinition[] = [
      defineModule({
        id: "app",
        name: "App",
        version: "1.0.0",
        dependsOn: ["feature"],
        register: () => {
          calls.push("app");
        },
      }),
      defineModule({
        id: "feature",
        name: "Feature",
        version: "1.0.0",
        dependsOn: ["core"],
        register: () => {
          calls.push("feature");
        },
      }),
      defineModule({
        id: "core",
        name: "Core",
        version: "1.0.0",
        register: () => {
          calls.push("core");
        },
      }),
    ];

    const registry = new ModuleRegistry({ logger });
    await registry.register(modules);

    expect(calls).toEqual(["core", "feature", "app"]);
    expect(registry.list().map((module) => module.id)).toEqual(["core", "feature", "app"]);
    expect(registry.get("feature")).toMatchObject({
      name: "Feature",
      version: "1.0.0",
      dependsOn: ["core"],
    });
  });

  it("shares services between modules through the context", async () => {
    const sourceToken = createServiceToken<{ name: string }>("source");
    const greetingToken = createServiceToken<string>("greeting");
    const provider = defineModule({
      id: "provider",
      name: "Provider",
      version: "1.0.0",
      register: (context) => {
        context.provide(sourceToken, { name: "world" });
      },
    });
    const consumer = defineModule({
      id: "consumer",
      name: "Consumer",
      version: "1.0.0",
      dependsOn: ["provider"],
      register: (context) => {
        const source = context.resolve(sourceToken);
        context.provide(greetingToken, `hello ${source.name}`);
      },
    });

    const registry = new ModuleRegistry({ logger });
    // Intentionally passed in reverse order: dependency order must be resolved.
    await registry.register([consumer, provider]);

    expect(registry.resolve(greetingToken, "consumer")).toBe("hello world");
    expect(registry.has(sourceToken, "consumer")).toBe(true);
  });

  it("supports modules without a register function", async () => {
    const registry = new ModuleRegistry({ logger });
    await registry.register([
      defineModule({ id: "metadata-only", name: "Metadata Only", version: "0.1.0" }),
    ]);
    expect(registry.list()).toHaveLength(1);
  });

  it("rejects duplicate module ids", async () => {
    const registry = new ModuleRegistry({ logger });
    const duplicate = defineModule({ id: "dup", name: "Dup", version: "1.0.0" });
    await expect(registry.register([duplicate, duplicate])).rejects.toThrow(
      'Duplicate module id "dup"',
    );
  });

  it("rejects unknown dependencies", async () => {
    const registry = new ModuleRegistry({ logger });
    const module = defineModule({
      id: "app",
      name: "App",
      version: "1.0.0",
      dependsOn: ["missing"],
    });
    await expect(registry.register([module])).rejects.toThrow(
      'Module "app" depends on unknown module "missing"',
    );
  });

  it("rejects circular dependencies", async () => {
    const registry = new ModuleRegistry({ logger });
    const a = defineModule({ id: "a", name: "A", version: "1.0.0", dependsOn: ["b"] });
    const b = defineModule({ id: "b", name: "B", version: "1.0.0", dependsOn: ["a"] });
    await expect(registry.register([a, b])).rejects.toThrow(
      "Circular module dependency detected: a -> b -> a",
    );
  });

  it("rejects self dependencies", async () => {
    const registry = new ModuleRegistry({ logger });
    const module = defineModule({
      id: "selfish",
      name: "Selfish",
      version: "1.0.0",
      dependsOn: ["selfish"],
    });
    await expect(registry.register([module])).rejects.toThrow(
      'Module "selfish" cannot depend on itself',
    );
  });

  it("does not register any module when validation fails", async () => {
    const register = vi.fn();
    const registry = new ModuleRegistry({ logger });
    const valid = defineModule({ id: "valid", name: "Valid", version: "1.0.0", register });
    const invalid = defineModule({
      id: "invalid",
      name: "Invalid",
      version: "1.0.0",
      dependsOn: ["missing"],
    });
    await expect(registry.register([valid, invalid])).rejects.toThrow(
      'depends on unknown module "missing"',
    );
    expect(register).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(0);
  });

  it("rejects registering modules more than once", async () => {
    const registry = new ModuleRegistry({ logger });
    await registry.register([defineModule({ id: "once", name: "Once", version: "1.0.0" })]);
    await expect(registry.register([])).rejects.toThrow("Modules have already been registered");
  });
});
