export type ChatContentBlock =
  | { readonly type: "text"; readonly content: string }
  | { readonly type: "code"; readonly content: string; readonly language?: string };

/**
 * Splits assistant text into plain text and triple-backtick fenced code blocks.
 * It never interprets HTML or Markdown links; callers render block contents as
 * React text nodes only.
 */
export function parseChatContent(content: string): ChatContentBlock[] {
  if (content.length === 0) {
    return [];
  }

  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: ChatContentBlock[] = [];
  let textLines: string[] = [];
  let codeLines: string[] | null = null;
  let language: string | undefined;

  const flushText = (): void => {
    if (textLines.length > 0) {
      blocks.push({ type: "text", content: textLines.join("\n") });
      textLines = [];
    }
  };

  const flushCode = (): void => {
    if (codeLines !== null) {
      blocks.push({
        type: "code",
        content: codeLines.join("\n"),
        ...(language !== undefined && language.length > 0 ? { language } : {}),
      });
      codeLines = null;
      language = undefined;
    }
  };

  for (const line of lines) {
    if (codeLines === null) {
      const opening = /^```(.*)$/.exec(line);
      if (opening !== null) {
        flushText();
        codeLines = [];
        const info = opening[1]?.trim() ?? "";
        const firstToken = info.split(/\s+/, 1)[0] ?? "";
        language = firstToken.length > 0 ? firstToken : undefined;
      } else {
        textLines.push(line);
      }
      continue;
    }

    if (/^```\s*$/.test(line)) {
      flushCode();
    } else {
      codeLines.push(line);
    }
  }

  // An unclosed fence is still rendered safely as a code block.
  flushCode();
  flushText();
  return blocks;
}
