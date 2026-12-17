import { createLogger } from "@ai-os/logger";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ModuleConfigError,
  ModuleLifecycleError,
  ModuleRegistry,
  ServiceAccessDeniedError,
  ServiceContainer,
  createServiceToken,
  defineModule,
} from "../src/index.js";

const logger = createLogger({ name: "core-module-system-test", level: "silent" });

describe("ServiceContainer ownership and permissions", () => {
  it("allows own, dependency-closure and global services only", () => {
    const token = createServiceToken<string>("secret");
    const globalToken = createServiceToken<string>("global");
    const container = new ServiceContainer();
    container.provide("provider", token, "secret-value");
    container.registerGlobal(globalToken, "global-value");
    container.setModuleDependencies("consumer", ["provider"]);
    container.setModuleDependencies("transitive", ["consumer"]);
    container.setModuleDependencies("unrelated", []);

    expect(container.resolve(token, "provider")).toBe("secret-value");
    expect(container.resolve(token, "consumer")).toBe("secret-value");
    expect(container.resolve(token, "transitive")).toBe("secret-value");
    expect(container.has(token, "transitive")).toBe(true);
    expect(container.resolve(globalToken, "unrelated")).toBe("global-value");
    expect(container.has(globalToken, "unrelated")).toBe(true);

    expect(() => container.resolve(token, "unrelated")).toThrow(ServiceAccessDeniedError);
    expect(container.has(token, "unrelated")).toBe(false);
  });

  it("requires a requesterId for resolve and has", () => {
    const token = createServiceToken<string>("owned");
    const container = new ServiceContainer();
    container.provide("owner", token, "value");

    expect(() => container.resolve(token, "   ")).toThrow("requesterId is required");
    expect(() => container.has(token, "")).toThrow("requesterId is required");
  });

  it("rejects duplicate token ids even across owners", () => {
    const token = createServiceToken<string>("dup");
    const container = new ServiceContainer();
    container.registerGlobal(token, "global");

    expect(() => container.provide("module", token, "module")).toThrow(
      'Service "dup" is already provided',
    );
  });

  it("removes module-owned services during rollback without removing globals", () => {
    const owned = createServiceToken<string>("owned");
    const global = createServiceToken<string>("global");
    const container = new ServiceContainer();
    container.provide("module-a", owned, "owned");
    container.registerGlobal(global, "global");

    container.removeOwnedBy("module-a");

    expect(container.has(owned, "module-a")).toBe(false);
    expect(container.has(global, "module-a")).toBe(true);
  });
});

describe("ModuleRegistry service isolation", () => {
  it("grants only dependency-closure access through ModuleContext", async () => {
    const secret = createServiceToken<string>("secret");
    const global = createServiceToken<string>("global");
    const seen: string[] = [];

    const provider = defineModule({
      id: "provider",
      name: "Provider",
      version: "1.0.0",
      register: (context) => {
        context.provide(secret, "s3cr3t");
      },
    });
    const consumer = defineModule({
      id: "consumer",
      name: "Consumer",
      version: "1.0.0",
      dependsOn: ["provider"],
      register: (context) => {
        seen.push(context.resolve(secret));
        seen.push(context.resolve(global));
      },
    });
    const transitive = defineModule({
      id: "transitive",
      name: "Transitive",
      version: "1.0.0",
      dependsOn: ["consumer"],
      register: (context) => {
        seen.push(context.resolve(secret));
      },
    });
    const unrelated = defineModule({
      id: "unrelated",
      name: "Unrelated",
      version: "1.0.0",
      register: (context) => {
        expect(context.has(secret)).toBe(false);
        expect(() => context.resolve(secret)).toThrow(ServiceAccessDeniedError);
      },
    });

    const registry = new ModuleRegistry({ logger });
    registry.registerGlobalService(global, "g");
    await registry.initialize([transitive, consumer, provider, unrelated]);

    expect(seen).toEqual(["s3cr3t", "g", "s3cr3t"]);
    expect(registry.has(secret, "transitive")).toBe(true);
    expect(registry.has(secret, "unrelated")).toBe(false);
    expect(() => registry.resolve(secret, "unrelated")).toThrow(ServiceAccessDeniedError);
  });

  it("does not expose global registration or raw env through ModuleContext", async () => {
    let contextKeys: string[] = [];
    const registry = new ModuleRegistry({ logger, env: { SECRET: "hidden" } });
    await registry.initialize([
      defineModule({
        id: "mod",
        name: "Mod",
        version: "1.0.0",
        register: (context) => {
          contextKeys = Object.keys(context);
        },
      }),
    ]);

    expect(contextKeys).not.toContain("registerGlobalService");
    expect(contextKeys).not.toContain("env");
  });

  it("allows global service registration only before initialization", async () => {
    const token = createServiceToken<string>("global-late");
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([]);

    expect(() => registry.registerGlobalService(token, "late")).toThrow(ModuleLifecycleError);
  });
});

