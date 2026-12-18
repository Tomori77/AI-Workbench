import { ToolExecutorImpl } from "./executor.js";
import { ToolRegistryImpl } from "./registry.js";
import type {
  ToolCallOptions,
  ToolCaller,
  ToolDefinition,
  ToolDescriptor,
  ToolExecutor,
  ToolInput,
  ToolRegistry,
  ToolResult,
  ToolService,
} from "./types.js";

const serviceExecutors = new WeakMap<object, ToolExecutor>();

export class ToolServiceImpl implements ToolService {
  readonly #registry: ToolRegistry;
  readonly #executor: ToolExecutor;

  constructor(registry: ToolRegistry = new ToolRegistryImpl(), executor?: ToolExecutor) {
    this.#registry = registry;
    this.#executor = executor ?? new ToolExecutorImpl(registry);
    serviceExecutors.set(this, this.#executor);
  }

  register<I, O>(tool: ToolDefinition<I, O>): ToolDescriptor {
    return this.#registry.register(tool);
  }

  unregister(toolId: string): boolean {
    return this.#registry.unregister(toolId);
  }

  get(toolId: string): ToolDescriptor | undefined {
    return this.#registry.get(toolId);
  }

  list(options?: { readonly caller?: ToolCaller }): readonly ToolDescriptor[] {
    return this.#registry.list(options);
  }

  get size(): number {
    return this.#registry.size;
  }

  execute(toolId: string, input: ToolInput, options?: ToolCallOptions): Promise<ToolResult> {
    return this.#executor.execute(toolId, input, options);
  }
}

export function getToolServiceExecutor(service: ToolService): ToolExecutor | undefined {
  return serviceExecutors.get(service);
}
