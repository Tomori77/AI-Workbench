import type { Logger } from "@ai-os/logger";
import { API_BASE_PATH } from "@ai-os/shared";
import type { Hono } from "hono";
import type { ZodType } from "zod";
import { ServiceContainer, type ServiceToken } from "./service-container.js";

export type RegistryState =
  "idle" | "initialized" | "starting" | "started" | "stopping" | "stopped" | "failed";

export type ModuleState = "registered" | "starting" | "started" | "stopping" | "stopped" | "failed";

export interface ModuleMetadata {
  readonly id: string;
  readonly name: string;
  readonly version: string;
}

export interface ModuleHealth {
  readonly status: "ok" | "degraded";
  readonly details?: unknown;
}

/**
 * The only surface a module receives from the Core Framework.
 * Modules must access other capabilities exclusively through service tokens.
 */
export interface ModuleContext<C = Record<string, never>> {
  readonly module: ModuleMetadata;
  readonly logger: Logger;
  readonly config: Readonly<C>;
  provide<T>(token: ServiceToken<T>, service: T): void;
  resolve<T>(token: ServiceToken<T>): T;
  has(token: ServiceToken<unknown>): boolean;
}

export interface ModuleDefinition<C = Record<string, never>> {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly dependsOn?: readonly string[];
  readonly routePrefix?: string;
  readonly configSchema?: ZodType<C>;
  /** Register services, dependencies and static configuration only; do not allocate long-lived runtime resources. */
  register?(context: ModuleContext<C>): void | Promise<void>;
  /** Create long-lived runtime resources; released in stop. */
  start?(context: ModuleContext<C>): void | Promise<void>;
  /** Release runtime resources created in start. */
  stop?(context: ModuleContext<C>): void | Promise<void>;
  createRoutes?(context: ModuleContext<C>): Hono;
  healthCheck?(context: ModuleContext<C>): ModuleHealth | Promise<ModuleHealth>;
}

export function defineModule<C = Record<string, never>>(
  definition: ModuleDefinition<C>,
): ModuleDefinition<C> {
  return definition;
}

export interface RegisteredModuleInfo {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly dependsOn: readonly string[];
}

export interface ModuleRegistryOptions {
  logger: Logger;
  container?: ServiceContainer;
  env?: Record<string, string | undefined>;
}

export class ModuleLifecycleError extends Error {
  readonly action: string;
  readonly state: RegistryState;

  constructor(action: string, state: RegistryState, message?: string) {
    super(message ?? `Cannot ${action} in state "${state}"`);
    this.name = "ModuleLifecycleError";
    this.action = action;
    this.state = state;
  }
}

export class ModuleConfigError extends Error {
  readonly moduleId: string;
  readonly issues: readonly string[];

  constructor(moduleId: string, issues: readonly string[]) {
    super(
      `Invalid configuration for module "${moduleId}":\n${issues.map((issue) => `  - ${issue}`).join("\n")}`,
    );
    this.name = "ModuleConfigError";
    this.moduleId = moduleId;
    this.issues = issues;
  }
}

interface PreparedModule {
  readonly definition: ModuleDefinition<unknown>;
  readonly context: ModuleContext<unknown>;
  readonly info: RegisteredModuleInfo;
  readonly routePrefix: string;
}

interface ModuleRuntime extends PreparedModule {
  state: ModuleState;
}

const RESERVED_ROUTE_PREFIXES: ReadonlySet<string> = new Set(["system"]);

function normalizeRoutePrefix(moduleId: string, routePrefix: string | undefined): string {
  const prefix = (routePrefix ?? moduleId).trim().replace(/^\/+|\/+$/g, "");
  if (prefix.length === 0) {
    throw new Error(`Module "${moduleId}" routePrefix must not be empty`);
  }
  return prefix;
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) {
      return value;
    }
    seen.add(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child, seen);
    }
    Object.freeze(value);
  }
  return value;
}

function toRegisteredModuleInfo(module: ModuleDefinition<unknown>): RegisteredModuleInfo {
  return {
    id: module.id,
    name: module.name,
    version: module.version,
    ...(module.description !== undefined ? { description: module.description } : {}),
    dependsOn: [...(module.dependsOn ?? [])],
  };
}

