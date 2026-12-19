import { ApiClientError } from "@ai-os/api-client";
import {
  AI_SETTINGS_DEFAULT_BASE_URL,
  AI_SETTINGS_DEFAULT_MODELS,
  type AiSettingsStatus,
  type AiSettingsUpdateRequest,
} from "@ai-os/shared";
import { KeyRound, RefreshCw, Save, Settings2, Trash2 } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { apiClient } from "@/lib/api";

export interface SettingsPageProps {
  onUnauthorized: () => void;
}

type ConfigLoadState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly config: AiSettingsStatus }
  | { readonly status: "error"; readonly message: string };

const inputClassName =
  "flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50";

function isUnauthorized(error: unknown): boolean {
  return error instanceof ApiClientError && error.status === 401;
}

function settingsErrorMessage(error: unknown, action: "加载" | "保存" | "清除"): string {
  if (error instanceof ApiClientError) {
    if (error.status === 400) {
      return "配置无效，请检查 API Key、Base URL 与模型名称。";
    }
    if (error.status === 503) {
      return "AI 设置存储暂不可用，请稍后重试。";
    }
  }
  return `${action} AI 配置失败，请稍后重试。`;
}

function parseModels(value: string): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const raw of value.split(/[,，\n]/)) {
    const id = raw.trim();
    if (id.length === 0) {
      continue;
    }
    const key = id.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    models.push(id);
  }
  return models;
}

