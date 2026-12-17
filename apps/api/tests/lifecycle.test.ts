import { ModuleRegistry, defineModule, type ModuleDefinition } from "@ai-os/core";
import { createLogger } from "@ai-os/logger";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  ApiLifecycle,
  DEFAULT_SHUTDOWN_GRACE_MS,
  closeHttpServer,
  type HttpServerLike,
} from "../src/lifecycle.js";

const logger = createLogger({ name: "api-lifecycle-test", level: "silent" });

describe("ApiLifecycle", () => {
  it("runs lifecycle phases and shuts down in server, modules, database order idempotently", async () => {
    const events: string[] = [];
    const lifecycleRef: { current?: ApiLifecycle } = {};
    const registry = new ModuleRegistry({ logger });
    const modules: readonly ModuleDefinition<unknown>[] = [
      defineModule({
        id: "demo",
        name: "Demo",
        version: "1.0.0",
        register: () => {
          events.push(`register:${lifecycleRef.current?.state ?? "unset"}`);
        },
        createRoutes: () => {
          events.push(`routes:${lifecycleRef.current?.state ?? "unset"}`);
          return new Hono();
        },
        start: () => {
          events.push(`start:${lifecycleRef.current?.state ?? "unset"}`);
        },
        stop: () => {
          events.push("module:stop");
        },
      }),
    ];
    const database = {
      close: vi.fn(async () => {
        events.push("database:close");
      }),
    };

    const lifecycle = new ApiLifecycle({
      logger,
      database,
      registry,
      modules,
      createApp: () => new Hono(),
      startHttp: async () => {
        events.push(`http:${lifecycleRef.current?.state ?? "unset"}`);
        return {
          close: (callback?: (error?: Error) => void) => {
            events.push("server:close");
            callback?.();
          },
        };
      },
      shutdownGraceMs: 50,
      forceCloseWaitMs: 10,
    });
    lifecycleRef.current = lifecycle;

    await lifecycle.start();
    expect(lifecycle.state).toBe("running");

    await lifecycle.shutdown("test");
    expect(lifecycle.state).toBe("stopped");
    await lifecycle.shutdown("again");
    expect(lifecycle.state).toBe("stopped");

    expect(events).toEqual([
      "register:initializing",
      "routes:mountingRoutes",
      "start:startingModules",
      "http:startingHttp",
      "server:close",
      "module:stop",
      "database:close",
    ]);
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("cleans up and stays failed when initialize fails", async () => {
    const registry = new ModuleRegistry({ logger });
    const database = { close: vi.fn(async () => undefined) };
    const stop = vi.fn();
    const startHttp = vi.fn(async (): Promise<HttpServerLike> => ({
      close: (callback?: (error?: Error) => void) => callback?.(),
    }));
    const lifecycle = new ApiLifecycle({
      logger,
      database,
      registry,
      modules: [
        defineModule({
          id: "broken",
          name: "Broken",
          version: "1.0.0",
          register: () => {
            throw new Error("init failed");
          },
          stop,
        }),
      ],
      createApp: () => new Hono(),
      startHttp,
    });

    await expect(lifecycle.start()).rejects.toThrow("init failed");
    expect(lifecycle.state).toBe("failed");
    expect(database.close).toHaveBeenCalledTimes(1);
    expect(startHttp).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();

    await lifecycle.shutdown("after-failure");
    expect(lifecycle.state).toBe("failed");
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("cleans up and stays failed when route mounting fails", async () => {
    const registry = new ModuleRegistry({ logger });
    const database = { close: vi.fn(async () => undefined) };
    const start = vi.fn();
    const stop = vi.fn();
    const startHttp = vi.fn(async (): Promise<HttpServerLike> => ({
      close: (callback?: (error?: Error) => void) => callback?.(),
    }));
    const lifecycle = new ApiLifecycle({
      logger,
      database,
      registry,
      modules: [
        defineModule({
          id: "routes-fail",
          name: "Routes Fail",
          version: "1.0.0",
          start,
          stop,
          createRoutes: () => {
            throw new Error("route mount failed");
          },
        }),
      ],
      createApp: () => new Hono(),
      startHttp,
    });

    await expect(lifecycle.start()).rejects.toThrow("route mount failed");
    expect(lifecycle.state).toBe("failed");
    expect(start).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(startHttp).not.toHaveBeenCalled();
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("preserves original error and cleans up when module start fails", async () => {
    const registry = new ModuleRegistry({ logger });
    const database = { close: vi.fn(async () => undefined) };
    const stop = vi.fn();
    const startHttp = vi.fn(async (): Promise<HttpServerLike> => ({
      close: (callback?: (error?: Error) => void) => callback?.(),
    }));
    const lifecycle = new ApiLifecycle({
      logger,
      database,
      registry,
      modules: [
        defineModule({
          id: "start-fail",
          name: "Start Fail",
          version: "1.0.0",
          start: () => {
            throw new Error("start failed");
          },
          stop,
        }),
      ],
      createApp: () => new Hono(),
      startHttp,
    });

    await expect(lifecycle.start()).rejects.toThrow("start failed");
    expect(lifecycle.state).toBe("failed");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(startHttp).not.toHaveBeenCalled();
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("continues cleanup after HTTP start failure even when cleanup steps fail", async () => {
    const registry = new ModuleRegistry({ logger });
    const database = {
      close: vi.fn(async () => {
        throw new Error("database close failed");
      }),
    };
    const stop = vi.fn(() => {
      throw new Error("module stop failed");
    });
    const startHttp = vi.fn(async (): Promise<HttpServerLike> => {
      throw new Error("http start failed");
    });
    const lifecycle = new ApiLifecycle({
      logger,
      database,
      registry,
      modules: [
        defineModule({
          id: "running",
          name: "Running",
          version: "1.0.0",
          start: () => undefined,
          stop,
        }),
      ],
      createApp: () => new Hono(),
      startHttp,
    });

    await expect(lifecycle.start()).rejects.toThrow("http start failed");
    expect(lifecycle.state).toBe("failed");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("continues shutdown when server close and module stop fail", async () => {
    const registry = new ModuleRegistry({ logger });
    const database = { close: vi.fn(async () => undefined) };
    const stop = vi.fn(() => {
      throw new Error("module stop failed");
    });
    const server: HttpServerLike = {
      close: (callback?: (error?: Error) => void) => {
        callback?.(new Error("server close failed"));
      },
    };
    const lifecycle = new ApiLifecycle({
      logger,
      database,
      registry,
      modules: [
        defineModule({
          id: "mod",
          name: "Mod",
          version: "1.0.0",
          start: () => undefined,
          stop,
        }),
      ],
      createApp: () => new Hono(),
      startHttp: async () => server,
      shutdownGraceMs: 50,
      forceCloseWaitMs: 10,
    });

    await lifecycle.start();
    await expect(lifecycle.shutdown("test")).resolves.toBeUndefined();
    expect(lifecycle.state).toBe("stopped");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(database.close).toHaveBeenCalledTimes(1);
  });
});

describe("closeHttpServer", () => {
  it("uses the default 10 second grace period", () => {
    expect(DEFAULT_SHUTDOWN_GRACE_MS).toBe(10_000);
  });

  it("closes without force-close when connections finish within grace", async () => {
    const closeAllConnections = vi.fn();
    const server: HttpServerLike = {
      close: (callback?: (error?: Error) => void) => {
        callback?.();
      },
      closeAllConnections,
    };

    const result = await closeHttpServer(server, {
      logger,
      graceMs: 50,
      forceCloseWaitMs: 10,
    });

    expect(result).toEqual({ outcome: "closed", forced: false });
    expect(closeAllConnections).not.toHaveBeenCalled();
  });

  it("uses closeAllConnections after grace timeout", async () => {
    let callback: ((error?: Error) => void) | undefined;
    const closeAllConnections = vi.fn(() => {
      callback?.();
    });
    const server: HttpServerLike = {
      close: (cb?: (error?: Error) => void) => {
        callback = cb;
      },
      closeAllConnections,
    };

    const result = await closeHttpServer(server, {
      logger,
      graceMs: 5,
      forceCloseWaitMs: 5,
    });

    expect(result.outcome).toBe("forced");
    expect(result.method).toBe("closeAllConnections");
    expect(closeAllConnections).toHaveBeenCalledTimes(1);
  });

  it("falls back to closeIdleConnections and bounds the wait", async () => {
    const closeIdleConnections = vi.fn();
    const server: HttpServerLike = {
      close: () => undefined,
      closeIdleConnections,
    };

    const result = await closeHttpServer(server, {
      logger,
      graceMs: 5,
      forceCloseWaitMs: 5,
    });

    expect(result.outcome).toBe("timeout");
    expect(result.method).toBe("closeIdleConnections");
    expect(result.forced).toBe(true);
    expect(closeIdleConnections).toHaveBeenCalledTimes(1);
  });

  it("continues when no forced-close capability exists", async () => {
    const server: HttpServerLike = {
      close: () => undefined,
    };

    const result = await closeHttpServer(server, {
      logger,
      graceMs: 5,
      forceCloseWaitMs: 5,
    });

    expect(result.outcome).toBe("timeout");
    expect(result.method).toBe("none");
    expect(result.forced).toBe(false);
  });
});
