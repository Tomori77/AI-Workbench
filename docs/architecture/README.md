# 架构设计

Personal AI OS 采用**模块化单体（Modular Monolith）**：Cloudflare 轻量核心工作台 + 可选增强服务器节点；Core、Tools、AI 与业务模块公共契约只有一套，节点只是可插拔执行适配器。

## 总体架构：Cloudflare 轻量核心 + 可移植增强节点（2026-12-18）

- **前端始终在 Cloudflare**：Workers Static Assets；不迁移整套工作台到服务器，增强节点不托管前端。
- **Cloudflare 轻量核心独立运行**：认证、收藏夹、文件管理、基础工具、AI Provider（用户自己的第三方 Key，不使用 Cloudflare AI）、基础对话、MCP HTTP、基础数据/轻量 Cron 全部不依赖增强节点；没有服务器也可正常使用。详见 [cloudflare-only.md](./cloudflare-only.md)（文件名保留历史路径）。
- **增强节点可选、可替换、可迁移**：Node.js/Docker Compose 节点经 HTTPS 出站注册并领取任务，只承载复杂 Agent、浏览器自动化、MCP stdio、长任务、大规模处理、批 Embedding 等能力；离线只影响对应增强功能。详见 [enhancement-nodes.md](./enhancement-nodes.md)。
- **能力隔离**：区分 Module / Feature / Runtime Capability / Permission / Node Capability，后端入口校验，不把套餐逻辑放进 Core；心跳成功 ≠ 业务能力可用。
- **平台隔离**：Core 与业务模块不得直接依赖 Cloudflare 专有 API 或 Node 专有运行时；D1/R2/KV/节点能力通过端口/适配器注入；不假设 PostgreSQL 与 D1 可互换、不假设 Workers 有完整 Node 运行时。
- **认证与密钥**：工作台密码认证、Workers Secret 密码哈希、D1 Session、全业务 API 校验、登录限流；AI Provider Key 加密/脱敏/撤销，不落明文 D1、不进日志/任务消息。详见 [workbench-auth.md](./workbench-auth.md)。
- **页面工具（HTML Page Tools）**：支持单 HTML、多文件 HTML 工具包与外部 URL；独立来源 iframe + 不透明 origin 沙箱；sandbox 不等于网络隔离，上传内容由运行时响应 CSP 默认锁定外部网络/脚本/API/WebSocket/嵌套页面，兼容/严格模式区分内联脚本；外部 URL 由浏览器直接加载、不代理/不绕过嵌入保护；启动令牌为短期只读、路径绑定、单工具单版本，逐请求校验与撤销；ZIP 采用服务端重校验/限额（待验证 A/B 方案）；不注册进 Native `ToolRegistry`/`ToolExecutor`，基本运行不依赖增强节点。详见 [page-tools.md](./page-tools.md)（设计，尚未实现/验证）。
- **部署**：已确认一次性本地部署执行器架构（仅监听 `127.0.0.1`、内存保留凭据、固定 Cloudflare API/Wrangler 操作、显式确认与失败停止；不保存 Token/历史）；阶段 B 执行器与阶段 C 独立静态向导 UI 已在 `apps/deploy-wizard` 实现并经 Mock/jsdom/fake 与本地服务测试验证，真实账号/线上验证未执行；Windows 独立部署器阶段 1（SEA）与阶段 2（Windows-only GitHub Actions Release 工作流、多模块 Manifest、checksums/ZIP 安全校验、GitHub 官方资产域逐跳重定向下载校验）已实现并本地验证（未触发 Actions/未发布 Release）；日常更新用 Cloudflare Workers Builds + Git。详见 [deployment-wizard.md](./deployment-wizard.md)。
- **当前实现状态**：保留 Node.js + PostgreSQL 本地开发流程；**Cloudflare 轻量核心阶段 1 本地骨架已实现**（Worker + Static Assets + D1 最小适配器/独立迁移，本地 workerd 验证，未线上部署）；**阶段 2 工作台密码登录与 Session 已实现并在本地 workerd + 真实浏览器验证**（PBKDF2-HMAC-SHA256、D1 Session/限流表、默认拒绝认证中间件、前端登录/退出，未线上部署）；**阶段 3.1/3.2 AI 模块 Workers 兼容、条件注册与受 Session 保护的 AI API/SSE 服务端已实现并本地 workerd mock 验证**（无真实 DeepSeek 验证）；**阶段 3.3 已实现 API Client AI 接口与独立 SSE Parser**（providers/models/chat/streamChat、流式取消与错误分类，不联网测试）；**阶段 3.4 已实现前端 AI 对话页面**（工作台局部视图导航、Provider/模型选择与刷新、`apiClient.ai.streamChat` 流式对话、停止生成、完整轮次上下文、错误与 Session 失效处理、安全文本/代码块展示；仅页面内存保存，无路由/全局状态/新依赖，经本地 mock Provider 浏览器验证）；聊天历史/持久化未实现。**部署向导阶段 B 本地一次性执行器与阶段 C 独立静态向导 UI 已在 `apps/deploy-wizard` 实现并经 Mock/jsdom/fake 与本地服务测试，真实账号/线上验证未执行**。R2、Provider 密钥加密管理、节点、页面工具仍为设计文档，尚未落地。Native Tools V0.1（`packages/tools`）已实现但尚未接入 API。

