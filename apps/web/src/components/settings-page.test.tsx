import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SettingsPage } from "./settings-page";

const unconfigured = {
  provider: "deepseek",
  configured: false,
  baseUrl: "https://api.deepseek.com",
  models: ["deepseek-chat"],
  updatedAt: null,
} as const;

const configured = {
  provider: "deepseek",
  configured: true,
  baseUrl: "https://api.deepseek.com",
  models: ["deepseek-chat", "deepseek-reasoner"],
  updatedAt: new Date().toISOString(),
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("SettingsPage", () => {
  it("loads AI settings, saves an API key without storing it in browser storage", async () => {
    let putBody: unknown;
    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input.toString(), "http://localhost");
      expect(url.pathname).toBe("/api/v1/settings/ai");
      if (init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(configured);
      }
      return jsonResponse(unconfigured);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onUnauthorized = vi.fn();

    render(<SettingsPage onUnauthorized={onUnauthorized} />);

    expect(await screen.findByText("未配置")).toBeInTheDocument();
    const apiKeyInput = screen.getByLabelText("AI API Key");
    fireEvent.change(apiKeyInput, { target: { value: "sk-browser-secret" } });
    fireEvent.change(screen.getByLabelText("模型列表"), {
      target: { value: "deepseek-chat, deepseek-reasoner" },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));

    expect(await screen.findByText("已配置")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("AI 配置已保存");
    expect(putBody).toEqual({
      apiKey: "sk-browser-secret",
      baseUrl: "https://api.deepseek.com",
      models: ["deepseek-chat", "deepseek-reasoner"],
    });
    expect(apiKeyInput).toHaveValue("");
    expect(document.body.textContent).not.toContain("sk-browser-secret");
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("preserves an existing key when saving without a new API key", async () => {
    let putBody: unknown;
    const fetchMock = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "PUT") {
        putBody = JSON.parse(String(init.body));
        return jsonResponse(configured);
      }
      return jsonResponse(configured);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(<SettingsPage onUnauthorized={vi.fn()} />);

    expect(await screen.findByText("已配置")).toBeInTheDocument();
    expect(screen.getByLabelText("AI API Key")).toHaveAttribute(
      "placeholder",
      "已配置，留空保持不变",
    );
    fireEvent.click(screen.getByRole("button", { name: "保存配置" }));

    await waitFor(() => {
      expect(putBody).toEqual({
        baseUrl: "https://api.deepseek.com",
        models: ["deepseek-chat", "deepseek-reasoner"],
      });
    });
  });

  it("notifies the app when the session expires while loading settings", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401),
      ),
    );
    const onUnauthorized = vi.fn();

    render(<SettingsPage onUnauthorized={onUnauthorized} />);

    await waitFor(() => {
      expect(onUnauthorized).toHaveBeenCalledTimes(1);
    });
  });
});