export class ModuleRegistry {
  private readonly logger: Logger;
  private readonly container: ServiceContainer;
  private readonly env: Readonly<Record<string, string | undefined>>;
  private _state: RegistryState = "idle";
  private initializing = false;
  private runtimes = new Map<string, ModuleRuntime>();
  private runtimeOrder: ModuleRuntime[] = [];
  private routesMounted = false;

  constructor(options: ModuleRegistryOptions) {
    this.logger = options.logger;
    this.container = options.container ?? new ServiceContainer();
    this.env = Object.freeze({ ...(options.env ?? process.env) });
  }

  get state(): RegistryState {
    return this._state;
  }

  async register(modules: readonly ModuleDefinition<unknown>[]): Promise<void> {
    if (this._state !== "idle" || this.initializing) {
      throw new Error("Modules have already been registered");
    }
    await this.initialize(modules);
  }

  async initialize(modules: readonly ModuleDefinition<unknown>[]): Promise<void> {
    if (this._state !== "idle") {
      throw new ModuleLifecycleError("initialize modules", this._state);
    }
    if (this.initializing) {
      throw new ModuleLifecycleError(
        "initialize modules",
        this._state,
        "Module initialization is already in progress",
      );
    }

    this.initializing = true;
    const attemptedModuleIds: string[] = [];
    let dependenciesApplied = false;

    try {
      const prepared = this.prepare(modules);
      this.container.clearModuleDependencies();
      for (const module of prepared) {
        this.container.setModuleDependencies(module.info.id, module.info.dependsOn);
      }
      dependenciesApplied = true;

      const runtimes: ModuleRuntime[] = [];
      for (const module of prepared) {
        attemptedModuleIds.push(module.info.id);
        const runtime: ModuleRuntime = { ...module, state: "registered" };
        try {
          await module.definition.register?.(module.context);
        } catch (error) {
          runtime.state = "failed";
          throw error;
        }
        runtimes.push(runtime);
        this.logger.debug(
          { module: module.info.id, version: module.info.version },
          "module registered",
        );
      }

      this.runtimes = new Map(runtimes.map((runtime) => [runtime.info.id, runtime]));
      this.runtimeOrder = runtimes;
      this._state = "initialized";
    } catch (error) {
      for (const moduleId of attemptedModuleIds) {
        this.container.removeOwnedBy(moduleId);
      }
      if (dependenciesApplied) {
        this.container.clearModuleDependencies();
      }
      this.runtimes = new Map();
      this.runtimeOrder = [];
      this._state = "idle";
      this.logger.warn({ err: error }, "module initialization failed; rolled back");
      throw error;
    } finally {
      this.initializing = false;
    }
  }

  async start(): Promise<void> {
    if (this._state !== "initialized") {
      throw new ModuleLifecycleError("start modules", this._state);
    }

    this._state = "starting";
    const started: ModuleRuntime[] = [];

    try {
      for (const runtime of this.runtimeOrder) {
        runtime.state = "starting";
        try {
          await runtime.definition.start?.(runtime.context);
        } catch (error) {
          try {
            await this.rollbackStart(runtime, started);
          } catch (rollbackError) {
            this.logger.error(
              { err: rollbackError, module: runtime.info.id },
              "unexpected error while rolling back modules",
            );
          }
          this._state = "failed";
          throw error;
        }
        runtime.state = "started";
        started.push(runtime);
      }
      this._state = "started";
      this.logger.debug("modules started");
    } catch (error) {
      if (this._state === "starting") {
        this._state = "failed";
      }
      throw error;
    }
  }

  private async rollbackStart(
    failed: ModuleRuntime,
    started: readonly ModuleRuntime[],
  ): Promise<void> {
    const cleanupOrder = [failed, ...[...started].reverse()];

    for (const runtime of cleanupOrder) {
      const finalState = runtime === failed ? "failed" : "stopped";
      try {
        await this.cleanupRuntime(runtime, finalState);
      } catch (error) {
        runtime.state = "failed";
        this.logger.error(
          { err: error, module: runtime.info.id },
          "module stop failed during start rollback",
        );
      }
    }
  }

  private async cleanupRuntime(
    runtime: ModuleRuntime,
    finalState: "stopped" | "failed",
  ): Promise<void> {
    if (runtime.state !== "starting" && runtime.state !== "started") {
      return;
    }

    runtime.state = "stopping";
    try {
      await runtime.definition.stop?.(runtime.context);
    } catch (error) {
      runtime.state = "failed";
      throw error;
    }
    runtime.state = finalState;
  }

