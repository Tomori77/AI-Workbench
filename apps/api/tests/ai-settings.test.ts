import type { AiService } from "@ai-os/ai";
import {
  createAuthService,
  createMemoryLoginLimitStore,
  createMemorySessionStore,
  hashPassword,
  SESSION_COOKIE_NAME,
} from "@ai-os/auth";
import type { D1DatabaseLike, D1PreparedStatementLike } from "@ai-os/database/d1";
import { createLogger } from "@ai-os/logger";
import { API_BASE_PATH, aiProviderListResponseSchema, aiSettingsStatusSchema } from "@ai-os/shared";
import { describe, expect, it, vi } from "vitest";
import { createAiSettingsService } from "../src/ai-settings.js";
import { createApp } from "../src/app.js";

const logger = createLogger({ name: "api-ai-settings-test", level: "silent" });
const PASSWORD = "test-password";
const passwordHash = await hashPassword(PASSWORD, { iterations: 1000 });
const API_KEY = "sk-test-secret-key";

function createMemoryD1() {
  let row: Record<string, unknown> | null = null;
  const database: D1DatabaseLike = {
    prepare(query: string): D1PreparedStatementLike {
      let values: unknown[] = [];
      const statement = {
        bind(...next: unknown[]) {
          values = next;
          return statement;
        },
        async first() {
          if (query.startsWith("SELECT encrypted_api_key")) {
            return row;
          }
          throw new Error(`Unexpected first query: ${query}`);
        },
        async run() {
          if (query.startsWith("INSERT INTO ai_provider_config")) {
            const [id, provider, encryptedApiKey, baseUrl, modelsJson, updatedAt] = values;
            row = {
              id,
              provider,
              encrypted_api_key: encryptedApiKey,
              base_url: baseUrl,
              models_json: modelsJson,
              updated_at: updatedAt,
            };
            return { success: true };
          }
          if (query.startsWith("DELETE FROM ai_provider_config")) {
            row = null;
            return { success: true };
          }
          throw new Error(`Unexpected run query: ${query}`);
        },
        async all() {
          return { results: [] };
        },
      };
      return statement;
    },
  };
  return {
    database,
    getRow: () => row,
    setRow: (value: Record<string, unknown> | null) => {
      row = value;
    },
  };
}

