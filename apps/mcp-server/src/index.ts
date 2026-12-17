import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string" &&
      parsed.version.length > 0
    ) {
      return parsed.version;
    }
  } catch {
    // Fall through to the default version when package.json cannot be read.
  }
  return "0.0.0";
}

const server = new McpServer({
  name: "personal-ai-os-mcp",
  version: readVersion(),
});

// Tools will be registered in a later phase via @ai-os/tools. V0.1 only proves
// that the stdio MCP server boots and completes the initialize handshake.
const transport = new StdioServerTransport();
await server.connect(transport);

// Never write logs to stdout: stdout is reserved for the MCP JSON-RPC stream.
process.stderr.write(
  "[mcp-server] Personal AI OS MCP server started on stdio (no tools registered in V0.1)\n",
);
