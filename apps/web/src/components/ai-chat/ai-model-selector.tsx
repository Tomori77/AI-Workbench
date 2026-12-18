import type { AiModelSummary, AiProviderSummary } from "@ai-os/shared";
import { RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export interface AiModelSelectorProps {
  providers: AiProviderSummary[];
  models: AiModelSummary[];
  selectedProviderId: string | null;
  selectedModelRef: string | null;
  loading: boolean;
  disabled: boolean;
  refreshDisabled: boolean;
  onProviderChange: (providerId: string) => void;
  onModelChange: (modelRef: string) => void;
  onRefresh: () => void;
}

const selectClassName =
  "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none transition-colors focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";

function modelLabel(model: AiModelSummary): string {
  if (model.displayName !== undefined && model.displayName.length > 0) {
    return `${model.displayName} (${model.modelId})`;
  }
  return model.modelId;
}

export function AiModelSelector({
  providers,
  models,
  selectedProviderId,
  selectedModelRef,
  loading,
  disabled,
  refreshDisabled,
  onProviderChange,
  onModelChange,
  onRefresh,
}: AiModelSelectorProps) {
  const selectedModel = models.find((model) => model.ref === selectedModelRef) ?? null;

  return (
    <Card>
      <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <CardTitle>模型选择</CardTitle>
          <CardDescription>选择 Provider 与支持流式输出的模型</CardDescription>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={onRefresh}
          disabled={refreshDisabled}
        >
          <RefreshCw className={loading ? "animate-spin" : undefined} />
          刷新
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="ai-provider-select" className="text-sm font-medium">
              Provider
            </label>
            <select
              id="ai-provider-select"
              aria-label="Provider"
              className={selectClassName}
              value={selectedProviderId ?? ""}
              disabled={disabled || providers.length === 0}
              onChange={(event) => onProviderChange(event.target.value)}
            >
              {providers.length === 0 ? <option value="">暂无可用 Provider</option> : null}
              {providers.length > 0 && selectedProviderId === null ? (
                <option value="">请选择 Provider</option>
              ) : null}
              {providers.map((provider) => (
                <option key={provider.id} value={provider.id}>
                  {provider.id}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="ai-model-select" className="text-sm font-medium">
              模型
            </label>
            <select
              id="ai-model-select"
              aria-label="模型"
              className={selectClassName}
              value={selectedModelRef ?? ""}
              disabled={disabled || models.length === 0}
              onChange={(event) => onModelChange(event.target.value)}
            >
              {models.length === 0 ? <option value="">暂无可用模型</option> : null}
              {models.length > 0 && selectedModelRef === null ? (
                <option value="">请选择模型</option>
              ) : null}
              {models.map((model) => (
                <option key={model.ref} value={model.ref} disabled={!model.capabilities.streaming}>
                  {modelLabel(model)}
                  {model.capabilities.streaming ? "" : "（不支持流式）"}
                </option>
              ))}
            </select>
          </div>
        </div>
        {selectedModel !== null ? (
          <p className="text-xs text-muted-foreground">
            当前模型：{modelLabel(selectedModel)}{" "}
            <span className="font-mono">{selectedModel.ref}</span>
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
