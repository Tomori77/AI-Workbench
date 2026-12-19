import { Activity, Database, LogOut, RefreshCw, Server, Sparkles } from "lucide-react";
import { useState } from "react";
import { AiChatPage } from "@/components/ai-chat/ai-chat-page";
import { LoginPage } from "@/components/login-page";
import { SettingsPage } from "@/components/settings-page";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useAuth } from "@/hooks/use-auth";
import { useSystemHealth, type SystemHealthState } from "@/hooks/use-system-health";

type WorkbenchView = "system" | "ai-chat" | "settings";

const workbenchModules = [
  {
    id: "dashboard",
    name: "Dashboard",
    description: "工作台总览与快捷入口",
    available: false,
  },
  {
    id: "ai-chat",
    name: "AI Chat",
    description: "多模型流式对话",
    available: true,
  },
  {
    id: "settings",
    name: "Settings",
    description: "AI Provider 与系统设置",
    available: true,
  },
] as const;

const baselineItems = [
  "Monorepo (pnpm + Turborepo)",
  "Core Framework 模块系统",
  "Hono API + 版本化路由",
  "Drizzle ORM + pgvector",
] as const;

function formatUptime(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours}h ${minutes}m ${seconds}s`;
  }
  if (minutes > 0) {
    return `${minutes}m ${seconds}s`;
  }
  return `${seconds}s`;
}

function statusView(state: SystemHealthState): {
  label: string;
  badgeClass: string;
  dotClass: string;
} {
  if (state.status === "loading") {
    return { label: "检查中", badgeClass: "", dotClass: "bg-zinc-400 animate-pulse" };
  }
  if (state.status === "unreachable") {
    return {
      label: "无法连接",
      badgeClass: "bg-red-100 text-red-800",
      dotClass: "bg-red-500",
    };
  }
  if (state.health.status === "ok") {
    return {
      label: "运行正常",
      badgeClass: "bg-emerald-100 text-emerald-800",
      dotClass: "bg-emerald-500",
    };
  }
  return {
    label: "服务降级",
    badgeClass: "bg-amber-100 text-amber-800",
    dotClass: "bg-amber-500",
  };
}

function SystemStatusPage() {
  const { state, refresh } = useSystemHealth();
  const view = statusView(state);
  const health = state.status === "ready" ? state.health : null;
  const isChecking = state.status === "loading";

  const apiValue = health ? `v${health.version}` : state.status === "unreachable" ? "不可达" : "…";

  const databaseValue = health
    ? health.checks.database === "ok"
      ? "数据库连接正常"
      : "数据库不可用"
    : state.status === "unreachable"
      ? "未知"
      : "…";

  return (
    <main className="mx-auto max-w-5xl space-y-8 px-6 py-10">
      <section className="space-y-2">
        <p className="text-xs font-medium uppercase tracking-widest text-muted-foreground">
          System Overview
        </p>
        <h1 className="text-2xl font-semibold tracking-tight">系统状态</h1>
        <p className="max-w-2xl text-sm text-muted-foreground">
          实时检查前端、API 服务与数据库的基础链路是否就绪。本页面仅用于验证 V0.1
          工程骨架，不包含业务功能。
        </p>
      </section>

      <div className="grid gap-4 md:grid-cols-5">
        <Card className="md:col-span-3">
          <CardHeader className="flex flex-row items-start justify-between gap-4">
            <div className="space-y-1">
              <CardTitle className="flex items-center gap-2">
                <Activity className="size-4" />
                API 健康检查
              </CardTitle>
              <CardDescription>
                请求 <code className="font-mono text-xs">/api/v1/system/health</code>
              </CardDescription>
            </div>
            <Button variant="outline" size="sm" onClick={refresh} disabled={isChecking}>
              <RefreshCw className={isChecking ? "animate-spin" : undefined} />
              刷新
            </Button>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="flex items-center gap-2">
              <Badge variant="secondary" className={view.badgeClass}>
                <span className={`size-1.5 rounded-full ${view.dotClass}`} />
                {view.label}
              </Badge>
              {health ? (
                <span className="text-xs text-muted-foreground">
                  最近检查 {new Date(health.timestamp).toLocaleTimeString()}
                </span>
              ) : null}
            </div>

            <dl className="grid gap-3 text-sm sm:grid-cols-2">
              <div className="rounded-lg border bg-muted/30 p-3">
                <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Server className="size-3.5" />
                  API 服务
                </dt>
                <dd className="mt-1 font-medium">{apiValue}</dd>
              </div>
              <div className="rounded-lg border bg-muted/30 p-3">
                <dt className="flex items-center gap-1.5 text-xs text-muted-foreground">
                  <Database className="size-3.5" />
                  数据库
                </dt>
                <dd className="mt-1 font-medium">{databaseValue}</dd>
              </div>
              <div className="rounded-lg border bg-muted/30 p-3 sm:col-span-2">
                <dt className="text-xs text-muted-foreground">运行时长</dt>
                <dd className="mt-1 font-mono text-sm">
                  {health ? formatUptime(health.uptimeSeconds) : "—"}
                </dd>
              </div>
            </dl>

            {state.status === "unreachable" ? (
              <p className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                无法连接 API：{state.message}
              </p>
            ) : null}
          </CardContent>
        </Card>

        <Card className="md:col-span-2">
          <CardHeader>
            <CardTitle>工程基线</CardTitle>
            <CardDescription>V0.1 已落地的核心基础设施</CardDescription>
          </CardHeader>
          <CardContent>
            <ul className="space-y-3 text-sm">
              {baselineItems.map((item) => (
                <li key={item} className="flex items-center gap-2.5">
                  <span className="size-1.5 rounded-full bg-emerald-500" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
          </CardContent>
        </Card>
      </div>

      <section className="space-y-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight">业务模块</h2>
          <p className="text-sm text-muted-foreground">
            AI Chat 与 Settings 已接入顶部导航，Dashboard 仍在规划中。
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-3">
          {workbenchModules.map((module) => (
            <Card key={module.id} className="border-dashed bg-muted/20 shadow-none">
              <CardHeader>
                <div className="flex items-center justify-between gap-2">
                  <CardTitle className="text-sm">{module.name}</CardTitle>
                  <Badge variant={module.available ? "secondary" : "outline"}>
                    {module.available ? "可用" : "规划中"}
                  </Badge>
                </div>
                <CardDescription>{module.description}</CardDescription>
              </CardHeader>
              <CardContent>
                <code className="font-mono text-[11px] text-muted-foreground">
                  @ai-os/module-{module.id}
                </code>
              </CardContent>
            </Card>
          ))}
        </div>
      </section>
    </main>
  );
}

function Workbench({
  onLogout,
  onSessionExpired,
}: {
  onLogout: () => Promise<void>;
  onSessionExpired: () => void;
}) {
  const [activeView, setActiveView] = useState<WorkbenchView>("system");

  return (
    <div className="min-h-screen bg-background">
      <header className="border-b bg-card/60">
        <div className="mx-auto flex min-h-14 max-w-5xl flex-wrap items-center justify-between gap-2 px-4 py-2 sm:px-6">
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <Sparkles className="size-4" />
            </div>
            <span className="text-sm font-semibold tracking-tight">Personal AI OS</span>
            <Badge variant="outline" className="font-mono text-[10px]">
              v0.1
            </Badge>
          </div>
          <div className="flex items-center gap-1.5">
            <nav className="flex items-center gap-1" aria-label="工作台导航">
              <Button
                variant={activeView === "system" ? "secondary" : "ghost"}
                size="sm"
                aria-current={activeView === "system" ? "page" : undefined}
                onClick={() => setActiveView("system")}
              >
                系统状态
              </Button>
              <Button
                variant={activeView === "ai-chat" ? "secondary" : "ghost"}
                size="sm"
                aria-current={activeView === "ai-chat" ? "page" : undefined}
                onClick={() => setActiveView("ai-chat")}
              >
                AI 对话
              </Button>
              <Button
                variant={activeView === "settings" ? "secondary" : "ghost"}
                size="sm"
                aria-current={activeView === "settings" ? "page" : undefined}
                onClick={() => setActiveView("settings")}
              >
                设置
              </Button>
            </nav>
            <Button variant="ghost" size="sm" onClick={() => void onLogout()}>
              <LogOut />
              退出登录
            </Button>
          </div>
        </div>
      </header>

      {activeView === "system" ? (
        <SystemStatusPage />
      ) : activeView === "ai-chat" ? (
        <AiChatPage onUnauthorized={onSessionExpired} />
      ) : (
        <SettingsPage onUnauthorized={onSessionExpired} />
      )}

      <footer className="border-t">
        <div className="mx-auto flex max-w-5xl items-center justify-between px-6 py-4 text-xs text-muted-foreground">
          <span>Personal AI OS · V0.1 基础工程</span>
          <span>模块化单体 · Core Framework</span>
        </div>
      </footer>
    </div>
  );
}

function App() {
  const { state, login, logout, expireSession } = useAuth();

  if (state.status === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center bg-background text-sm text-muted-foreground">
        正在检查登录状态…
      </div>
    );
  }

  if (state.status === "unauthenticated") {
    return <LoginPage onLogin={login} />;
  }

  return <Workbench onLogout={logout} onSessionExpired={expireSession} />;
}

export default App;
