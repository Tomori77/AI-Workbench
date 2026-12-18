import { spawn } from "node:child_process";

export interface CommandRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly input?: string;
  readonly timeoutMs?: number;
}

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type CommandRunner = (request: CommandRequest) => Promise<CommandResult>;

const MAX_CAPTURED_OUTPUT = 256 * 1024;

/**
 * Runs a child process without a shell and never logs the command, environment,
 * stdin, stdout, or stderr. Output is bounded and only returned to callers for
 * non-sensitive status inspection.
 */
export function createProcessRunner(): CommandRunner {
  return (request) =>
    new Promise<CommandResult>((resolvePromise, rejectPromise) => {
      const child = spawn(request.command, [...request.args], {
        cwd: request.cwd,
        env: { ...process.env, ...request.env },
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let settled = false;
      let timer: NodeJS.Timeout | undefined;

      const finish = (result: CommandResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        resolvePromise(result);
      };

      const fail = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        if (timer !== undefined) {
          clearTimeout(timer);
        }
        rejectPromise(new Error("Process execution failed"));
      };

      const append = (current: string, chunk: Buffer): string => {
        if (current.length >= MAX_CAPTURED_OUTPUT) {
          return current;
        }
        return (current + chunk.toString("utf8")).slice(0, MAX_CAPTURED_OUTPUT);
      };

      child.stdout.on("data", (chunk: Buffer) => {
        stdout = append(stdout, chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr = append(stderr, chunk);
      });
      child.on("error", () => {
        fail();
      });
      child.on("close", (code) => {
        finish({ exitCode: code ?? 1, stdout, stderr });
      });

      if (request.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          child.kill();
          fail();
        }, request.timeoutMs);
      }

      if (request.input !== undefined) {
        child.stdin.on("error", () => {
          // The child may close stdin early; the exit code still decides the result.
        });
        child.stdin.end(request.input);
      } else {
        child.stdin.end();
      }
    });
}
