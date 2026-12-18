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

| 钩子                    | 职责                                                                                          |
| ----------------------- | --------------------------------------------------------------------------------------------- |
| `register(context)`     | 同步/异步注册服务（`provide`）、声明依赖、读取静态配置；**不得分配需要长期释放的运行时资源**  |
| `start(context)`        | 创建长期运行时资源（连接、监听器、定时器等）；Worker 中不得依赖常驻/后台定时，且不保证 `stop` |
| `stop(context)`         | 释放 `start` 创建的运行时资源（Node/有界清理；Worker 不保证执行）                             |
| `createRoutes(context)` | 创建并返回模块 Hono 路由子应用                                                                |
| `healthCheck(context)`  | 返回模块健康状态；未实现视为 `ok`                                                             |

## ModuleContext

模块只能通过 `ModuleContext` 与外部交互：

| 成员                      | 说明                                           |
| ------------------------- | ---------------------------------------------- |
| `module`                  | `{ id, name, version }` 模块元数据             |
| `logger`                  | 服务级 Logger                                  |
| `config`                  | 只读的、经自身 `configSchema` 解析后的模块配置 |
| `provide(token, service)` | 向服务容器注册能力，自动记录所属模块 id        |
| `resolve(token)`          | 解析允许访问的能力；自动携带当前模块 id        |
| `has(token)`              | 判断能力是否存在且允许当前模块访问             |

`ModuleContext` 不暴露完整环境变量、Worker 绑定或全局服务注册方法。服务通过 `createServiceToken<T>(id)` 定义，模块之间不得直接访问彼此的内部实现或数据。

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
- Worker 组合根必须显式传入字符串配置映射（来自 Worker 绑定/Secret 的显式选择），不调用 Node `.env` 加载；D1/R2/节点/认证等服务通过 Service Token 注入。

## 运行时无关与能力隔离约束

- 模块不得直接导入 Cloudflare D1/R2/Vectorize/KV/Queues/Workflows/DO 绑定，也不得直接依赖 Node 专有 API/进程对象；只通过 Core Service Token 注入的运行时无关接口使用能力。
- 模块不得假设部署进程长期存在、定时器可靠、`stop()` 一定执行或内存跨请求保留；Workers 的 `start` 不创建长期连接/后台任务，请求级状态按请求创建或放入持久化/队列机制。
- **不把套餐/计费逻辑放入 Core**。能力判断分为五层（详见 [`docs/architecture/enhancement-nodes.md`](../architecture/enhancement-nodes.md)）：
  - `Module`：模块是否注册；
  - `Feature`：功能是否启用；
  - `Runtime Capability`：当前运行环境/适配器是否支持；
  - `Permission`：当前 Session/ToolCaller 是否有权限；
  - `Node Capability`：某增强节点实际提供且当前健康的能力/版本。
- 工具、任务和业务 API 的**后端执行入口**必须联合校验上述条件与节点状态；UI 隐藏按钮不作为安全边界；节点离线时返回明确能力不可用错误，不影响轻量模块和其他工具。
- 长耗时/可重试工作通过 `@ai-os/tasks` 契约交给平台适配器（Cloudflare 轻量 Queues/Cron 按需；增强节点 `tasks.long-running` 等），不在模块内启动常驻循环。
- 支持取消的能力必须接受并传播 `AbortSignal`；平台取消/超时由组合根与适配层桥接。
- 认证：目标所有业务路由通过 Session 中间件；节点协议端点使用独立节点身份，不得与用户 Session 混用。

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
- **`system` 为保留路由前缀**（对应 `/api/v1/system`）：模块 id 为 `system`（使用默认前缀）或规范化后 `routePrefix` 为 `system` 均会在 `initialize` 阶段被拒绝。

## API 组合根中的模块接入

当前 Node 组合根 `apps/api/src/index.ts` 创建 `ModuleRegistry` 并注册全局数据库服务，通过 `ApiLifecycle` 执行启动流程：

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

