# CORE

> 实现位置：`packages/core/src/`（`module.ts`、`service-container.ts`、`errors.ts`、`env.ts`、`index.ts`）。
> 最后核对：2026-12-17。

## 模块定义与上下文

`ModuleDefinition<C>` 字段：

- 元数据：`id`、`name`、`version`、`description?`。
- 依赖与路由：`dependsOn?`、`routePrefix?`（默认模块 id，规范化后必须非空且全局唯一）。
- 配置：`configSchema?: ZodType<C>`。
- 生命周期与扩展：`register?`、`start?`、`stop?`、`createRoutes?`、`healthCheck?`。
- 生命周期契约：`register` 仅用于同步/异步注册服务、依赖和静态配置，不得分配需要长期释放的运行时资源；长期资源统一在 `start` 创建、在 `stop` 释放。
- `defineModule<C>(definition)` 保持泛型推断，兼容旧的无配置模块写法。

`ModuleContext<C>` 仅暴露：

- `module`：`{ id, name, version }`。
- `logger`：服务级 Logger。
- `config`：只读的、经 Zod 校验后的模块自身配置。
- `provide(token, service)`、`resolve(token)`、`has(token)`：自动绑定当前模块 id。
- 不暴露完整 env，也不暴露全局服务注册方法。

## 服务容器与权限

实现：`packages/core/src/service-container.ts`。

- 每个服务记录 `{ ownerModuleId: string | null, service }`；`null` 表示 Core 全局服务。
- 全局服务只能通过组合根 `ModuleRegistry.registerGlobalService()` 或 `ServiceContainer.registerGlobal()` 注册；模块上下文无此入口。
- `provide(ownerModuleId, token, service)` 记录所属模块；token id 重复（跨 owner 亦同）直接拒绝。
- `resolve(token, requesterId)` 与 `has(token, requesterId)` 都强制要求非空 `requesterId`，并使用同一权限规则：
  - 全局服务（owner 为 `null`）：允许。
  - 自身服务：允许。
  - `dependsOn` 直接/传递依赖闭包内模块的服务：允许。
  - 其他：`resolve` 抛 `ServiceAccessDeniedError`，`has` 返回 `false`。
- 依赖图由 `ModuleRegistry` 在初始化校验通过后写入 `ServiceContainer`；初始化失败或回滚时清理。
- 提供 `removeOwnedBy(ownerModuleId)` 用于初始化回滚清理。

## 生命周期状态机

- `RegistryState`：`idle` → `initialized` → `starting` → `started` → `stopping` → `stopped`；异常进入 `failed`。
- `ModuleState`：`registered` → `starting` → `started` → `stopping` → `stopped`；异常/清理失败为 `failed`。
- 合法转换：仅 `idle` 可 `initialize`，仅 `initialized` 可 `start`，仅 `started` 可 `stop`；`stopped`/`failed` 为终态；非法调用抛 `ModuleLifecycleError`。
- 兼容别名：`register(modules)` 等价于 `initialize`，重复调用保留旧错误信息 `"Modules have already been registered"`。
- `initialize`：
  - 先校验 id、重复 id、自依赖、依赖存在、循环依赖、路由前缀重复、配置解析；全部通过后才调用 `register`。
  - 任一模块 `register` 失败时：移除已尝试模块提供的服务、清理依赖图与运行时映射、恢复 `idle`，可重试。
- `start` 失败回滚：
  - 先尝试调用失败模块自身 `stop()`（状态 `starting → stopping → failed`）。
  - 再逆序调用此前已成功启动模块的 `stop()`（成功为 `stopped`，失败为 `failed`）。
  - 清理失败只记录日志并继续清理其他模块；保留并抛出原始启动异常。
  - 每个模块清理前检查状态，防止 `stop()` 被重复调用；Registry 进入 `failed`。
- `stop`：
  - 逆序停止所有 `started` 模块；单模块失败记录后继续停止其他模块。
  - 全部完成后若有错误，Registry 进入 `failed` 并抛出 `AggregateError`；否则进入 `stopped`。
- 状态可通过 `registry.state`、`getModuleState(id)` 查询。

## 配置校验与隔离

- `ModuleRegistry` 构造时接收可选 `env`（默认 `process.env` 的浅拷贝并冻结）。
- 每个模块在 `initialize` 校验阶段用自身 `configSchema.safeParse(env)` 解析；失败抛 `ModuleConfigError`，不会调用任何 `register`。
- 仅解析结果注入 `context.config`，并递归 `deepFreeze`；未声明 schema 时注入冻结的空对象 `{}`。
- 模块代码不能从 `ModuleContext` 获取原始 env。

## 路由挂载

- `mountRoutes(app, basePath = "/api/v1")` 仅允许在 `initialized` 或 `started` 状态调用。
- 保留前缀：`system` 为保留路由前缀（对应 `/api/v1/system`），`initialize` 阶段拒绝模块 id 为 `system`（默认前缀）或规范化后 `routePrefix` 为 `system` 的定义。
- 初始化阶段已检查规范化后的 `routePrefix` 唯一；挂载时再次防御性检查。
- 先创建并校验所有模块的 Hono 路由（必须含 `fetch`/`route` 函数），全部成功后才执行 `app.route()`，减少部分挂载风险。
- 同一 Registry 仅允许成功挂载一次：成功后 `routesMounted = true`；再次调用抛 `"Module routes have already been mounted"`，不会重复执行 `createRoutes()`。
- 挂载失败不会标记已挂载；首次失败后允许重试。

## 健康检查

- `checkHealth()` 仅允许在 `initialized` 或 `started` 状态调用。
- 返回 `Record<moduleId, ModuleHealth>`，`ModuleHealth = { status: "ok" | "degraded"; details?: unknown }`。
- 未提供 `healthCheck` 视为 `{ status: "ok" }`；返回 `degraded` 保留结果；抛错或返回非法结果记录为 `degraded` 并附带错误信息。

## 错误与导出

- 主要错误：`AppError`、`EnvValidationError`、`ModuleLifecycleError`、`ModuleConfigError`、`ServiceAccessDeniedError`。
- 主要导出：`defineModule`、`ModuleRegistry`、`ServiceContainer`、`createServiceToken`、各类型与错误类。
- `packages/core` 依赖：`@ai-os/logger`、`@ai-os/shared`、`dotenv`、`hono`、`zod`。

## 测试现状

- `packages/core/tests/module-registry.test.ts`：基础容器/注册兼容测试。
- `packages/core/tests/module-system.test.ts`：权限、生命周期、回滚、配置隔离、路由、健康检查等。
- 当前 Core 共 4 个测试文件、46 项测试通过。
