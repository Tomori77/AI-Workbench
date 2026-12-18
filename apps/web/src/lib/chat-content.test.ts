import { describe, expect, it } from "vitest";
import { parseChatContent } from "./chat-content";

describe("parseChatContent", () => {
  it("returns plain text as a single text block preserving newlines", () => {
    expect(parseChatContent("hello\nworld")).toEqual([{ type: "text", content: "hello\nworld" }]);
  });

  it("parses fenced code blocks with optional language and surrounding text", () => {
    const content = "before\n```ts\nconst value = 1;\nconsole.log(value);\n```\nafter";
    expect(parseChatContent(content)).toEqual([
      { type: "text", content: "before" },
      { type: "code", content: "const value = 1;\nconsole.log(value);", language: "ts" },
      { type: "text", content: "after" },
    ]);
  });

  it("keeps an unclosed code fence as a safe code block", () => {
    expect(parseChatContent("start\n```js\nstill streaming")).toEqual([
      { type: "text", content: "start" },
      { type: "code", content: "still streaming", language: "js" },
    ]);
  });

  it("handles CRLF input and multiple code blocks", () => {
    const content = "a\r\n```\r\nx\r\n```\r\nb\r\n```html\r\n<b>hi</b>\r\n```";
    expect(parseChatContent(content)).toEqual([
      { type: "text", content: "a" },
      { type: "code", content: "x" },
      { type: "text", content: "b" },
      { type: "code", content: "<b>hi</b>", language: "html" },
    ]);
  });

  it("treats HTML, scripts, and links as inert text", () => {
    const content = "<script>alert(1)</script>\n[link](javascript:alert(1))";
    expect(parseChatContent(content)).toEqual([{ type: "text", content }]);
  });

  it("returns no blocks for empty content and supports an empty code block", () => {
    expect(parseChatContent("")).toEqual([]);
    expect(parseChatContent("```\n```")).toEqual([{ type: "code", content: "" }]);
  });
});
