# @ai-os/mcp-server

Personal AI OS 的 MCP Server 应用（Node.js stdio 传输，可选/增强节点用途）。

## 当前状态（V0.1）

- 基于官方 `@modelcontextprotocol/sdk`（v1）启动最小 stdio MCP Server，**不注册任何工具**，仅验证服务可启动并完成 MCP `initialize` 握手。
- 日志输出到 `stderr`，`stdout` 保留给 MCP JSON-RPC 协议流。
- **Node-only**：Cloudflare 轻量核心不能启动子进程；轻量核心的 MCP Server 是 API Worker 内的无状态 HTTP 路由（`/api/v1/mcp`）。stdio 能力只通过增强节点 `mcp.stdio` 或本地 Node 工具提供。

## 运行（本地/节点开发）

```bash
pnpm --filter @ai-os/mcp-server build
node apps/mcp-server/dist/index.js
```

## 后续规划

- 通过 `@ai-os/mcp` 共享核心与 `@ai-os/tools` 对接工具注册表。
- 按 [`docs/architecture/mcp-v0.1.md`](../../docs/architecture/mcp-v0.1.md) 在后续阶段评估迁移到官方 v2 SDK。
- 作为增强节点能力 `mcp.stdio` 时，由节点管理协议配置命令白名单、认证与生命周期；不作为 Cloudflare 轻量核心必需进程。
