import { describe, expect, it } from "vitest";

import { buildWindowsBrowserCommand } from "../src/windows-browser.js";

describe("Windows default browser command", () => {
  it("builds a fixed cmd.exe start command for a loopback wizard URL", () => {
    const result = buildWindowsBrowserCommand("http://127.0.0.1:43123/");
    expect(result).toEqual({
      command: "cmd.exe",
      args: ["/d", "/s", "/c", "start", "", "http://127.0.0.1:43123/"],
    });
  });

  it("rejects non-loopback and non-HTTP URLs", () => {
    expect(() => buildWindowsBrowserCommand("https://127.0.0.1:43123/")).toThrow();
    expect(() => buildWindowsBrowserCommand("http://localhost:43123/")).toThrow();
    expect(() => buildWindowsBrowserCommand("http://192.168.1.10:43123/")).toThrow();
    expect(() => buildWindowsBrowserCommand("not a url")).toThrow();
  });
});
