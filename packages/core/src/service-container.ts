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

export class ServiceContainer {
  private readonly services = new Map<string, unknown>();

  provide<T>(token: ServiceToken<T>, service: T): void {
    if (this.services.has(token.id)) {
      throw new Error(`Service "${token.id}" is already provided`);
    }
    this.services.set(token.id, service);
  }

  resolve<T>(token: ServiceToken<T>): T {
    if (!this.services.has(token.id)) {
      throw new Error(`Service "${token.id}" is not registered`);
    }
    return this.services.get(token.id) as T;
  }

  has(token: ServiceToken<unknown>): boolean {
    return this.services.has(token.id);
  }

  list(): readonly string[] {
    return [...this.services.keys()];
  }
}