export function SettingsPage({ onUnauthorized }: SettingsPageProps) {
  const [loadState, setLoadState] = useState<ConfigLoadState>({ status: "loading" });
  const [reloadKey, setReloadKey] = useState(0);
  const [apiKey, setApiKey] = useState("");
  const [baseUrl, setBaseUrl] = useState(AI_SETTINGS_DEFAULT_BASE_URL);
  const [modelsInput, setModelsInput] = useState(AI_SETTINGS_DEFAULT_MODELS.join(", "));
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const onUnauthorizedRef = useRef(onUnauthorized);

  useEffect(() => {
    onUnauthorizedRef.current = onUnauthorized;
  }, [onUnauthorized]);

  useEffect(() => {
    let cancelled = false;

    const load = async (): Promise<void> => {
      try {
        const config = await apiClient.settings.ai.get();
        if (cancelled) {
          return;
        }
        setLoadState({ status: "ready", config });
        setBaseUrl(config.baseUrl);
        setModelsInput(config.models.join(", "));
      } catch (error) {
        if (cancelled) {
          return;
        }
        if (isUnauthorized(error)) {
          onUnauthorizedRef.current();
          return;
        }
        setLoadState({ status: "error", message: settingsErrorMessage(error, "加载") });
      }
    };

    void load();
    return () => {
      cancelled = true;
    };
  }, [reloadKey]);

  const config = loadState.status === "ready" ? loadState.config : null;
  const busy = saving || clearing;

  const handleSave = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (config === null) {
      return;
    }
    const trimmedKey = apiKey.trim();
    const trimmedBaseUrl = baseUrl.trim();
    const models = parseModels(modelsInput);
    if (trimmedKey.length === 0 && !config.configured) {
      setActionError("请输入 AI API Key。");
      return;
    }
    if (trimmedBaseUrl.length === 0) {
      setActionError("请输入 Base URL。");
      return;
    }
    if (models.length === 0) {
      setActionError("请至少填写一个模型 ID。");
      return;
    }

    setActionError(null);
    setNotice(null);
    setSaving(true);
    try {
      const input: AiSettingsUpdateRequest = {
        ...(trimmedKey.length > 0 ? { apiKey: trimmedKey } : {}),
        baseUrl: trimmedBaseUrl,
        models,
      };
      const updated = await apiClient.settings.ai.update(input);
      setLoadState({ status: "ready", config: updated });
      setBaseUrl(updated.baseUrl);
      setModelsInput(updated.models.join(", "));
      setApiKey("");
      setNotice("AI 配置已保存，可在 AI 对话中直接使用。");
    } catch (error) {
      setApiKey("");
      if (isUnauthorized(error)) {
        onUnauthorizedRef.current();
        return;
      }
      setActionError(settingsErrorMessage(error, "保存"));
    } finally {
      setSaving(false);
    }
  };

  const handleClear = async (): Promise<void> => {
    if (config === null) {
      return;
    }
    setActionError(null);
    setNotice(null);
    setClearing(true);
    try {
      const updated = await apiClient.settings.ai.clear();
      setLoadState({ status: "ready", config: updated });
      setBaseUrl(updated.baseUrl);
      setModelsInput(updated.models.join(", "));
      setApiKey("");
      setNotice("AI 配置已清除。");
    } catch (error) {
      setApiKey("");
      if (isUnauthorized(error)) {
        onUnauthorizedRef.current();
        return;
      }
      setActionError(settingsErrorMessage(error, "清除"));
    } finally {
      setClearing(false);
    }
  };

  return (
    <main className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6 sm:py-10">
      <section className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">
          Settings
        </p>
        <h1 className="text-2xl font-semibold tracking-tight">设置</h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          在工作台内配置 AI Provider。API Key 不会显示在部署页或浏览器本地存储中。
        </p>
      </section>

      {loadState.status === "loading" ? (
        <Card>
          <CardContent className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
            <RefreshCw className="size-4 animate-spin" />
            正在加载 AI 配置…
          </CardContent>
        </Card>
      ) : null}

      {loadState.status === "error" ? (
        <Card>
          <CardContent className="space-y-3 py-2">
            <p
              role="alert"
              className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
            >
              {loadState.message}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setActionError(null);
                setLoadState({ status: "loading" });
                setReloadKey((value) => value + 1);
              }}
            >
              <RefreshCw className="size-4" />
              重试
            </Button>
          </CardContent>
        </Card>
      ) : null}

      {config !== null ? (
        <Card>
          <CardHeader className="flex flex-row items-start justify-between gap-4">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2">
                <KeyRound className="size-4" />
                AI Provider 配置
              </CardTitle>
              <CardDescription>当前支持 DeepSeek 兼容接口</CardDescription>
            </div>
            <Badge
              variant={config.configured ? "secondary" : "outline"}
              className={config.configured ? "bg-emerald-100 text-emerald-800" : undefined}
            >
              {config.configured ? "已配置" : "未配置"}
            </Badge>
          </CardHeader>
          <CardContent className="space-y-5">
            {config.needsReconfiguration === true ? (
              <p
                role="alert"
                className="rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900"
              >
                已保存的配置无法解密（可能工作台密码已变更），请重新填写 API Key 后保存。
              </p>
            ) : null}

            <form
              className="space-y-4"
              onSubmit={(event) => {
                void handleSave(event);
              }}
            >
              <div className="space-y-1.5">
                <label htmlFor="ai-api-key" className="text-sm font-medium">
                  AI API Key
                </label>
                <input
                  id="ai-api-key"
                  name="ai-api-key"
                  type="password"
                  autoComplete="off"
                  spellCheck={false}
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                  disabled={busy}
                  className={inputClassName}
                  placeholder={config.configured ? "已配置，留空保持不变" : "输入 DeepSeek API Key"}
                />
                <p className="text-xs text-muted-foreground">
                  保存后不会再次显示；留空表示保留当前已保存的 API Key。
                </p>
              </div>

              <div className="space-y-1.5">
                <label htmlFor="ai-base-url" className="text-sm font-medium">
                  Base URL
                </label>
                <input
                  id="ai-base-url"
                  name="ai-base-url"
                  type="url"
                  autoComplete="off"
                  spellCheck={false}
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  disabled={busy}
                  className={inputClassName}
                  placeholder={AI_SETTINGS_DEFAULT_BASE_URL}
                />
              </div>

              <div className="space-y-1.5">
                <label htmlFor="ai-models" className="text-sm font-medium">
                  模型列表
                </label>
                <input
                  id="ai-models"
                  name="ai-models"
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  value={modelsInput}
                  onChange={(event) => setModelsInput(event.target.value)}
                  disabled={busy}
                  className={inputClassName}
                  placeholder="deepseek-chat, deepseek-reasoner"
                />
                <p className="text-xs text-muted-foreground">多个模型 ID 用逗号分隔。</p>
              </div>

              {actionError !== null ? (
                <p
                  role="alert"
                  className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
                >
                  {actionError}
                </p>
              ) : null}
              {notice !== null ? (
                <p
                  role="status"
                  className="rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800"
                >
                  {notice}
                </p>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                <Button type="submit" disabled={busy}>
                  <Save className="size-4" />
                  {saving ? "保存中…" : "保存配置"}
                </Button>
                {config.configured || config.needsReconfiguration === true ? (
                  <Button
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      void handleClear();
                    }}
                  >
                    <Trash2 className="size-4" />
                    {clearing ? "清除中…" : "清除配置"}
                  </Button>
                ) : null}
                {config.updatedAt !== null ? (
                  <span className="text-xs text-muted-foreground">
                    最近更新：{new Date(config.updatedAt).toLocaleString()}
                  </span>
                ) : null}
              </div>
            </form>

            <div className="flex items-start gap-2 rounded-lg border bg-muted/30 p-3 text-xs leading-relaxed text-muted-foreground">
              <Settings2 className="mt-0.5 size-4 shrink-0" />
              <p>
                API Key 仅提交到当前工作台 Worker，并使用工作台密钥加密后存入
                D1；页面、日志和浏览器存储都不会保留明文。
              </p>
            </div>
          </CardContent>
        </Card>
      ) : null}
    </main>
  );
}
