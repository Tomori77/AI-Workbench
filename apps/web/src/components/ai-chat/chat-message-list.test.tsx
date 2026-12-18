import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@/lib/ai-chat";
import { ChatMessageList } from "./chat-message-list";

const userMessage: ChatMessage = {
  id: "u1",
  turnId: "t1",
  role: "user",
  content: "hello",
  status: "completed",
};

const assistantMessage: ChatMessage = {
  id: "a1",
  turnId: "t1",
  role: "assistant",
  content: "a",
  status: "streaming",
};

describe("ChatMessageList", () => {
  it("auto-scrolls streaming updates only near the bottom and scrolls on a new user message", () => {
    const { rerender } = render(<ChatMessageList messages={[userMessage, assistantMessage]} />);
    const log = screen.getByRole("log", { name: "对话消息" });
    let scrollHeight = 1000;
    Object.defineProperty(log, "scrollHeight", {
      configurable: true,
      get: () => scrollHeight,
    });
    Object.defineProperty(log, "clientHeight", {
      configurable: true,
      value: 300,
    });

    log.scrollTop = 100;
    fireEvent.scroll(log);
    scrollHeight = 1200;
    rerender(<ChatMessageList messages={[userMessage, { ...assistantMessage, content: "ab" }]} />);
    expect(log.scrollTop).toBe(100);

    log.scrollTop = 900;
    fireEvent.scroll(log);
    scrollHeight = 1300;
    rerender(<ChatMessageList messages={[userMessage, { ...assistantMessage, content: "abc" }]} />);
    expect(log.scrollTop).toBe(1300);

    log.scrollTop = 0;
    fireEvent.scroll(log);
    scrollHeight = 1400;
    const nextUser: ChatMessage = {
      id: "u2",
      turnId: "t2",
      role: "user",
      content: "next",
      status: "completed",
    };
    rerender(
      <ChatMessageList
        messages={[
          userMessage,
          { ...assistantMessage, content: "abc", status: "completed" },
          nextUser,
        ]}
      />,
    );
    expect(log.scrollTop).toBe(1400);
  });

  it("shows an empty state when there are no messages", () => {
    render(<ChatMessageList messages={[]} />);
    expect(screen.getByText("还没有消息，发送一条消息开始对话。")).toBeInTheDocument();
  });
});
