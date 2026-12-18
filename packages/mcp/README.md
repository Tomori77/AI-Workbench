# @ai-os/mcp

MCP 集成包（占位，V0.1 设计已按 Cloudflare 轻量核心 + 增强节点修订）。

## 规划范围

- 统一 MCP 核心契约与工具映射，对接 `@ai-os/tools`。
- 轻量核心：面向 Workers/Web 标准的 HTTP Client 与无状态 HTTP Server 适配器。
- Node-only stdio Client/Server 子路径；通过增强节点能力 `mcp.stdio`（或本地 Node 工具）使用，Worker 构建不得导入。
- 与 `apps/mcp-server`（Node stdio 可选/节点用途）及 API Worker 路由 `/api/v1/mcp` 配合。

## 运行时边界

- 不假设 isolate 生命周期、常驻连接或后台重连定时器；V0.1 不使用 Durable Objects。
- 取消通过 `AbortSignal`/`request.signal` 传播；长耗时任务交给增强节点任务/按需队列；节点离线不影响轻量 MCP HTTP。
- 详细设计见 [`docs/architecture/mcp-v0.1.md`](../../docs/architecture/mcp-v0.1.md) 与 [`docs/architecture/enhancement-nodes.md`](../../docs/architecture/enhancement-nodes.md)；本文档不包含实现代码。

## 当前状态

V0.1 仅保留包骨架与构建/类型检查配置，**未实现任何运行时功能**。MCP 实现待用户确认后按阶段开始。
