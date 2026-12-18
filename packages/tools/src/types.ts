import type { Logger } from "@ai-os/logger";
import type { ZodType } from "zod";
import type { ToolError } from "./errors.js";

export type ToolInput = unknown;
export type ToolOutput = unknown;

export interface ToolDefinition<I = unknown, O = unknown> {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ZodType<I>;
  readonly timeoutMs?: number;
  readonly requiredScopes?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  execute(input: I, context: ToolContext): Promise<O> | O;
}

export interface ToolCaller {
  readonly moduleId?: string;
  readonly scopes?: readonly string[];
}

export interface ToolContext {
  readonly toolId: string;
  readonly requestId: string;
  readonly signal: AbortSignal;
  readonly logger: Logger;
  readonly caller?: ToolCaller;
}

export interface ToolDescriptor {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly inputSchema: ZodType<unknown>;
  readonly timeoutMs?: number;
  readonly requiredScopes?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ToolCallOptions {
  readonly requestId?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly caller?: ToolCaller;
}

export interface ToolSuccess<O = unknown> {
  readonly ok: true;
  readonly toolId: string;
  readonly requestId: string;
  readonly output: O;
  readonly durationMs: number;
}

export interface ToolFailure {
  readonly ok: false;
  readonly toolId: string;
  readonly requestId: string;
  readonly error: ToolError;
  readonly durationMs: number;
}

export type ToolResult<O = unknown> = ToolSuccess<O> | ToolFailure;

export interface ToolRegistry {
  register<I, O>(tool: ToolDefinition<I, O>): ToolDescriptor;
  unregister(toolId: string): boolean;
  get(toolId: string): ToolDescriptor | undefined;
  list(options?: { readonly caller?: ToolCaller }): readonly ToolDescriptor[];
  readonly size: number;
}

export interface ToolExecutor {
  execute(toolId: string, input: ToolInput, options?: ToolCallOptions): Promise<ToolResult>;
}

export interface ToolService extends ToolRegistry, ToolExecutor {}

export interface ToolsModuleConfig {
  readonly defaultTimeoutMs: number;
  readonly stopTimeoutMs: number;
}