describe("ModuleRegistry lifecycle", () => {
  it("enforces legal lifecycle transitions", async () => {
    const registry = new ModuleRegistry({ logger });

    await expect(registry.start()).rejects.toThrow(ModuleLifecycleError);
    await expect(registry.stop()).rejects.toThrow(ModuleLifecycleError);
    await expect(registry.checkHealth()).rejects.toThrow(ModuleLifecycleError);
    expect(() => registry.mountRoutes(new Hono())).toThrow(ModuleLifecycleError);

    await registry.initialize([]);
    expect(registry.state).toBe("initialized");
    await expect(registry.initialize([])).rejects.toThrow(ModuleLifecycleError);
    await expect(registry.stop()).rejects.toThrow(ModuleLifecycleError);

    await registry.start();
    expect(registry.state).toBe("started");
    await expect(registry.start()).rejects.toThrow(ModuleLifecycleError);
    await expect(registry.initialize([])).rejects.toThrow(ModuleLifecycleError);

    await registry.stop();
    expect(registry.state).toBe("stopped");
    await expect(registry.stop()).rejects.toThrow(ModuleLifecycleError);
    await expect(registry.start()).rejects.toThrow(ModuleLifecycleError);
  });

  it("starts in dependency order and stops in reverse order", async () => {
    const calls: string[] = [];
    const module = (id: string, dependsOn?: string[]) =>
      defineModule({
        id,
        name: id,
        version: "1.0.0",
        ...(dependsOn !== undefined ? { dependsOn } : {}),
        start: () => {
          calls.push(`start:${id}`);
        },
        stop: () => {
          calls.push(`stop:${id}`);
        },
      });

    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      module("app", ["feature"]),
      module("feature", ["core"]),
      module("core"),
    ]);

    expect(registry.getModuleState("app")).toBe("registered");
    await registry.start();
    expect(registry.getModuleState("app")).toBe("started");
    await registry.stop();
    expect(registry.getModuleState("app")).toBe("stopped");
    expect(calls).toEqual([
      "start:core",
      "start:feature",
      "start:app",
      "stop:app",
      "stop:feature",
      "stop:core",
    ]);
  });

  it("rolls back started modules in reverse order when start fails", async () => {
    const calls: string[] = [];
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({
        id: "a",
        name: "A",
        version: "1.0.0",
        start: () => {
          calls.push("start:a");
        },
        stop: () => {
          calls.push("stop:a");
        },
      }),
      defineModule({
        id: "b",
        name: "B",
        version: "1.0.0",
        start: () => {
          calls.push("start:b");
        },
        stop: () => {
          calls.push("stop:b");
        },
      }),
      defineModule({
        id: "c",
        name: "C",
        version: "1.0.0",
        start: () => {
          calls.push("start:c");
          throw new Error("boom");
        },
        stop: () => {
          calls.push("stop:c");
        },
      }),
    ]);

    await expect(registry.start()).rejects.toThrow("boom");
    expect(calls).toEqual(["start:a", "start:b", "start:c", "stop:c", "stop:b", "stop:a"]);
    expect(registry.state).toBe("failed");
    expect(registry.getModuleState("a")).toBe("stopped");
    expect(registry.getModuleState("b")).toBe("stopped");
    expect(registry.getModuleState("c")).toBe("failed");
    await expect(registry.stop()).rejects.toThrow(ModuleLifecycleError);
  });

  it("continues rollback when the failed module cleanup also fails", async () => {
    const calls: string[] = [];
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({
        id: "a",
        name: "A",
        version: "1.0.0",
        start: () => {
          calls.push("start:a");
        },
        stop: () => {
          calls.push("stop:a");
        },
      }),
      defineModule({
        id: "b",
        name: "B",
        version: "1.0.0",
        start: () => {
          calls.push("start:b");
        },
        stop: () => {
          calls.push("stop:b");
        },
      }),
      defineModule({
        id: "c",
        name: "C",
        version: "1.0.0",
        start: () => {
          calls.push("start:c");
          throw new Error("original start error");
        },
        stop: () => {
          calls.push("stop:c");
          throw new Error("cleanup failed");
        },
      }),
    ]);

    await expect(registry.start()).rejects.toThrow("original start error");
    expect(calls).toEqual(["start:a", "start:b", "start:c", "stop:c", "stop:b", "stop:a"]);
    expect(registry.state).toBe("failed");
    expect(registry.getModuleState("a")).toBe("stopped");
    expect(registry.getModuleState("b")).toBe("stopped");
    expect(registry.getModuleState("c")).toBe("failed");
  });

  it("continues stopping other modules when one stop fails", async () => {
    const calls: string[] = [];
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({
        id: "a",
        name: "A",
        version: "1.0.0",
        start: () => undefined,
        stop: () => {
          calls.push("stop:a");
        },
      }),
      defineModule({
        id: "b",
        name: "B",
        version: "1.0.0",
        start: () => undefined,
        stop: () => {
          calls.push("stop:b");
          throw new Error("b failed");
        },
      }),
      defineModule({
        id: "c",
        name: "C",
        version: "1.0.0",
        start: () => undefined,
        stop: () => {
          calls.push("stop:c");
        },
      }),
    ]);

    await registry.start();
    await expect(registry.stop()).rejects.toThrow(/b failed/);
    expect(calls).toEqual(["stop:c", "stop:b", "stop:a"]);
    expect(registry.state).toBe("failed");
    expect(registry.getModuleState("a")).toBe("stopped");
    expect(registry.getModuleState("b")).toBe("failed");
    expect(registry.getModuleState("c")).toBe("stopped");
  });

  it("cleans up partial registrations when initialization fails", async () => {
    const tokenA = createServiceToken<string>("a-service");
    const tokenB = createServiceToken<string>("b-service");
    const registerC = vi.fn();
    const registry = new ModuleRegistry({ logger });

    await expect(
      registry.initialize([
        defineModule({
          id: "a",
          name: "A",
          version: "1.0.0",
          register: (context) => {
            context.provide(tokenA, "a");
          },
        }),
        defineModule({
          id: "b",
          name: "B",
          version: "1.0.0",
          register: (context) => {
            context.provide(tokenB, "b");
            throw new Error("register failed");
          },
        }),
        defineModule({
          id: "c",
          name: "C",
          version: "1.0.0",
          register: registerC,
        }),
      ]),
    ).rejects.toThrow("register failed");

    expect(registerC).not.toHaveBeenCalled();
    expect(registry.list()).toHaveLength(0);
    expect(registry.state).toBe("idle");
    expect(registry.has(tokenA, "a")).toBe(false);
    expect(registry.has(tokenB, "b")).toBe(false);

    await registry.initialize([defineModule({ id: "retry", name: "Retry", version: "1.0.0" })]);
    expect(registry.list().map((module) => module.id)).toEqual(["retry"]);
  });
});

