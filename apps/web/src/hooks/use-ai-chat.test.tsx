import { ApiClientError } from "@ai-os/api-client";
import type { AiChatRequest, AiSseEvent } from "@ai-os/shared";
import { act, renderHook, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAiChat, type SendMessageResult } from "./use-ai-chat";
import { apiClient } from "@/lib/api";
import {
  createControllableSse,
  defaultModelsResponse,
  defaultProvidersResponse,
  deltaEvent,
  doneEvent,
  errorEvent,
  jsonResponse,
  startEvent,
  stubFetchRoutes,
  type ControllableSse,
} from "@/test/ai-chat";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function installDefaultRoutes(onChat: (init?: RequestInit) => Response) {
  return stubFetchRoutes({
    "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
    "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    "/api/v1/ai/chat": (_url, init) => onChat(init),
  });
}

describe("useAiChat", () => {
  it("blocks rapid duplicate sends with a synchronous lock and includes completed turns in context", async () => {
    const chatRequests: AiChatRequest[] = [];
    const streams: ControllableSse[] = [];
    installDefaultRoutes((init) => {
      chatRequests.push(JSON.parse(String(init?.body)) as AiChatRequest);
      const stream = createControllableSse();
      streams.push(stream);
      return stream.response;
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    let firstResult: SendMessageResult | undefined;
    let secondResult: SendMessageResult | undefined;
    act(() => {
      firstResult = result.current.sendMessage("first");
      secondResult = result.current.sendMessage("duplicate");
    });

    expect(firstResult).toEqual({ ok: true });
    expect(secondResult).toBeDefined();
    if (secondResult !== undefined && !secondResult.ok) {
      expect(secondResult.message).toContain("正在生成回复");
    } else {
      throw new Error("Expected duplicate send to be rejected");
    }
    await waitFor(() => expect(chatRequests).toHaveLength(1));
    expect(result.current.generating).toBe(true);

    const firstStream = streams[0];
    if (firstStream === undefined) {
      throw new Error("Expected a stream");
    }
    act(() => {
      firstStream.emit("start", startEvent());
      firstStream.emit("delta", deltaEvent("reply"));
      firstStream.emit("done", doneEvent());
    });
    await waitFor(() => expect(result.current.generating).toBe(false));
    expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "completed",
      content: "reply",
    });

    let thirdResult: SendMessageResult | undefined;
    act(() => {
      thirdResult = result.current.sendMessage("second");
    });
    expect(thirdResult).toEqual({ ok: true });
    await waitFor(() => expect(chatRequests).toHaveLength(2));
    expect(chatRequests[1]).toEqual({
      model: "deepseek:deepseek-chat",
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "reply" },
        { role: "user", content: "second" },
      ],
      stream: true,
    });
  });

  it("excludes failed turns from subsequent requests while preserving partial content", async () => {
    const chatRequests: AiChatRequest[] = [];
    const streams: ControllableSse[] = [];
    installDefaultRoutes((init) => {
      chatRequests.push(JSON.parse(String(init?.body)) as AiChatRequest);
      const stream = createControllableSse();
      streams.push(stream);
      return stream.response;
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("broken");
    });
    await waitFor(() => expect(chatRequests).toHaveLength(1));
    const firstStream = streams[0];
    if (firstStream === undefined) {
      throw new Error("Expected a stream");
    }
    act(() => {
      firstStream.emit("start", startEvent());
      firstStream.emit("delta", deltaEvent("partial"));
      firstStream.emit("error", errorEvent("SERVICE_UNAVAILABLE", "raw provider detail"));
    });
    await waitFor(() => expect(result.current.generating).toBe(false));
    expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "error",
      errorMessage: "AI 服务暂不可用，请稍后重试。",
      content: "partial",
    });

    act(() => {
      result.current.sendMessage("fresh");
    });
    await waitFor(() => expect(chatRequests).toHaveLength(2));
    expect(chatRequests[1]?.messages).toEqual([{ role: "user", content: "fresh" }]);
  });

  it("ignores stale provider responses when catalog refresh is triggered again", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const signals: Array<AbortSignal | undefined> = [];
    stubFetchRoutes({
      "/api/v1/ai/providers": (_url, init) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(resolvers).toHaveLength(1));

    act(() => {
      result.current.refreshCatalog();
    });
    await waitFor(() => expect(resolvers).toHaveLength(2));
    expect(signals[0]?.aborted).toBe(true);

    const secondResolver = resolvers[1];
    if (secondResolver === undefined) {
      throw new Error("Expected second provider request");
    }
    await act(async () => {
      secondResolver(jsonResponse({ configured: true, providers: [{ id: "openai" }] }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(result.current.providers.map((provider) => provider.id)).toEqual(["openai"]),
    );
    expect(result.current.selectedModelRef).toBe("openai:gpt-4o");

    const firstResolver = resolvers[0];
    if (firstResolver !== undefined) {
      await act(async () => {
        firstResolver(jsonResponse({ configured: true, providers: [{ id: "deepseek" }] }));
        await Promise.resolve();
      });
    }
    expect(result.current.providers.map((provider) => provider.id)).toEqual(["openai"]);
    expect(result.current.selectedModelRef).toBe("openai:gpt-4o");
  });

  it("ignores the stale first catalog response after StrictMode remounts effects", async () => {
    const resolvers: Array<(response: Response) => void> = [];
    const signals: Array<AbortSignal | undefined> = [];
    stubFetchRoutes({
      "/api/v1/ai/providers": (_url, init) => {
        signals.push(init?.signal ?? undefined);
        return new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        });
      },
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }), {
      wrapper: StrictMode,
    });
    await waitFor(() => expect(resolvers.length).toBeGreaterThanOrEqual(2));
    expect(signals[0]?.aborted).toBe(true);

    await act(async () => {
      resolvers[1]?.(jsonResponse({ configured: true, providers: [{ id: "openai" }] }));
      await Promise.resolve();
    });
    await waitFor(() =>
      expect(result.current.providers.map((provider) => provider.id)).toEqual(["openai"]),
    );
    expect(result.current.selectedModelRef).toBe("openai:gpt-4o");

    await act(async () => {
      resolvers[0]?.(jsonResponse({ configured: true, providers: [{ id: "deepseek" }] }));
      await Promise.resolve();
    });
    expect(result.current.providers.map((provider) => provider.id)).toEqual(["openai"]);
    expect(result.current.selectedModelRef).toBe("openai:gpt-4o");
  });

  it("preserves unchanged message objects while streaming updates the target message", async () => {
    const streams: ControllableSse[] = [];
    installDefaultRoutes(() => {
      const stream = createControllableSse();
      streams.push(stream);
      return stream.response;
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("first");
    });
    await waitFor(() => expect(streams).toHaveLength(1));
    const firstStream = streams[0];
    if (firstStream === undefined) {
      throw new Error("Expected first stream");
    }
    act(() => {
      firstStream.emit("start", startEvent());
      firstStream.emit("delta", deltaEvent("first reply"));
      firstStream.emit("done", doneEvent());
    });
    await waitFor(() => expect(result.current.generating).toBe(false));
    const baseline = result.current.messages;

    act(() => {
      result.current.sendMessage("second");
    });
    await waitFor(() => expect(result.current.messages).toHaveLength(baseline.length + 2));
    const beforeDelta = result.current.messages;
    const secondStream = streams[1];
    if (secondStream === undefined) {
      throw new Error("Expected second stream");
    }
    act(() => {
      secondStream.emit("start", startEvent());
      secondStream.emit("delta", deltaEvent("streaming"));
    });
    await waitFor(() =>
      expect(result.current.messages[result.current.messages.length - 1]).toMatchObject({
        content: "streaming",
      }),
    );
    const afterDelta = result.current.messages;
    expect(afterDelta.length).toBe(beforeDelta.length);
    for (let index = 0; index < afterDelta.length - 1; index += 1) {
      expect(afterDelta[index]).toBe(beforeDelta[index]);
    }
    expect(afterDelta[afterDelta.length - 1]).not.toBe(beforeDelta[beforeDelta.length - 1]);
  });

  it("does not overwrite completed content when stop is requested during stream cleanup", async () => {
    let releaseCancel: (() => void) | undefined;
    const cancelGate = new Promise<void>((resolve) => {
      releaseCancel = resolve;
    });
    const stream = createControllableSse({ cancel: () => cancelGate });
    let chatCalls = 0;
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
      "/api/v1/ai/chat": () => {
        chatCalls += 1;
        return stream.response;
      },
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("question");
    });
    await waitFor(() => expect(chatCalls).toBe(1));
    act(() => {
      stream.emit("start", startEvent());
      stream.emit("delta", deltaEvent("complete reply"));
      stream.emit("done", doneEvent());
    });
    await waitFor(() =>
      expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject(
        { status: "completed", content: "complete reply" },
      ),
    );
    expect(result.current.generating).toBe(true);

    act(() => {
      result.current.stopGeneration();
    });
    expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "completed",
      content: "complete reply",
    });

    await act(async () => {
      releaseCancel?.();
      await cancelGate;
    });
    await waitFor(() => expect(result.current.generating).toBe(false));
    expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "completed",
      content: "complete reply",
    });
  });

  it("keeps the active lock during old cleanup, ignores late old events, and allows a fresh run", async () => {
    let resolveOldGate: ((event: AiSseEvent) => void) | undefined;
    const oldGate = new Promise<AiSseEvent>((resolve) => {
      resolveOldGate = resolve;
    });
    let oldFinished = false;
    const oldStream = (async function* () {
      try {
        yield startEvent() as AiSseEvent;
        yield await oldGate;
      } finally {
        oldFinished = true;
      }
    })();
    const newStream = (async function* () {
      yield startEvent() as AiSseEvent;
      yield deltaEvent("new reply") as AiSseEvent;
      yield doneEvent() as AiSseEvent;
    })();
    let streamCalls = 0;
    vi.spyOn(apiClient.ai, "streamChat").mockImplementation(() => {
      streamCalls += 1;
      return streamCalls === 1 ? oldStream : newStream;
    });
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    const { result } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("old");
    });
    await waitFor(() =>
      expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject(
        { status: "streaming" },
      ),
    );
    act(() => {
      result.current.stopGeneration();
    });
    expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "cancelled",
      content: "",
    });

    let blockedResult: SendMessageResult | undefined;
    act(() => {
      blockedResult = result.current.sendMessage("blocked");
    });
    expect(blockedResult).toEqual({
      ok: false,
      message: "正在生成回复，请等待完成或停止当前生成。",
    });
    expect(result.current.generating).toBe(true);

    await act(async () => {
      resolveOldGate?.(deltaEvent("late old") as AiSseEvent);
      await Promise.resolve();
    });
    await waitFor(() => expect(result.current.generating).toBe(false));
    expect(oldFinished).toBe(true);
    expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject({
      status: "cancelled",
      content: "",
    });

    act(() => {
      result.current.sendMessage("fresh");
    });
    await waitFor(() => {
      const assistants = result.current.messages.filter((message) => message.role === "assistant");
      expect(assistants).toHaveLength(2);
      expect(assistants[1]).toMatchObject({ status: "completed", content: "new reply" });
    });
    expect(
      result.current.messages.some(
        (message) => message.role === "assistant" && message.content.includes("late old"),
      ),
    ).toBe(false);
  });

  it("ignores late stream events after unmount and does not request further events", async () => {
    let resolveLate: ((result: IteratorResult<AiSseEvent>) => void) | undefined;
    let nextCalls = 0;
    let returnCalls = 0;
    const iterable: AsyncIterable<AiSseEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            nextCalls += 1;
            if (nextCalls === 1) {
              return Promise.resolve({ done: false, value: startEvent() as AiSseEvent });
            }
            return new Promise<IteratorResult<AiSseEvent>>((resolve) => {
              resolveLate = resolve;
            });
          },
          return: () => {
            returnCalls += 1;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    vi.spyOn(apiClient.ai, "streamChat").mockReturnValue(iterable);
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    const onUnauthorized = vi.fn();
    const { result, unmount } = renderHook(() => useAiChat({ onUnauthorized }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("unmount me");
    });
    await waitFor(() =>
      expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject(
        { status: "streaming" },
      ),
    );
    unmount();

    await act(async () => {
      resolveLate?.({ done: false, value: deltaEvent("late after unmount") as AiSseEvent });
      await Promise.resolve();
    });
    expect(returnCalls).toBe(1);
    expect(nextCalls).toBe(2);
    expect(onUnauthorized).not.toHaveBeenCalled();
  });

  it("ignores a late done event after unmount without requesting further events", async () => {
    let resolveLate: ((result: IteratorResult<AiSseEvent>) => void) | undefined;
    let nextCalls = 0;
    let returnCalls = 0;
    const iterable: AsyncIterable<AiSseEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            nextCalls += 1;
            if (nextCalls === 1) {
              return Promise.resolve({ done: false, value: startEvent() as AiSseEvent });
            }
            return new Promise<IteratorResult<AiSseEvent>>((resolve) => {
              resolveLate = resolve;
            });
          },
          return: () => {
            returnCalls += 1;
            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };
    vi.spyOn(apiClient.ai, "streamChat").mockReturnValue(iterable);
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    const { result, unmount } = renderHook(() => useAiChat({ onUnauthorized: vi.fn() }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("unmount done");
    });
    await waitFor(() =>
      expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject(
        { status: "streaming" },
      ),
    );
    unmount();

    await act(async () => {
      resolveLate?.({ done: false, value: doneEvent() as AiSseEvent });
      await Promise.resolve();
    });
    expect(returnCalls).toBe(1);
    expect(nextCalls).toBe(2);
  });

  it("ignores a late 401 after unmount without expiring the Session", async () => {
    let rejectLate: ((error: unknown) => void) | undefined;
    let nextCalls = 0;
    const iterable: AsyncIterable<AiSseEvent> = {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            nextCalls += 1;
            if (nextCalls === 1) {
              return Promise.resolve({ done: false, value: startEvent() as AiSseEvent });
            }
            return new Promise<IteratorResult<AiSseEvent>>((_resolve, reject) => {
              rejectLate = reject;
            });
          },
          return: () => Promise.resolve({ done: true, value: undefined }),
        };
      },
    };
    vi.spyOn(apiClient.ai, "streamChat").mockReturnValue(iterable);
    stubFetchRoutes({
      "/api/v1/ai/providers": () => jsonResponse(defaultProvidersResponse),
      "/api/v1/ai/models": () => jsonResponse(defaultModelsResponse),
    });
    const onUnauthorized = vi.fn();
    const { result, unmount } = renderHook(() => useAiChat({ onUnauthorized }));
    await waitFor(() => expect(result.current.selectedModelRef).toBe("deepseek:deepseek-chat"));

    act(() => {
      result.current.sendMessage("unmount error");
    });
    await waitFor(() =>
      expect(result.current.messages.find((message) => message.role === "assistant")).toMatchObject(
        { status: "streaming" },
      ),
    );
    unmount();

    await act(async () => {
      rejectLate?.(new ApiClientError({ message: "Authentication required", status: 401 }));
      await Promise.resolve();
    });
    expect(onUnauthorized).not.toHaveBeenCalled();
  });
});
