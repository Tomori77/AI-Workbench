import { z, type ZodType } from "zod";
import { MAX_TOOL_TIMEOUT_MS } from "./config.js";
import { ToolError, isToolError } from "./errors.js";
import { normalizeToolId } from "./id.js";
import type {
  ToolContext,
  ToolDefinition,
  ToolDescriptor,
  ToolRegistry,
  ToolCaller,
} from "./types.js";

const REQUIRED_SCOPE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

type MetadataValue = unknown;

export interface ToolExecutionSnapshot {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ZodType<unknown>;
  readonly timeoutMs?: number;
  readonly requiredScopes?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  execute(input: unknown, context: ToolContext): Promise<unknown>;
}

interface RegisteredTool {
  readonly snapshot: ToolExecutionSnapshot;
  readonly descriptor: ToolDescriptor;
}

const registryRecords = new WeakMap<object, Map<string, RegisteredTool>>();

function invalidDefinition(message: string, toolId?: string): ToolError {
  return new ToolError({
    code: "INVALID_DEFINITION",
    message,
    ...(toolId !== undefined ? { toolId } : {}),
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null;
}

function invalidMetadataType(path: string, value: object): ToolError {
  const tag = Object.prototype.toString.call(value);
  return invalidDefinition(`Unsupported metadata value at ${path}: ${tag}`);
}

function cloneMetadataValue(value: MetadataValue, path: string, stack: Set<object>): unknown {
  if (value === null || typeof value !== "object") {
    if (typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") {
      throw invalidDefinition(`Unsupported metadata value at ${path}`);
    }
    return value;
  }

  if (stack.has(value)) {
    throw invalidDefinition(`Tool metadata contains a circular reference at ${path}`);
  }

  if (Array.isArray(value)) {
    stack.add(value);
    try {
      const copy = value.map((item, index) => cloneMetadataValue(item, `${path}[${index}]`, stack));
      return Object.freeze(copy);
    } finally {
      stack.delete(value);
    }
  }

  if (!isPlainObject(value)) {
    throw invalidMetadataType(path, value);
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw invalidDefinition(`Unsupported metadata symbol keys at ${path}`);
  }

  stack.add(value);
  try {
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      Object.defineProperty(copy, key, {
        value: cloneMetadataValue(value[key], `${path}.${key}`, stack),
        enumerable: true,
        writable: false,
        configurable: false,
      });
    }
    return Object.freeze(copy);
  } finally {
    stack.delete(value);
  }
}

function snapshotMetadata(
  metadata: unknown,
  toolId: string,
): Readonly<Record<string, unknown>> | undefined {
  if (metadata === undefined) {
    return undefined;
  }
  if (!isPlainObject(metadata)) {
    throw invalidDefinition("Tool metadata must be a plain object", toolId);
  }
  try {
    return cloneMetadataValue(metadata, "metadata", new Set<object>()) as Readonly<
      Record<string, unknown>
    >;
  } catch (error) {
    if (isToolError(error)) {
      throw error;
    }
    throw invalidDefinition("Tool metadata could not be copied", toolId);
  }
}

function snapshotRequiredScopes(
  requiredScopes: unknown,
  toolId: string,
): readonly string[] | undefined {
  if (requiredScopes === undefined) {
    return undefined;
  }
  if (!Array.isArray(requiredScopes)) {
    throw invalidDefinition("Tool requiredScopes must be an array of strings", toolId);
  }

  const scopes: string[] = [];
  requiredScopes.forEach((scope, index) => {
    if (typeof scope !== "string" || scope.length === 0 || !REQUIRED_SCOPE_PATTERN.test(scope)) {
      throw invalidDefinition(
        `Tool requiredScopes[${index}] must be a non-empty valid scope`,
        toolId,
      );
    }
    scopes.push(scope);
  });
  return Object.freeze(scopes);
}

function snapshotTimeout(timeoutMs: unknown, toolId: string): number | undefined {
  if (timeoutMs === undefined) {
    return undefined;
  }
  if (
    typeof timeoutMs !== "number" ||
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs <= 0 ||
    timeoutMs > MAX_TOOL_TIMEOUT_MS
  ) {
    throw invalidDefinition(
      `Tool timeoutMs must be a positive integer no greater than ${MAX_TOOL_TIMEOUT_MS}`,
      toolId,
    );
  }
  return timeoutMs;
}

function snapshotText(value: unknown, field: "name" | "description", toolId: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw invalidDefinition(`Tool ${field} must be a non-empty string`, toolId);
  }
  return value;
}