## 分层与职责

| 层次                     | 位置            | 职责                                                                        |
| ------------------------ | --------------- | --------------------------------------------------------------------------- |
| 应用（Composition Root） | `apps/*`        | 运行时入口、依赖装配、HTTP 路由挂载、模块注册、模块生命周期、平台适配       |
| 能力包                   | `packages/*`    | 可复用的基础设施与横切能力（Core、Database、Logger、Shared、API Client 等） |
| 业务模块                 | `modules/*`     | 具体业务功能；只通过 `ModuleContext` 与 Service Token 接入                  |
| 核心框架                 | `packages/core` | 统一错误模型、环境变量解析、模块生命周期、配置、路由、健康检查、服务权限    |

依赖方向约束：

- `apps/*` 可以依赖 `packages/*` 与 `modules/*`。
- `modules/*` 只能依赖 `@ai-os/core` 以及显式声明的能力包；不得访问其他模块的内部实现或数据。
- `packages/core` 不依赖任何业务模块或应用。
- 能力包之间保持单向依赖，禁止循环依赖。

## Core Framework

### 1. 统一错误模型

`@ai-os/core` 提供 `AppError` 与 `toErrorPayload`：

- 通过 `ApiErrorCode` 映射默认 HTTP 状态码（如 `NOT_FOUND → 404`），允许显式覆盖 `status`。
- `ZodError` 自动转换为 `400 VALIDATION_ERROR` 并附带字段级 `details`。
- 未知错误统一返回 `500 INTERNAL_ERROR`，不向客户端泄漏内部细节。

### 2. 环境变量校验

`parseEnv(schema, source)` 使用 Zod 校验环境变量，失败时抛出 `EnvValidationError`，逐项列出变量名与原因，便于启动期快速失败。`loadEnvFile` 统一加载环境文件，优先级：`local/.env` > 根目录 `.env` > 应用 `.env`。

### 3. 模块系统

`defineModule` / `ModuleDefinition` 支持：

- 元数据：`id`、`name`、`version`、`description?`。
- 依赖与路由：`dependsOn?`、`routePrefix?`（默认模块 id，规范化后必须非空且全局唯一）。
- 配置：`configSchema?`（Zod schema）。
- 生命周期与扩展：`register?`、`start?`、`stop?`、`createRoutes?`、`healthCheck?`。

```ts
import { Hono } from "hono";
import { defineModule } from "@ai-os/core";

export const exampleModule = defineModule({
  id: "example",
  name: "Example",
  version: "0.1.0",
  dependsOn: ["other-module"], // 可选：依赖的业务模块 id；全局服务无需在 dependsOn 中声明
  register(context) {
    // 注册服务、依赖与静态配置；不分配需长期释放的运行时资源
  },
  start(context) {
    // 创建长期运行时资源
  },
  stop(context) {
    // 释放 start 创建的资源
  },
  createRoutes() {
    // 返回模块 Hono 子应用（模块需自行声明 hono 依赖）
    return new Hono();
  },
  healthCheck() {
    return { status: "ok" };
  },
});
```

