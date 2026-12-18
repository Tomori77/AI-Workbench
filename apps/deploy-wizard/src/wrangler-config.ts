import { readFile } from "node:fs/promises";

import { DeploymentError } from "./errors.js";
import { DEFAULT_APP_VERSION, WORKBENCH_PASSWORD_HASH_SECRET } from "./types.js";
import type { DeploymentProjectPaths } from "./types.js";

interface WranglerD1Binding {
  readonly binding?: string;
  readonly database_name?: string;
  readonly database_id?: string;
  readonly migrations_dir?: string;
  readonly [key: string]: unknown;
}

export interface BaseWranglerConfig {
  readonly name?: string;
  readonly main?: string;
  readonly compatibility_date?: string;
  readonly assets?: Readonly<Record<string, unknown>>;
  readonly d1_databases?: readonly WranglerD1Binding[];
  readonly vars?: Readonly<Record<string, string>>;
  readonly [key: string]: unknown;
}

export interface ProductionWranglerConfigOptions {
  readonly project: DeploymentProjectPaths;
  readonly databaseId: string;
  readonly origin: string;
  readonly vars: Readonly<Record<string, string>>;
}

const FORBIDDEN_CONFIG_VAR_NAMES: readonly string[] = [
  WORKBENCH_PASSWORD_HASH_SECRET,
  "DEEPSEEK_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
];

/**
 * Strips JSONC comments and trailing commas before JSON.parse. Handles string
 * literals so URL slashes and comment markers inside strings are preserved.
 */
export function parseJsonc(source: string): unknown {
  let output = "";
  let index = 0;
  let inString = false;
  let escaped = false;

  while (index < source.length) {
    const char = source[index];
    const next = source[index + 1];

    if (inString) {
      output += char ?? "";
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      index += 1;
      continue;
    }

    if (char === '"') {
      inString = true;
      output += char;
      index += 1;
      continue;
    }

    if (char === "/" && next === "/") {
      index += 2;
      while (index < source.length && source[index] !== "\n") {
        index += 1;
      }
      continue;
    }

    if (char === "/" && next === "*") {
      index += 2;
      while (index < source.length && !(source[index] === "*" && source[index + 1] === "/")) {
        index += 1;
      }
      index += 2;
      continue;
    }

    output += char ?? "";
    index += 1;
  }

  // Remove trailing commas before } or ] outside strings.
  let cleaned = "";
  inString = false;
  escaped = false;
  for (let position = 0; position < output.length; position += 1) {
    const char = output[position];
    if (inString) {
      cleaned += char ?? "";
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      continue;
    }
    if (char === '"') {
      inString = true;
      cleaned += char;
      continue;
    }
    if (char === ",") {
      let lookahead = position + 1;
      while (lookahead < output.length && /\s/.test(output[lookahead] ?? "")) {
        lookahead += 1;
      }
      const following = output[lookahead];
      if (following === "}" || following === "]") {
        continue;
      }
    }
    cleaned += char ?? "";
  }

  return JSON.parse(cleaned) as unknown;
}

export async function loadBaseWranglerConfig(path: string): Promise<BaseWranglerConfig> {
  let source: string;
  try {
    source = await readFile(path, "utf8");
  } catch {
    throw new DeploymentError("WORKSPACE_ERROR", "Unable to read Wrangler configuration");
  }

  let parsed: unknown;
  try {
    parsed = parseJsonc(source);
  } catch {
    throw new DeploymentError("WORKSPACE_ERROR", "Invalid Wrangler configuration");
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new DeploymentError("WORKSPACE_ERROR", "Invalid Wrangler configuration");
  }
  return parsed as BaseWranglerConfig;
}

export function buildProductionWranglerConfig(
  base: BaseWranglerConfig,
  options: ProductionWranglerConfigOptions,
): Record<string, unknown> {
  for (const key of Object.keys(options.vars)) {
    if (FORBIDDEN_CONFIG_VAR_NAMES.includes(key)) {
      throw new DeploymentError(
        "INVALID_INPUT",
        "Secret values cannot be written to the Wrangler configuration",
      );
    }
  }

  const databases = Array.isArray(base.d1_databases) ? base.d1_databases : [];
  if (databases.length !== 1) {
    throw new DeploymentError(
      "WORKSPACE_ERROR",
      "Wrangler configuration must contain exactly one D1 database binding",
    );
  }
  const database = databases[0];
  if (database === undefined || database.binding !== "DB") {
    throw new DeploymentError(
      "WORKSPACE_ERROR",
      "Wrangler configuration is missing the DB D1 binding",
    );
  }

  const baseVars =
    typeof base.vars === "object" && base.vars !== null && !Array.isArray(base.vars)
      ? base.vars
      : {};

  const config: Record<string, unknown> = {
    ...base,
    name: options.project.workerName,
    main: options.project.workerMain,
    assets: {
      ...(typeof base.assets === "object" && base.assets !== null ? base.assets : {}),
      directory: options.project.webAssetsDir,
    },
    d1_databases: [
      {
        ...database,
        binding: "DB",
        database_name: options.project.databaseName,
        database_id: options.databaseId,
        migrations_dir: options.project.migrationsDir,
      },
    ],
    vars: {
      ...baseVars,
      APP_VERSION: DEFAULT_APP_VERSION,
      CORS_ORIGINS: options.origin,
      LOG_LEVEL: "info",
      ...options.vars,
    },
  };

  return config;
}
