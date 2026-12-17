import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App";

const healthPayload = {
  status: "ok",
  service: "api",
  version: "0.1.0",
  timestamp: new Date().toISOString(),
  uptimeSeconds: 42,
  checks: { database: "ok" },
} as const;

function mockJsonResponse(body: unknown, status = 200) {
  return vi.fn(
    async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("App", () => {
  it("renders the shell and shows healthy system status", async () => {
    vi.stubGlobal("fetch", mockJsonResponse(healthPayload));

    render(<App />);

    expect(screen.getByText("Personal AI OS")).toBeInTheDocument();
    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    expect(screen.getByText("数据库连接正常")).toBeInTheDocument();
    expect(screen.getByText("v0.1.0")).toBeInTheDocument();
  });

  it("shows degraded status when the API reports database unavailability", async () => {
    vi.stubGlobal(
      "fetch",
      mockJsonResponse(
        { ...healthPayload, status: "degraded", checks: { database: "unavailable" } },
        503,
      ),
    );

    render(<App />);

    expect(await screen.findByText("服务降级")).toBeInTheDocument();
    expect(screen.getByText("数据库不可用")).toBeInTheDocument();
  });

  it("shows unreachable state when the API cannot be reached", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("Failed to fetch");
      }),
    );

    render(<App />);

    expect(await screen.findByText("无法连接")).toBeInTheDocument();
    expect(screen.getByText(/Failed to fetch/)).toBeInTheDocument();
  });
});
