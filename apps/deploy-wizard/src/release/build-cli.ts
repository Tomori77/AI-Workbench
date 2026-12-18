import { resolve } from "node:path";
import process from "node:process";

import { ReleaseError } from "./errors.js";
import { buildReleaseArtifacts } from "./release-builder.js";

const FLAGS = new Set([
  "repo-root",
  "tag",
  "commit-sha",
  "worker-dir",
  "wizard-exe",
  "output-dir",
  "built-at",
  "main-module",
]);

function parseArgs(argv: readonly string[]): Map<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined || !arg.startsWith("--")) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid command line argument");
    }
    const equalsIndex = arg.indexOf("=");
    const name = equalsIndex === -1 ? arg.slice(2) : arg.slice(2, equalsIndex);
    if (!FLAGS.has(name) || values.has(name)) {
      throw new ReleaseError("RELEASE_INVALID", "Invalid command line argument");
    }
    let value: string | undefined;
    if (equalsIndex === -1) {
      value = argv[index + 1];
      index += 1;
    } else {
      value = arg.slice(equalsIndex + 1);
    }
    if (value === undefined || value.length === 0) {
      throw new ReleaseError("RELEASE_INVALID", "Missing command line argument value");
    }
    values.set(name, value);
  }
  return values;
}

function requireFlag(values: ReadonlyMap<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) {
    throw new ReleaseError("RELEASE_INVALID", `Missing required option --${name}`);
  }
  return value;
}

async function main(): Promise<void> {
  const values = parseArgs(process.argv.slice(2));
  const repoRoot = resolve(values.get("repo-root") ?? process.cwd());
  const tag = requireFlag(values, "tag");
  const commitSha = requireFlag(values, "commit-sha");
  const wizardExePath = resolve(requireFlag(values, "wizard-exe"));
  const workerOutputDir = resolve(
    values.get("worker-dir") ?? resolve(repoRoot, ".wrangler", "release-worker"),
  );
  const outputDir = resolve(values.get("output-dir") ?? resolve(repoRoot, "release-artifacts"));
  const builtAt = values.get("built-at");
  const mainModule = values.get("main-module");

  const result = await buildReleaseArtifacts({
    repoRoot,
    tag,
    commitSha,
    ...(builtAt !== undefined ? { builtAt } : {}),
    ...(mainModule !== undefined ? { mainModule } : {}),
    workerOutputDir,
    wizardExePath,
    outputDir,
  });

  const summary = {
    releaseTag: result.manifest.releaseTag,
    releaseVersion: result.manifest.releaseVersion,
    commitSha: result.manifest.commitSha,
    workerName: result.manifest.worker.name,
    mainModule: result.manifest.worker.main_module,
    workerModules: result.manifest.worker.modules.length,
    assetFiles: result.manifest.assets.files.length,
    migrations: result.manifest.migrations.length,
    manifestSha256: result.manifestSha256,
    bundleSha256: result.bundleSha256,
    wizardSha256: result.wizardSha256,
    outputDir: result.outputDir,
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

main().catch((error: unknown) => {
  if (error instanceof ReleaseError) {
    process.stderr.write(`Release build failed [${error.code}]: ${error.message}\n`);
  } else {
    process.stderr.write("Release build failed: unexpected error\n");
  }
  process.exitCode = 1;
});
