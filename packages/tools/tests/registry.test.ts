import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  MAX_TOOL_TIMEOUT_MS,
  ToolError,
  type ToolCaller,
  type ToolContext,
  type ToolDefinition,
} from "../src/index.js";
import { getToolExecutionSnapshot, ToolRegistryImpl } from "../src/registry.js";

interface MakeToolOptions {
  readonly id?: string;
  readonly name?: string;
  readonly description?: string;
  readonly timeoutMs?: number;
  readonly requiredScopes?: readonly string[];
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly execute?: () => Promise<unknown>;
}

function makeTool(options: MakeToolOptions = {}): ToolDefinition<unknown, unknown> {
  return {
    id: options.id ?? "demo.tool",
    name: options.name ?? "Demo Tool",
    description: options.description ?? "Demo tool description",
    inputSchema: z.object({ text: z.string() }),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    ...(options.requiredScopes !== undefined ? { requiredScopes: options.requiredScopes } : {}),
    ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    execute: options.execute ?? (async () => "ok"),
  };
}

function expectToolError(
  action: () => unknown,
  code: ToolError["code"],
  messagePattern?: RegExp,
): ToolError {
  let caught: unknown;
  try {
    action();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ToolError);
  const toolError = caught as ToolError;
  expect(toolError.code).toBe(code);
  if (messagePattern !== undefined) {
    expect(toolError.message).toMatch(messagePattern);
  }
  return toolError;
}

function ids(descriptors: readonly { readonly id: string }[]): string[] {
  return descriptors.map((descriptor) => descriptor.id);
}

describe("ToolRegistryImpl basic operations", () => {
  it("registers, gets, lists, and unregisters tools", () => {
    const registry = new ToolRegistryImpl();
    const schema = z.object({ query: z.string() });
    const descriptor = registry.register({
      id: "  Search.Users  ",
      name: "Search Users",
      description: "Search registered users",
      inputSchema: schema,
      timeoutMs: 1_000,
      requiredScopes: ["users:read"],
      metadata: { tags: ["users"] },
      execute: async () => ({ items: [] }),
    });

    expect(descriptor).toMatchObject({
      id: "search.users",
      name: "Search Users",
      description: "Search registered users",
      timeoutMs: 1_000,
      requiredScopes: ["users:read"],
      metadata: { tags: ["users"] },
    });
    expect(descriptor.inputSchema).toBe(schema);
    expect("execute" in descriptor).toBe(false);
    expect(registry.size).toBe(1);
    expect(registry.get("SEARCH.USERS")).toEqual(descriptor);
    expect(registry.list()).toEqual([]);
    expect(registry.list({ caller: { scopes: ["users:read"] } })).toEqual([descriptor]);

    expect(registry.unregister("  search.users  ")).toBe(true);
    expect(registry.unregister("search.users")).toBe(false);
    expect(registry.size).toBe(0);
    expect(registry.get("search.users")).toBeUndefined();
    expect(registry.list()).toEqual([]);
  });

  it("omits optional descriptor fields when they are not provided", () => {
    const registry = new ToolRegistryImpl();
    const descriptor = registry.register(makeTool({ id: "minimal" }));

    expect("timeoutMs" in descriptor).toBe(false);
    expect("requiredScopes" in descriptor).toBe(false);
    expect("metadata" in descriptor).toBe(false);
  });

  it("allows re-registering an id after unregistering it", () => {
    const registry = new ToolRegistryImpl();
    registry.register(makeTool({ id: "same.tool", name: "First" }));
    expect(registry.unregister("same.tool")).toBe(true);

    const second = registry.register(makeTool({ id: " same.tool ", name: "Second" }));
    expect(second.name).toBe("Second");
    expect(registry.size).toBe(1);
  });

  it("rejects duplicate normalized ids", () => {
    const registry = new ToolRegistryImpl();
    registry.register(makeTool({ id: "Search.Tool" }));

    const error = expectToolError(
      () => registry.register(makeTool({ id: "  search.tool  " })),
      "DUPLICATE_TOOL",
      /already registered/,
    );
    expect(error.toolId).toBe("search.tool");
    expect(registry.size).toBe(1);
  });

  it("allows only one concurrent duplicate registration to succeed", async () => {
    const registry = new ToolRegistryImpl();
    const results = await Promise.allSettled([
      Promise.resolve().then(() => registry.register(makeTool({ id: "race.tool", name: "First" }))),
      Promise.resolve().then(() =>
        registry.register(makeTool({ id: " RACE.TOOL ", name: "Second" })),
      ),
    ]);

    const fulfilled = results.filter((result) => result.status === "fulfilled");
    const rejected = results.filter((result) => result.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === "rejected") {
      expect(rejected[0].reason).toBeInstanceOf(ToolError);
      expect((rejected[0].reason as ToolError).code).toBe("DUPLICATE_TOOL");
    }
    expect(registry.size).toBe(1);
    expect(registry.get("race.tool")?.name).toMatch(/First|Second/);
  });

  it("does not expose execute through get or list", () => {
    const registry = new ToolRegistryImpl();
    registry.register(makeTool({ id: "visible.tool" }));

    const fetched = registry.get("visible.tool");
    const listed = registry.list();

    expect(fetched).toBeDefined();
    expect(listed).toHaveLength(1);
    expect(fetched !== undefined && "execute" in fetched).toBe(false);
    expect(listed[0] !== undefined && "execute" in listed[0]).toBe(false);
    expect(Object.keys(fetched ?? {})).not.toContain("execute");
    expect(Object.keys(listed[0] ?? {})).not.toContain("execute");
  });
});

