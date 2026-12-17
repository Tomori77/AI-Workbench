# @ai-os/mcp-server

Personal AI OS 的 MCP Server 应用（stdio 传输）。

## 当前状态（V0.1）

- 基于官方 `@modelcontextprotocol/sdk` 启动最小 stdio MCP Server。
- **不注册任何工具**，仅验证服务可启动并完成 MCP `initialize` 握手。
- 日志输出到 `stderr`，`stdout` 保留给 MCP JSON-RPC 协议流。

## 运行

```bash
pnpm --filter @ai-os/mcp-server build
node apps/mcp-server/dist/index.js
```

## 后续规划

- 通过 `@ai-os/tools` 的 Tool Registry 注册工具
- 与 `packages/mcp` 共享 MCP 公共能力
- 增加鉴权、配置管理与传输方式扩展（如 HTTP）
