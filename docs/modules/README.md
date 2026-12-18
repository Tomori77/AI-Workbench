# 模块开发规范

业务功能以**模块**形式接入，位于 `modules/*`，由 Core Framework 统一管理。以下接口与 `packages/core/src/module.ts`、`service-container.ts` 当前实现一致。

## 模块定义

```ts
import { Hono } from "hono";
import { z } from "zod";
import { defineModule } from "@ai-os/core";

export const exampleModule = defineModule({
  id: "example", // 全局唯一 id
  name: "Example", // 展示名称
  version: "0.1.0", // 模块版本
  description: "可选说明",
  dependsOn: ["other"], // 可选：依赖的业务模块 id
  routePrefix: "example", // 可选：默认使用模块 id；不得为保留前缀 system
  configSchema: z.object({ EXAMPLE_FLAG: z.string().default("off") }), // 可选：Zod 配置 schema
  register(context) {
    // 可选：同步/异步注册服务、依赖、静态配置
  },
  start(context) {
    // 可选：创建长期运行时资源
  },
  stop(context) {
    // 可选：释放长期运行时资源
  },
  createRoutes(context) {
    // 可选：返回 Hono 应用，挂载到 /api/v1/<routePrefix>（模块需声明 hono 依赖）
    return new Hono();
  },
  healthCheck(context) {
    // 可选：返回 { status: "ok" | "degraded", details? }
    return { status: "ok" };
  },
});
```

`ModuleDefinition<C>` 字段：`id`、`name`、`version`、`description?`、`dependsOn?`、`routePrefix?`、`configSchema?`、`register?`、`start?`、`stop?`、`createRoutes?`、`healthCheck?`。

## 钩子职责边界

| 钩子                    | 职责                                                                                         |
| ----------------------- | -------------------------------------------------------------------------------------------- |
| `register(context)`     | 同步/异步注册服务（`provide`）、声明依赖、读取静态配置；**不得分配需要长期释放的运行时资源** |
| `start(context)`        | 创建长期运行时资源（连接、监听器、定时器等）                                                 |
| `stop(context)`         | 释放 `start` 创建的运行时资源                                                                |
| `createRoutes(context)` | 创建并返回模块 Hono 路由子应用                                                               |
| `healthCheck(context)`  | 返回模块健康状态；未实现视为 `ok`                                                            |

## ModuleContext

模块只能通过 `ModuleContext` 与外部交互：

| 成员                      | 说明                                           |
| ------------------------- | ---------------------------------------------- |
| `module`                  | `{ id, name, version }` 模块元数据             |
| `logger`                  | 服务级 pino Logger                             |
| `config`                  | 只读的、经自身 `configSchema` 解析后的模块配置 |
| `provide(token, service)` | 向服务容器注册能力，自动记录所属模块 id        |
| `resolve(token)`          | 解析允许访问的能力；自动携带当前模块 id        |
| `has(token)`              | 判断能力是否存在且允许当前模块访问             |

`ModuleContext` 不暴露完整环境变量，也不暴露全局服务注册方法。服务通过 `createServiceToken<T>(id)` 定义，模块之间不得直接访问彼此的内部实现或数据。

## 服务注册与权限隔离

- `ServiceContainer` 为每个服务记录 `{ ownerModuleId, service }`；全局服务 owner 为 `null`。
- 全局服务仅由组合根在 `idle` 阶段通过 `ModuleRegistry.registerGlobalService(token, service)`（或 `ServiceContainer.registerGlobal`）注册。
- 模块提供的服务自动归属该模块；重复 token id（即使 owner 不同）会被拒绝。
- `resolve(token, requesterId)` 与 `has(token, requesterId)` 强制要求非空 `requesterId`，且权限规则一致：
  - 全局服务：允许；
  - 自身服务：允许；
  - `dependsOn` 直接或传递依赖闭包内模块的服务：允许；
  - 其他：`resolve` 抛 `ServiceAccessDeniedError`，`has` 返回 `false`。
- 依赖图由 `ModuleRegistry` 在 `initialize` 校验通过后写入，初始化失败或回滚时清理。

## 配置隔离

- `ModuleRegistry` 构造时接收可选 `env`（默认 `process.env` 的浅拷贝并冻结）。
- 每个模块在 `initialize` 校验阶段用自身 `configSchema.safeParse(env)` 解析；失败抛 `ModuleConfigError` 并中止初始化，不调用任何 `register`。
- 仅解析结果注入 `context.config` 并递归冻结；未声明 `configSchema` 时注入冻结的空对象 `{}`。

## 生命周期与注册流程

Registry 状态：`idle → initialized → starting → started → stopping → stopped`，异常进入 `failed`；非法转换抛 `ModuleLifecycleError`。