describe("ToolRegistryImpl validation", () => {
  it("rejects non-object definitions", () => {
    const registry = new ToolRegistryImpl();
    const invalidValues: unknown[] = [null, undefined, [], "tool", 42];

    for (const value of invalidValues) {
      expectToolError(
        () => registry.register(value as ToolDefinition),
        "INVALID_DEFINITION",
        /must be an object/,
      );
    }
    expect(registry.size).toBe(0);
  });

  it("rejects invalid ids", () => {
    const registry = new ToolRegistryImpl();
    for (const id of ["", "   ", "bad id", "tool/id", ".tool", "工具"]) {
      expectToolError(() => registry.register(makeTool({ id })), "INVALID_TOOL_ID");
    }
    expect(registry.size).toBe(0);
  });

  it("rejects missing or blank name and description", () => {
    const registry = new ToolRegistryImpl();
    for (const name of ["", "   "]) {
      expectToolError(() => registry.register(makeTool({ name })), "INVALID_DEFINITION", /name/);
    }
    for (const description of ["", "   "]) {
      expectToolError(
        () => registry.register(makeTool({ description })),
        "INVALID_DEFINITION",
        /description/,
      );
    }

    const missingName = { ...makeTool(), name: undefined } as unknown as ToolDefinition;
    const missingDescription = {
      ...makeTool(),
      description: undefined,
    } as unknown as ToolDefinition;
    expectToolError(() => registry.register(missingName), "INVALID_DEFINITION", /name/);
    expectToolError(
      () => registry.register(missingDescription),
      "INVALID_DEFINITION",
      /description/,
    );
  });

  it("rejects invalid input schemas and execute implementations", () => {
    const registry = new ToolRegistryImpl();
    const invalidSchemas: unknown[] = [
      undefined,
      null,
      {},
      "schema",
      { safeParse: () => ({ success: true }) },
    ];

    for (const inputSchema of invalidSchemas) {
      const tool = { ...makeTool(), inputSchema } as unknown as ToolDefinition;
      expectToolError(() => registry.register(tool), "INVALID_DEFINITION", /Zod schema/);
    }

    for (const execute of [undefined, null, "execute", 1]) {
      const tool = { ...makeTool(), execute } as unknown as ToolDefinition;
      expectToolError(() => registry.register(tool), "INVALID_DEFINITION", /execute/);
    }
    expect(registry.size).toBe(0);
  });

  it("validates timeoutMs positive integer and configured upper bound", () => {
    const registry = new ToolRegistryImpl();
    const invalidTimeouts: unknown[] = [
      0,
      -1,
      1.5,
      "1000",
      Number.NaN,
      Number.POSITIVE_INFINITY,
      MAX_TOOL_TIMEOUT_MS + 1,
    ];

    for (const timeoutMs of invalidTimeouts) {
      const tool = {
        ...makeTool({ id: `timeout-${String(timeoutMs)}` }),
        timeoutMs,
      } as unknown as ToolDefinition;
      expectToolError(() => registry.register(tool), "INVALID_DEFINITION", /timeoutMs/);
    }

    const descriptor = registry.register(
      makeTool({ id: "max-timeout", timeoutMs: MAX_TOOL_TIMEOUT_MS }),
    );
    expect(descriptor.timeoutMs).toBe(MAX_TOOL_TIMEOUT_MS);
  });

  it("validates requiredScopes entries", () => {
    const registry = new ToolRegistryImpl();

    const invalidScopes: unknown[] = [
      "read",
      null,
      [""],
      ["   "],
      ["read write"],
      ["-read"],
      ["read!"],
      [42],
    ];
    for (const [index, requiredScopes] of invalidScopes.entries()) {
      const tool = {
        ...makeTool({ id: `scope-${index}` }),
        requiredScopes,
      } as unknown as ToolDefinition;
      expectToolError(() => registry.register(tool), "INVALID_DEFINITION", /requiredScopes/);
    }

    const valid = registry.register(
      makeTool({
        id: "valid-scope",
        requiredScopes: ["read", "tools:write", "bookmarks.read_write-1"],
      }),
    );
    expect(valid.requiredScopes).toEqual(["read", "tools:write", "bookmarks.read_write-1"]);
  });

  it("rejects unsupported metadata values", () => {
    const registry = new ToolRegistryImpl();
    class CustomMetadata {
      value = 1;
    }
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const symbolKey = Symbol("key");
    const withSymbolKey: Record<PropertyKey, unknown> = { [symbolKey]: "value" };

    const unsupportedMetadata: unknown[] = [
      "metadata",
      [],
      null,
      { date: new Date() },
      { map: new Map([["key", "value"]]) },
      { set: new Set(["value"]) },
      { regexp: /value/ },
      { custom: new CustomMetadata() },
      { fn: () => "value" },
      { big: 1n },
      { circular },
      withSymbolKey,
    ];

    for (const [index, metadata] of unsupportedMetadata.entries()) {
      const tool = {
        ...makeTool({ id: `metadata-${index}` }),
        metadata,
      } as unknown as ToolDefinition;
      expectToolError(() => registry.register(tool), "INVALID_DEFINITION", /metadata/);
    }
    expect(registry.size).toBe(0);
  });
});

