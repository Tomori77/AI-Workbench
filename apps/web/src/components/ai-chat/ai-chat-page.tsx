import { AiChatNotice } from "@/components/ai-chat/ai-chat-notice";
import { AiModelSelector } from "@/components/ai-chat/ai-model-selector";
import { ChatComposer } from "@/components/ai-chat/chat-composer";
import { ChatMessageList } from "@/components/ai-chat/chat-message-list";
import { useAiChat } from "@/hooks/use-ai-chat";

export interface AiChatPageProps {
  onUnauthorized: () => void;
}

export function AiChatPage({ onUnauthorized }: AiChatPageProps) {
  const {
    providers,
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
  } = useAiChat({ onUnauthorized });

  const hasStreamingModel = providerModels.some((model) => model.capabilities.streaming);
  const showNoProviders =
    !unconfigured && !catalogLoading && catalogError === null && providers.length === 0;
  const showNoStreamingModel =
    !unconfigured &&
    !catalogLoading &&
    catalogError === null &&
    selectedProviderId !== null &&
    !hasStreamingModel;

  const visibleCatalogError = catalogLoading ? null : catalogError;
  const selectionDisabled = generating || catalogLoading || unconfigured;
  const refreshDisabled = generating || catalogLoading;
  const composerDisabled = unconfigured || catalogLoading || selectedModel === null;

  return (
    <main className="mx-auto flex max-w-5xl flex-col gap-6 px-4 py-8 sm:px-6 sm:py-10">
      <section className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">
          AI Chat
        </p>
        <h1 className="text-2xl font-semibold tracking-tight">AI 对话</h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          选择 Provider
          与模型进行流式对话。对话内容仅保存在当前页面内存中，刷新或离开页面后不会保留。
        </p>
      </section>

      {unconfigured ? (
        <AiChatNotice
          tone="warning"
          message="AI 服务未配置，请先在「设置」中完成 AI Provider 配置。"
        />
      ) : null}
      {visibleCatalogError !== null ? (
        <AiChatNotice
          tone="error"
          message={visibleCatalogError}
          onRetry={refreshCatalog}
          retryDisabled={refreshDisabled}
        />
      ) : null}
      {!unconfigured && catalogLoading ? (
        <AiChatNotice tone="info" message="正在加载 AI 服务信息…" />
      ) : null}
      {showNoProviders ? <AiChatNotice tone="info" message="暂无可用 Provider。" /> : null}
      {showNoStreamingModel ? (
        <AiChatNotice
          tone="warning"
          message={
            providerModels.length === 0
              ? "当前 Provider 暂无可用模型。"
              : "当前 Provider 没有支持流式输出的模型，请切换其他 Provider。"
          }
        />
      ) : null}

      <AiModelSelector
        providers={providers}
        models={providerModels}
        selectedProviderId={selectedProviderId}
        selectedModelRef={selectedModelRef}
        loading={catalogLoading}
        disabled={selectionDisabled}
        refreshDisabled={refreshDisabled}
        onProviderChange={selectProvider}
        onModelChange={selectModel}
        onRefresh={refreshCatalog}
      />

      <ChatMessageList messages={messages} />

      <ChatComposer
        disabled={composerDisabled}
        generating={generating}
        onSend={sendMessage}
        onStop={stopGeneration}
      />
    </main>
  );
}
