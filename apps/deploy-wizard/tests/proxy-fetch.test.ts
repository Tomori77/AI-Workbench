import { EnvHttpProxyAgent } from "undici";
import { describe, expect, it } from "vitest";

import { createRuntimeFetch } from "../src/adapters/proxy-fetch.js";

describe("createRuntimeFetch", () => {
  it("uses the base fetch directly when no proxy environment is configured", () => {
    const baseFetch: typeof fetch = async () => new Response("ok");
    const fetchImpl = createRuntimeFetch({ env: {}, fetch: baseFetch });
    expect(fetchImpl).toBe(baseFetch);
  });

  it("attaches a proxy dispatcher when HTTP(S) proxy environment is configured", async () => {
    let capturedInit: RequestInit | undefined;
    const baseFetch: typeof fetch = async (_input, init) => {
      capturedInit = init;
      return new Response("ok", { status: 200 });
    };
    const fetchImpl = createRuntimeFetch({
      env: { HTTPS_PROXY: "http://127.0.0.1:7890", NO_PROXY: "127.0.0.1,localhost" },
      fetch: baseFetch,
    });

    const response = await fetchImpl("https://example.workers.dev/", {
      method: "GET",
      credentials: "omit",
    });

    expect(response.status).toBe(200);
    expect(capturedInit?.credentials).toBe("omit");
    expect(
      (capturedInit as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher,
    ).toBeInstanceOf(EnvHttpProxyAgent);
  });

  it("prefers a non-empty lowercase proxy value over an empty uppercase value", async () => {
    let capturedInit: RequestInit | undefined;
    const baseFetch: typeof fetch = async (_input, init) => {
      capturedInit = init;
      return new Response("ok");
    };
    const fetchImpl = createRuntimeFetch({
      env: { https_proxy: "", HTTPS_PROXY: "http://127.0.0.1:7890", HTTP_PROXY: "" },
      fetch: baseFetch,
    });

    await fetchImpl("https://example.workers.dev/");
    expect(
      (capturedInit as (RequestInit & { dispatcher?: unknown }) | undefined)?.dispatcher,
    ).toBeInstanceOf(EnvHttpProxyAgent);
  });
});
