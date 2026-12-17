import type { Logger } from "@ai-os/logger";
import { ServiceContainer, type ServiceToken } from "./service-container.js";

/**
 * The only surface a module receives from the Core Framework.
 * Modules must access other capabilities exclusively through service tokens.
 */
export interface ModuleContext {
  readonly logger: Logger;
  provide<T>(token: ServiceToken<T>, service: T): void;
  resolve<T>(token: ServiceToken<T>): T;
  has(token: ServiceToken<unknown>): boolean;
}

export interface ModuleDefinition {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly dependsOn?: readonly string[];
  register?(context: ModuleContext): void | Promise<void>;
}

export function defineModule(definition: ModuleDefinition): ModuleDefinition {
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
}

export class ModuleRegistry {
  private readonly logger: Logger;
  private readonly container: ServiceContainer;
  private readonly context: ModuleContext;
  private readonly registered = new Map<string, RegisteredModuleInfo>();
  private readonly registrationOrder: string[] = [];
  private hasRegistered = false;

  constructor(options: ModuleRegistryOptions) {
    this.logger = options.logger;
    this.container = options.container ?? new ServiceContainer();
    this.context = {
      logger: this.logger,
      provide: <T>(token: ServiceToken<T>, service: T) => this.container.provide(token, service),
      resolve: <T>(token: ServiceToken<T>) => this.container.resolve(token),
      has: (token) => this.container.has(token),
    };
  }

  async register(modules: readonly ModuleDefinition[]): Promise<void> {
    if (this.hasRegistered) {
      throw new Error("Modules have already been registered");
    }
    this.validate(modules);
    const ordered = this.resolveOrder(modules);

    for (const module of ordered) {
      await module.register?.(this.context);
      this.registered.set(module.id, {
        id: module.id,
        name: module.name,
        version: module.version,
        ...(module.description !== undefined ? { description: module.description } : {}),
        dependsOn: module.dependsOn ?? [],
      });
      this.registrationOrder.push(module.id);
      this.logger.debug({ module: module.id, version: module.version }, "module registered");
    }

    this.hasRegistered = true;
  }

  list(): readonly RegisteredModuleInfo[] {
    return this.registrationOrder
      .map((id) => this.registered.get(id))
      .filter((info): info is RegisteredModuleInfo => info !== undefined);
  }

  get(id: string): RegisteredModuleInfo | undefined {
    return this.registered.get(id);
  }

  provide<T>(token: ServiceToken<T>, service: T): void {
    this.container.provide(token, service);
  }

  resolve<T>(token: ServiceToken<T>): T {
    return this.container.resolve(token);
  }

  has(token: ServiceToken<unknown>): boolean {
    return this.container.has(token);
  }

  private validate(modules: readonly ModuleDefinition[]): void {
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
  }

  private resolveOrder(modules: readonly ModuleDefinition[]): ModuleDefinition[] {
    const byId = new Map(modules.map((module) => [module.id, module]));
    const ordered: ModuleDefinition[] = [];
    const states = new Map<string, "visiting" | "visited">();

    const visit = (module: ModuleDefinition, trail: readonly string[]): void => {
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
