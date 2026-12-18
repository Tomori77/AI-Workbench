# @ai-os/tools

统一工具注册与执行能力包（V0.1）。

## 已实现

- 核心契约：`ToolDefinition`、`ToolInput`、`ToolOutput`、`ToolCaller`、`ToolContext`、`ToolDescriptor`、`ToolCallOptions`、`ToolResult`、`ToolRegistry`、`ToolExecutor`、`ToolService`、`ToolsModuleConfig`
- 统一错误：`ToolError` 与错误码（支持 `cause`，`retryable` 默认 `false`）
- 工具 ID 规范化与校验：`normalizeToolId()`（去空白、小写、长度 1–64、格式约束）
- 模块配置 Schema：`defaultTimeoutMs`（默认 30000，上限 600000）、`stopTimeoutMs`（默认 5000，上限 60000）
- `ToolRegistryImpl`：注册/注销、查询、列表、`requiredScopes` 过滤（空数组视为公开；`moduleId` 仅审计）；注册时校验定义并生成冻结快照；metadata 深拷贝冻结并拒绝复杂对象；公开 descriptor 不包含 execute
- `ToolExecutorImpl`：通过 Registry 内部执行快照执行工具；执行前校验存在性、scopes、输入 Schema、可用性与超时配置；支持工具级/调用级超时与 `AbortSignal` 取消；统一返回 `ToolResult` / `ToolError` 并保留 cause；底层 Promise 在超时/取消后仍保持活动跟踪直至真正结束，迟到异常被安全处理；安全执行日志不包含输入输出或凭证
- `ToolServiceImpl`：组合 `ToolRegistry` 与 `ToolExecutor`，仅暴露 `ToolService` 契约，不暴露内部 executor、原始定义或执行函数
- `createToolModule()`：提供 `TOOLS_MODULE_ID = "tools"`、`toolsServiceToken`（`tools.service`），通过 Core `ModuleContext` 注册服务；初始化仅创建本地运行时，启动/停止/失败状态拒绝执行；停止复用执行器的活动执行取消与有界等待（配置 `stopTimeoutMs`），超时未完成的底层 Promise 继续跟踪；健康检查仅检查本地状态，启动后即使 0 个工具也返回健康

## 配置

| 配置字段           | 默认值  | 上限     | 环境变量别名                                                 |
| ------------------ | ------- | -------- | ------------------------------------------------------------ |
| `defaultTimeoutMs` | `30000` | `600000` | `TOOL_DEFAULT_TIMEOUT_MS`（兼容 `TOOLS_DEFAULT_TIMEOUT_MS`） |
| `stopTimeoutMs`    | `5000`  | `60000`  | `TOOL_STOP_TIMEOUT_MS`（兼容 `TOOLS_STOP_TIMEOUT_MS`）       |

优先级固定为：直接字段 > `TOOL_*` > `TOOLS_*`；非正整数、不可解析值或超过上限会在 Core 初始化阶段被拒绝。

## 生命周期

- 初始化：校验配置、创建 Registry/Executor/Service、向 Core 提供服务；重复初始化不重复分配资源，注册失败原子回滚。
- 启动：仅允许从已初始化状态启动；启动中拒绝执行；重复/并发启动共享状态；启动失败清理执行器并进入失败状态。
- 停止：立即拒绝新执行、取消运行中调用、等待底层 Promise 至多 `stopTimeoutMs`；重复停止幂等；清理异常记录并继续状态收尾，最终向上抛出；停止后的服务拒绝执行。
- 健康检查：仅依据本地模块状态，不执行工具或访问网络；未初始化/未启动/启动中/清理中/已停止/失败均返回 `degraded`。

## 不做范围

- 不依赖数据库或第三方工具 SDK；不接入 AI Provider、MCP 或 `apps/api`。
- Zod 到 JSON Schema 转换、MCP/AI 适配留待后续阶段。
