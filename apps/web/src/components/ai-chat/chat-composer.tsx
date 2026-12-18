import { DEFAULT_AI_CHAT_LIMITS } from "@ai-os/shared";
import { Send, Square } from "lucide-react";
import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import type { SendMessageResult } from "@/hooks/use-ai-chat";

export interface ChatComposerProps {
  disabled: boolean;
  generating: boolean;
  onSend: (content: string) => SendMessageResult;
  onStop: () => void;
}

export function ChatComposer({ disabled, generating, onSend, onStop }: ChatComposerProps) {
  const [draft, setDraft] = useState("");
  const [validationError, setValidationError] = useState<string | null>(null);
  const composingRef = useRef(false);

  const maxMessageLength = DEFAULT_AI_CHAT_LIMITS.maxMessageLength;
  const tooLong = draft.length > maxMessageLength;
  const tooLongMessage = `单条消息不能超过 ${maxMessageLength} 个字符（当前 ${draft.length}）。`;
  const visibleError = validationError ?? (tooLong ? tooLongMessage : null);
  const canSubmit = !disabled && !generating && draft.trim().length > 0 && !tooLong;

  const submitDraft = (): void => {
    if (disabled || generating) {
      return;
    }
    if (draft.trim().length === 0) {
      setValidationError("请输入消息内容。");
      return;
    }
    if (tooLong) {
      setValidationError(tooLongMessage);
      return;
    }
    const result = onSend(draft);
    if (!result.ok) {
      setValidationError(result.message);
      return;
    }
    setDraft("");
    setValidationError(null);
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    submitDraft();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) {
      return;
    }
    if (
      composingRef.current ||
      event.nativeEvent.isComposing ||
      event.nativeEvent.keyCode === 229
    ) {
      return;
    }
    event.preventDefault();
    submitDraft();
  };

  return (
    <form onSubmit={handleSubmit} className="space-y-3 rounded-xl border bg-card p-4 shadow-sm">
      <label htmlFor="ai-chat-input" className="sr-only">
        消息输入
      </label>
      <textarea
        id="ai-chat-input"
        aria-label="消息输入"
        aria-invalid={visibleError !== null}
        rows={3}
        value={draft}
        disabled={disabled}
        placeholder="输入消息…"
        onChange={(event) => {
          setDraft(event.target.value);
          if (validationError !== null) {
            setValidationError(null);
          }
        }}
        onKeyDown={handleKeyDown}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={() => {
          composingRef.current = false;
        }}
        className="min-h-20 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm shadow-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
      />
      {visibleError !== null ? (
        <p
          role="alert"
          className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
        >
          {visibleError}
        </p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5 text-xs text-muted-foreground">
          <p>Enter 发送，Shift+Enter 换行</p>
          <p>
            {draft.length} / {maxMessageLength}
          </p>
        </div>
        {generating ? (
          <Button type="button" variant="destructive" onClick={onStop}>
            <Square />
            停止生成
          </Button>
        ) : (
          <Button type="submit" disabled={!canSubmit}>
            <Send />
            发送
          </Button>
        )}
      </div>
    </form>
  );
}