1. **初始化** `initialize(modules)`（兼容别名 `register(modules)`）：校验模块 id 非空且唯一、禁止自依赖、依赖存在、无循环依赖、路由前缀唯一且不为保留前缀 `system`、配置解析成功；全部通过后按依赖拓扑顺序调用 `register`。任一 `register` 失败时移除已尝试模块提供的服务、清理依赖图与运行时映射，恢复 `idle`。
2. **路由挂载** `mountRoutes(app, basePath = "/api/v1")`：仅 `initialized` 或 `started` 状态可用；先创建并校验所有模块的 Hono 路由，再统一 `app.route()` 挂载；同一 Registry 只允许成功挂载一次，重复调用抛 `"Module routes have already been mounted"`，且不会重复执行 `createRoutes()`；挂载失败不标记已挂载。
3. **启动** `start()`：仅 `initialized` 状态可用；按拓扑顺序调用 `start`。失败时先清理失败模块自身（调用其 `stop`），再逆序停止此前已启动模块；清理失败记录日志并继续，保留并抛出原始启动异常，Registry 进入 `failed`。
4. **停止** `stop()`：仅 `started` 状态可用；逆序停止模块，单个失败记录日志并继续；全部完成后若有错误抛 `AggregateError` 并进入 `failed`，否则进入 `stopped`。
5. **健康检查** `checkHealth()`：仅 `initialized` 或 `started` 状态可用；聚合各模块 `healthCheck`，未实现视为 `ok`，抛错或返回非法结果记为 `degraded`。

### 路由前缀规则

- `routePrefix` 默认取模块 `id`，会去除首尾空白与首尾 `/` 后使用；规范化后为空则初始化失败。
- 路由前缀在 `initialize` 阶段即检查唯一性，重复前缀在调用任何 `register` 之前失败。
- **`system` 为保留路由前缀**（对应系统接口 `/api/v1/system`）：模块 id 为 `system`（使用默认前缀）或规范化后 `routePrefix` 为 `system` 均会在 `initialize` 阶段被拒绝。

## API 组合根中的模块接入

`apps/api/src/index.ts` 创建 `ModuleRegistry` 并注册全局数据库服务，然后通过 `ApiLifecycle` 执行启动流程：

```ts
const registry = new ModuleRegistry({ logger });
registry.registerGlobalService(databaseToken, database);

const lifecycle = new ApiLifecycle({
  logger,
  database,
  registry,
  modules: [dashboardModule, aiChatModule, settingsModule],
  createApp: () => createApp({ logger, database, version, corsOrigins, registry }),
  startHttp: (app) => startHttpServer(app, { hostname, port, logger }),
});
await lifecycle.start();
```

启动顺序：`initialize` → `createApp` + `mountRoutes` → `start` → 启动 HTTP；关闭顺序：关闭 HTTP Server（默认 10 秒宽限期，超时按 Server 能力强制关闭）→ `registry.stop()` → `database.close()`。健康检查 `/api/v1/system/health` 聚合数据库与 `registry.checkHealth()`。

## 当前模块（V0.1/V0.2）

| 模块        | 包名                      | 状态                     |
| ----------- | ------------------------- | ------------------------ |
| `dashboard` | `@ai-os/module-dashboard` | 仅模块元数据，无业务实现 |
| `ai-chat`   | `@ai-os/module-ai-chat`   | 仅模块元数据，无业务实现 |
| `settings`  | `@ai-os/module-settings`  | 仅模块元数据，无业务实现 |

## 新增模块步骤

1. 在 `modules/<name>/` 创建 workspace 包（参考现有模块的 `package.json`、`tsconfig.json`、`tsconfig.build.json`）。
2. 依赖 `@ai-os/core`（`workspace:*`），在 `src/index.ts` 使用 `defineModule` 导出模块定义。
3. 在 `apps/api/package.json` 添加该模块依赖。
4. 在 `apps/api/src/index.ts` 的 `modules` 列表中加入该模块；需要外部服务时在模块 `dependsOn` 中声明提供方或使用组合根注册的全局服务。
5. 若模块提供跨模块能力，定义并导出 `ServiceToken`；消费方通过 `context.resolve` / `context.has` 使用。
6. 为模块逻辑编写 Vitest 测试，运行 `pnpm build && pnpm typecheck && pnpm test`。
7. 更新本文件中的模块清单与相关项目记忆文档。

## 能力包规划与现状

以下能力包中 `@ai-os/ai`、`@ai-os/tools` 已实现 V0.1，其余仍为占位骨架；供模块通过 Service Token 使用：

| 包               | 规划职责                                 |
| ---------------- | ---------------------------------------- |
| `@ai-os/auth`    | Better Auth 集成、会话、敏感操作权限校验 |
| `@ai-os/ai`      | AI Provider 统一 Adapter                 |
| `@ai-os/tools`   | 统一 Tool Registry                       |
| `@ai-os/mcp`     | MCP Client / Server 公共能力             |
| `@ai-os/tasks`   | 基于 pg-boss 的 Task Engine              |
| `@ai-os/storage` | Cloudflare R2 存储适配                   |
