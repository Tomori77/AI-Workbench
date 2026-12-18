import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  ToolExecutorImpl,
  ToolRegistryImpl,
  ToolServiceImpl,
  type ToolResult,
} from "../src/index.js";

function expectFailure(result: ToolResult): Extract<ToolResult, { ok: false }> {
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("expected a failure result");
  }
  return result;
}

function expectSuccess(result: ToolResult): Extract<ToolResult, { ok: true }> {
  expect(result.ok).toBe(true);
  if (!result.ok) {
    throw new Error("expected a success result");
  }
  return result;
}

describe("ToolServiceImpl", () => {
  it("creates default registry and executor when constructed without arguments", async () => {
    const service = new ToolServiceImpl();
    service.register({
      id: "  Echo.Tool ",
      name: "Echo",
      description: "Echoes text",
      inputSchema: z.object({ text: z.string() }),
      execute: async (input: { text: string }) => input.text.toUpperCase(),
    });

    expect(service.size).toBe(1);
    expect(service.get("echo.tool")).toMatchObject({ id: "echo.tool", name: "Echo" });
    expect(service.get("missing.tool")).toBeUndefined();
    expect(service.list().map((descriptor) => descriptor.id)).toEqual(["echo.tool"]);

    const result = expectSuccess(await service.execute("echo.tool", { text: "hello" }));
    expect(result.output).toBe("HELLO");
  });

  it("composes an explicit registry and executor and delegates all operations", async () => {
    const registry = new ToolRegistryImpl();
    const executor = new ToolExecutorImpl(registry);
    const service = new ToolServiceImpl(registry, executor);
    let executeCalls = 0;

    const descriptor = service.register({
      id: "composed.tool",
      name: "Composed",
      description: "Composed tool",
      inputSchema: z.object({ value: z.number() }),
      execute: async (input: { value: number }) => {
        executeCalls += 1;
        return input.value * 2;
      },
    });

    expect(registry.size).toBe(1);
    expect(registry.get("composed.tool")).toBe(descriptor);
    expect(descriptor).not.toHaveProperty("execute");
    expect(service.size).toBe(1);
    expect(service.get("COMPOSED.TOOL")).toBe(descriptor);
    expect(service.list()).toEqual([descriptor]);

    const result = expectSuccess(await service.execute("composed.tool", { value: 4 }));
    expect(result.output).toBe(8);
    expect(executeCalls).toBe(1);

    expect(service.unregister("COMPOSED.TOOL")).toBe(true);
    expect(service.unregister("composed.tool")).toBe(false);
    expect(registry.size).toBe(0);
    expect(registry.get("composed.tool")).toBeUndefined();
  });

  it("does not expose registry, executor, or tool definitions on the service", () => {
    const service = new ToolServiceImpl();
    service.register({
      id: "private.tool",
      name: "Private",
      description: "Private internals",
      inputSchema: z.object({}),
      execute: async () => "ok",
    });

    expect(Object.keys(service)).toEqual([]);
    expect("registry" in service).toBe(false);
    expect("executor" in service).toBe(false);
    expect(service).not.toHaveProperty("stop");
    expect(service).not.toHaveProperty("start");
  });

  it("applies scope filtering and execution permission checks through the service", async () => {
    const service = new ToolServiceImpl();
    const execute = vi.fn(async () => "allowed");
    const restricted = service.register({
      id: "restricted.tool",
      name: "Restricted",
      description: "Requires scopes",
      inputSchema: z.object({}),
      requiredScopes: ["tools:run"],
      execute,
    });
    const publicTool = service.register({
      id: "public.tool",
      name: "Public",
      description: "Public tool",
      inputSchema: z.object({}),
      execute: async () => "public",
    });

    expect(service.list()).toEqual([publicTool]);
    expect(service.list({ caller: { scopes: ["tools:run"] } })).toEqual([restricted, publicTool]);

    const denied = expectFailure(await service.execute("restricted.tool", {}));
    expect(denied.error.code).toBe("PERMISSION_DENIED");
    expect(execute).not.toHaveBeenCalled();

    const result = expectSuccess(
      await service.execute("restricted.tool", {}, { caller: { scopes: ["tools:run"] } }),
    );
    expect(result.output).toBe("allowed");
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("preserves executor validation and error mapping through execute", async () => {
    const service = new ToolServiceImpl();
    service.register({
      id: "validated.tool",
      name: "Validated",
      description: "Validates input",
      inputSchema: z.object({ count: z.number().int().positive() }),
      execute: async (input: { count: number }) => input.count,
    });

    const invalid = expectFailure(await service.execute("validated.tool", { count: -1 }));
    expect(invalid.error.code).toBe("INVALID_INPUT");

    const missing = expectFailure(await service.execute("unknown.tool", {}));
    expect(missing.error.code).toBe("TOOL_NOT_FOUND");
  });
});
