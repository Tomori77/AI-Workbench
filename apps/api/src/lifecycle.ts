import type { ModuleDefinition, ModuleRegistry } from "@ai-os/core";
import type { Logger } from "@ai-os/logger";
import type { Hono } from "hono";

export type ApiLifecycleState =
  | "idle"
  | "initializing"
  | "initialized"
  | "mountingRoutes"
  | "routesMounted"
  | "startingModules"
  | "modulesStarted"
  | "startingHttp"
  | "running"
  | "stopping"
  | "stopped"
  | "failed";

export interface HttpServerLike {
  close(callback?: (error?: Error) => void): unknown;
  closeAllConnections?: () => void;
  closeIdleConnections?: () => void;
}

export const DEFAULT_SHUTDOWN_GRACE_MS = 10_000;
export const DEFAULT_FORCE_CLOSE_WAIT_MS = 1_000;

export type ForcedCloseMethod = "closeAllConnections" | "closeIdleConnections" | "none";

export interface CloseHttpServerOptions {
  readonly logger: Logger;
  readonly graceMs?: number;
  readonly forceCloseWaitMs?: number;
}

export interface HttpServerCloseResult {
  readonly outcome: "closed" | "forced" | "timeout" | "error";
  readonly forced: boolean;
  readonly method?: ForcedCloseMethod;
  readonly error?: unknown;
}

function waitForTimeout(ms: number): { promise: Promise<"timeout">; cancel: () => void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), ms);
    if (typeof timer === "object" && timer !== null && "unref" in timer) {
      (timer as { unref: () => void }).unref();
    }
  });

  return {
    promise,
    cancel: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    },
  };
}

async function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | "timeout"> {
  const timeout = waitForTimeout(ms);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    timeout.cancel();
  }
}

export async function closeHttpServer(
  server: HttpServerLike,
  options: CloseHttpServerOptions,
): Promise<HttpServerCloseResult> {
  const { logger } = options;
  const graceMs = options.graceMs ?? DEFAULT_SHUTDOWN_GRACE_MS;
  const forceCloseWaitMs = options.forceCloseWaitMs ?? DEFAULT_FORCE_CLOSE_WAIT_MS;

  let closeError: unknown;
  let closeThrew = false;
  let closeSettled = false;
  const closePromise = new Promise<"closed">((resolve) => {
    try {
      server.close((error?: Error) => {
        if (error !== undefined) {
          closeError = error;
        }
        closeSettled = true;
        resolve("closed");
      });
    } catch (error) {
      closeError = error;
      closeThrew = true;
      closeSettled = true;
      resolve("closed");
    }
  });

  const firstResult = await raceWithTimeout(closePromise, graceMs);
  if (firstResult === "closed") {
    if (closeError !== undefined) {
      logger.warn({ err: closeError }, "HTTP server close completed with an error");
    }
    return closeThrew
      ? { outcome: "error", forced: false, error: closeError }
      : { outcome: "closed", forced: false };
  }

  logger.warn({ graceMs }, "HTTP server close timed out; attempting forced close");

  let method: ForcedCloseMethod = "none";
  try {
    if (typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
      method = "closeAllConnections";
    } else if (typeof server.closeIdleConnections === "function") {
      server.closeIdleConnections();
      method = "closeIdleConnections";
      logger.warn(
        "HTTP server only supports closeIdleConnections; active connections may remain open",
      );
    } else {
      logger.warn(
        "HTTP server does not expose a supported forced-close capability; continuing shutdown",
      );
    }
  } catch (error) {
    logger.warn({ err: error, method }, "HTTP server forced close failed");
  }

  if (method !== "none") {
    logger.info({ method }, "HTTP server forced-close capability invoked");
  }

  if (closeSettled) {
    if (closeError !== undefined) {
      logger.warn({ err: closeError }, "HTTP server close completed with an error");
    }
    return method === "none"
      ? { outcome: "closed", forced: false, method }
      : { outcome: "forced", forced: true, method };
  }

  const secondResult = await raceWithTimeout(closePromise, forceCloseWaitMs);
  if (secondResult === "closed") {
    if (closeError !== undefined) {
      logger.warn({ err: closeError }, "HTTP server close completed with an error");
    }
    return method === "none"
      ? { outcome: "closed", forced: false, method }
      : { outcome: "forced", forced: true, method };
  }

  logger.warn(
    { method, forceCloseWaitMs },
    "HTTP server close still pending after forced close; continuing shutdown",
  );
  return { outcome: "timeout", forced: method !== "none", method };
}

export interface ApiLifecycleDependencies {
  readonly logger: Logger;
  readonly database: { close(): Promise<void> };
  readonly registry: ModuleRegistry;
  readonly modules: readonly ModuleDefinition<unknown>[];
  readonly createApp: () => Hono;
  readonly startHttp: (app: Hono) => Promise<HttpServerLike>;
  readonly shutdownGraceMs?: number;
  readonly forceCloseWaitMs?: number;
}

