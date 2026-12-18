import { memo, useMemo } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { parseChatContent } from "@/lib/chat-content";
import type { AssistantMessageStatus, ChatMessage as ChatMessageData } from "@/lib/ai-chat";

export interface ChatMessageProps {
  message: ChatMessageData;
}

const statusLabels: Record<AssistantMessageStatus, string> = {
  pending: "等待响应",
  streaming: "生成中",
  completed: "已完成",
  error: "生成失败",
  cancelled: "已停止",
};

function AssistantContent({ message }: { message: ChatMessageData }) {
  const blocks = useMemo(
    () => (message.role === "assistant" ? parseChatContent(message.content) : []),
    [message.role, message.content],
  );

  if (message.role !== "assistant") {
    return <p className="whitespace-pre-wrap break-words">{message.content}</p>;
  }

  if (message.content.trim().length === 0) {
    if (message.status === "completed") {
      return <p className="text-muted-foreground italic">模型未返回内容</p>;
    }
    if (message.status === "cancelled") {
      return <p className="text-muted-foreground italic">已停止生成</p>;
    }
    if (message.status === "error") {
      return null;
    }
    return <p className="text-muted-foreground">正在生成…</p>;
  }

  return (
    <div className="space-y-2">
      {blocks.map((block, index) =>
        block.type === "code" ? (
          <div
            key={`${block.type}-${index}`}
            className="overflow-hidden rounded-md border bg-muted/70"
          >
            {block.language !== undefined ? (
              <div className="border-b px-3 py-1 font-mono text-[11px] text-muted-foreground">
                {block.language}
              </div>
            ) : null}
            <pre className="overflow-x-auto p-3 text-xs leading-relaxed">
              <code className="font-mono whitespace-pre">{block.content}</code>
            </pre>
          </div>
        ) : (
          <p key={`${block.type}-${index}`} className="whitespace-pre-wrap break-words">
            {block.content}
          </p>
        ),
      )}
    </div>
  );
}

export const ChatMessage = memo(function ChatMessage({ message }: ChatMessageProps) {
  const isUser = message.role === "user";

  return (
    <article
      className={cn("flex flex-col gap-1.5", isUser ? "items-end" : "items-start")}
      aria-label={isUser ? "用户消息" : "AI 消息"}
    >
      <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="font-medium">{isUser ? "你" : "AI 助手"}</span>
        {message.role === "assistant" ? (
          <Badge
            variant={message.status === "error" ? "destructive" : "outline"}
            className="text-[10px]"
          >
            {statusLabels[message.status]}
          </Badge>
        ) : null}
      </div>
      <div
        className={cn(
          "max-w-[90%] rounded-lg px-4 py-3 text-sm leading-relaxed",
          isUser ? "bg-primary text-primary-foreground" : "border bg-card text-card-foreground",
        )}
      >
        <AssistantContent message={message} />
        {message.role === "assistant" && message.errorMessage !== undefined ? (
          <p
            role="alert"
            className="mt-2 border-t border-red-200 pt-2 text-xs text-red-700 dark:border-red-900/60 dark:text-red-300"
          >
            {message.errorMessage}
          </p>
        ) : null}
      </div>
    </article>
  );
});
