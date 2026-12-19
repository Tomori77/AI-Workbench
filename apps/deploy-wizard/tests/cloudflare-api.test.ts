import { describe, expect, it } from "vitest";

import { CloudflareApiAdapter, CLOUDFLARE_API_BASE_URL } from "../src/adapters/cloudflare-api.js";
import { DeploymentError } from "../src/errors.js";
import { TEST_ACCOUNT_ID, TEST_API_TOKEN } from "./fakes.js";

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly authorization: string | null;
  readonly redirect: RequestInit["redirect"];
  readonly credentials: RequestInit["credentials"];
  readonly body: string | undefined;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function createFetch(handler: (request: CapturedRequest) => Promise<Response> | Response): {
  readonly fetchImpl: typeof fetch;
  readonly requests: CapturedRequest[];
} {
  const requests: CapturedRequest[] = [];
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const headers = new Headers(init?.headers);
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? "GET",
      authorization: headers.get("authorization"),
      redirect: init?.redirect,
      credentials: init?.credentials,
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    requests.push(captured);
    return handler(captured);
  };
  return { fetchImpl, requests };
}

async function expectSafeError(
  action: () => Promise<unknown>,
  code: string,
): Promise<DeploymentError> {
  try {
    await action();
  } catch (error) {
    expect(error).toBeInstanceOf(DeploymentError);
    if (error instanceof DeploymentError) {
      expect(error.code).toBe(code);
      const serialized = JSON.stringify({ message: error.message, stack: error.stack });
      expect(serialized).not.toContain(TEST_API_TOKEN);
      expect(serialized).not.toContain(TEST_ACCOUNT_ID);
      return error;
    }
    throw error;
  }
  throw new Error("Expected Cloudflare API error");
}