  async stop(): Promise<void> {
    if (this._state !== "started") {
      throw new ModuleLifecycleError("stop modules", this._state);
    }

    this._state = "stopping";
    const errors: Array<{ readonly moduleId: string; readonly error: unknown }> = [];

    for (const runtime of [...this.runtimeOrder].reverse()) {
      if (runtime.state !== "started") {
        continue;
      }
      runtime.state = "stopping";
      try {
        await runtime.definition.stop?.(runtime.context);
        runtime.state = "stopped";
      } catch (error) {
        runtime.state = "failed";
        errors.push({ moduleId: runtime.info.id, error });
        this.logger.error({ err: error, module: runtime.info.id }, "module stop failed");
      }
    }

    if (errors.length > 0) {
      this._state = "failed";
      const details = errors
        .map(({ moduleId, error }) => {
          const message = error instanceof Error ? error.message : String(error);
          return `${moduleId}: ${message}`;
        })
        .join("; ");
      throw new AggregateError(
        errors.map(({ error }) => error),
        `Failed to stop modules: ${details}`,
      );
    }

    this._state = "stopped";
    this.logger.debug("modules stopped");
  }

  mountRoutes(app: Hono, basePath: string = API_BASE_PATH): void {
    if (this._state !== "initialized" && this._state !== "started") {
      throw new ModuleLifecycleError("mount module routes", this._state);
    }
    if (this.routesMounted) {
      throw new Error("Module routes have already been mounted");
    }

    const trimmedBase = basePath.trim();
    const withLeadingSlash = trimmedBase.startsWith("/") ? trimmedBase : `/${trimmedBase}`;
    const normalizedBase = withLeadingSlash.replace(/\/+$/, "");
    const mountedPrefixes = new Set<string>();
    const preparedRoutes: Array<{
      readonly runtime: ModuleRuntime;
      readonly path: string;
      readonly routes: Hono;
    }> = [];

    for (const runtime of this.runtimeOrder) {
      const prefix = runtime.routePrefix;
      if (mountedPrefixes.has(prefix)) {
        throw new Error(`Duplicate route prefix "${prefix}"`);
      }
      mountedPrefixes.add(prefix);

      if (!runtime.definition.createRoutes) {
        continue;
      }

      const routes = runtime.definition.createRoutes(runtime.context);
      if (!routes || typeof routes.fetch !== "function" || typeof routes.route !== "function") {
        throw new Error(`Module "${runtime.info.id}" createRoutes must return a Hono app`);
      }

      const path = normalizedBase.length === 0 ? `/${prefix}` : `${normalizedBase}/${prefix}`;
      preparedRoutes.push({ runtime, path, routes });
    }

    for (const { runtime, path, routes } of preparedRoutes) {
      app.route(path, routes);
      this.logger.debug({ module: runtime.info.id, path }, "module routes mounted");
    }

    this.routesMounted = true;
  }

  async checkHealth(): Promise<Record<string, ModuleHealth>> {
    if (this._state !== "initialized" && this._state !== "started") {
      throw new ModuleLifecycleError("check module health", this._state);
    }

    const results: Record<string, ModuleHealth> = {};

    for (const runtime of this.runtimeOrder) {
      const check = runtime.definition.healthCheck;
      if (!check) {
        results[runtime.info.id] = { status: "ok" };
        continue;
      }

      try {
        const health = await check(runtime.context);
        if (health && (health.status === "ok" || health.status === "degraded")) {
          results[runtime.info.id] = health;
        } else {
          results[runtime.info.id] = {
            status: "degraded",
            details: { message: "Module health check returned an invalid result" },
          };
        }
      } catch (error) {
        this.logger.warn({ err: error, module: runtime.info.id }, "module health check failed");
        results[runtime.info.id] = {
          status: "degraded",
          details: {
            message: error instanceof Error ? error.message : "Module health check failed",
          },
        };
      }
    }

    return results;
  }

  registerGlobalService<T>(token: ServiceToken<T>, service: T): void {
    if (this._state !== "idle" || this.initializing) {
      throw new ModuleLifecycleError("register global services", this._state);
    }
    this.container.registerGlobal(token, service);
  }

  list(): readonly RegisteredModuleInfo[] {
    return this.runtimeOrder.map((runtime) => runtime.info);
  }

  get(id: string): RegisteredModuleInfo | undefined {
    return this.runtimes.get(id)?.info;
  }

