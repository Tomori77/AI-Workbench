import { AiStreamApiError } from "@ai-os/api-client";
import type {
  AiModelListResponse,
  AiModelSummary,
  AiProviderListResponse,
  AiProviderSummary,
} from "@ai-os/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { apiClient } from "@/lib/api";
import {
  buildChatRequest,
  createMessageId,
  createTurnId,
  isAbortError,
  isSessionExpiredError,
  mapCatalogError,
  mapChatError,
  resolveCatalogSelection,
  type AssistantChatMessage,
  type ChatMessage,
  type UserChatMessage,
} from "@/lib/ai-chat";

export type CatalogStatus = "idle" | "loading" | "ready" | "error";

interface ProviderCatalogState {
  readonly status: CatalogStatus;
  readonly configured: boolean | null;
  readonly items: AiProviderSummary[];
  readonly error: string | null;
}

interface ModelCatalogState {
  readonly status: CatalogStatus;
  readonly configured: boolean | null;
  readonly items: AiModelSummary[];
  readonly error: string | null;
}

// Active request identity isolates events and cleanup: an old run cannot update
// or release the lock of a newer run.
interface ActiveRun {
  readonly assistantMessageId: string;
  readonly controller: AbortController;
  stopRequested: boolean;
}

export interface UseAiChatOptions {
  onUnauthorized: () => void;
}

export type SendMessageResult =
  { readonly ok: true } | { readonly ok: false; readonly message: string };

export interface UseAiChatResult {
  readonly providers: AiProviderSummary[];
  readonly models: AiModelSummary[];
  readonly providerModels: AiModelSummary[];
  readonly selectedProviderId: string | null;
  readonly selectedModelRef: string | null;
  readonly selectedModel: AiModelSummary | null;
  readonly unconfigured: boolean;
  readonly catalogLoading: boolean;
  readonly catalogError: string | null;
  readonly messages: ChatMessage[];
  readonly generating: boolean;
  sendMessage: (content: string) => SendMessageResult;
  stopGeneration: () => void;
  selectProvider: (providerId: string) => void;
  selectModel: (modelRef: string) => void;
  refreshCatalog: () => void;
}

