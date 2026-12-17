declare const serviceTokenType: unique symbol;

/**
 * Typed key used to provide and resolve services through a ModuleContext.
 * The phantom symbol property carries `T` for type inference only.
 */
export interface ServiceToken<T> {
  readonly id: string;
  readonly [serviceTokenType]?: T;
}

export function createServiceToken<T>(id: string): ServiceToken<T> {
  if (id.trim().length === 0) {
    throw new Error("Service token id must not be empty");
  }
  return { id };
}

export class ServiceAccessDeniedError extends Error {
  readonly tokenId: string;
  readonly requesterId: string;
  readonly ownerModuleId: string;

  constructor(tokenId: string, requesterId: string, ownerModuleId: string) {
    super(
      `Module "${requesterId}" is not allowed to access service "${tokenId}" owned by module "${ownerModuleId}"`,
    );
    this.name = "ServiceAccessDeniedError";
    this.tokenId = tokenId;
    this.requesterId = requesterId;
    this.ownerModuleId = ownerModuleId;
  }
}

interface ServiceEntry {
  readonly ownerModuleId: string | null;
  readonly service: unknown;
}

export class ServiceContainer {
  private readonly services = new Map<string, ServiceEntry>();
  private readonly moduleDependencies = new Map<string, readonly string[]>();

  registerGlobal<T>(token: ServiceToken<T>, service: T): void {
    this.store(null, token, service);
  }

  provide<T>(ownerModuleId: string, token: ServiceToken<T>, service: T): void {
    if (ownerModuleId.trim().length === 0) {
      throw new Error("Service owner module id must not be empty");
    }
    this.store(ownerModuleId, token, service);
  }

  resolve<T>(token: ServiceToken<T>, requesterId: string): T {
    this.assertRequesterId(requesterId);
    const entry = this.services.get(token.id);
    if (!entry) {
      throw new Error(`Service "${token.id}" is not registered`);
    }
    if (!this.isAllowed(entry, requesterId)) {
      throw new ServiceAccessDeniedError(token.id, requesterId, entry.ownerModuleId ?? "global");
    }
    return entry.service as T;
  }

  has(token: ServiceToken<unknown>, requesterId: string): boolean {
    this.assertRequesterId(requesterId);
    const entry = this.services.get(token.id);
    return entry !== undefined && this.isAllowed(entry, requesterId);
  }

  list(): readonly string[] {
    return [...this.services.keys()];
  }

  setModuleDependencies(moduleId: string, dependsOn: readonly string[]): void {
    if (moduleId.trim().length === 0) {
      throw new Error("Module id must not be empty");
    }
    this.moduleDependencies.set(moduleId, [...dependsOn]);
  }

  clearModuleDependencies(): void {
    this.moduleDependencies.clear();
  }

  removeOwnedBy(ownerModuleId: string): void {
    for (const [tokenId, entry] of this.services) {
      if (entry.ownerModuleId === ownerModuleId) {
        this.services.delete(tokenId);
      }
    }
  }

  private store<T>(ownerModuleId: string | null, token: ServiceToken<T>, service: T): void {
    if (this.services.has(token.id)) {
      throw new Error(`Service "${token.id}" is already provided`);
    }
    this.services.set(token.id, { ownerModuleId, service });
  }

  private assertRequesterId(requesterId: string): void {
    if (typeof requesterId !== "string" || requesterId.trim().length === 0) {
      throw new Error("requesterId is required for service access checks");
    }
  }

  private isAllowed(entry: ServiceEntry, requesterId: string): boolean {
    if (entry.ownerModuleId === null) {
      return true;
    }
    if (entry.ownerModuleId === requesterId) {
      return true;
    }
    return this.getDependencyClosure(requesterId).has(entry.ownerModuleId);
  }

  private getDependencyClosure(requesterId: string): Set<string> {
    const allowed = new Set<string>();
    const pending = [...(this.moduleDependencies.get(requesterId) ?? [])];
    while (pending.length > 0) {
      const dependencyId = pending.pop();
      if (dependencyId === undefined || allowed.has(dependencyId)) {
        continue;
      }
      allowed.add(dependencyId);
      for (const transitive of this.moduleDependencies.get(dependencyId) ?? []) {
        pending.push(transitive);
      }
    }
    return allowed;
  }
}
