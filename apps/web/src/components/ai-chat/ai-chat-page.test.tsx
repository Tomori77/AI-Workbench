import { DEFAULT_AI_CHAT_LIMITS } from "@ai-os/shared";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AiChatPage } from "./ai-chat-page";
import {
  createControllableSse,
  defaultModels,
  defaultModelsResponse,
  defaultProvidersResponse,
  deltaEvent,
  doneEvent,
  errorEvent,
  jsonResponse,
  makeModel,
  sseResponse,
  startEvent,
  stubFetchRoutes,
  usageEvent,
} from "@/test/ai-chat";

function renderPage() {
  const onUnauthorized = vi.fn();
  const view = render(<AiChatPage onUnauthorized={onUnauthorized} />);
  return { onUnauthorized, ...view };
}

async function waitForDefaultCatalog() {
  await waitFor(() => {
    expect(screen.getByRole("combobox", { name: "Provider" })).toHaveValue("deepseek");
    expect(screen.getByRole("combobox", { name: "模型" })).toHaveValue("deepseek:deepseek-chat");
  });
}

function installDefaultCatalogAndChat(
  onChat: (url: URL, init?: RequestInit) => Response | Promise<Response>,
) {
  return stubFetchRoutes({
    "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
    "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    "/api/v1/ai/chat": onChat,
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

describe("AiChatPage catalog", () => {
  it("loads providers and models and selects the first streaming model by default", async () => {
    const fetchMock = stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    renderPage();

    await waitForDefaultCatalog();

    expect(screen.getByLabelText("消息输入")).toBeEnabled();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(screen.getByText(/当前模型/)).toHaveTextContent("DeepSeek Chat");
    expect(screen.queryByText(/AI 服务未配置/)).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("shows an unconfigured notice, disables controls, and does not request models", async () => {
    const fetchMock = stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse({ configured: false, providers: [] }),
    });
    renderPage();

    expect(
      await screen.findByText("AI 服务未配置，请先在「设置」中完成 AI Provider 配置。"),
    ).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Provider" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "模型" })).toBeDisabled();
    expect(screen.getByLabelText("消息输入")).toBeDisabled();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/ai/models"))).toBe(
      false,
    );
  });

  it("shows refresh failure with retry while retaining the unconfigured notice", async () => {
    let providerCalls = 0;
    let modelCalls = 0;
    stubFetchRoutes({
      "/api/v1/ai/providers": () => {
        providerCalls += 1;
        if (providerCalls === 1) {
          return jsonResponse({ configured: false, providers: [] });
        }
        if (providerCalls === 2) {
          return jsonResponse(
            { error: { code: "SERVICE_UNAVAILABLE", message: "raw provider error" } },
            503,
          );
        }
        return jsonResponse(defaultProvidersResponse);
      },
      "/api/v1/ai/models": () => {
        modelCalls += 1;
        return jsonResponse(defaultModelsResponse);
      },
    });
    renderPage();

    expect(
      await screen.findByText("AI 服务未配置，请先在「设置」中完成 AI Provider 配置。"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "刷新" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("AI 服务暂不可用，请稍后重试。");
    expect(
      screen.getByText("AI 服务未配置，请先在「设置」中完成 AI Provider 配置。"),
    ).toBeInTheDocument();
    expect(screen.queryByText("raw provider error")).not.toBeInTheDocument();
    expect(modelCalls).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitForDefaultCatalog();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(/AI 服务未配置/)).not.toBeInTheDocument();
    expect(providerCalls).toBe(3);
    expect(modelCalls).toBe(1);
  });

  it("triggers Session expiry when the models request returns HTTP 401", async () => {
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () =>
        jsonResponse({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401),
    });
    const { onUnauthorized } = renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent("登录状态已失效，请重新登录。");
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Authentication required")).not.toBeInTheDocument();
  });

  it("shows provider load failure with retry and then loads the catalog", async () => {
    let providerCalls = 0;
    stubFetchRoutes({
      "/api/v1/ai/providers": () => {
        providerCalls += 1;
        return providerCalls === 1
          ? jsonResponse(
              { error: { code: "SERVICE_UNAVAILABLE", message: "raw provider error" } },
              503,
            )
          : jsonResponse(defaultProvidersResponse);
      },
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent("AI 服务暂不可用，请稍后重试。");
    expect(screen.queryByText("raw provider error")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitForDefaultCatalog();
    expect(providerCalls).toBe(2);
  });

  it("shows model load failure with retry and then enables sending", async () => {
    let modelCalls = 0;
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => {
        modelCalls += 1;
        return modelCalls === 1
          ? jsonResponse({ error: { code: "SERVICE_UNAVAILABLE", message: "raw" } }, 503)
          : jsonResponse(defaultModelsResponse);
      },
    });
    renderPage();

    expect(await screen.findByRole("alert")).toHaveTextContent("AI 服务暂不可用，请稍后重试。");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));

    await waitForDefaultCatalog();
    expect(screen.getByLabelText("消息输入")).toBeEnabled();
    expect(modelCalls).toBe(2);
  });

  it("filters models by provider, selects its first streaming model, and allows model selection", async () => {
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    renderPage();
    await waitForDefaultCatalog();

    const providerSelect = screen.getByRole("combobox", { name: "Provider" });
    const modelSelect = screen.getByRole("combobox", { name: "模型" }) as HTMLSelectElement;

    fireEvent.change(providerSelect, { target: { value: "openai" } });

    expect(providerSelect).toHaveValue("openai");
    expect(modelSelect).toHaveValue("openai:gpt-4o");
    expect(Array.from(modelSelect.options).map((option) => option.value)).toEqual([
      "openai:gpt-4o",
    ]);

    fireEvent.change(providerSelect, { target: { value: "deepseek" } });
    expect(modelSelect).toHaveValue("deepseek:deepseek-chat");
    expect(Array.from(modelSelect.options).map((option) => option.value)).toEqual([
      "deepseek:deepseek-plain",
      "deepseek:deepseek-chat",
      "deepseek:deepseek-reasoner",
    ]);

    fireEvent.change(modelSelect, { target: { value: "deepseek:deepseek-reasoner" } });
    expect(modelSelect).toHaveValue("deepseek:deepseek-reasoner");
    expect(screen.getByText(/当前模型/)).toHaveTextContent("DeepSeek Reasoner");
  });

  it("shows a warning and disables sending when the provider has no streaming models", async () => {
    stubFetchRoutes({
      "/api/v1/ai/providers": () =>
        jsonResponse({ configured: true, providers: [{ id: "local" }] }),
      "/api/v1/ai/models": () =>
        jsonResponse({
          configured: true,
          models: [makeModel("local", "plain", "Plain Model", false)],
        }),
    });
    renderPage();

    expect(
      await screen.findByText("当前 Provider 没有支持流式输出的模型，请切换其他 Provider。"),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("消息输入")).toBeDisabled();
    expect(screen.getByRole("button", { name: "发送" })).toBeDisabled();
  });

  it("retains usable catalog data on refresh failure and reselects a missing model", async () => {
    let modelCalls = 0;
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => {
        modelCalls += 1;
        if (modelCalls === 3) {
          return jsonResponse({ error: { code: "SERVICE_UNAVAILABLE", message: "raw" } }, 503);
        }
        if (modelCalls >= 4) {
          return jsonResponse({
            configured: true,
            models: defaultModels.filter((model) => model.ref !== "deepseek:deepseek-reasoner"),
          });
        }
        return jsonResponse(defaultModelsResponse);
      },
    });
    renderPage();
    await waitForDefaultCatalog();

    const modelSelect = screen.getByRole("combobox", { name: "模型" });
    fireEvent.change(modelSelect, { target: { value: "deepseek:deepseek-reasoner" } });
    expect(modelSelect).toHaveValue("deepseek:deepseek-reasoner");

    const refreshButton = screen.getByRole("button", { name: "刷新" });
    fireEvent.click(refreshButton);
    await waitFor(() => expect(refreshButton).toBeEnabled());
    expect(modelSelect).toHaveValue("deepseek:deepseek-reasoner");

    fireEvent.click(refreshButton);
    expect(await screen.findByRole("alert")).toHaveTextContent("AI 服务暂不可用，请稍后重试。");
    expect(modelSelect).toHaveValue("deepseek:deepseek-reasoner");
    expect(screen.getByLabelText("消息输入")).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(modelSelect).toHaveValue("deepseek:deepseek-chat"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(modelCalls).toBe(4);
  });
});