describe("ModuleRegistry configuration isolation", () => {
  it("validates and injects only each module's own config", async () => {
    const seen: Record<string, unknown> = {};
    const registry = new ModuleRegistry({
      logger,
      env: { MODULE_A_PORT: "3001", MODULE_B_NAME: "beta", SECRET: "nope" },
    });

    await registry.initialize([
      defineModule({
        id: "module-a",
        name: "A",
        version: "1.0.0",
        configSchema: z.object({ MODULE_A_PORT: z.coerce.number() }),
        register: (context) => {
          const port: number = context.config.MODULE_A_PORT;
          seen["a"] = context.config;
          expect(port).toBe(3001);
          expect(context.config).toEqual({ MODULE_A_PORT: 3001 });
          expect(Object.isFrozen(context.config)).toBe(true);
          expect("env" in context).toBe(false);
        },
      }),
      defineModule({
        id: "module-b",
        name: "B",
        version: "1.0.0",
        configSchema: z.object({ MODULE_B_NAME: z.string().default("default") }),
        register: (context) => {
          seen["b"] = context.config;
        },
      }),
    ]);

    expect(seen).toEqual({
      a: { MODULE_A_PORT: 3001 },
      b: { MODULE_B_NAME: "beta" },
    });
  });

  it("fails initialization before registering when config is invalid", async () => {
    const register = vi.fn();
    const registry = new ModuleRegistry({ logger, env: {} });

    await expect(
      registry.initialize([
        defineModule({
          id: "needs-config",
          name: "Needs Config",
          version: "1.0.0",
          configSchema: z.object({ REQUIRED: z.string() }),
          register,
        }),
      ]),
    ).rejects.toThrow(ModuleConfigError);

    expect(register).not.toHaveBeenCalled();
    expect(registry.state).toBe("idle");
    expect(registry.list()).toHaveLength(0);
  });

  it("injects an empty frozen config when no schema is declared", async () => {
    let config: unknown;
    const registry = new ModuleRegistry({ logger, env: { SECRET: "hidden" } });

    await registry.initialize([
      defineModule({
        id: "plain",
        name: "Plain",
        version: "1.0.0",
        register: (context) => {
          config = context.config;
        },
      }),
    ]);

    expect(config).toEqual({});
    expect(Object.isFrozen(config)).toBe(true);
  });
});