describe("ToolRegistryImpl scopes filtering", () => {
  it("filters tools by requiredScopes and treats empty scopes as public", () => {
    const registry = new ToolRegistryImpl();
    registry.register(makeTool({ id: "public.tool" }));
    registry.register(makeTool({ id: "empty.scope", requiredScopes: [] }));
    registry.register(makeTool({ id: "restricted.tool", requiredScopes: ["read", "write"] }));

    expect(ids(registry.list())).toEqual(["public.tool", "empty.scope"]);
    expect(ids(registry.list({ caller: { moduleId: "observer" } }))).toEqual([
      "public.tool",
      "empty.scope",
    ]);
    expect(ids(registry.list({ caller: { moduleId: "reader", scopes: ["read"] } }))).toEqual([
      "public.tool",
      "empty.scope",
    ]);
    expect(
      ids(
        registry.list({
          caller: { moduleId: "writer", scopes: ["write", "read", "extra"] },
        }),
      ),
    ).toEqual(["public.tool", "empty.scope", "restricted.tool"]);

    const emptyScopes = registry.get("empty.scope")?.requiredScopes;
    expect(emptyScopes).toEqual([]);
    expect(Object.isFrozen(emptyScopes)).toBe(true);
  });

  it("treats moduleId as audit data only when scopes are missing", () => {
    const registry = new ToolRegistryImpl();
    registry.register(makeTool({ id: "secret.tool", requiredScopes: ["admin"] }));

    expect(registry.list({ caller: { moduleId: "admin" } })).toEqual([]);
    expect(registry.list({ caller: { moduleId: "admin", scopes: [] } })).toEqual([]);
    expect(ids(registry.list({ caller: { moduleId: "unrelated", scopes: ["admin"] } }))).toEqual([
      "secret.tool",
    ]);
  });
  it("ignores malformed caller scopes consistently with execution rules", () => {
    const registry = new ToolRegistryImpl();
    registry.register(makeTool({ id: "restricted.tool", requiredScopes: ["read"] }));

    expect(ids(registry.list({ caller: { scopes: "read" } as unknown as ToolCaller }))).toEqual([]);
    expect(ids(registry.list({ caller: { scopes: [123] } as unknown as ToolCaller }))).toEqual([]);
    expect(ids(registry.list({ caller: { scopes: 123 } as unknown as ToolCaller }))).toEqual([]);
    expect(ids(registry.list({ caller: null as unknown as ToolCaller }))).toEqual([]);
    expect(ids(registry.list({ caller: { scopes: ["read"] } }))).toEqual(["restricted.tool"]);
  });
});