上述 `ApiLifecycle`/HTTP Server/信号关闭是当前 Node 本地入口行为（代码片段为简化示意；实际组合根还注入 `AuthService` 并按 AI 配置条件注册 AI 模块）。Cloudflare Worker 已通过独立入口 `apps/api/src/worker.ts` 复用 `createApp()`、Core 模块注册/路由与 `ModuleRegistry`，使用显式绑定/Secret 配置、Session 中间件与请求级 `AbortSignal`，并按 AI 配置条件注册 AI 模块（阶段 1/2/3.1–3.4 已实现并仅完成本地验证，未线上部署）；Worker 无进程信号与可靠优雅关闭，不能依赖 `stop()` 完成持久化清理。增强节点离线不得导致模块注册/启动失败；聊天历史/持久化、Provider Key 管理、R2、Page Tools、增强节点与一次性部署向导仍未实现。

## 当前模块（V0.1/V0.2）

| 模块        | 包名                      | 状态                     |
| ----------- | ------------------------- | ------------------------ |
| `dashboard` | `@ai-os/module-dashboard` | 仅模块元数据，无业务实现 |
| `ai-chat`   | `@ai-os/module-ai-chat`   | 仅模块元数据，无业务实现 |
| `settings`  | `@ai-os/module-settings`  | 仅模块元数据，无业务实现 |

后续目标业务模块（收藏夹、文件、AI Provider 配置、工具、页面工具、增强节点管理等）尚未实现；所有模块必须满足上述运行时无关/能力隔离约束。HTML 页面工具（单 HTML/工具包/外部 URL）独立于 Native Tools：不注册进 `ToolRegistry`/`ToolExecutor`，通过独立页面工具模块/目录、独立来源 iframe 沙箱与未授权默认禁止的 Bridge 管理；基本运行不依赖增强节点，设计见 [`docs/architecture/page-tools.md`](../architecture/page-tools.md)。

## 新增模块步骤

1. 在 `modules/<name>/` 创建 workspace 包（参考现有模块的 `package.json`、`tsconfig.json`、`tsconfig.build.json`）。
2. 依赖 `@ai-os/core`（`workspace:*`），在 `src/index.ts` 使用 `defineModule` 导出模块定义。
3. 在应用组合根依赖中加入模块。
4. 在组合根 `modules` 列表中加入模块；需要外部服务时在模块 `dependsOn` 中声明提供方或使用组合根注册的全局服务；平台能力通过适配器/端口注入。
5. 若模块提供跨模块能力，定义并导出 `ServiceToken`；消费方通过 `context.resolve` / `context.has` 使用。
6. 为模块逻辑、权限/能力检查、节点离线降级编写 Vitest 测试，运行 `pnpm build && pnpm typecheck && pnpm test`。
7. 更新本文件中的模块清单与相关项目记忆文档。

## 能力包规划与现状

以下能力包中 `@ai-os/auth`（阶段 2 已实现认证与 Session 部分）、`@ai-os/ai`、`@ai-os/tools` 已实现，其余仍为占位骨架；业务模块通过 Service Token 使用运行时无关接口：

| 包               | 规划职责                                                                                                                                                                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@ai-os/auth`    | 工作台密码认证、D1 Session、登录限流已实现（阶段 2）；权限校验、AI Provider 密钥加密/脱敏管理尚未实现（或拆分为独立凭据服务，待确认）                                             |
| `@ai-os/ai`      | AI Provider 统一 Adapter（V0.1 已实现；使用用户自己的 Provider Key，不使用 Cloudflare AI；阶段 3.1 Workers 兼容与阶段 3.2 API 接入已完成，AI 对话前端位于 `apps/web` 不属于本包） |
| `@ai-os/tools`   | 统一 Tool Registry（V0.1 已实现；节点工具作为普通 ToolDefinition 适配，不修改公共接口）                                                                                           |
| `@ai-os/mcp`     | MCP Client/Server 公共能力；HTTP 在轻量核心，stdio 通过增强节点 `mcp.stdio` 能力（Node-only 适配器）                                                                              |
| `@ai-os/tasks`   | 运行时无关任务契约；轻量核心按需用 Queues/Cron，增强节点执行长任务；不依赖常驻进程                                                                                                |
| `@ai-os/storage` | 对象存储接口；R2 主适配器；文件元数据归 D1，节点通过任务级短期凭证协作，向量仅按需 Vectorize/pgvector                                                                             |
