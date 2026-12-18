# 架构设计

Personal AI OS 采用**模块化单体（Modular Monolith）**：单一部署单元，内部以 Core Framework 与业务模块严格分层。

## 分层与职责

| 层次                     | 位置            | 职责                                                                        |
| ------------------------ | --------------- | --------------------------------------------------------------------------- |
| 应用（Composition Root） | `apps/*`        | 进程入口、依赖装配、HTTP 路由挂载、模块注册、模块生命周期、优雅关闭         |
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
- 破坏性变更必须新增版本前缀（`/api/v2`），禁止在 `v1` 内改变既有契约。
- 统一错误响应格式见 [docs/api/README.md](../api/README.md)。

## 应用启动与关闭流程（API）

组合根 `apps/api/src/index.ts` + `ApiLifecycle`（`apps/api/src/lifecycle.ts`）：

1. 加载环境文件（`local/.env` 优先，其次根目录 `.env`、`apps/api/.env`），使用 Zod 校验环境变量。
2. 创建 pino Logger、Drizzle DatabaseClient；启动时尝试 `SELECT 1`（失败仅告警，由健康检查报告 `degraded`）。
3. 创建 `ModuleRegistry`，在初始化前通过 `registerGlobalService` 注册数据库全局服务。
4. 启动状态机：`idle → initializing`（`initialize(modules)`）`→ initialized → mountingRoutes`（`createApp` + `mountRoutes`）`→ routesMounted → startingModules`（`start()`）`→ modulesStarted → startingHttp`（监听端口）`→ running`。
5. 任一阶段失败：执行对应清理（停止已启动模块、关闭数据库等，清理幂等且单步失败不阻塞后续），Registry/API 保持 `failed` 并抛出原始错误。
6. 健康检查 `/api/v1/system/health` 并行检查数据库与 `registry.checkHealth()`，全部正常返回 `200 ok`，否则 `503 degraded`；模块 details 仅记录服务端日志。
7. 关闭：`SIGINT`/`SIGTERM` → `shutdown` 幂等 → 关闭 HTTP Server（默认 10 秒宽限期；超时后按 Server 实际能力调用 `closeAllConnections()` / `closeIdleConnections()`，记录结果并有界等待）→ `registry.stop()` 逆序停模块 → 关闭数据库；正常关闭后状态为 `stopped`。

## 后续阶段规划

- AI Provider 统一 Adapter（`@ai-os/ai`，V0.1 已实现，待接入 API）
- Tool Registry（`@ai-os/tools`，V0.1 已实现，待接入 API）
- MCP Client / Server 公共能力（`@ai-os/mcp` + `apps/mcp-server`）
- 基于 pg-boss 的 Task Engine（`@ai-os/tasks` + `apps/worker`）
- Better Auth 认证与敏感操作权限校验（`@ai-os/auth`）
- Cloudflare R2 存储适配（`@ai-os/storage`）
