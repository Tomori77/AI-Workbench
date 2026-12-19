import { AppError } from "@ai-os/core/runtime";
import type { Logger } from "@ai-os/logger";
import {
  AI_SETTINGS_PROVIDER_ID,
  aiSettingsUpdateRequestSchema,
  type AiSettingsUpdateRequest,
} from "@ai-os/shared";
import { Hono, type Context } from "hono";
import { AiSettingsError, type AiSettingsService } from "../ai-settings.js";

const MAX_SETTINGS_BODY_BYTES = 16 * 1024;

export interface AiSettingsRoutesDependencies {
  readonly settings?: AiSettingsService;
  readonly logger: Logger;
}

async function readUpdateRequest(c: Context): Promise<AiSettingsUpdateRequest> {
  const contentLengthHeader = c.req.header("content-length");
  if (contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > MAX_SETTINGS_BODY_BYTES) {
      throw new AppError({
        code: "BAD_REQUEST",
        message: "AI settings request body is too large",
      });
    }
  }

  let rawBody: string;
  try {
    rawBody = await c.req.text();
  } catch {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Invalid request body",
    });
  }
  if (new TextEncoder().encode(rawBody).byteLength > MAX_SETTINGS_BODY_BYTES) {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "AI settings request body is too large",
    });
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawBody);
  } catch {
    throw new AppError({
      code: "BAD_REQUEST",
      message: "Invalid JSON body",
    });
  }
  return aiSettingsUpdateRequestSchema.parse(rawJson);
}

function mapSettingsFailure(error: unknown, operation: string, logger: Logger): AppError {
  if (error instanceof AppError) {
    return error;
  }
  const errorCode = error instanceof AiSettingsError ? error.code : "UNKNOWN";
  logger.warn(
    { provider: AI_SETTINGS_PROVIDER_ID, operation, errorCode },
    "AI settings request failed",
  );
  if (error instanceof AiSettingsError) {
    if (error.code === "API_KEY_REQUIRED") {
      return new AppError({ code: "BAD_REQUEST", message: "API key is required" });
    }
    if (error.code === "INVALID_CONFIG") {
      return new AppError({ code: "BAD_REQUEST", message: "Invalid AI settings" });
    }
    return new AppError({
      code: "SERVICE_UNAVAILABLE",
      message: "AI settings storage is unavailable",
    });
  }
  return new AppError({ code: "INTERNAL_ERROR", message: "AI settings request failed" });
}

export function createAiSettingsRoutes(deps: AiSettingsRoutesDependencies): Hono {
  const logger = deps.logger;
  const routes = new Hono();

  function requireSettings(): AiSettingsService {
    if (deps.settings === undefined) {
      throw new AppError({
        code: "SERVICE_UNAVAILABLE",
        message: "AI settings are not available in this environment",
      });
    }
    return deps.settings;
  }

  routes.get("/ai", async (c) => {
    c.header("Cache-Control", "no-store");
    const settings = requireSettings();
    try {
      return c.json(await settings.getStatus());
    } catch (error) {
      throw mapSettingsFailure(error, "read", logger);
    }
  });

  routes.put("/ai", async (c) => {
    c.header("Cache-Control", "no-store");
    const settings = requireSettings();
    const input = await readUpdateRequest(c);
    try {
      return c.json(await settings.update(input));
    } catch (error) {
      throw mapSettingsFailure(error, "update", logger);
    }
  });

  routes.delete("/ai", async (c) => {
    c.header("Cache-Control", "no-store");
    const settings = requireSettings();
    try {
      return c.json(await settings.clear());
    } catch (error) {
      throw mapSettingsFailure(error, "clear", logger);
    }
  });

  return routes;
}
