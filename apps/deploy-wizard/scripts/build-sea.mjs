import { spawnSync } from "node:child_process";
import { Buffer } from "node:buffer";
import { createRequire } from "node:module";
import process from "node:process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

import { build } from "esbuild";

const REQUIRED_NODE_VERSION = "v24.18.1";
const SEA_FUSE = "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2";
const SEA_RESOURCE_NAME = "NODE_SEA_BLOB";

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = join(packageRoot, "dist");
const uiOutDir = join(distRoot, "ui");
const seaOutDir = join(distRoot, "sea");
const buildDir = join(seaOutDir, "_build");
const finalExePath = join(seaOutDir, "deploy-wizard.exe");

function fail(message) {
  throw new Error(message);
}

function checkEnvironment() {
  if (process.platform !== "win32" || process.arch !== "x64") {
    fail("Stage 1 SEA build only supports Windows x64.");
  }
  if (process.version !== REQUIRED_NODE_VERSION) {
    fail(
      `Stage 1 SEA build requires Node ${REQUIRED_NODE_VERSION}, got ${process.version} (${process.execPath}).`,
    );
  }
  const nodeExe = process.execPath;
  if (!existsSync(nodeExe)) {
    fail(`Node executable not found: ${nodeExe}`);
  }
  return nodeExe;
}

async function buildUi() {
  mkdirSync(uiOutDir, { recursive: true });
  await build({
    entryPoints: [
      join(packageRoot, "src", "ui", "main.ts"),
      join(packageRoot, "src", "ui", "app.ts"),
    ],
    outdir: uiOutDir,
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    sourcemap: false,
    minify: false,
    logLevel: "info",
  });
}

function readUiAssets() {
  const indexHtml = readFileSync(join(packageRoot, "static", "index.html"), "utf8");
  const stylesCss = readFileSync(join(packageRoot, "static", "styles.css"), "utf8");
  const mainJs = readFileSync(join(uiOutDir, "main.js"), "utf8");
  const appJs = readFileSync(join(uiOutDir, "app.js"), "utf8");

  return {
    "/": { contentType: "text/html; charset=utf-8", body: indexHtml },
    "/index.html": { contentType: "text/html; charset=utf-8", body: indexHtml },
    "/ui/styles.css": { contentType: "text/css; charset=utf-8", body: stylesCss },
    "/ui/main.js": { contentType: "text/javascript; charset=utf-8", body: mainJs },
    "/ui/app.js": { contentType: "text/javascript; charset=utf-8", body: appJs },
  };
}

async function bundleEntry(uiAssets) {
  const virtualUiModule = `export const uiAssets = ${JSON.stringify(uiAssets)};\n`;
  const virtualUiPlugin = {
    name: "virtual-ui-assets",
    setup(pluginBuild) {
      pluginBuild.onResolve({ filter: /^virtual:ui-assets$/ }, () => ({
        path: "virtual:ui-assets",
        namespace: "virtual-ui-assets",
      }));
      pluginBuild.onLoad({ filter: /.*/, namespace: "virtual-ui-assets" }, () => ({
        contents: virtualUiModule,
        loader: "js",
      }));
    },
  };

  const bundlePath = join(buildDir, "sea-entry.cjs");
  await build({
    entryPoints: [join(packageRoot, "src", "sea-entry.ts")],
    outfile: bundlePath,
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    sourcemap: false,
    minify: false,
    logLevel: "info",
    plugins: [virtualUiPlugin],
  });
  return bundlePath;
}

function createSeaBlob(bundlePath) {
  const configPath = join(buildDir, "sea-config.json");
  const blobPath = join(buildDir, "sea-prep.blob");
  const config = {
    main: bundlePath,
    output: blobPath,
    disableExperimentalSEAWarning: true,
    useSnapshot: false,
    useCodeCache: false,
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const result = spawnSync(process.execPath, ["--experimental-sea-config", configPath], {
    cwd: packageRoot,
    stdio: "inherit",
  });
  if (result.error !== undefined) {
    fail(`Failed to start Node SEA blob generation: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`Node SEA blob generation failed with exit code ${String(result.status)}`);
  }
  if (!existsSync(blobPath)) {
    fail(`Node SEA blob was not created: ${blobPath}`);
  }
  return blobPath;
}

function resolvePostjectCli() {
  const require = createRequire(import.meta.url);
  const apiPath = require.resolve("postject");
  return join(dirname(apiPath), "cli.js");
}

function injectSeaBlob(nodeExe, blobPath) {
  const exePath = join(buildDir, "deploy-wizard.exe");
  copyFileSync(nodeExe, exePath);

  const postjectCli = resolvePostjectCli();
  const result = spawnSync(
    process.execPath,
    [postjectCli, exePath, SEA_RESOURCE_NAME, blobPath, "--sentinel-fuse", SEA_FUSE],
    { cwd: packageRoot, stdio: "inherit" },
  );
  if (result.error !== undefined) {
    fail(`Failed to start postject: ${result.error.message}`);
  }
  if (result.status !== 0) {
    fail(`postject injection failed with exit code ${String(result.status)}`);
  }

  const binary = readFileSync(exePath);
  if (!binary.includes(Buffer.from(`${SEA_FUSE}:1`, "latin1"))) {
    fail("SEA fuse was not set to 1 in the generated executable.");
  }
  if (!binary.includes(Buffer.from(SEA_RESOURCE_NAME, "latin1"))) {
    fail("SEA blob resource was not found in the generated executable.");
  }
  return exePath;
}

async function main() {
  const nodeExe = checkEnvironment();
  mkdirSync(seaOutDir, { recursive: true });
  rmSync(buildDir, { recursive: true, force: true });
  rmSync(finalExePath, { force: true });
  mkdirSync(buildDir, { recursive: true });

  try {
    await buildUi();
    const uiAssets = readUiAssets();
    const bundlePath = await bundleEntry(uiAssets);
    const blobPath = createSeaBlob(bundlePath);
    const exePath = injectSeaBlob(nodeExe, blobPath);
    copyFileSync(exePath, finalExePath);
    const size = statSync(finalExePath).size;
    process.stdout.write(`SEA executable: ${finalExePath}\n`);
    process.stdout.write(`SEA executable size: ${size} bytes\n`);
  } finally {
    rmSync(buildDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
