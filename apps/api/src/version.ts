import { readFileSync } from "node:fs";
import { z } from "zod";

const packageJsonSchema = z.object({
  version: z.string().min(1),
});

export function readPackageVersion(): string {
  const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
  const parsed: unknown = JSON.parse(raw);
  return packageJsonSchema.parse(parsed).version;
}