function createDescriptor(snapshot: ToolExecutionSnapshot): ToolDescriptor {
  return Object.freeze({
    id: snapshot.id,
    name: snapshot.name,
    description: snapshot.description,
    inputSchema: snapshot.inputSchema,
    ...(snapshot.timeoutMs !== undefined ? { timeoutMs: snapshot.timeoutMs } : {}),
    ...(snapshot.requiredScopes !== undefined ? { requiredScopes: snapshot.requiredScopes } : {}),
    ...(snapshot.metadata !== undefined ? { metadata: snapshot.metadata } : {}),
  });
}

function isScopeAllowed(
  requiredScopes: readonly string[] | undefined,
  caller?: ToolCaller,
): boolean {
  const required = requiredScopes ?? [];
  if (required.length === 0) {
    return true;
  }
  if (typeof caller !== "object" || caller === null) {
    return false;
  }
  const rawScopes = (caller as { readonly scopes?: unknown }).scopes;
  if (!Array.isArray(rawScopes)) {
    return false;
  }
  const granted = new Set(rawScopes.filter((scope): scope is string => typeof scope === "string"));
  return required.every((scope) => granted.has(scope));
}

export class ToolRegistryImpl implements ToolRegistry {
  private readonly records = new Map<string, RegisteredTool>();

  constructor() {
    registryRecords.set(this, this.records);
  }

  register<I, O>(tool: ToolDefinition<I, O>): ToolDescriptor {
    if (typeof tool !== "object" || tool === null || Array.isArray(tool)) {
      throw invalidDefinition("Tool definition must be an object");
    }

    const id = normalizeToolId(tool.id);
    const name = snapshotText(tool.name, "name", id);
    const description = snapshotText(tool.description, "description", id);

    if (!(tool.inputSchema instanceof z.ZodType)) {
      throw invalidDefinition("Tool inputSchema must be a valid Zod schema", id);
    }
    if (typeof tool.execute !== "function") {
      throw invalidDefinition("Tool execute must be a function", id);
    }

    const timeoutMs = snapshotTimeout(tool.timeoutMs, id);
    const requiredScopes = snapshotRequiredScopes(tool.requiredScopes, id);
    const metadata = snapshotMetadata(tool.metadata, id);

    if (this.records.has(id)) {
      throw new ToolError({
        code: "DUPLICATE_TOOL",
        message: `Tool "${id}" is already registered`,
        toolId: id,
      });
    }

    const execute = tool.execute;
    const inputSchema = tool.inputSchema as unknown as ZodType<unknown>;
    const snapshot: ToolExecutionSnapshot = Object.freeze({
      id,
      name,
      description,
      inputSchema,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(requiredScopes !== undefined ? { requiredScopes } : {}),
      ...(metadata !== undefined ? { metadata } : {}),
      execute: (input: unknown, context: ToolContext): Promise<unknown> =>
        Promise.resolve().then(() => execute(input as I, context)),
    });
    const descriptor = createDescriptor(snapshot);
    this.records.set(id, { snapshot, descriptor });
    return descriptor;
  }

  unregister(toolId: string): boolean {
    const id = normalizeToolId(toolId);
    return this.records.delete(id);
  }

  get(toolId: string): ToolDescriptor | undefined {
    const id = normalizeToolId(toolId);
    return this.records.get(id)?.descriptor;
  }

  list(options: { readonly caller?: ToolCaller } = {}): readonly ToolDescriptor[] {
    const descriptors: ToolDescriptor[] = [];
    for (const record of this.records.values()) {
      if (isScopeAllowed(record.snapshot.requiredScopes, options.caller)) {
        descriptors.push(record.descriptor);
      }
    }
    return Object.freeze(descriptors);
  }

  get size(): number {
    return this.records.size;
  }
}

/**
 * Internal execution lookup for the executor/runtime layer.
 * Intentionally not re-exported from the package public entry point.
 */
export function getToolExecutionSnapshot(
  registry: ToolRegistry,
  toolId: string,
): ToolExecutionSnapshot | undefined {
  const records = registryRecords.get(registry);
  if (records === undefined) {
    return undefined;
  }
  return records.get(normalizeToolId(toolId))?.snapshot;
}