export class ApiLifecycle {
  private readonly logger: Logger;
  private readonly database: { close(): Promise<void> };
  private readonly registry: ModuleRegistry;
  private readonly modules: readonly ModuleDefinition<unknown>[];
  private readonly createApp: () => Hono;
  private readonly startHttp: (app: Hono) => Promise<HttpServerLike>;
  private readonly shutdownGraceMs?: number;
  private readonly forceCloseWaitMs?: number;
  private _state: ApiLifecycleState = "idle";
  private server?: HttpServerLike;
  private shutdownPromise?: Promise<void>;
  private closeServerPromise?: Promise<void>;
  private stopModulesPromise?: Promise<void>;
  private closeDatabasePromise?: Promise<void>;

  constructor(dependencies: ApiLifecycleDependencies) {
    this.logger = dependencies.logger;
    this.database = dependencies.database;
    this.registry = dependencies.registry;
    this.modules = dependencies.modules;
    this.createApp = dependencies.createApp;
    this.startHttp = dependencies.startHttp;
    this.shutdownGraceMs = dependencies.shutdownGraceMs;
    this.forceCloseWaitMs = dependencies.forceCloseWaitMs;
  }

  get state(): ApiLifecycleState {
    return this._state;
  }

  async start(): Promise<void> {
    if (this._state !== "idle") {
      throw new Error(`API lifecycle cannot start in state "${this._state}"`);
    }

    this._state = "initializing";
    try {
      await this.registry.initialize(this.modules);
      this._state = "initialized";

      this._state = "mountingRoutes";
      const app = this.createApp();
      this.registry.mountRoutes(app);
      this._state = "routesMounted";

      this._state = "startingModules";
      await this.registry.start();
      this._state = "modulesStarted";

      this._state = "startingHttp";
      this.server = await this.startHttp(app);
      this._state = "running";
    } catch (error) {
      const failedPhase = this._state;
      this.logger.error({ err: error, phase: failedPhase }, "API startup failed");
      try {
        await this.cleanupResources();
      } catch (cleanupError) {
        this.logger.error({ err: cleanupError, phase: failedPhase }, "API startup cleanup failed");
      }
      this._state = "failed";
      throw error;
    }
  }

  async shutdown(reason = "shutdown"): Promise<void> {
    if (this._state === "stopped" || this._state === "failed") {
      return;
    }
    if (this.shutdownPromise !== undefined) {
      return this.shutdownPromise;
    }
    if (this._state !== "running") {
      this.logger.warn(
        { state: this._state },
        "shutdown requested before API is running; ignoring",
      );
      return;
    }

    this._state = "stopping";
    this.logger.info({ reason }, "shutting down API server");
    this.shutdownPromise = this.runShutdown();
    return this.shutdownPromise;
  }

  private async runShutdown(): Promise<void> {
    try {
      await this.cleanupResources();
    } catch (error) {
      this.logger.error({ err: error }, "API shutdown cleanup failed");
    } finally {
      this._state = "stopped";
      this.logger.info("API shutdown complete");
    }
  }

  private async cleanupResources(): Promise<void> {
    await this.closeServerOnce();
    await this.stopModulesOnce();
    await this.closeDatabaseOnce();
  }

  private closeServerOnce(): Promise<void> {
    if (this.closeServerPromise !== undefined) {
      return this.closeServerPromise;
    }

    const server = this.server;
    if (server === undefined) {
      return Promise.resolve();
    }

    this.closeServerPromise = closeHttpServer(server, {
      logger: this.logger,
      ...(this.shutdownGraceMs !== undefined ? { graceMs: this.shutdownGraceMs } : {}),
      ...(this.forceCloseWaitMs !== undefined ? { forceCloseWaitMs: this.forceCloseWaitMs } : {}),
    })
      .then((result) => {
        this.logger.info({ result }, "HTTP server close result");
      })
      .catch((error: unknown) => {
        this.logger.error({ err: error }, "HTTP server close failed");
      });

    return this.closeServerPromise;
  }

  private stopModulesOnce(): Promise<void> {
    if (this.stopModulesPromise !== undefined) {
      return this.stopModulesPromise;
    }

    this.stopModulesPromise = (async () => {
      if (this.registry.state !== "started") {
        return;
      }
      try {
        await this.registry.stop();
      } catch (error) {
        this.logger.error({ err: error }, "module stop failed during API cleanup");
      }
    })();

    return this.stopModulesPromise;
  }

  private closeDatabaseOnce(): Promise<void> {
    if (this.closeDatabasePromise !== undefined) {
      return this.closeDatabasePromise;
    }

    this.closeDatabasePromise = (async () => {
      try {
        await this.database.close();
      } catch (error) {
        this.logger.error({ err: error }, "database close failed during API cleanup");
      }
    })();

    return this.closeDatabasePromise;
  }
}