function completionResponse(): Response {
  return new Response(
    JSON.stringify({
      id: "completion-1",
      choices: [{ message: { content: "hello from model" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function login(app: ReturnType<typeof createApp>): Promise<Record<string, string>> {
  const response = await app.fetch(
    new Request(`http://localhost${API_BASE_PATH}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: PASSWORD }),
    }),
  );
  expect(response.status).toBe(200);
  const setCookie = response.headers.get("set-cookie") ?? "";
  const token = setCookie.split(";")[0]?.split("=")[1] ?? "";
  expect(token.length).toBeGreaterThan(0);
  return { cookie: `${SESSION_COOKIE_NAME}=${token}` };
}

function createHarness(settings?: ReturnType<typeof createAiSettingsService>) {
  const auth = createAuthService({
    passwordHash,
    sessionStore: createMemorySessionStore(),
    loginLimitStore: createMemoryLoginLimitStore(),
  });
  return createApp({
    logger,
    database: { checkConnection: async () => undefined },
    auth,
    version: "0.1.0-test",
    corsOrigins: ["http://localhost:5173"],
    ...(settings !== undefined
      ? { aiSettings: settings, resolveAi: () => settings.resolveAiService() }
      : {}),
  });
}

function settingsRequest(
  method: "GET" | "PUT" | "DELETE",
  headers: Record<string, string> = {},
  body?: unknown,
): Request {
  return new Request(`http://localhost${API_BASE_PATH}/settings/ai`, {
    method,
    headers: {
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
}

describe("D1-backed AI settings service", () => {
  it("encrypts the API key at rest, persists status, and builds a working AI service", async () => {
    const memory = createMemoryD1();
    const fetchMock = vi.fn(async () => completionResponse());
    const settings = createAiSettingsService({
      database: memory.database,
      passwordHash,
      logger,
      fetch: fetchMock,
      now: () => 1_700_000_000_000,
    });

    expect(await settings.getStatus()).toEqual({
      provider: "deepseek",
      configured: false,
      baseUrl: "https://api.deepseek.com",
      models: ["deepseek-chat"],
      updatedAt: null,
    });

    const updated = await settings.update({
      apiKey: API_KEY,
      baseUrl: "https://example.test/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
    });
    expect(updated).toEqual({
      provider: "deepseek",
      configured: true,
      baseUrl: "https://example.test/v1",
      models: ["deepseek-chat", "deepseek-reasoner"],
      updatedAt: "2023-11-14T22:13:20.000Z",
    });
    expect(JSON.stringify(updated)).not.toContain(API_KEY);

    const storedRow = memory.getRow();
    expect(storedRow?.base_url).toBe("https://example.test/v1");
    expect(storedRow?.models_json).toBe(JSON.stringify(["deepseek-chat", "deepseek-reasoner"]));
    expect(storedRow?.encrypted_api_key).toEqual(expect.any(String));
    expect(String(storedRow?.encrypted_api_key)).not.toContain(API_KEY);
    expect(String(storedRow?.encrypted_api_key)).toMatch(/^v1:[0-9a-f]+:[0-9a-f]+$/);

    expect(await settings.getStatus()).toEqual(updated);

    const service = await settings.resolveAiService();
    expect(service?.listProviders().map((provider) => provider.id)).toEqual(["deepseek"]);
    expect(service?.listModels().map((model) => model.ref)).toEqual([
      "deepseek:deepseek-chat",
      "deepseek:deepseek-reasoner",
    ]);

    const response = await service?.complete({
      model: "deepseek:deepseek-chat",
      messages: [{ role: "user", content: "hi" }],
    });
    expect(response?.content).toBe("hello from model");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://example.test/v1/chat/completions");
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${API_KEY}`);
    expect(String(init.body)).toContain('"model":"deepseek-chat"');

    const preserved = await settings.update({ baseUrl: "https://new.example.test" });
    expect(preserved.configured).toBe(true);
    expect(preserved.baseUrl).toBe("https://new.example.test");
    expect(preserved.models).toEqual(["deepseek-chat", "deepseek-reasoner"]);
    expect(memory.getRow()?.encrypted_api_key).toBe(storedRow?.encrypted_api_key);

    expect(await settings.clear()).toEqual({
      provider: "deepseek",
      configured: false,
      baseUrl: "https://api.deepseek.com",
      models: ["deepseek-chat"],
      updatedAt: null,
    });
    expect(memory.getRow()).toBeNull();
    expect(await settings.resolveAiService()).toBeUndefined();
  });

  it("reports reconfiguration needed when the stored key cannot be decrypted", async () => {
    const memory = createMemoryD1();
    const writer = createAiSettingsService({
      database: memory.database,
      passwordHash,
      logger,
    });
    await writer.update({ apiKey: API_KEY, models: ["deepseek-chat"] });

    const fallbackAi: AiService = {
      listProviders: () => [],
      listModels: () => [],
      complete: vi.fn(),
      stream: vi.fn(),
    };
    const reader = createAiSettingsService({
      database: memory.database,
      passwordHash: await hashPassword("rotated-password", { iterations: 1000 }),
      logger,
      fallbackAi,
    });

    const status = await reader.getStatus();
    expect(status.configured).toBe(false);
    expect(status.needsReconfiguration).toBe(true);
    expect(status.models).toEqual(["deepseek-chat"]);
    expect(JSON.stringify(status)).not.toContain(API_KEY);
    expect(await reader.resolveAiService()).toBe(fallbackAi);
  });
});

describe("AI settings API", () => {
  it("requires authentication and returns no-store responses", async () => {
    const memory = createMemoryD1();
    const settings = createAiSettingsService({
      database: memory.database,
      passwordHash,
      logger,
    });
    const app = createHarness(settings);

    const unauthorized = await Promise.all([
      app.fetch(settingsRequest("GET")),
      app.fetch(settingsRequest("PUT", {}, { apiKey: API_KEY })),
      app.fetch(settingsRequest("DELETE")),
    ]);
    for (const response of unauthorized) {
      expect(response.status).toBe(401);
    }
    expect(memory.getRow()).toBeNull();

    const authHeaders = await login(app);
    const response = await app.fetch(settingsRequest("GET", authHeaders));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(aiSettingsStatusSchema.parse(await response.json())).toMatchObject({
      provider: "deepseek",
      configured: false,
    });
  });

  it("validates, saves, exposes the configured provider, and clears settings", async () => {
    const memory = createMemoryD1();
    const settings = createAiSettingsService({
      database: memory.database,
      passwordHash,
      logger,
    });
    const app = createHarness(settings);
    const authHeaders = await login(app);

    const invalid = await app.fetch(
      settingsRequest("PUT", authHeaders, {
        apiKey: API_KEY,
        baseUrl: "https://user:pass@example.test",
      }),
    );
    expect(invalid.status).toBe(400);
    expect(memory.getRow()).toBeNull();

    const missingKey = await app.fetch(
      settingsRequest("PUT", authHeaders, { baseUrl: "https://example.test" }),
    );
    expect(missingKey.status).toBe(400);
    expect(memory.getRow()).toBeNull();

    const savedResponse = await app.fetch(
      settingsRequest("PUT", authHeaders, {
        apiKey: API_KEY,
        baseUrl: "https://example.test",
        models: ["deepseek-chat", "deepseek-reasoner"],
      }),
    );
    expect(savedResponse.status).toBe(200);
    expect(savedResponse.headers.get("cache-control")).toBe("no-store");
    const savedText = await savedResponse.text();
    expect(savedText).not.toContain(API_KEY);
    expect(aiSettingsStatusSchema.parse(JSON.parse(savedText))).toMatchObject({
      provider: "deepseek",
      configured: true,
      baseUrl: "https://example.test",
      models: ["deepseek-chat", "deepseek-reasoner"],
    });

    const providersResponse = await app.fetch(
      new Request(`http://localhost${API_BASE_PATH}/ai/providers`, { headers: authHeaders }),
    );
    expect(providersResponse.status).toBe(200);
    expect(aiProviderListResponseSchema.parse(await providersResponse.json())).toEqual({
      configured: true,
      providers: [{ id: "deepseek" }],
    });

    const clearedResponse = await app.fetch(settingsRequest("DELETE", authHeaders));
    expect(clearedResponse.status).toBe(200);
    expect(clearedResponse.headers.get("cache-control")).toBe("no-store");
    expect(aiSettingsStatusSchema.parse(await clearedResponse.json())).toMatchObject({
      configured: false,
    });
    expect(memory.getRow()).toBeNull();

    const providersAfterClear = await app.fetch(
      new Request(`http://localhost${API_BASE_PATH}/ai/providers`, { headers: authHeaders }),
    );
    expect(aiProviderListResponseSchema.parse(await providersAfterClear.json())).toEqual({
      configured: false,
      providers: [],
    });
  });

  it("returns 503 when settings storage is not available in the runtime", async () => {
    const app = createHarness();
    const authHeaders = await login(app);
    const response = await app.fetch(settingsRequest("GET", authHeaders));
    expect(response.status).toBe(503);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