describe("AiChatPage conversation", () => {
  it("sends a streaming request, appends deltas, handles usage and done, and stores nothing", async () => {
    const stream = createControllableSse();
    const chatBodies: unknown[] = [];
    installDefaultCatalogAndChat((_url, init) => {
      chatBodies.push(JSON.parse(String(init?.body)));
      return stream.response;
    });
    renderPage();
    await waitForDefaultCatalog();

    const textarea = screen.getByLabelText("消息输入");
    fireEvent.change(textarea, { target: { value: "你好" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByText("你好")).toBeInTheDocument();
    await waitFor(() => expect(chatBodies).toHaveLength(1));
    expect(chatBodies[0]).toEqual({
      model: "deepseek:deepseek-chat",
      messages: [{ role: "user", content: "你好" }],
      stream: true,
    });
    expect(textarea).toHaveValue("");
    expect(screen.getByRole("button", { name: "停止生成" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Provider" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "模型" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "刷新" })).toBeDisabled();

    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("你"));
      stream.emit("delta", deltaEvent("好！"));
    });
    expect(await screen.findByText("你好！")).toBeInTheDocument();
    expect(screen.getByText("生成中")).toBeInTheDocument();

    act(() => {
      stream.emit("usage", usageEvent());
    });
    expect(screen.getByText("生成中")).toBeInTheDocument();

    act(() => {
      stream.emit("done", doneEvent());
    });
    await waitFor(() => expect(screen.getByText("已完成")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "停止生成" })).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Provider" })).toBeEnabled();
    expect(window.localStorage.length).toBe(0);
    expect(window.sessionStorage.length).toBe(0);
  });

  it("stops generation, preserves partial content, keeps the next draft, and blocks duplicate sends", async () => {
    const stream = createControllableSse();
    const chatCalls: unknown[] = [];
    let chatSignal: AbortSignal | undefined;
    installDefaultCatalogAndChat((_url, init) => {
      chatCalls.push(JSON.parse(String(init?.body)));
      chatSignal = init?.signal ?? undefined;
      return stream.response;
    });
    renderPage();
    await waitForDefaultCatalog();

    const textarea = screen.getByLabelText("消息输入");
    fireEvent.change(textarea, { target: { value: "问题" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(chatCalls).toHaveLength(1));

    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("部分回答"));
    });
    expect(await screen.findByText("部分回答")).toBeInTheDocument();

    fireEvent.change(textarea, { target: { value: "下一条草稿" } });
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(chatCalls).toHaveLength(1);
    expect(screen.getByRole("button", { name: "停止生成" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "停止生成" }));

    await waitFor(() => expect(screen.getByText("已停止")).toBeInTheDocument());
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument());
    expect(screen.getByText("部分回答")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(textarea).toHaveValue("下一条草稿");
    expect(chatSignal?.aborted).toBe(true);
    expect(chatCalls).toHaveLength(1);
  });

  it("shows a safe error from an SSE error event, preserves partial content, and unlocks sending", async () => {
    const stream = createControllableSse();
    installDefaultCatalogAndChat(() => stream.response);
    renderPage();
    await waitForDefaultCatalog();

    fireEvent.change(screen.getByLabelText("消息输入"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());

    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("partial"));
      stream.emit("error", errorEvent("SERVICE_UNAVAILABLE", "provider secret detail"));
    });

    expect(await screen.findByText("AI 服务暂不可用，请稍后重试。")).toBeInTheDocument();
    expect(screen.getByText("partial")).toBeInTheDocument();
    expect(screen.getByText("生成失败")).toBeInTheDocument();
    expect(screen.queryByText("provider secret detail")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
  });

  it("preserves partial content on stream interruption", async () => {
    const stream = createControllableSse();
    installDefaultCatalogAndChat(() => stream.response);
    renderPage();
    await waitForDefaultCatalog();

    fireEvent.change(screen.getByLabelText("消息输入"), { target: { value: "hello" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("hello")).toBeInTheDocument());

    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("still here"));
    });
    expect(await screen.findByText("still here")).toBeInTheDocument();

    act(() => {
      stream.fail(new Error("socket closed"));
    });

    expect(await screen.findByText("连接中断，已保留已生成内容。")).toBeInTheDocument();
    expect(screen.getByText("still here")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument();
  });

  it("marks empty completed replies and preserves content on HTTP errors", async () => {
    const stream = createControllableSse();
    let chatCalls = 0;
    installDefaultCatalogAndChat(() => {
      chatCalls += 1;
      if (chatCalls === 1) {
        return stream.response;
      }
      return jsonResponse(
        { error: { code: "SERVICE_UNAVAILABLE", message: "raw backend detail" } },
        503,
      );
    });
    renderPage();
    await waitForDefaultCatalog();

    const textarea = screen.getByLabelText("消息输入");
    fireEvent.change(textarea, { target: { value: "empty" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("empty")).toBeInTheDocument());
    act(() => {
      stream.emit("start", startEvent());
      stream.emit("done", doneEvent());
    });
    expect(await screen.findByText("模型未返回内容")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument());

    fireEvent.change(textarea, { target: { value: "http failure" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    expect(await screen.findByText("AI 服务暂不可用，请稍后重试。")).toBeInTheDocument();
    expect(screen.queryByText("raw backend detail")).not.toBeInTheDocument();
    expect(screen.getByText("http failure")).toBeInTheDocument();
  });

  it("triggers Session expiry only for HTTP 401 and not for an SSE UNAUTHORIZED error", async () => {
    const stream = createControllableSse();
    let chatCalls = 0;
    installDefaultCatalogAndChat(() => {
      chatCalls += 1;
      if (chatCalls === 1) {
        return stream.response;
      }
      return jsonResponse(
        { error: { code: "UNAUTHORIZED", message: "Authentication required" } },
        401,
      );
    });
    const { onUnauthorized } = renderPage();
    await waitForDefaultCatalog();

    const textarea = screen.getByLabelText("消息输入");
    fireEvent.change(textarea, { target: { value: "sse unauthorized" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("sse unauthorized")).toBeInTheDocument());
    act(() => {
      stream.emit("start", startEvent());
      stream.emit("error", errorEvent("UNAUTHORIZED", "stream unauthorized"));
    });

    expect(await screen.findByText("请求失败，请稍后重试。")).toBeInTheDocument();
    expect(onUnauthorized).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument());

    fireEvent.change(textarea, { target: { value: "http 401" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByText("登录状态已失效，请重新登录。")).toBeInTheDocument();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
  });

  it("cancels the active stream and ignores late updates when unmounted", async () => {
    const stream = createControllableSse();
    let chatSignal: AbortSignal | undefined;
    installDefaultCatalogAndChat((_url, init) => {
      chatSignal = init?.signal ?? undefined;
      return stream.response;
    });
    const { unmount } = renderPage();
    await waitForDefaultCatalog();

    fireEvent.change(screen.getByLabelText("消息输入"), { target: { value: "cancel me" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));
    await waitFor(() => expect(screen.getByText("cancel me")).toBeInTheDocument());
    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("partial"));
    });
    expect(await screen.findByText("partial")).toBeInTheDocument();

    unmount();

    expect(chatSignal?.aborted).toBe(true);
    await waitFor(() => expect(stream.wasCancelled()).toBe(true));
  });
});

describe("AiChatPage composer and safe rendering", () => {
  it("handles Enter, Shift+Enter, IME composition, empty input, and length limits", async () => {
    const stream = createControllableSse();
    const chatCalls: unknown[] = [];
    installDefaultCatalogAndChat((_url, init) => {
      chatCalls.push(JSON.parse(String(init?.body)));
      return stream.response;
    });
    renderPage();
    await waitForDefaultCatalog();

    const textarea = screen.getByLabelText("消息输入");
    const sendButton = screen.getByRole("button", { name: "发送" });
    expect(sendButton).toBeDisabled();

    fireEvent.change(textarea, { target: { value: "   " } });
    expect(sendButton).toBeDisabled();
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("请输入消息内容。");
    expect(chatCalls).toHaveLength(0);

    fireEvent.change(textarea, {
      target: { value: "a".repeat(DEFAULT_AI_CHAT_LIMITS.maxMessageLength + 1) },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(
      String(DEFAULT_AI_CHAT_LIMITS.maxMessageLength),
    );
    expect(sendButton).toBeDisabled();

    fireEvent.change(textarea, { target: { value: "hello" } });
    expect(sendButton).toBeEnabled();

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(chatCalls).toHaveLength(0);

    fireEvent.keyDown(textarea, { key: "Enter", keyCode: 229 });
    expect(chatCalls).toHaveLength(0);

    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(chatCalls).toHaveLength(0);
    fireEvent.compositionEnd(textarea);

    fireEvent.keyDown(textarea, { key: "Enter" });
    await waitFor(() => expect(chatCalls).toHaveLength(1));
    expect(chatCalls[0]).toEqual({
      model: "deepseek:deepseek-chat",
      messages: [{ role: "user", content: "hello" }],
      stream: true,
    });
  });

  it("blocks sending with a clear error when the request body exceeds maxRequestBytes", async () => {
    const streams: ReturnType<typeof createControllableSse>[] = [];
    const chatCalls: unknown[] = [];
    installDefaultCatalogAndChat((_url, init) => {
      chatCalls.push(JSON.parse(String(init?.body)));
      const stream = createControllableSse();
      streams.push(stream);
      return stream.response;
    });
    renderPage();
    await waitForDefaultCatalog();

    const textarea = screen.getByLabelText("消息输入");
    const largeReply = "\u0001".repeat(15_000);
    for (const content of ["first", "second"]) {
      fireEvent.change(textarea, { target: { value: content } });
      fireEvent.click(screen.getByRole("button", { name: "发送" }));
      await waitFor(() => expect(streams).toHaveLength(chatCalls.length));
      const stream = streams[streams.length - 1];
      if (stream === undefined) {
        throw new Error("Expected a controllable stream");
      }
      act(() => {
        stream.emit("start", startEvent());
        stream.emit("delta", deltaEvent(largeReply));
        stream.emit("done", doneEvent());
      });
      await waitFor(() => expect(screen.getByRole("button", { name: "发送" })).toBeInTheDocument());
    }
    expect(chatCalls).toHaveLength(2);

    fireEvent.change(textarea, { target: { value: "third" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      String(DEFAULT_AI_CHAT_LIMITS.maxRequestBytes),
    );
    expect(chatCalls).toHaveLength(2);
    expect(textarea).toHaveValue("third");
  });

  it("renders Assistant content as text and code nodes without executing HTML or links", async () => {
    const payload =
      '<script>window.__xss=1</script><img src="x" onerror="window.__xss=2">\n' +
      "[link](javascript:alert(1))\n```ts\nconst value = 1;\n```";
    installDefaultCatalogAndChat(() =>
      sseResponse([
        ["start", startEvent()],
        ["delta", deltaEvent(payload)],
        ["done", doneEvent()],
      ]),
    );
    renderPage();
    await waitForDefaultCatalog();

    fireEvent.change(screen.getByLabelText("消息输入"), { target: { value: "show markup" } });
    fireEvent.click(screen.getByRole("button", { name: "发送" }));

    await waitFor(() => expect(screen.getByText("已完成")).toBeInTheDocument());
    const log = screen.getByRole("log", { name: "对话消息" });
    expect(log.querySelector("script")).toBeNull();
    expect(log.querySelector("img")).toBeNull();
    expect(log.querySelector("a")).toBeNull();
    expect(log.textContent).toContain("<script>window.__xss=1</script>");
    expect(log.textContent).toContain("[link](javascript:alert(1))");
    expect(screen.getByText("const value = 1;")).toBeInTheDocument();
    expect(log.querySelector("pre code")).not.toBeNull();
    expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
  });
});
