import { DEFAULT_PBKDF2_ITERATIONS, hashPassword } from "../src/password.js";

function parseIterations(args: readonly string[]): number {
  const index = args.indexOf("--iterations");
  if (index === -1) {
    return DEFAULT_PBKDF2_ITERATIONS;
  }
  const raw = args[index + 1];
  const iterations = raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > 10_000_000) {
    throw new Error("--iterations must be an integer between 1 and 10000000");
  }
  return iterations;
}

async function readPipedPassword(): Promise<string> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : Buffer.from(chunk));
  }
  return Buffer.concat(chunks)
    .toString("utf8")
    .replace(/\r?\n$/, "");
}

async function promptHidden(label: string): Promise<string> {
  if (process.stdin.isTTY !== true) {
    return readPipedPassword();
  }
  process.stdout.write(label);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding("utf8");

  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const finish = (error?: Error): void => {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.off("data", onData);
      process.stdout.write("\n");
      if (error) {
        reject(error);
      } else {
        resolve(value);
      }
    };
    const onData = (chunk: string): void => {
      for (const char of chunk) {
        if (char === "\u0003") {
          finish(new Error("Cancelled"));
          return;
        }
        if (char === "\r" || char === "\n") {
          finish();
          return;
        }
        if (char === "\u007f" || char === "\b") {
          value = value.slice(0, -1);
          continue;
        }
        if (char >= " ") {
          value += char;
        }
      }
    };
    process.stdin.on("data", onData);
  });
}

async function main(): Promise<void> {
  const iterations = parseIterations(process.argv.slice(2));
  const password =
    process.stdin.isTTY === true ? await promptHidden("Password: ") : await readPipedPassword();
  if (password.length === 0) {
    throw new Error("Password must not be empty");
  }
  if (process.stdin.isTTY === true) {
    const confirmation = await promptHidden("Confirm password: ");
    if (confirmation !== password) {
      throw new Error("Passwords do not match");
    }
  }
  const hash = await hashPassword(password, { iterations });
  process.stdout.write(`${hash}\n`);
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "Failed to generate password hash";
  console.error(message);
  process.exitCode = 1;
});