export function useAiChat({ onUnauthorized }: UseAiChatOptions): UseAiChatResult {
  const [providersState, setProvidersState] = useState<ProviderCatalogState>({
    status: "loading",
    configured: null,
    items: [],
    error: null,
  });
  const [modelsState, setModelsState] = useState<ModelCatalogState>({
    status: "idle",
    configured: null,
    items: [],
    error: null,
  });
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [selectedModelRef, setSelectedModelRef] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [generating, setGenerating] = useState(false);

  const mountedRef = useRef(true);
  const onUnauthorizedRef = useRef(onUnauthorized);
  const unauthorizedNotifiedRef = useRef(false);
  const selectionRef = useRef<{ providerId: string | null; modelRef: string | null }>({
    providerId: null,
    modelRef: null,
  });
  const catalogAbortRef = useRef<AbortController | null>(null);
  const catalogSeqRef = useRef(0);
  const catalogLoadingRef = useRef(false);
  const activeRunRef = useRef<ActiveRun | null>(null);

  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  const applySelection = useCallback((providerId: string | null, modelRef: string | null): void => {
    selectionRef.current = { providerId, modelRef };
    setSelectedProviderId(providerId);
    setSelectedModelRef(modelRef);
  }, []);

  const notifyUnauthorized = useCallback((): void => {
    if (unauthorizedNotifiedRef.current) {
      return;
    }
    unauthorizedNotifiedRef.current = true;
    onUnauthorizedRef.current();
  }, []);

  const loadCatalog = useCallback(async (): Promise<void> => {
    if (activeRunRef.current !== null) {
      return;
    }
    catalogAbortRef.current?.abort();
    const controller = new AbortController();
    catalogAbortRef.current = controller;
    catalogLoadingRef.current = true;
    const seq = ++catalogSeqRef.current;
    const isCurrent = (): boolean =>
      mountedRef.current && seq === catalogSeqRef.current && !controller.signal.aborted;

    setProvidersState((previous) => ({ ...previous, status: "loading", error: null }));
    try {
      let providersResponse: AiProviderListResponse;
      try {
        providersResponse = await apiClient.ai.providers({ signal: controller.signal });
      } catch (error) {
        if (!isCurrent()) {
          return;
        }
        const message = mapCatalogError(error);
        setProvidersState((previous) => ({ ...previous, status: "error", error: message }));
        if (isSessionExpiredError(error)) {
          notifyUnauthorized();
        }
        return;
      }
      if (!isCurrent()) {
        return;
      }
      setProvidersState({
        status: "ready",
        configured: providersResponse.configured,
        items: providersResponse.providers,
        error: null,
      });

      if (!providersResponse.configured || providersResponse.providers.length === 0) {
        setModelsState({
          status: "ready",
          configured: providersResponse.configured,
          items: [],
          error: null,
        });
        applySelection(null, null);
        return;
      }

      setModelsState((previous) => ({ ...previous, status: "loading", error: null }));
      let modelsResponse: AiModelListResponse;
      try {
        modelsResponse = await apiClient.ai.models({ signal: controller.signal });
      } catch (error) {
        if (!isCurrent()) {
          return;
        }
        const message = mapCatalogError(error);
        setModelsState((previous) => ({ ...previous, status: "error", error: message }));
        if (isSessionExpiredError(error)) {
          notifyUnauthorized();
          return;
        }
        const previousProviderId = selectionRef.current.providerId;
        const providerStillExists = providersResponse.providers.some(
          (provider) => provider.id === previousProviderId,
        );
        if (!providerStillExists) {
          applySelection(providersResponse.providers[0]?.id ?? null, null);
        }
        return;
      }
      if (!isCurrent()) {
        return;
      }
      if (!modelsResponse.configured) {
        setModelsState({
          status: "ready",
          configured: false,
          items: modelsResponse.models,
          error: null,
        });
        applySelection(null, null);
        return;
      }

      setModelsState({
        status: "ready",
        configured: true,
        items: modelsResponse.models,
        error: null,
      });
      const selection = resolveCatalogSelection(
        providersResponse.providers,
        modelsResponse.models,
        selectionRef.current.providerId,
        selectionRef.current.modelRef,
      );
      applySelection(selection.providerId, selection.modelRef);
    } finally {
      if (catalogAbortRef.current === controller) {
        catalogAbortRef.current = null;
        catalogLoadingRef.current = false;
      }
    }
  }, [applySelection, notifyUnauthorized]);

  useEffect(() => {
    mountedRef.current = true;
    void loadCatalog();
    return () => {
      mountedRef.current = false;
      catalogAbortRef.current?.abort();
      catalogAbortRef.current = null;
      catalogSeqRef.current += 1;
      catalogLoadingRef.current = false;
      const activeRun = activeRunRef.current;
      if (activeRun !== null) {
        activeRun.controller.abort();
        activeRunRef.current = null;
      }
    };
  }, [loadCatalog]);

  const selectProvider = useCallback(
    (providerId: string): void => {
      if (activeRunRef.current !== null || catalogLoadingRef.current) {
        return;
      }
      if (!providersState.items.some((provider) => provider.id === providerId)) {
        return;
      }
      const firstStreamingModel = modelsState.items.find(
        (model) => model.providerId === providerId && model.capabilities.streaming,
      );
      applySelection(providerId, firstStreamingModel?.ref ?? null);
    },
    [providersState.items, modelsState.items, applySelection],
  );

  const selectModel = useCallback(
    (modelRef: string): void => {
      if (activeRunRef.current !== null || catalogLoadingRef.current) {
        return;
      }
      const providerId = selectionRef.current.providerId;
      if (providerId === null) {
        return;
      }
      const model = modelsState.items.find(
        (item) => item.providerId === providerId && item.ref === modelRef,
      );
      if (model === undefined || !model.capabilities.streaming) {
        return;
      }
      applySelection(providerId, model.ref);
    },
    [modelsState.items, applySelection],
  );

  const refreshCatalog = useCallback((): void => {
    if (activeRunRef.current !== null) {
      return;
    }
    void loadCatalog();
  }, [loadCatalog]);

  const providerModels = useMemo(
    () =>
      selectedProviderId === null
        ? []
        : modelsState.items.filter((model) => model.providerId === selectedProviderId),
    [modelsState.items, selectedProviderId],
  );

  const selectedModel = useMemo(
    () =>
      selectedProviderId === null || selectedModelRef === null
        ? null
        : (modelsState.items.find(
            (model) => model.providerId === selectedProviderId && model.ref === selectedModelRef,
          ) ?? null),
    [modelsState.items, selectedProviderId, selectedModelRef],
  );

  const catalogLoading = providersState.status === "loading" || modelsState.status === "loading";
  const unconfigured = providersState.configured === false || modelsState.configured === false;
  const catalogError =
    providersState.status === "error"
      ? providersState.error
      : modelsState.status === "error"
        ? modelsState.error
        : null;

  const updateAssistantMessage = useCallback(
    (
      assistantMessageId: string,
      updater: (message: AssistantChatMessage) => AssistantChatMessage,
    ): void => {
      setMessages((previous) =>
        previous.map((message) => {
          if (message.id !== assistantMessageId || message.role !== "assistant") {
            return message;
          }
          return updater(message);
        }),
      );
    },
    [],
  );

  const sendMessage = useCallback(
    (content: string): SendMessageResult => {
      if (activeRunRef.current !== null) {
        return { ok: false, message: "正在生成回复，请等待完成或停止当前生成。" };
      }
      if (catalogLoadingRef.current) {
        return { ok: false, message: "AI 服务信息正在加载，请稍后重试。" };
      }
      if (unconfigured) {
        return { ok: false, message: "AI 服务未配置，暂时无法发送消息。" };
      }
      if (selectedModel === null || !selectedModel.capabilities.streaming) {
        return { ok: false, message: "请先选择支持流式输出的模型。" };
      }

      const validation = buildChatRequest(selectedModel.ref, messages, content);
      if (!validation.ok) {
        return { ok: false, message: validation.message };
      }

      const turnId = createTurnId();
      const userMessage: UserChatMessage = {
        id: createMessageId(),
        turnId,
        role: "user",
        content,
        status: "completed",
      };
      const assistantMessage: AssistantChatMessage = {
        id: createMessageId(),
        turnId,
        role: "assistant",
        content: "",
        status: "pending",
      };
      const controller = new AbortController();
      const activeRun: ActiveRun = {
        assistantMessageId: assistantMessage.id,
        controller,
        stopRequested: false,
      };
      activeRunRef.current = activeRun;
      setGenerating(true);
      setMessages((previous) => [...previous, userMessage, assistantMessage]);

      const isCurrentRun = (): boolean => mountedRef.current && activeRunRef.current === activeRun;
      const updateMessage = (
        updater: (message: AssistantChatMessage) => AssistantChatMessage,
      ): void => {
        if (!isCurrentRun()) {
          return;
        }
        updateAssistantMessage(assistantMessage.id, updater);
      };
      const markCancelled = (): void => {
        updateMessage((message) => {
          if (message.status !== "pending" && message.status !== "streaming") {
            return message;
          }
          return { ...message, status: "cancelled", errorMessage: undefined };
        });
      };

      void (async () => {
        try {
          for await (const event of apiClient.ai.streamChat(validation.request, {
            signal: controller.signal,
          })) {
            if (!isCurrentRun()) {
              break;
            }
            if (activeRun.stopRequested) {
              markCancelled();
              break;
            }
            switch (event.type) {
              case "start":
                updateMessage((message) =>
                  message.status === "pending" ? { ...message, status: "streaming" } : message,
                );
                break;
              case "delta":
                updateMessage((message) => {
                  if (message.status !== "pending" && message.status !== "streaming") {
                    return message;
                  }
                  return {
                    ...message,
                    content: message.content + event.text,
                    status: "streaming",
                  };
                });
                break;
              case "usage":
                break;
              case "done":
                updateMessage((message) => {
                  if (message.status !== "pending" && message.status !== "streaming") {
                    return message;
                  }
                  return { ...message, status: "completed" };
                });
                break;
              case "error":
                throw new AiStreamApiError(event.error.code, event.error.message);
            }
          }
          if (activeRun.stopRequested && isCurrentRun()) {
            markCancelled();
          }
        } catch (error) {
          if (!isCurrentRun()) {
            return;
          }
          if (activeRun.stopRequested || isAbortError(error)) {
            markCancelled();
            return;
          }
          const message = mapChatError(error);
          updateMessage((current) => ({
            ...current,
            status: "error",
            errorMessage: message,
          }));
          if (isSessionExpiredError(error)) {
            notifyUnauthorized();
          }
        } finally {
          if (activeRunRef.current === activeRun) {
            activeRunRef.current = null;
            if (mountedRef.current) {
              setGenerating(false);
            }
          }
        }
      })();

      return { ok: true };
    },
    [unconfigured, selectedModel, messages, updateAssistantMessage, notifyUnauthorized],
  );

  const stopGeneration = useCallback((): void => {
    const activeRun = activeRunRef.current;
    if (activeRun === null || activeRun.stopRequested) {
      return;
    }
    activeRun.stopRequested = true;
    activeRun.controller.abort();
    if (mountedRef.current) {
      updateAssistantMessage(activeRun.assistantMessageId, (message) => {
        if (message.status !== "pending" && message.status !== "streaming") {
          return message;
        }
        return { ...message, status: "cancelled", errorMessage: undefined };
      });
    }
  }, [updateAssistantMessage]);

  return {
    providers: providersState.items,
    models: modelsState.items,
    providerModels,
    selectedProviderId,
    selectedModelRef,
    selectedModel,
    unconfigured,
    catalogLoading,
    catalogError,
    messages,
    generating,
    sendMessage,
    stopGeneration,
    selectProvider,
    selectModel,
    refreshCatalog,
  };
}
