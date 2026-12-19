import { CloudflareApiAdapter } from "./adapters/cloudflare-api.js";
import { OnlineVerifierAdapter } from "./adapters/online-verifier.js";
import { GitHubReleaseCatalog } from "./adapters/release-catalog.js";
import { WranglerCliAdapter } from "./adapters/wrangler-cli.js";
import { DeploymentExecutor } from "./executor.js";
import { startLocalExecutorServer } from "./local-server.js";
import { resolveDefaultRepoRoot, resolveProjectPaths } from "./types.js";

async function main(): Promise<void> {
  const project = resolveProjectPaths(resolveDefaultRepoRoot());
  const onlineVerifier = new OnlineVerifierAdapter();
  const executor = new DeploymentExecutor({
    cloudflare: new CloudflareApiAdapter(),
    wrangler: new WranglerCliAdapter({ project }),
    onlineVerifier,
    releaseCatalog: new GitHubReleaseCatalog(),
    deployedVersion: onlineVerifier,
  });
  const server = await startLocalExecutorServer({ executor });
  process.stdout.write(`Deployment wizard: ${server.url}/\n`);

  const shutdown = (): void => {
    void server.close().finally(() => {
      process.exit(0);
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

main().catch(() => {
  process.stderr.write("Failed to start the local deployment wizard.\n");
  process.exitCode = 1;
});
