import { defineModule } from "@ai-os/core/runtime";
import type { D1DatabaseLike } from "@ai-os/database/d1";
import { apiErrorResponseSchema, healthResponseSchema } from "@ai-os/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createWorkerFetchHandler, toModuleEnv, type WorkerEnv } from "../src/worker.js";

function createFakeD1(): D1DatabaseLike {
  return {
    prepare: () => {
      const statement = {
        bind() {
          return statement;
        },
        first: async () => ({ "1": 1 }),
        run: async () => ({}),
        all: async () => ({ results: [] }),
      };
      return statement;
    },
  };
}

const silentEnv: WorkerEnv = {
  DB: createFakeD1(),
  APP_VERSION: "0.1.0-test",
  CORS_ORIGINS: "http://localhost:8787",
  LOG_LEVEL: "silent",
  WORKBENCH_PASSWORD_HASH: "not-mapped-to-modules",
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Worker runtime", () => {
  it("maps only allowlisted string config into module env", () => {
    const envWithBindingAndExtra = {
      ...silentEnv,
      DEEPSEEK_API_KEY: "test-api-key",
      DEEPSEEK_MODELS: "[]",
      DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      AI_REQUEST_TIMEOUT_MS: "1000",
      AI_STREAM_IDLE_TIMEOUT_MS: "2000",
      AI_MAX_RETRIES: "1",
      UNMAPPED_SECRET: "must-not-leak",
    } as WorkerEnv;

    const mapped = toModuleEnv(envWithBindingAndExtra);

    expect(mapped).toEqual({
      APP_VERSION: "0.1.0-test",
      CORS_ORIGINS: "http://localhost:8787",
      LOG_LEVEL: "silent",
      DEEPSEEK_API_KEY: "test-api-key",
      DEEPSEEK_MODELS: "[]",
      DEEPSEEK_BASE_URL: "https://api.deepseek.com",
      AI_REQUEST_TIMEOUT_MS: "1000",
      AI_STREAM_IDLE_TIMEOUT_MS: "2000",
      AI_MAX_RETRIES: "1",
    });
    expect("DB" in mapped).toBe(false);
    expect("UNMAPPED_SECRET" in mapped).toBe(false);
    expect("WORKBENCH_PASSWORD_HASH" in mapped).toBe(false);
  });

  it("initializes modules once across concurrent requests", async () => {
    let registerCount = 0;
    const probeModule = defineModule({
      id: "probe",
      name: "Probe",
      version: "0.1.0",
      register: async () => {
        registerCount += 1;
        await Promise.resolve();
      },
    });
    const handler = createWorkerFetchHandler({ modules: [probeModule] });

    const [healthResponse, protectedResponse] = await Promise.all([
      handler(new Request("http://localhost/api/v1/system/health"), silentEnv),
      handler(new Request("http://localhost/api/v1/does-not-exist"), silentEnv),
    ]);

    expect(registerCount).toBe(1);

    expect(healthResponse.status).toBe(200);
    const health = healthResponseSchema.parse(await healthResponse.json());
    expect(health.status).toBe("ok");
    expect(health.checks.database).toBe("ok");
    expect(health.checks.modules).toEqual({ probe: "ok" });

    expect(protectedResponse.status).toBe(401);
    const protectedBody = apiErrorResponseSchema.parse(await protectedResponse.json());
    expect(protectedBody.error.code).toBe("UNAUTHORIZED");
  });

  it("starts normally when AI config is unconfigured and health stays 200", async () => {
    const handler = createWorkerFetchHandler();

    const response = await handler(new Request("http://localhost/api/v1/system/health"), silentEnv);

    expect(response.status).toBe(200);
    const health = healthResponseSchema.parse(await response.json());
    expect(health.status).toBe("ok");
    expect(health.checks.modules).toEqual({
      dashboard: "ok",
      "ai-chat": "ok",
      settings: "ok",
    });
    expect(health.checks.modules).not.toHaveProperty("ai");
  });

  it("registers and resolves the AI module when AI config is complete and valid", async () => {
    const handler = createWorkerFetchHandler();
    const configuredEnv: WorkerEnv = {
      ...silentEnv,
      DEEPSEEK_API_KEY: "test-api-key",
      DEEPSEEK_MODELS: JSON.stringify([
        {
          id: "test-model",
          capabilities: {
            streaming: true,
            systemPrompt: true,
            temperature: true,
            jsonOutput: true,
          },
        },
      ]),
    };

    const response = await handler(
      new Request("http://localhost/api/v1/system/health"),
      configuredEnv,
    );

    expect(response.status).toBe(200);
    const health = healthResponseSchema.parse(await response.json());
    expect(health.status).toBe("ok");
    expect(health.checks.modules).toMatchObject({
      dashboard: "ok",
      "ai-chat": "ok",
      settings: "ok",
      ai: "ok",
    });
  });

  it("starts normally and skips the AI module when AI config is invalid", async () => {
    const handler = createWorkerFetchHandler();
    const invalidEnv: WorkerEnv = {
      ...silentEnv,
      DEEPSEEK_API_KEY: "test-api-key",
      DEEPSEEK_MODELS: "not-json",
    };

    const response = await handler(
      new Request("http://localhost/api/v1/system/health"),
      invalidEnv,
    );

    expect(response.status).toBe(200);
    const health = healthResponseSchema.parse(await response.json());
    expect(health.status).toBe("ok");
    expect(health.checks.modules).not.toHaveProperty("ai");
  });

  it("reports degraded health when D1 is unavailable", async () => {
    const failingD1: D1DatabaseLike = {
      prepare: () => {
        const statement = {
          bind() {
            return statement;
          },
          first: async () => {
            throw new Error("D1 unavailable");
          },
          run: async () => {
            throw new Error("D1 unavailable");
          },
          all: async () => {
            throw new Error("D1 unavailable");
          },
        };
        return statement;
      },
    };
    const handler = createWorkerFetchHandler({ modules: [] });

    const response = await handler(new Request("http://localhost/api/v1/system/health"), {
      ...silentEnv,
      DB: failingD1,
    });

    expect(response.status).toBe(503);
    const health = healthResponseSchema.parse(await response.json());
    expect(health.status).toBe("degraded");
    expect(health.checks.database).toBe("unavailable");
  });

  it("returns an API error when module initialization fails and retries later requests", async () => {
    let attempts = 0;
    const flakyModule = defineModule({
      id: "flaky",
      name: "Flaky",
      version: "0.1.0",
      register: () => {
        attempts += 1;
        if (attempts === 1) {
          throw new Error("initialization failed");
        }
      },
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const handler = createWorkerFetchHandler({ modules: [flakyModule] });

    const failed = await handler(new Request("http://localhost/api/v1/system/health"), silentEnv);
    expect(failed.status).toBe(503);
    const failureBody = apiErrorResponseSchema.parse(await failed.json());
    expect(failureBody.error.code).toBe("SERVICE_UNAVAILABLE");

    const retried = await handler(new Request("http://localhost/api/v1/system/health"), silentEnv);
    expect(retried.status).toBe(200);
    expect(attempts).toBe(2);
  });
});