describe("ToolRegistryImpl snapshots and mutation isolation", () => {
  it("deep-copies and freezes metadata objects and arrays", () => {
    const registry = new ToolRegistryImpl();
    const originalMetadata = {
      nested: { count: 1 },
      tags: ["a"],
      flags: [true, null],
    };
    const descriptor = registry.register(makeTool({ metadata: originalMetadata }));
    const copied = descriptor.metadata as {
      readonly nested: { readonly count: number };
      readonly tags: string[];
      readonly flags: unknown[];
    };

    expect(copied).toEqual(originalMetadata);
    expect(copied).not.toBe(originalMetadata);
    expect(copied.nested).not.toBe(originalMetadata.nested);
    expect(copied.tags).not.toBe(originalMetadata.tags);
    expect(Object.isFrozen(copied)).toBe(true);
    expect(Object.isFrozen(copied.nested)).toBe(true);
    expect(Object.isFrozen(copied.tags)).toBe(true);
    expect(Object.isFrozen(copied.flags)).toBe(true);

    originalMetadata.nested.count = 99;
    originalMetadata.tags.push("b");
    expect(copied.nested.count).toBe(1);
    expect(copied.tags).toEqual(["a"]);
  });

  it("keeps a snapshot when the original definition is modified after registration", async () => {
    const registry = new ToolRegistryImpl();
    const original = {
      id: " Snapshot.Tool ",
      name: "Original Name",
      description: "Original description",
      inputSchema: z.object({}),
      timeoutMs: 100,
      requiredScopes: ["read"],
      metadata: { nested: { value: "original" } },
      execute: async () => "original",
    };

    const descriptor = registry.register(original);

    original.id = "changed.id";
    original.name = "Changed Name";
    original.description = "Changed description";
    original.timeoutMs = 999;
    original.requiredScopes.push("write");
    original.metadata.nested.value = "changed";
    original.execute = async () => "changed";

    expect(descriptor).toMatchObject({
      id: "snapshot.tool",
      name: "Original Name",
      description: "Original description",
      timeoutMs: 100,
      requiredScopes: ["read"],
      metadata: { nested: { value: "original" } },
    });

    const snapshot = getToolExecutionSnapshot(registry, "SNAPSHOT.TOOL");
    expect(snapshot).toBeDefined();
    if (snapshot === undefined) {
      throw new Error("missing execution snapshot");
    }
    expect(snapshot.timeoutMs).toBe(100);
    expect(snapshot.requiredScopes).toEqual(["read"]);
    expect(snapshot.metadata).toEqual({ nested: { value: "original" } });
    await expect(snapshot.execute({}, {} as ToolContext)).resolves.toBe("original");
    expect(snapshot.execute).not.toBe(original.execute);
  });

  it("returns frozen descriptors that cannot mutate internal state", () => {
    const registry = new ToolRegistryImpl();
    const descriptor = registry.register(
      makeTool({
        id: "frozen.tool",
        metadata: { nested: { count: 1 } },
        requiredScopes: ["read"],
      }),
    );

    expect(Object.isFrozen(descriptor)).toBe(true);
    expect(() => {
      (descriptor as { name: string }).name = "Changed";
    }).toThrow(TypeError);
    expect(() => {
      (descriptor.metadata as { nested: { count: number } }).nested.count = 2;
    }).toThrow(TypeError);
    expect(() => {
      (descriptor.requiredScopes as string[]).push("write");
    }).toThrow(TypeError);

    expect(registry.get("frozen.tool")).toMatchObject({
      name: "Demo Tool",
      requiredScopes: ["read"],
      metadata: { nested: { count: 1 } },
    });
  });
});
