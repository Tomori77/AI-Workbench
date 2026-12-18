# ARCHITECTURE

> 详细背景见 `docs/architecture/README.md`；本文件记录当前实际架构、边界与原则。

## 架构形态

- **模块化单体**：一个部署单元，进程内模块化；不引入微服务。
- 分层：应用（Composition Root）→ 能力包 → 业务模块；Core Framework 位于能力包底层。
- 依赖方向：
  - `apps/*` 可依赖 `packages/*` 与 `modules/*`。
  - `modules/*` 只能依赖 `@ai-os/core` 及显式声明的能力包；不得访问其他模块内部实现或数据。
  - `packages/core` 不依赖任何业务模块或应用。
  - 能力包之间保持单向依赖，禁止循环依赖。

## 目录与职责

| 层次     | 位置            | 职责                                                             |
| -------- | --------------- | ---------------------------------------------------------------- |
| 应用     | `apps/*`        | 进程入口、依赖装配、HTTP 路由挂载、模块生命周期、优雅关闭        |
| 能力包   | `packages/*`    | Core、Database、Logger、Shared、API Client 等基础设施与横切能力  |
| 业务模块 | `modules/*`     | 具体业务功能，通过 `ModuleContext` / Service Token 接入 Core     |
| 核心框架 | `packages/core` | 错误模型、环境校验、模块注册/生命周期/权限、配置、路由、健康检查 |
| 专题文档 | `docs/*`        | 架构、数据库、API、模块、部署的详细说明                          |

## 模块边界

- 每个模块有唯一 `id`、`name`、`version`，可声明 `dependsOn`、`routePrefix`、`configSchema`。
- 模块配置只能通过自身 Zod schema 解析后注入 `context.config`，不能直接访问完整 env。
- 模块路由由 `createRoutes(context)` 返回 Hono 子应用，由 Registry 挂载到 `/api/v1/<routePrefix>`；`/api/v1/system` 为保留前缀，业务模块不得使用 `system`。
- 模块健康检查由 `healthCheck(context)` 提供，由 Registry 聚合；API 健康接口合并数据库与模块状态。
- 模块间能力交换只能使用 `createServiceToken<T>(id)`；`ServiceContainer` 记录 owner 并按依赖闭包校验权限。
- 核心模块契约细节见 `CORE.md`。

## 应用与基础设施现状

- **API**：Hono + `@hono/node-server`，所有路由挂载在 `/api/v1`；统一错误 envelope；CORS 白名单来自 `CORS_ORIGINS`。已接入 Core 生命周期：全局数据库服务、`initialize → mountRoutes → start → HTTP`、健康聚合、10 秒关闭宽限期与幂等关闭。
- **Web**：React + Vite + Tailwind v4 + shadcn/ui，单页系统状态页；开发态 Vite 代理 `/api` 到 API。
- **Worker**：仅启动骨架，任务引擎尚未接入。
- **MCP Server**：stdio 最小骨架，未注册工具。
- **AI（`@ai-os/ai`）**：`createAiModule()` 通过 Service Token（`ai.service`）提供 `AiService`；静态模型来自 `DEEPSEEK_MODELS` 配置，DeepSeek 适配器基于内置 `fetch` 实现对话与 SSE 流式输出；缺少 API Key 时降级（不注册 Provider/模型，健康 `degraded`，调用返回 `CONFIG`）。支持超时/取消/重试、Token Usage 校验与估算以及 Core Module 生命周期集成；尚未接入 API 路由或数据库持久化（V0.1 已提交 `4794675`）。
- **Tools（`@ai-os/tools`）**：`createToolModule()` 通过 Service Token（`tools.service`）提供 `ToolService`；包含冻结快照与 metadata 深拷贝的 `ToolRegistryImpl`、支持输入校验/scopes/超时/取消/底层 Promise 跟踪的 `ToolExecutorImpl`，以及 Core Module 的有界停止与健康检查；尚未接入 API、AI 或 MCP（V0.1 已完成，尚未 Git 提交）。
- **Database**：PostgreSQL 17 + pgvector，Drizzle ORM；V0.1 无业务表，仅启用 pgvector 扩展。
- **部署**：仅本地 Docker Compose 数据库已实现；生产拓扑为规划，见 `docs/deployment/README.md`。

## 当前集成状态

- API 组合根已使用 `ApiLifecycle` 管理启动/失败清理/关闭；HTTP Server 关闭支持宽限期与能力检测。
- `register` 仅用于注册服务、依赖与静态配置；长期资源在 `start` 创建、`stop` 释放。
- `docs/architecture/README.md` 与 `docs/modules/README.md` 已与 Core V0.1/V0.2 实际接口同步。
- API 认证、业务模块功能与生产部署尚未实现。

## 架构原则

1. 模块化单体优先，避免微服务与跨进程复杂度。
2. 模块隔离通过 Core 契约与 Service Token 实现，不直接 import 其他模块内部实现。
3. 接口保持简单，避免过度设计；同时为未来模块留出扩展点。
4. 外部输入必须 Zod 校验；错误统一建模与输出。
5. 数据库变更必须通过 Migration，历史 Migration 不可修改。
6. 私有配置、凭据与本地数据只放 `local/`，禁止提交。
