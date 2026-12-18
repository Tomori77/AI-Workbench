import { spawn } from "node:child_process";

export interface WindowsBrowserCommand {
  readonly command: string;
  readonly args: readonly string[];
}

/**
 * Builds a fixed Windows command for opening the local wizard URL with the
 * default browser. Only a loopback HTTP URL is accepted; no user-supplied
 * arguments are interpolated into a shell command line.
 */
export function buildWindowsBrowserCommand(url: string): WindowsBrowserCommand {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid local wizard URL");
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username.length > 0 ||
    parsed.password.length > 0
  ) {
    throw new Error("Only local 127.0.0.1 HTTP URLs can be opened");
  }
  return {
    command: "cmd.exe",
    args: ["/d", "/s", "/c", "start", "", parsed.href],
  };
}

export function openWindowsDefaultBrowser(url: string): void {
  if (process.platform !== "win32") {
    return;
  }
  try {
    const { command, args } = buildWindowsBrowserCommand(url);
    const child = spawn(command, [...args], {
      windowsHide: true,
      stdio: "ignore",
    });
    child.on("error", () => undefined);
    child.unref();
  } catch {
    // The caller still prints the local URL, so opening a browser is best effort.
  }
}
