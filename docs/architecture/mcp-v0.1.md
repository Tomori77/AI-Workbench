# MCP V0.1 设计（Cloudflare 轻量核心 + 增强节点修订版）

> 状态：2026-12-18 修订，仅架构设计；**未新增 MCP 实现代码、未修改 `packages/mcp`、`apps/mcp-server`、`package.json` 或依赖，未开始阶段 1。**
>
> 运行时目标：MCP HTTP 留在 Cloudflare 轻量核心；stdio 仅作为 Node-only 能力运行在可选增强节点（`mcp.stdio`）或本地 Node 工具；一个 MCP 核心接口，不复制第二套平台内核。相关部署约束见 [`cloudflare-only.md`](./cloudflare-only.md) 与 [`enhancement-nodes.md`](./enhancement-nodes.md)。

## 1. 设计原则

1. **统一核心，平台适配器分层**：协议类型、工具命名/映射、错误语义、Tool Registry 对接只有一份；HTTP 与 stdio 是传输适配器。
2. **Workers 无子进程**：Cloudflare Workers 不能启动任意进程；stdio 传输只允许存在于 Node-only 子路径，Worker 打包不得引入 `node:child_process` 或 stdio 入口。
3. **不假设 isolate 生命周期**：不依赖模块/全局内存跨请求存活、后台定时器、常驻连接、`stop()` 一定执行或优雅关闭；所有状态按请求拥有或放入 D1/Queues/Workflows，确需强一致协调时才考虑 Durable Objects。
4. **取消由请求信号驱动**：客户端断开通过 `request.signal`（兼容日期 >= 2026-11-17 或 `enable_request_signal`）显式传播到 MCP 传输和 `ToolService.execute` 的 `AbortSignal`；不能假设运行时会自动取消所有上游请求，需显式传播并清理。
5. **保留现有 Tools 契约**：不修改 `@ai-os/tools` V0.1 公共接口；适配层使用 `ToolService`/`ToolDefinition`、`ToolResult`/`ToolError` 与 scopes。

## 2. 包与运行边界

`packages/mcp` 仍为一个包，未来通过子路径导出区分运行时：

| 子路径                    | 运行环境      | 职责                                                                                                    |
| ------------------------- | ------------- | ------------------------------------------------------------------------------------------------------- |
| `@ai-os/mcp`              | 通用/共享     | MCP 配置类型、工具 ID 规范化、工具定义转换契约、错误映射、安全策略类型；不绑定 Node 或 Workers 专有 API |
| `@ai-os/mcp/client/http`  | Worker + Node | 基于 Web 标准 `fetch`/Streamable HTTP 的 MCP Client 适配器、超时/取消、工具发现与调用                   |
| `@ai-os/mcp/client/stdio` | **Node-only** | 子进程 stdio MCP Client 适配器（官方 `StdioClientTransport`）；Worker 构建禁止导入                      |
| `@ai-os/mcp/server/http`  | Worker + Node | Web 标准无状态 MCP HTTP 处理器与 Hono 路由集成；每请求创建/销毁 MCP Server                              |
| `@ai-os/mcp/server/stdio` | **Node-only** | stdio MCP Server 适配器，供 `apps/mcp-server` 使用；Worker 构建禁止导入                                 |

- SDK 依赖在实现阶段锁定官方 MCP TypeScript SDK v2 的 client/server/web 标准入口；当前仓库的 `apps/mcp-server` 仍是 v1 SDK stdio 骨架，本阶段不升级依赖。
- Worker 打包验证必须确认：不包含 stdio 子路径、`node:child_process` 非功能 stub 不被调用，且 MCP HTTP handler 在 workerd 下可运行；SDK v2 的 workerd 打包和请求取消细节标记**待验证**。
- **与增强节点关系**：Cloudflare 轻量核心提供 MCP HTTP Client/Server（不依赖节点）；Node 子进程 stdio 只能通过增强节点能力 `mcp.stdio` 执行，由节点侧的 Node-only 子路径适配器实现。节点工具/MCP stdio 能力仍以普通工具或任务适配器接入 `ToolService`，执行前检查 Permission、Feature、Node Capability/节点健康；节点离线只影响相关 stdio 能力，不影响轻量 MCP HTTP 或 Core 启动。

## 3. 工具映射（沿用并确认）

