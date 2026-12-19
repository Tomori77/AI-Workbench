import type { AiService } from "@ai-os/ai";
import { AuthError, SESSION_COOKIE_NAME, type AuthService } from "@ai-os/auth";
import { AppError, isAppError, toErrorPayload, type ModuleRegistry } from "@ai-os/core/runtime";
import type { DatabaseClient } from "@ai-os/database";
import type { Logger } from "@ai-os/logger";
import { API_BASE_PATH, type ApiErrorCode, type ApiErrorResponse } from "@ai-os/shared";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { HTTPException } from "hono/http-exception";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { ZodError } from "zod";
import type { AiSettingsService } from "./ai-settings.js";
import { createAiRoutes } from "./routes/ai.js";
import { createAiSettingsRoutes } from "./routes/ai-settings.js";
import { createAuthRoutes } from "./routes/auth.js";
import { createSystemRoutes } from "./routes/system.js";

export interface CreateAppOptions {
  logger: Logger;
  database: Pick<DatabaseClient, "checkConnection">;
  auth: AuthService;
  version: string;
  corsOrigins: readonly string[];
  startedAt?: number;
  registry?: Pick<ModuleRegistry, "checkHealth">;
  ai?: AiService;
  resolveAi?: () => Promise<AiService | undefined>;
  aiSettings?: AiSettingsService;
}

const PUBLIC_API_ROUTES = new Set([
  `GET ${API_BASE_PATH}/system/health`,
  `POST ${API_BASE_PATH}/auth/login`,
  `GET ${API_BASE_PATH}/auth/session`,
  `POST ${API_BASE_PATH}/auth/logout`,
]);

function toContentfulStatus(status: number): ContentfulStatusCode {
  // AppError validates its status; Hono's type only narrows literal unions.
  return status as ContentfulStatusCode;
}

function errorCodeForStatus(status: number): ApiErrorCode {
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 429) return "TOO_MANY_REQUESTS";
  return "BAD_REQUEST";
}

function apiCodeForAuthError(error: AuthError): ApiErrorCode {
  if (error.code === "INVALID_CREDENTIALS") return "UNAUTHORIZED";
  if (error.code === "TOO_MANY_ATTEMPTS") return "TOO_MANY_REQUESTS";
  return "SERVICE_UNAVAILABLE";
}

export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();

  app.use(
    "*",
    cors({
      origin: [...options.corsOrigins],
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Content-Type", "Authorization"],
      credentials: true,
    }),
  );

  app.use(`${API_BASE_PATH}/*`, async (c, next) => {
    const routeKey = `${c.req.method.toUpperCase()} ${c.req.path}`;
    if (c.req.method === "OPTIONS" || PUBLIC_API_ROUTES.has(routeKey)) {
      await next();
      return;
    }

    const token = getCookie(c, SESSION_COOKIE_NAME);
    const session = token === undefined ? null : await options.auth.verifySession(token);
    if (session === null) {
      throw new AppError({
        code: "UNAUTHORIZED",
        message: "Authentication required",
      });
    }
    await next();
  });

  app.onError((error, c) => {
    if (
      c.req.path.startsWith(`${API_BASE_PATH}/auth/`) ||
      c.req.path.startsWith(`${API_BASE_PATH}/settings/`)
    ) {
      c.header("Cache-Control", "no-store");
    }

    if (error instanceof AuthError) {
      if (error.retryAfterSeconds !== undefined) {
        c.header("Retry-After", String(error.retryAfterSeconds));
      }
      const body: ApiErrorResponse = {
        error: {
          code: apiCodeForAuthError(error),
          message: error.message,
        },
      };
      return c.json(body, toContentfulStatus(error.status));
    }

    if (isAppError(error)) {
      const payload = toErrorPayload(error);
      return c.json(payload.body, toContentfulStatus(payload.status));
    }

    if (error instanceof ZodError) {
      const payload = toErrorPayload(error);
      return c.json(payload.body, toContentfulStatus(payload.status));
    }

    if (error instanceof HTTPException) {
      const body: ApiErrorResponse = {
        error: {
          code: errorCodeForStatus(error.status),
          message: error.message,
        },
      };
      return c.json(body, error.status);
    }

    options.logger.error({ err: error }, "unhandled request error");
    const body: ApiErrorResponse = {
      error: {
        code: "INTERNAL_ERROR",
        message: "Internal server error",
      },
    };
    return c.json(body, 500);
  });

  app.notFound((c) => {
    const body: ApiErrorResponse = {
      error: {
        code: "NOT_FOUND",
        message: `Route not found: ${c.req.method} ${c.req.path}`,
      },
    };
    return c.json(body, 404);
  });

  const api = new Hono();
  api.route(
    "/ai",
    createAiRoutes({
      ...(options.ai !== undefined ? { ai: options.ai } : {}),
      ...(options.resolveAi !== undefined ? { resolveAi: options.resolveAi } : {}),
      logger: options.logger,
    }),
  );
  api.route(
    "/settings",
    createAiSettingsRoutes({
      ...(options.aiSettings !== undefined ? { settings: options.aiSettings } : {}),
      logger: options.logger,
    }),
  );
  api.route("/auth", createAuthRoutes({ auth: options.auth }));
  const registry = options.registry;
  api.route(
    "/system",
    createSystemRoutes({
      database: options.database,
      logger: options.logger,
      version: options.version,
      ...(options.startedAt !== undefined ? { startedAt: options.startedAt } : {}),
      ...(registry !== undefined ? { checkModules: () => registry.checkHealth() } : {}),
    }),
  );
  app.route(API_BASE_PATH, api);

  return app;
}