`ModuleRegistry` 负责：

- `initialize(modules)`：先校验模块 id 非空且不重复、禁止自依赖、依赖存在、禁止循环依赖、路由前缀不重复且不为保留前缀 `system`、配置解析成功，全部通过后按依赖拓扑顺序调用 `register`（兼容别名 `register` 等价于 `initialize`）。
- 初始化失败时清理已提供的服务与依赖图，恢复 `idle`，允许重试。
- `start()`：仅 `initialized` 状态可调用，按拓扑顺序调用 `start`；失败时先清理失败模块自身，再逆序清理此前已启动模块，保留并抛出原始错误，Registry 进入 `failed`。
- `stop()`：仅 `started` 状态可调用，逆序停止已启动模块；单个模块失败记录日志并继续，最终抛 `AggregateError` 并进入 `failed`。
- `mountRoutes(app, basePath?)`：创建模块 Hono 路由后挂载到 `/api/v1/<routePrefix>`；同一 Registry 只允许成功挂载一次，失败不标记已挂载。
- `checkHealth()`：聚合各模块 `healthCheck` 状态（未实现视为 `ok`，抛错或非法结果记为 `degraded`）。
- `registerGlobalService(token, service)`：仅允许组合根在 `idle`（初始化前）阶段注册全局服务。
- 记录并暴露已注册模块元数据（`list()` / `get()`）与状态（`state` / `getModuleState()`）。

生命周期状态：

- Registry：`idle → initialized → starting → started → stopping → stopped`，异常进入 `failed`；非法转换抛 `ModuleLifecycleError`。
- 配置：每个模块仅接收由自身 `configSchema` 对 env 解析并深层冻结后的 `context.config`；解析失败抛 `ModuleConfigError`，不会调用任何 `register`。

### 4. 服务容器与隔离

模块之间不直接 import 彼此的内部实现，而是通过带类型的 Service Token 交换能力：

```ts
import { createServiceToken } from "@ai-os/core";

export const databaseToken = createServiceToken<DatabaseClient>("database");

// 组合根（仅 idle 阶段）
registry.registerGlobalService(databaseToken, databaseClient);

// 模块内：提供方通过 context.provide(token, service) 自动记录 owner；
// 消费方需在 dependsOn 中声明提供方模块，再通过 context.resolve(token) / context.has(token) 访问。
```

`ServiceContainer` 规则：

- 每个服务记录 `{ ownerModuleId: string | null, service }`；`null` 表示全局服务。
- 全局服务只能由组合根通过 `ModuleRegistry.registerGlobalService()` 或 `ServiceContainer.registerGlobal()` 注册；`ModuleContext` 不暴露该入口。
- `provide(ownerModuleId, token, service)` 记录所属模块；重复 token id（含跨 owner）拒绝注册。
- `resolve(token, requesterId)` 与 `has(token, requesterId)` 必须携带非空 `requesterId`，权限规则一致：全局服务、自身模块服务、`dependsOn` 传递闭包内模块的服务允许；其他拒绝（`resolve` 抛 `ServiceAccessDeniedError`，`has` 返回 `false`）。
- 依赖图由 `ModuleRegistry` 写入容器，初始化失败/回滚时清理；支持 `removeOwnedBy(ownerModuleId)`。

## API 版本管理

- 所有 API 路由统一挂载在 `/api/v1`（由 `@ai-os/shared` 的 `API_BASE_PATH` 定义）。
- `/api/v1/system` 为保留路由前缀；业务模块不得使用 `system` 作为 `routePrefix`，Core 在 `initialize` 阶段拒绝。
- 安全模型：**阶段 2 已实现**所有 `/api/v1/*` 默认要求有效 Session（仅 `GET /api/v1/system/health`、`/api/v1/auth/{login,session,logout}` 与 `OPTIONS` 显式白名单），未认证返回 `401 UNAUTHORIZED` envelope；Cookie 为 `__Host-ai_os_session`（HttpOnly/Secure/SameSite=Lax/Path=/）；Session token 仅以 SHA-256 存 D1。后续节点协议端点使用独立节点签名身份；部署向导在独立来源，不调用工作台业务 API。
- 破坏性变更必须新增版本前缀（`/api/v2`），禁止在 `v1` 内改变既有契约。
- 统一错误响应格式见 [docs/api/README.md](../api/README.md)。