- 外部工具 ID：`mcp.<serverId>.<normalizedToolName>.<hash8>`（hash 基于 `serverId + NUL + remoteName`），避免不同 Server 工具冲突，并满足 `@ai-os/tools` 的 ID 规则。
- 外部工具默认 `requiredScopes: ["mcp:<serverId>:invoke"]`；不可信 Server 返回的工具描述只能作为展示/审计信息，不能授予权限。
- 输入校验：V0.1 不实现完整 JSON Schema → Zod 转换；外部工具注册为宽松对象 schema（保留原始 JSON Schema 在 descriptor/metadata 供展示），调用时由远端 MCP Server 以 JSON Schema 进行权威校验，并把远端参数错误映射为 `ToolError("INVALID_INPUT")`。
- 输出：包装为 `McpToolOutput { content, structuredContent?, isError: false }`；MCP 工具执行错误（`isError: true`）映射为 `EXECUTION_FAILED`，协议/传输错误按超时、取消、不可用、执行失败分类，不自动重试有副作用的 `callTool`。
- Server 端只暴露 `tools` 能力（V0.1 不做 resources/prompts）；工具白名单精确匹配，默认空（不暴露任何工具）；Zod → JSON Schema、参数校验和结果转换复用官方 SDK，显式启用 `isError`/structuredContent 语义。

## 4. MCP Client 生命周期（Workers 修订）

```text
请求进入 → 读取/校验配置 → 创建 HTTP Client → connect → 执行 listTools 或 callTool
        → 受超时/AbortSignal 约束 → finally 关闭/释放 → 返回 ToolResult
```

- **请求级连接**：V0.1 每次需要访问外部 Server 的操作在请求内创建/连接/调用/关闭，不保留长连接，不启动后台重连定时器。增强节点上的 stdio 工具操作通过节点任务协议执行，不依赖 Worker 常驻连接。
- **发现缓存**：工具列表可缓存在 D1 或 KV（按 `serverId`、配置版本、TTL 失效），但缓存只用于减少发现延迟；调用前/调用失败后按策略刷新，缓存损坏或过期时重新发现。禁止把缓存当作权限依据。
- **重连语义**：不使用进程内 `reconnecting` 状态机；逻辑状态按操作计算（未配置/可用/失败/缓存过期）。连接失败在当前请求内有界重试（如配置允许），否则返回 `TOOL_UNAVAILABLE`；需要长时间后台恢复的任务交给 Queues/Workflows，而不是 Worker 内存。
- **取消与超时**：Worker `request.signal` 与调用超时合并为一个 `AbortSignal`，传给 MCP HTTP 请求；取消时在 `finally` 中关闭/丢弃响应流与 Client。MCP 传输的精确取消/关闭行为、SDK `RequestOptions` 是否完整暴露 `signal` 需在阶段 2 验证（**待验证**）。
- **无状态 HTTP**：使用 Streamable HTTP 的请求/响应模式；V0.1 不依赖跨请求 Session、GET SSE 长订阅或可恢复流。需要 Session 的场景推迟到明确需求出现后再评估 Durable Objects。
- **Node stdio**：仅在 `@ai-os/mcp/client/stdio` 提供；生产使用时作为增强节点 `mcp.stdio` 能力（或本地开发 Node 工具）运行；命令/参数来自受信配置，禁止 shell 拼接，命令白名单由组合根/节点管理校验；stderr 有界并脱敏，stdout 仅用于协议。Worker 入口不得配置 stdio Server（配置校验阶段直接拒绝）。
- **网络与认证**：仅 HTTPS URL（本地开发例外需显式允许）、域名/源白名单、禁止 URL 内嵌凭据、重定向限制同源；凭据通过组合根/SecretProvider 注入，不写入工具 metadata、日志或客户端配置文档。SSRF 防护在组合根与适配器两侧校验。

## 5. MCP Server 生命周期（Cloudflare Workers）

- 由 Core `mcp-server` 模块挂载 Hono 路由（建议 `/api/v1/mcp`，`routePrefix: "mcp"`，最终 ID/前缀待确认），在每个请求内调用官方 web 标准 `createMcpHandler(factory)`，并为该请求创建全新的 `McpServer` 实例。
- **无状态、自包含**：V0.1 不启用会话、不维护跨请求流、不需要 sticky routing 或 Durable Objects；每个请求独立完成认证、工具列表/调用、响应。服务器扩展能力仅 Tools。
- **认证与授权**：SDK 的 HTTP handler 不自动验证凭据或 Host/Origin。必须在 Worker/Hono 入口完成认证、Host/Origin 校验、请求体大小限制与限流；认证结果（受信主体）转换为 `ToolCaller { moduleId?, scopes }`，绝不信任客户端传入的 scopes/headers。V0.1 仅支持 Bearer/本地开发双模式中的受控配置（具体认证方案待确认）。
- **执行**：Server 仅调用 `ToolService.execute(toolId, input, { requestId, signal, caller })`；工具 ID 白名单默认空，只暴露允许的本地工具。`ToolResult` 转 MCP 结果：成功文本/结构化内容用 `content`/`structuredContent`，失败映射 `isError: true`，协议错误与工具执行错误分离。
- **取消与清理**：监听 `request.signal`（兼容日期/标志见上）并传播给工具执行；客户端关闭 SSE 响应流时尽力取消对应调用。`ToolService` 的活动执行集只在当前 isolate 内有效，无法取消其他 isolate/实例已接受的调用，也不保证工具底层 Promise 立即停止；工具实现必须响应 `signal`，有副作用的操作需幂等。
- **长任务**：不把长时间阻塞工具调用当作普通 MCP 请求。超过请求/Worker 预算或需要持久重试的任务提交给 Queues/Workflows，MCP 工具返回任务句柄/状态查询工具；V0.1 工具默认受限超时。
- **日志与安全**：只记录 requestId、toolId、耗时、错误码等安全字段；不记录 Authorization、工具输入输出正文或凭据。工具描述/注释视为不可信文本。
- **D1/Vectorize 注意**：D1 Worker Binding 不支持 per-query `AbortSignal`，取消只能停止等待与上层工作流，不能保证已发出的 D1 查询立即中止。

