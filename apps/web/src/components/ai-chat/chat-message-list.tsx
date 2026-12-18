import { useEffect, useRef } from "react";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { ChatMessage } from "@/components/ai-chat/chat-message";
import type { ChatMessage as ChatMessageData } from "@/lib/ai-chat";

export interface ChatMessageListProps {
  messages: ChatMessageData[];
}

const AUTO_SCROLL_THRESHOLD_PX = 48;

export function ChatMessageList({ messages }: ChatMessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const isNearBottomRef = useRef(true);
  const previousCountRef = useRef(messages.length);

  const handleScroll = (): void => {
    const container = scrollRef.current;
    if (container === null) {
      return;
    }
    const distance = container.scrollHeight - container.scrollTop - container.clientHeight;
    isNearBottomRef.current = distance <= AUTO_SCROLL_THRESHOLD_PX;
  };

  useEffect(() => {
    const container = scrollRef.current;
    if (container === null) {
      return;
    }
    const addedMessages = messages.slice(previousCountRef.current);
    const addedUserMessage =
      messages.length > previousCountRef.current &&
      addedMessages.some((message) => message.role === "user");
    if (addedUserMessage) {
      isNearBottomRef.current = true;
    }
    if (isNearBottomRef.current) {
      container.scrollTop = container.scrollHeight;
    }
    previousCountRef.current = messages.length;
  }, [messages]);

  return (
    <Card className="overflow-hidden">
      <CardHeader>
        <CardTitle>对话</CardTitle>
        <CardDescription>对话仅保存在当前页面内存中，离开页面后不会保留。</CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        <div
          ref={scrollRef}
          role="log"
          aria-label="对话消息"
          onScroll={handleScroll}
          className="h-[50vh] min-h-[300px] overflow-y-auto border-t px-4 py-4 sm:px-6"
        >
          {messages.length === 0 ? (
            <div className="flex h-full min-h-[240px] items-center justify-center text-center text-sm text-muted-foreground">
              还没有消息，发送一条消息开始对话。
            </div>
          ) : (
            <div className="space-y-5">
              {messages.map((message) => (
                <ChatMessage key={message.id} message={message} />
              ))}
            </div>
          )}
        </div>
      </CardContent>
    </Card>
  );
}
