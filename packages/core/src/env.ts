import { config as loadDotenv } from "dotenv";
import type { ZodType } from "zod";

export interface LoadEnvFileOptions {
  /** One or more `.env` file paths. Missing files are ignored. */
  paths: string | string[];
  /** When true, existing process environment variables are overwritten. */
  override?: boolean;
}

export function loadEnvFile(options: LoadEnvFileOptions): void {
  loadDotenv({
    path: options.paths,
    override: options.override ?? false,
    quiet: true,
  });
}

export class EnvValidationError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid environment variables:\n${issues.map((issue) => `  - ${issue}`).join("\n")}`);
    this.name = "EnvValidationError";
    this.issues = issues;
  }
}

export function parseEnv<T>(
  schema: ZodType<T>,
  source: Record<string, string | undefined> = process.env,
): T {
  const result = schema.safeParse(source);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      return `${path}: ${issue.message}`;
    });
    throw new EnvValidationError(issues);
  }
  return result.data;
}
