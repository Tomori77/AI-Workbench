import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

export interface AiChatNoticeProps {
  message: string;
  tone?: "info" | "warning" | "error";
  onRetry?: () => void;
  retryDisabled?: boolean;
}

const toneClassName = {
  info: "border-border bg-muted/40 text-foreground",
  warning: "border-amber-200 bg-amber-50 text-amber-900",
  error: "border-red-200 bg-red-50 text-red-700",
} as const;

export function AiChatNotice({
  message,
  tone = "info",
  onRetry,
  retryDisabled = false,
}: AiChatNoticeProps) {
  return (
    <div
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-lg border px-3 py-2 text-sm",
        toneClassName[tone],
      )}
    >
      <p>{message}</p>
      {onRetry !== undefined ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRetry}
          disabled={retryDisabled}
        >
          重试
        </Button>
      ) : null}
    </div>
  );
}
