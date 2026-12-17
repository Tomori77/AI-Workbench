# 架构设计

Personal AI OS 采用**模块化单体（Modular Monolith）**：单一部署单元，内部以 Core Framework 与业务模块严格分层。

## 分层与职责

| 层次                     | 位置            | 职责                                                                        |
| ------------------------ | --------------- | --------------------------------------------------------------------------- |
| 应用（Composition Root） | `apps/*`        | 进程入口、依赖装配、HTTP 路由挂载、模块注册、优雅关闭                       |
| 能力包                   | `packages/*`    | 可复用的基础设施与横切能力（Core、Database、Logger、Shared、API Client 等） |
| 业务模块                 | `modules/*`     | 具体业务功能；只通过 `ModuleContext` 与 Service Token 接入                  |
| 核心框架                 | `packages/core` | 统一错误模型、环境变量解析、模块注册与依赖解析、服务容器                    |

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

`parseEnv(schema, source)` 使用 Zod 校验环境变量，失败时抛出 `EnvValidationError`，逐项列出变量名与原因，便于启动期快速失败。`loadEnvFile` 统一加载环境文件，优先级：`local/.env` > 根目录 `.env` > 应用目录 `.env`。

### 3. 模块系统

```ts
import { defineModule, type ModuleContext } from "@ai-os/core";

export const exampleModule = defineModule({
  id: "example",
  name: "Example",
  version: "0.1.0",
  dependsOn: ["core-capability"], // 可选：声明模块依赖
  register(context: ModuleContext) {
    // 注册模块自身能力，或通过 context.resolve(token) 获取依赖模块提供的服务
  },
});
```

`ModuleRegistry` 负责：

- 校验模块 id 非空且不重复、禁止自依赖
- 校验依赖模块存在、检测循环依赖（拓扑排序）
- 按依赖顺序依次调用 `register`
- 记录并暴露已注册模块元数据（`list()` / `get()`）

所有校验在调用任何 `register` 之前完成，校验失败时不会产生部分注册状态。

### 4. 服务容器与隔离

模块之间不直接 import 彼此的内部实现，而是通过带类型的 Service Token 交换能力：

```ts
import { createServiceToken } from "@ai-os/core";

export const databaseToken = createServiceToken<DatabaseClient>("database");

// 提供方
context.provide(databaseToken, databaseClient);

// 消费方（需在 dependsOn 中声明提供方模块）
const database = context.resolve(databaseToken);
```

`ServiceContainer` 拒绝重复注册，解析未注册服务时抛出明确错误。

## API 版本管理

- 所有 API 路由统一挂载在 `/api/v1`（由 `@ai-os/shared` 的 `API_BASE_PATH` 定义）。
- 破坏性变更必须新增版本前缀（`/api/v2`），禁止在 `v1` 内改变既有契约。
- 统一错误响应格式见 [docs/api/README.md](../api/README.md)。

## 应用启动流程（API）

1. 加载环境文件（`local/.env` 优先，其次根目录 `.env`），使用 Zod 校验环境变量
2. 创建 pino Logger 与 Drizzle DatabaseClient
3. 启动时尝试 `SELECT 1` 验证数据库连接（失败仅告警，API 仍启动并由健康检查报告 `degraded`）
4. 通过 `ModuleRegistry` 注册模块
5. 创建 Hono 应用：CORS → 统一错误处理 → 404 → `/api/v1` 路由
6. 监听端口并注册 `SIGINT` / `SIGTERM` 优雅关闭（关闭 HTTP 服务与数据库连接池）

## 后续阶段规划

- AI Provider 统一 Adapter（`@ai-os/ai`）
- Tool Registry（`@ai-os/tools`）
- MCP Client / Server 公共能力（`@ai-os/mcp` + `apps/mcp-server`）
- 基于 pg-boss 的 Task Engine（`@ai-os/tasks` + `apps/worker`）
- Better Auth 认证与敏感操作权限校验（`@ai-os/auth`）
- Cloudflare R2 存储适配（`@ai-os/storage`）
