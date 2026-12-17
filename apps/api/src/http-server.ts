import type { Logger } from "@ai-os/logger";
import { serve, type ServerType } from "@hono/node-server";
import type { Hono } from "hono";
import type { HttpServerLike } from "./lifecycle.js";

export interface StartHttpServerOptions {
  readonly hostname: string;
  readonly port: number;
  readonly logger: Logger;
}

export function startHttpServer(
  app: Hono,
  options: StartHttpServerOptions,
): Promise<HttpServerLike> {
  return new Promise((resolve, reject) => {
    let server: ServerType | undefined;
    let settled = false;

    const onError = (error: Error): void => {
      if (settled) {
        return;
      }
      settled = true;
      server?.off("error", onError);
      try {
        server?.close();
      } catch {
        // The server failed before listening; ignore close errors.
      }
      reject(error);
    };

    try {
      server = serve(
        {
          fetch: app.fetch,
          hostname: options.hostname,
          port: options.port,
        },
        (info) => {
          if (settled) {
            return;
          }
          settled = true;
          server?.off("error", onError);
          options.logger.info(
            { host: info.address, port: info.port },
            "Personal AI OS API server listening",
          );
          resolve(server as HttpServerLike);
        },
      );
      server.once("error", onError);
    } catch (error) {
      reject(error);
    }
  });
}
