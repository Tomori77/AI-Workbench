import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import App from "./App";
import {
  createControllableSse,
  defaultModelsResponse,
  defaultProvidersResponse,
  deltaEvent,
  startEvent,
} from "@/test/ai-chat";

const healthPayload = {
  status: "ok",
  service: "api",
  version: "0.1.0",
  timestamp: new Date().toISOString(),
  uptimeSeconds: 42,
  checks: { database: "ok" },
} as const;

const authSessionPayload = {
  authenticated: true,
  expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
} as const;

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function unauthorizedResponse(): Response {
  return jsonResponse({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401);
}

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

function mockApi(handlers: Partial<Record<string, Handler>>) {
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const raw =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(raw, "http://localhost");
    const handler = handlers[url.pathname];
    if (handler === undefined) {
      throw new Error(`Unexpected request: ${url.pathname}`);
    }
    return await handler(url, init);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("App authentication flow", () => {
  it("shows the login page when no session exists and stores no token", async () => {
    mockApi({
      "/api/v1/auth/session": () => unauthorizedResponse(),
    });

    render(<App />);

    expect(await screen.findByLabelText("工作台密码")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "登录" })).toBeInTheDocument();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("logs in with the correct password and renders the authenticated workbench", async () => {
    const fetchMock = mockApi({
      "/api/v1/auth/session": () => unauthorizedResponse(),
      "/api/v1/auth/login": () => jsonResponse(authSessionPayload),
      "/api/v1/system/health": () => jsonResponse(healthPayload),
    });

    render(<App />);

    fireEvent.change(await screen.findByLabelText("工作台密码"), {
      target: { value: "workbench-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    expect(screen.getByText("数据库连接正常")).toBeInTheDocument();
    expect(screen.getByText("v0.1.0")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "退出登录" })).toBeInTheDocument();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);

    const loginCall = fetchMock.mock.calls.find(([input]) => String(input).includes("/auth/login"));
    expect(loginCall?.[1]).toMatchObject({
      method: "POST",
      credentials: "include",
      body: JSON.stringify({ password: "workbench-password" }),
    });
  });

  it("shows a generic error for an incorrect password", async () => {
    mockApi({
      "/api/v1/auth/session": () => unauthorizedResponse(),
      "/api/v1/auth/login": () =>
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "Invalid credentials" } }, 401),
    });

    render(<App />);

    fireEvent.change(await screen.findByLabelText("工作台密码"), {
      target: { value: "wrong-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("密码错误，请重试。");
    expect(screen.getByLabelText("工作台密码")).toHaveValue("");
    expect(screen.queryByText("运行正常")).not.toBeInTheDocument();
  });

  it("shows a rate-limit message when login is throttled", async () => {
    mockApi({
      "/api/v1/auth/session": () => unauthorizedResponse(),
      "/api/v1/auth/login": () =>
        jsonResponse(
          {
            error: {
              code: "TOO_MANY_REQUESTS",
              message: "Too many login attempts. Try again later.",
            },
          },
          429,
        ),
    });

    render(<App />);

    fireEvent.change(await screen.findByLabelText("工作台密码"), {
      target: { value: "wrong-password" },
    });
    fireEvent.click(screen.getByRole("button", { name: "登录" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("尝试次数过多，请稍后再试。");
  });

  it("keeps an authenticated session on load and logs out explicitly", async () => {
    const fetchMock = mockApi({
      "/api/v1/auth/session": () => jsonResponse(authSessionPayload),
      "/api/v1/auth/logout": () => jsonResponse({ authenticated: false }),
      "/api/v1/system/health": () => jsonResponse(healthPayload),
    });

    render(<App />);

    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));

    expect(await screen.findByLabelText("工作台密码")).toBeInTheDocument();
    const logoutCall = fetchMock.mock.calls.find(([input]) =>
      String(input).includes("/auth/logout"),
    );
    expect(logoutCall?.[1]).toMatchObject({ method: "POST", credentials: "include" });
  });

  it("returns to the login page when the session expires on recheck", async () => {
    let sessionCalls = 0;
    mockApi({
      "/api/v1/auth/session": () => {
        sessionCalls += 1;
        return sessionCalls === 1 ? jsonResponse(authSessionPayload) : unauthorizedResponse();
      },
      "/api/v1/system/health": () => jsonResponse(healthPayload),
    });

    render(<App />);
    expect(await screen.findByText("运行正常")).toBeInTheDocument();

    fireEvent.focus(window);

    expect(await screen.findByLabelText("工作台密码")).toBeInTheDocument();
    expect(sessionCalls).toBeGreaterThanOrEqual(2);
  });

  it("shows degraded status for an authenticated user when the API reports database unavailability", async () => {
    mockApi({
      "/api/v1/auth/session": () => jsonResponse(authSessionPayload),
      "/api/v1/system/health": () =>
        jsonResponse(
          { ...healthPayload, status: "degraded", checks: { database: "unavailable" } },
          503,
        ),
    });

    render(<App />);

    expect(await screen.findByText("服务降级")).toBeInTheDocument();
    expect(screen.getByText("数据库不可用")).toBeInTheDocument();
  });

  it("shows unreachable health state for an authenticated user when the health API cannot be reached", async () => {
    mockApi({
      "/api/v1/auth/session": () => jsonResponse(authSessionPayload),
      "/api/v1/system/health": () => {
        throw new Error("Failed to fetch");
      },
    });

    render(<App />);

    expect(await screen.findByText("无法连接")).toBeInTheDocument();
    expect(screen.getByText(/Failed to fetch/)).toBeInTheDocument();
  });

  it("defaults to the system view and switches between system status and AI chat", async () => {
    mockApi({
      "/api/v1/auth/session": () => jsonResponse(authSessionPayload),
      "/api/v1/system/health": () => jsonResponse(healthPayload),
      "/api/v1/ai/providers": () => jsonResponse({ configured: false, providers: [] }),
    });

    render(<App />);

    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "系统状态" })).toHaveAttribute(
      "aria-current",
      "page",
    );

    fireEvent.click(screen.getByRole("button", { name: "AI 对话" }));

    expect(screen.getByRole("heading", { name: "AI 对话" })).toBeInTheDocument();
    expect(screen.queryByText("运行正常")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "AI 对话" })).toHaveAttribute("aria-current", "page");

    fireEvent.click(screen.getByRole("button", { name: "系统状态" }));

    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "AI 对话" })).not.toBeInTheDocument();
  });

  it("returns to the login page when the AI API reports a workbench 401", async () => {
    mockApi({
      "/api/v1/auth/session": () => jsonResponse(authSessionPayload),
      "/api/v1/system/health": () => jsonResponse(healthPayload),
      "/api/v1/ai/providers": () => unauthorizedResponse(),
    });

    render(<App />);

    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "AI 对话" }));

    expect(await screen.findByLabelText("工作台密码")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "AI 对话" })).not.toBeInTheDocument();
  });

  it("cancels the active AI stream immediately on logout and stays unauthenticated if logout fails", async () => {
    const stream = createControllableSse();
    let chatSignal: AbortSignal | undefined;
    let rejectLogout: ((reason?: unknown) => void) | undefined;
    const fetchMock = mockApi({
      "/api/v1/auth/session": () => jsonResponse(authSessionPayload),
      "/api/v1/auth/logout": () =>
        new Promise<Response>((_resolve, reject) => {
          rejectLogout = reject;
        }),
      "/api/v1/system/health": () => jsonResponse(healthPayload),
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
      "/api/v1/ai/chat": (_url, init) => {
        chatSignal = init?.signal ?? undefined;
        return stream.response;
      },
    });

    render(<App />);
    expect(await screen.findByText("运行正常")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "AI 对话" }));
    await waitFor(() =>
      expect(screen.getByRole("combobox", { name: "模型" })).toHaveValue("deepseek:deepseek-chat"),
    );

    fireEvent.change(screen.getByLabelText("消息输入"), { target: { value: "logout me" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(chatSignal).toBeDefined());
    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("partial answer"));
    });
    expect(await screen.findByText("partial answer")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
    expect(await screen.findByLabelText("工作台密码")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "AI 对话" })).not.toBeInTheDocument();
    expect(chatSignal?.aborted).toBe(true);
    await waitFor(() => expect(stream.wasCancelled()).toBe(true));
    expect(
      fetchMock.mock.calls.filter(([input]) => String(input).includes("/auth/logout")),
    ).toHaveLength(1);

    await act(async () => {
      rejectLogout?.(new Error("Failed to fetch"));
      await Promise.resolve();
    });

    expect(screen.getByLabelText("工作台密码")).toBeInTheDocument();
  });
});