describe("ModuleRegistry routes", () => {
  it("mounts module routes under /api/v1/<routePrefix>", async () => {
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({
        id: "bookmarks",
        name: "Bookmarks",
        version: "1.0.0",
        routePrefix: "bm",
        createRoutes: () => {
          const routes = new Hono();
          routes.get("/", (context) => context.json({ ok: true }));
          return routes;
        },
      }),
    ]);

    const app = new Hono();
    registry.mountRoutes(app);
    const response = await app.request("/api/v1/bm");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  });

  it("rejects repeated mountRoutes without recreating routes", async () => {
    let createRoutesCalls = 0;
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({
        id: "once",
        name: "Once",
        version: "1.0.0",
        createRoutes: () => {
          createRoutesCalls += 1;
          return new Hono();
        },
      }),
    ]);

    const app = new Hono();
    registry.mountRoutes(app);
    expect(createRoutesCalls).toBe(1);

    expect(() => registry.mountRoutes(app)).toThrow("Module routes have already been mounted");
    expect(createRoutesCalls).toBe(1);
  });

  it("does not mark routes mounted when the first mount fails", async () => {
    let shouldFail = true;
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({
        id: "first",
        name: "First",
        version: "1.0.0",
        createRoutes: () => {
          const routes = new Hono();
          routes.get("/", (context) => context.json({ ok: true }));
          return routes;
        },
      }),
      defineModule({
        id: "second",
        name: "Second",
        version: "1.0.0",
        createRoutes: () => {
          if (shouldFail) {
            throw new Error("route creation failed");
          }
          return new Hono();
        },
      }),
    ]);

    const app = new Hono();
    expect(() => registry.mountRoutes(app)).toThrow("route creation failed");
    expect(app.routes).toHaveLength(0);

    shouldFail = false;
    expect(() => registry.mountRoutes(app)).not.toThrow();
    expect((await app.request("/api/v1/first")).status).toBe(200);
    expect(() => registry.mountRoutes(app)).toThrow("Module routes have already been mounted");
  });

  it("rejects duplicate route prefixes during initialize before register", async () => {
    const firstRegister = vi.fn();
    const secondRegister = vi.fn();
    const registry = new ModuleRegistry({ logger });

    await expect(
      registry.initialize([
        defineModule({
          id: "first",
          name: "First",
          version: "1.0.0",
          routePrefix: "shared",
          register: firstRegister,
        }),
        defineModule({
          id: "second",
          name: "Second",
          version: "1.0.0",
          routePrefix: "/shared/",
          register: secondRegister,
        }),
      ]),
    ).rejects.toThrow('Duplicate route prefix "shared"');

    expect(firstRegister).not.toHaveBeenCalled();
    expect(secondRegister).not.toHaveBeenCalled();
    expect(registry.state).toBe("idle");
  });

  it("rejects the reserved system route prefix from module ids and normalized prefixes", async () => {
    const cases = [
      { id: "system", name: "System" },
      { id: "custom", name: "Custom", routePrefix: " /system/ " },
      { id: "custom-slash", name: "Custom Slash", routePrefix: "/system" },
      { id: "custom-trailing", name: "Custom Trailing", routePrefix: "system/" },
    ];

    for (const testCase of cases) {
      const register = vi.fn();
      const registry = new ModuleRegistry({ logger });
      await expect(
        registry.initialize([
          defineModule({
            id: testCase.id,
            name: testCase.name,
            version: "1.0.0",
            ...(testCase.routePrefix !== undefined ? { routePrefix: testCase.routePrefix } : {}),
            register,
          }),
        ]),
      ).rejects.toThrow('Route prefix "system" is reserved');

      expect(register).not.toHaveBeenCalled();
      expect(registry.state).toBe("idle");
    }
  });
});

