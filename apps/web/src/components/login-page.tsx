import { ApiClientError } from "@ai-os/api-client";
import { LockKeyhole, LogIn } from "lucide-react";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";

export interface LoginPageProps {
  onLogin: (password: string) => Promise<void>;
}

function loginErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    if (error.status === 401) {
      return "密码错误，请重试。";
    }
    if (error.status === 429) {
      return "尝试次数过多，请稍后再试。";
    }
    if (error.status === 503) {
      return "认证服务暂不可用，请稍后重试。";
    }
  }
  return "登录失败，请稍后重试。";
}

export function LoginPage({ onLogin }: LoginPageProps) {
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (password.length === 0) {
      setError("请输入工作台密码。");
      return;
    }
    setError(null);
    setSubmitting(true);
    try {
      await onLogin(password);
      setPassword("");
    } catch (caught: unknown) {
      setError(loginErrorMessage(caught));
      setPassword("");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-background px-6">
      <Card className="w-full max-w-sm">
        <CardHeader>
          <div className="flex items-center gap-2.5">
            <div className="flex size-8 items-center justify-center rounded-lg bg-primary text-primary-foreground">
              <LockKeyhole className="size-4" />
            </div>
            <div className="space-y-1">
              <CardTitle>Personal AI OS</CardTitle>
              <CardDescription>工作台登录</CardDescription>
            </div>
          </div>
        </CardHeader>
        <CardContent>
          <form
            className="space-y-4"
            onSubmit={(event) => {
              void handleSubmit(event);
            }}
          >
            <div className="space-y-1.5">
              <label htmlFor="workbench-password" className="text-sm font-medium">
                工作台密码
              </label>
              <input
                id="workbench-password"
                name="password"
                type="password"
                autoComplete="current-password"
                autoFocus
                value={password}
                onChange={(event) => setPassword(event.target.value)}
                disabled={submitting}
                aria-invalid={error !== null}
                className="flex h-9 w-full rounded-md border border-input bg-background px-3 py-1 text-sm shadow-xs outline-none transition-colors placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50"
                placeholder="输入工作台密码"
              />
            </div>
            {error !== null ? (
              <p
                role="alert"
                className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
              >
                {error}
              </p>
            ) : null}
            <Button type="submit" className="w-full" disabled={submitting}>
              {submitting ? "登录中…" : "登录"}
              {submitting ? null : <LogIn className="size-4" />}
            </Button>
          </form>
          <p className="mt-4 text-xs leading-relaxed text-muted-foreground">
            密码仅提交到当前工作台服务进行验证；Session 保存在 HttpOnly Cookie
            中，不使用浏览器本地存储。
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