## 应用启动与关闭流程（API，当前 Node 入口）

> 以下流程描述当前 Node 入口。Cloudflare Workers 主目标不依赖进程信号/HTTP Server 优雅关闭，使用独立 Worker 入口、显式绑定配置与请求取消信号，详见 [cloudflare-only.md](./cloudflare-only.md)。

组合根 `apps/api/src/index.ts` + `ApiLifecycle`（`apps/api/src/lifecycle.ts`）：

1. 加载环境文件（`local/.env` 优先，其次根目录 `.env`、`apps/api/.env`），使用 Zod 校验环境变量。
2. 创建 pino Logger、Drizzle DatabaseClient 与认证服务（Node 开发使用内存 Session/限流存储，`WORKBENCH_PASSWORD_HASH` 来自环境；未配置时告警且登录不可用）；启动时尝试 `SELECT 1`（失败仅告警，由健康检查报告 `degraded`）。
3. 创建 `ModuleRegistry`，在初始化前通过 `registerGlobalService` 注册数据库全局服务。
4. 启动状态机：`idle → initializing`（`initialize(modules)`）`→ initialized → mountingRoutes`（`createApp` + `mountRoutes`）`→ routesMounted → startingModules`（`start()`）`→ modulesStarted → startingHttp`（监听端口）`→ running`。
5. 任一阶段失败：执行对应清理（停止已启动模块、关闭数据库等，清理幂等且单步失败不阻塞后续），Registry/API 保持 `failed` 并抛出原始错误。
6. 健康检查 `/api/v1/system/health` 并行检查数据库与 `registry.checkHealth()`，全部正常返回 `200 ok`，否则 `503 degraded`；模块 details 仅记录服务端日志。
7. 关闭：`SIGINT`/`SIGTERM` → `shutdown` 幂等 → 关闭 HTTP Server（默认 10 秒宽限期；超时后按 Server 实际能力调用 `closeAllConnections()` / `closeIdleConnections()`，记录结果并有界等待）→ `registry.stop()` 逆序停模块 → 关闭数据库；正常关闭后状态为 `stopped`。

## 后续阶段规划

- AI Provider 密钥加密/管理、真实 DeepSeek Provider API 验证与聊天历史/持久化（`workbench-auth.md` 第 5 节；工作台密码认证与 Session 已在阶段 2 实现，AI API/SSE、API Client 与前端 AI 对话已在阶段 3.1–3.4 完成）
- Cloudflare 轻量核心后续：R2（必要时 KV/Cron/Queues）绑定与迁移、D1 业务 schema/Repository、过期 Session 清理与可选 CSRF 校验、线上部署配置与线上 Free CPU 实测（阶段 1–3.4 均仅本地验证，未线上部署）
- Tool Registry（`@ai-os/tools` V0.1 已实现，待接入 API；节点工具作为普通 ToolDefinition 适配，不改公共契约）
- HTML 页面工具（独立来源 iframe/CSP 网络隔离、D1/R2 元数据与文件、路径绑定启动令牌与逐请求校验、ZIP 安全校验/限额、受限 Bridge、前端工具中心；见 `page-tools.md`；不注册进 `ToolRegistry`/`ToolExecutor`）
- 增强节点管理协议与可移植 Docker Compose 部署包（`@ai-os/tasks`/节点适配器，后续实现）
- MCP Client / Server（`@ai-os/mcp`：HTTP 在轻量核心，Node-only stdio 通过节点 `mcp.stdio` 能力）
- 一次性静态部署向导与 Workers Builds/Git 自动部署（`deployment-wizard.md`）
- Bookmarks/Knowledge 等业务模块与 AI Chat 聊天历史/多会话持久化（通过 Core 契约与 Repository 端口接入；当前 AI 对话前端与 AI API 已实现但无持久化）