describe("ModuleRegistry health checks", () => {
  it("aggregates ok, degraded and thrown health checks", async () => {
    const registry = new ModuleRegistry({ logger });
    await registry.initialize([
      defineModule({ id: "healthy", name: "Healthy", version: "1.0.0" }),
      defineModule({
        id: "degraded",
        name: "Degraded",
        version: "1.0.0",
        healthCheck: () => ({ status: "degraded", details: { reason: "cache" } }),
      }),
      defineModule({
        id: "broken",
        name: "Broken",
        version: "1.0.0",
        healthCheck: () => {
          throw new Error("db down");
        },
      }),
    ]);

    await expect(registry.checkHealth()).resolves.toEqual({
      healthy: { status: "ok" },
      degraded: { status: "degraded", details: { reason: "cache" } },
      broken: { status: "degraded", details: { message: "db down" } },
    });
  });

  it("rejects health checks before initialization", async () => {
    const registry = new ModuleRegistry({ logger });
    await expect(registry.checkHealth()).rejects.toThrow(ModuleLifecycleError);
  });
});

describe("ModuleRegistry compatibility", () => {
  it("keeps register() as an initialize alias for legacy callers", async () => {
    const registry = new ModuleRegistry({ logger });
    await registry.register([defineModule({ id: "legacy", name: "Legacy", version: "0.1.0" })]);

    expect(registry.state).toBe("initialized");
    expect(registry.list().map((module) => module.id)).toEqual(["legacy"]);
  });
});