## 6. Core 模块与组合根

| 模块       | 建议 ID / Token             | 依赖                   | 路由                                 | 生命周期要点                                                                                                                                                   |
| ---------- | --------------------------- | ---------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| MCP Client | `mcp-client` / `mcp.client` | `tools`（ToolService） | 无                                   | `register` 创建配置校验后的适配器服务；`start` 不建立长期网络连接、不启动定时器；每次调用按请求/操作执行；`stop` 仅释放内存缓存，不能依赖其持久化清理          |
| MCP Server | `mcp-server` / `mcp.server` | `tools`（ToolService） | `routePrefix: "mcp"` → `/api/v1/mcp` | `register` 创建服务与配置；`start` 标记就绪/校验白名单；`createRoutes` 挂载 Hono 路由并每请求惰性创建 handler；`stop` 尽力关闭本地 handler，不依赖平台优雅关闭 |

- 上述 ID/Token/路由为提案，未经用户确认前不实现。
- Worker 组合根负责将 Worker 的字符串配置传给 Core 的 `env`，将 ToolService、数据库/任务/认证/SecretProvider 作为显式服务注入；模块不读取原始 Worker `env` 或 Cloudflare binding。
- 增强节点模式下，Node/MCP stdio 应用可复用同一核心与 stdio 子路径并作为节点能力 `mcp.stdio` 注册；Cloudflare Worker 模式下 MCP HTTP Server 是 API Worker 内路由，不存在必需的 `apps/mcp-server` 常驻进程。节点离线不影响轻量 MCP HTTP。

## 7. Durable Objects 的边界

V0.1 **不使用 Durable Objects**。只有未来出现以下需求才单独评估，并明确对象职责、存储后端与成本：

- 跨请求保持 MCP Session/可恢复 SSE 流；
- 跨 isolate 的强一致工具并发限制、锁或实时协调；
- 需要单对象串行处理的有状态代理。

DO 提供强一致协调与 alarms，但不是通用队列/无服务器数据库替代品；Free 仅支持 SQLite 后端且有每日请求/时长/行读写额度，Paid 按请求、GB-s、SQLite 行读写与存储计费（详见部署架构文档）。引入 DO 必须新增用户确认与预算评估。

## 8. 阶段计划（修订后，尚未开始）

1. **阶段 1**：共享类型/配置 schema、工具 ID 与命名、工具转换契约、错误映射、安全校验；仅纯逻辑测试。
2. **阶段 2**：HTTP Client 适配器（请求级、AbortSignal、超时、发现缓存接口）；Node-only stdio Client 子路径与导出边界测试。
3. **阶段 3**：外部工具 ↔ `@ai-os/tools` 适配（注册/注销、scopes、输入输出与错误映射）；确认不改变 Tools 公共契约。
4. **阶段 4**：无状态 MCP HTTP Server 处理器/Hono 集成、认证/授权、Host/Origin/请求体限制、取消与结果转换；Node-only stdio Server 子路径（增强节点/本地使用）。
5. **阶段 5**：`mcp-client` / `mcp-server` Core 模块、路由与组合根装配；Worker 生命周期测试（无长期连接/不依赖 stop）；节点 `mcp.stdio` 能力适配仅在增强节点协议之后接入。
6. **阶段 6**：安全与集成测试、workerd/miniflare 与 Node 两端验证、`apps/mcp-server` 迁移到 v2 SDK 的评估/实施、文档同步。

## 9. 待用户确认

1. `mcp-client` / `mcp-server` 的模块 ID、Token 与路由前缀是否采用上述提案。
2. Worker MCP HTTP 认证方式（Bearer 令牌/外部认证/本地开发模式）及密钥注入方案。
3. 是否允许 Node stdio 工具的命令白名单配置，以及默认策略。
4. 外部 HTTP MCP Server 的域名/源允许策略与重定向策略。
5. V0.1 是否严格只暴露 `tools` 能力（不含 resources/prompts）。
6. `apps/mcp-server` 迁移到 SDK v2 是在本次 MCP 阶段内完成，还是保持 v1 到阶段 6 再处理。
7. 是否接受 V0.1 不引入 Durable Objects / 长连接 Session 的限制。