describe("CloudflareApiAdapter", () => {
  it("verifies tokens with the fixed endpoint, bearer header, and redirect disabled", async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse({ success: true, result: { id: "token-id", status: "active" } }),
    );
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });

    await expect(adapter.verifyToken(TEST_API_TOKEN)).resolves.toEqual({ active: true });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: `${CLOUDFLARE_API_BASE_URL}/user/tokens/verify`,
      method: "GET",
      authorization: `Bearer ${TEST_API_TOKEN}`,
      redirect: "error",
      credentials: "omit",
    });
    expect(requests[0]?.url).not.toContain(TEST_API_TOKEN);
    expect(requests[0]?.body).toBeUndefined();
  });

  it("maps token, account, and network failures to safe errors", async () => {
    const unauthorized = createFetch(() => jsonResponse({ success: false }, 401));
    await expectSafeError(
      () => new CloudflareApiAdapter({ fetch: unauthorized.fetchImpl }).verifyToken(TEST_API_TOKEN),
      "TOKEN_INVALID",
    );

    const networkFailure: typeof fetch = async () => {
      throw new Error(`network failure ${TEST_API_TOKEN}`);
    };
    await expectSafeError(
      () => new CloudflareApiAdapter({ fetch: networkFailure }).verifyToken(TEST_API_TOKEN),
      "CLOUDFLARE_API_ERROR",
    );

    const forbidden = createFetch(() => jsonResponse({ success: false }, 403));
    await expectSafeError(
      () =>
        new CloudflareApiAdapter({ fetch: forbidden.fetchImpl }).checkAccount({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
        }),
      "ACCOUNT_ACCESS_DENIED",
    );
  });

  it("checks account and Worker existence with 404 treated as absent", async () => {
    const { fetchImpl, requests } = createFetch((request) => {
      if (request.url.endsWith(`/accounts/${TEST_ACCOUNT_ID}`)) {
        return jsonResponse({ success: true, result: { id: TEST_ACCOUNT_ID, name: "My Account" } });
      }
      if (request.url.endsWith(`/accounts/${TEST_ACCOUNT_ID}/workers/scripts/personal-ai-os`)) {
        return jsonResponse({ success: false }, 404);
      }
      return jsonResponse({ success: false }, 500);
    });
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });
    const context = { accountId: TEST_ACCOUNT_ID, apiToken: TEST_API_TOKEN };

    await expect(adapter.checkAccount(context)).resolves.toEqual({
      accountId: TEST_ACCOUNT_ID,
      name: "My Account",
    });
    await expect(adapter.getWorker({ ...context, workerName: "personal-ai-os" })).resolves.toEqual({
      workerName: "personal-ai-os",
      exists: false,
    });
    expect(requests.map((request) => request.url)).toEqual([
      `${CLOUDFLARE_API_BASE_URL}/accounts/${TEST_ACCOUNT_ID}`,
      `${CLOUDFLARE_API_BASE_URL}/accounts/${TEST_ACCOUNT_ID}/workers/scripts/personal-ai-os`,
    ]);
    for (const request of requests) {
      expect(request.authorization).toBe(`Bearer ${TEST_API_TOKEN}`);
      expect(request.url).not.toContain(TEST_API_TOKEN);
    }
  });

  it("lists and creates D1 databases through fixed endpoints without exposing credentials", async () => {
    const { fetchImpl, requests } = createFetch((request) => {
      if (request.method === "GET") {
        return jsonResponse({
          success: true,
          result: [
            { uuid: "db-uuid-1", name: "first" },
            { id: "db-id-2", name: "second" },
          ],
        });
      }
      return jsonResponse(
        { success: true, result: { uuid: "created-db-id", name: "personal-ai-os-db" } },
        201,
      );
    });
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });
    const context = { accountId: TEST_ACCOUNT_ID, apiToken: TEST_API_TOKEN };

    await expect(adapter.listD1Databases(context)).resolves.toEqual([
      { id: "db-uuid-1", name: "first" },
      { id: "db-id-2", name: "second" },
    ]);
    await expect(
      adapter.createD1Database({ ...context, databaseName: "personal-ai-os-db" }),
    ).resolves.toEqual({ id: "created-db-id", name: "personal-ai-os-db" });

    expect(requests).toHaveLength(2);
    expect(requests[0]?.method).toBe("GET");
    expect(requests[1]).toMatchObject({
      url: `${CLOUDFLARE_API_BASE_URL}/accounts/${TEST_ACCOUNT_ID}/d1/database`,
      method: "POST",
      body: JSON.stringify({ name: "personal-ai-os-db" }),
      authorization: `Bearer ${TEST_API_TOKEN}`,
      redirect: "error",
    });
    expect(requests[1]?.body).not.toContain(TEST_API_TOKEN);
  });

  it("detects an existing Worker when the script endpoint returns non-JSON source", async () => {
    const source = "export default { async fetch() { return new Response('ok'); } };";
    const { fetchImpl, requests } = createFetch(
      () =>
        new Response(source, {
          status: 200,
          headers: { "Content-Type": "application/javascript" },
        }),
    );
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });
    const context = { accountId: TEST_ACCOUNT_ID, apiToken: TEST_API_TOKEN };

    await expect(adapter.getWorker({ ...context, workerName: "personal-ai-os" })).resolves.toEqual({
      workerName: "personal-ai-os",
      exists: true,
    });
    expect(requests[0]?.url).toBe(
      `${CLOUDFLARE_API_BASE_URL}/accounts/${TEST_ACCOUNT_ID}/workers/scripts/personal-ai-os`,
    );
  });

  it("includes failed endpoint, HTTP status, and sanitized Cloudflare errors", async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse(
        {
          success: false,
          errors: [
            {
              code: 10000,
              message: `Authentication error for ${TEST_API_TOKEN} on ${TEST_ACCOUNT_ID}`,
            },
            { code: 10001, message: "Second error" },
          ],
        },
        500,
      ),
    );
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });

    const error = await expectSafeError(
      () =>
        adapter.getWorker({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
          workerName: "personal-ai-os",
        }),
      "CLOUDFLARE_API_ERROR",
    );

    expect(error.message).toContain("GET /accounts/{accountId}/workers/scripts/{workerName}");
    expect(error.message).toContain("HTTP 500");
    expect(error.message).toContain("[10000]");
    expect(error.message).toContain("Authentication error");
    expect(error.message).toContain("[redacted]");
    expect(error.message).not.toContain(TEST_API_TOKEN);
    expect(error.message).not.toContain(TEST_ACCOUNT_ID);
  });

  it("reports non-JSON error responses with endpoint, status, and a redacted snippet", async () => {
    const { fetchImpl } = createFetch(
      () =>
        new Response(`<html>bad gateway ${TEST_API_TOKEN} ${TEST_ACCOUNT_ID}</html>`, {
          status: 502,
          headers: { "Content-Type": "text/html" },
        }),
    );
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });

    const error = await expectSafeError(
      () =>
        adapter.listD1Databases({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
        }),
      "CLOUDFLARE_API_ERROR",
    );

    expect(error.message).toContain("GET /accounts/{accountId}/d1/database");
    expect(error.message).toContain("HTTP 502");
    expect(error.message).toContain("non-JSON response");
    expect(error.message).toContain("[redacted]");
  });

  it("rejects unexpected JSON response structures with endpoint and status", async () => {
    const { fetchImpl } = createFetch(() => jsonResponse([], 200));
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });

    const error = await expectSafeError(
      () =>
        adapter.listD1Databases({
          accountId: TEST_ACCOUNT_ID,
          apiToken: TEST_API_TOKEN,
        }),
      "CLOUDFLARE_API_ERROR",
    );

    expect(error.message).toContain("GET /accounts/{accountId}/d1/database");
    expect(error.message).toContain("HTTP 200");
    expect(error.message).toContain("unexpected JSON response structure");
  });

  it("resolves workers.dev origins and rejects malformed subdomain responses", async () => {
    const { fetchImpl, requests } = createFetch(() =>
      jsonResponse({ success: true, result: { subdomain: "test-subdomain" } }),
    );
    const adapter = new CloudflareApiAdapter({ fetch: fetchImpl });
    const context = { accountId: TEST_ACCOUNT_ID, apiToken: TEST_API_TOKEN };

    await expect(
      adapter.getWorkersDevOrigin({ ...context, workerName: "personal-ai-os" }),
    ).resolves.toBe("https://personal-ai-os.test-subdomain.workers.dev");
    expect(requests[0]?.url).toBe(
      `${CLOUDFLARE_API_BASE_URL}/accounts/${TEST_ACCOUNT_ID}/workers/subdomain`,
    );

    const invalid = createFetch(() => jsonResponse({ success: true, result: {} }));
    await expectSafeError(
      () =>
        new CloudflareApiAdapter({ fetch: invalid.fetchImpl }).getWorkersDevOrigin({
          ...context,
          workerName: "personal-ai-os",
        }),
      "WORKERS_DEV_SUBDOMAIN_UNAVAILABLE",
    );
  });
});
