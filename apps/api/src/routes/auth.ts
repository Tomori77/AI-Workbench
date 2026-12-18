import { SESSION_COOKIE_NAME, type AuthService } from "@ai-os/auth";
import { AppError } from "@ai-os/core/runtime";
import { loginRequestSchema, type AuthSessionResponse, type LogoutResponse } from "@ai-os/shared";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";

const SESSION_COOKIE_OPTIONS = {
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
  path: "/",
} as const;

export interface AuthRoutesDependencies {
  readonly auth: AuthService;
}

function getClientKey(c: Context): string {
  const ip = c.req.header("cf-connecting-ip")?.trim();
  return ip !== undefined && ip.length > 0 ? ip : "local";
}

export function createAuthRoutes(deps: AuthRoutesDependencies): Hono {
  const routes = new Hono();

  routes.post("/login", async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      throw new AppError({ code: "BAD_REQUEST", message: "Invalid JSON body" });
    }
    const { password } = loginRequestSchema.parse(rawBody);
    const result = await deps.auth.login({ password, clientKey: getClientKey(c) });

    setCookie(c, SESSION_COOKIE_NAME, result.token, {
      ...SESSION_COOKIE_OPTIONS,
      maxAge: result.maxAgeSeconds,
    });
    c.header("Cache-Control", "no-store");

    const body: AuthSessionResponse = {
      authenticated: true,
      expiresAt: new Date(result.expiresAt).toISOString(),
    };
    return c.json(body);
  });

  routes.get("/session", async (c) => {
    const token = getCookie(c, SESSION_COOKIE_NAME);
    const session = await deps.auth.verifySession(token);
    if (session === null) {
      if (token !== undefined) {
        deleteCookie(c, SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
      }
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "Authentication required",
      });
    }
    c.header("Cache-Control", "no-store");
    const body: AuthSessionResponse = {
      authenticated: true,
      expiresAt: new Date(session.expiresAt).toISOString(),
    };
    return c.json(body);
  });

  routes.post("/logout", async (c) => {
    const token = getCookie(c, SESSION_COOKIE_NAME);
    try {
      await deps.auth.logout(token);
    } finally {
      deleteCookie(c, SESSION_COOKIE_NAME, SESSION_COOKIE_OPTIONS);
    }
    c.header("Cache-Control", "no-store");
    const body: LogoutResponse = { authenticated: false };
    return c.json(body);
  });

  return routes;
}
