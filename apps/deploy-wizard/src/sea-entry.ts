import { DeploymentError } from "./errors.js";
import {
  startLocalExecutorServer,
  type LocalDeploymentExecutor,
  type LocalExecutorServer,
} from "./local-server.js";
import { uiAssets } from "virtual:ui-assets";
import { openWindowsDefaultBrowser } from "./windows-browser.js";

const STAGE_ONE_MESSAGE = "阶段 1 仅验证 SEA 运行时，部署功能尚未启用";

function createStageOneExecutor(): LocalDeploymentExecutor {
  const unavailable = (): Promise<never> =>
    Promise.reject(new DeploymentError("NOT_IMPLEMENTED", STAGE_ONE_MESSAGE, { httpStatus: 501 }));

  return {
    preparePlan: unavailable,
    confirmAndExecute: unavailable,
    cancelPendingPlan: () => undefined,
  };
}

async function main(): Promise<void> {
  const noOpen = process.argv.slice(2).includes("--no-open");
  const state: { server?: LocalExecutorServer; shuttingDown: boolean } = {
    shuttingDown: false,
  };

  const shutdown = async (): Promise<void> => {
    if (state.shuttingDown) {
      return;
    }
    state.shuttingDown = true;
    try {
      await state.server?.close();
    } catch {
      // Best effort during process shutdown.
    }
    process.exit(0);
  };

  const server = await startLocalExecutorServer({
    executor: createStageOneExecutor(),
    staticAssets: uiAssets,
    onShutdown: () => shutdown(),
  });
  state.server = server;

  process.stdout.write(`Deployment wizard: ${server.url}/\n`);
  if (!noOpen) {
    openWindowsDefaultBrowser(`${server.url}/`);
  }

  process.once("SIGINT", () => {
    void shutdown();
  });
  process.once("SIGTERM", () => {
    void shutdown();
  });
}

main().catch(() => {
  process.stderr.write("Failed to start the local deployment wizard.\n");
  process.exitCode = 1;
});