  getModuleState(id: string): ModuleState | undefined {
    return this.runtimes.get(id)?.state;
  }

  resolve<T>(token: ServiceToken<T>, requesterId: string): T {
    return this.container.resolve(token, requesterId);
  }

  has(token: ServiceToken<unknown>, requesterId: string): boolean {
    return this.container.has(token, requesterId);
  }

  private prepare(modules: readonly ModuleDefinition<unknown>[]): PreparedModule[] {
    this.validateDefinitions(modules);
    const ordered = this.resolveOrder(modules);

    return ordered.map((module) => {
      const config = this.parseModuleConfig(module);
      return {
        definition: module,
        context: this.createContext(module, config),
        info: toRegisteredModuleInfo(module),
        routePrefix: normalizeRoutePrefix(module.id, module.routePrefix),
      };
    });
  }

  private createContext(
    module: ModuleDefinition<unknown>,
    config: unknown,
  ): ModuleContext<unknown> {
    const metadata: ModuleMetadata = Object.freeze({
      id: module.id,
      name: module.name,
      version: module.version,
    });

    const context: ModuleContext<unknown> = {
      module: metadata,
      logger: this.logger,
      config: config as Readonly<unknown>,
      provide: <T>(token: ServiceToken<T>, service: T): void => {
        this.container.provide(module.id, token, service);
      },
      resolve: <T>(token: ServiceToken<T>): T => this.container.resolve(token, module.id),
      has: (token: ServiceToken<unknown>): boolean => this.container.has(token, module.id),
    };

    return Object.freeze(context);
  }

  private parseModuleConfig(module: ModuleDefinition<unknown>): unknown {
    if (!module.configSchema) {
      return deepFreeze({});
    }

    const result = module.configSchema.safeParse(this.env);
    if (!result.success) {
      const issues = result.error.issues.map((issue) => {
        const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
        return `${path}: ${issue.message}`;
      });
      throw new ModuleConfigError(module.id, issues);
    }

    return deepFreeze(result.data);
  }

  private validateDefinitions(modules: readonly ModuleDefinition<unknown>[]): void {
    const ids = new Set<string>();
    for (const module of modules) {
      if (module.id.trim().length === 0) {
        throw new Error("Module id must not be empty");
      }
      if (ids.has(module.id)) {
        throw new Error(`Duplicate module id "${module.id}"`);
      }
      ids.add(module.id);
    }

    for (const module of modules) {
      if (module.dependsOn?.includes(module.id)) {
        throw new Error(`Module "${module.id}" cannot depend on itself`);
      }
    }

    const prefixes = new Map<string, string>();
    for (const module of modules) {
      const prefix = normalizeRoutePrefix(module.id, module.routePrefix);
      if (RESERVED_ROUTE_PREFIXES.has(prefix)) {
        throw new Error(`Route prefix "${prefix}" is reserved`);
      }
      const existingModuleId = prefixes.get(prefix);
      if (existingModuleId !== undefined) {
        throw new Error(
          `Duplicate route prefix "${prefix}" for modules "${existingModuleId}" and "${module.id}"`,
        );
      }
      prefixes.set(prefix, module.id);
    }
  }

  private resolveOrder(modules: readonly ModuleDefinition<unknown>[]): ModuleDefinition<unknown>[] {
    const byId = new Map(modules.map((module) => [module.id, module]));
    const ordered: ModuleDefinition<unknown>[] = [];
    const states = new Map<string, "visiting" | "visited">();

    const visit = (module: ModuleDefinition<unknown>, trail: readonly string[]): void => {
      const state = states.get(module.id);
      if (state === "visited") {
        return;
      }
      if (state === "visiting") {
        const cycleStart = trail.indexOf(module.id);
        const cycle = [...trail.slice(cycleStart), module.id].join(" -> ");
        throw new Error(`Circular module dependency detected: ${cycle}`);
      }

      states.set(module.id, "visiting");
      for (const dependencyId of module.dependsOn ?? []) {
        const dependency = byId.get(dependencyId);
        if (!dependency) {
          throw new Error(`Module "${module.id}" depends on unknown module "${dependencyId}"`);
        }
        visit(dependency, [...trail, module.id]);
      }
      states.set(module.id, "visited");
      ordered.push(module);
    };

    for (const module of modules) {
      visit(module, []);
    }
    return ordered;
  }
}
