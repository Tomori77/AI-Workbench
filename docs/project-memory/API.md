# API

> 详细规范见 `docs/api/README.md`；最后核对：2026-12-17（Core V0.2 接入后）。

## 基础约定

- 后端：Hono + `@hono/node-server`；入口 `apps/api/src/index.ts`，应用组装 `apps/api/src/app.ts`，生命周期 `apps/api/src/lifecycle.ts`，HTTP 启动 `apps/api/src/http-server.ts`。
- 所有路由统一挂载在 `/api/v1`（`@ai-os/shared`：`API_VERSION = "v1"`、`API_BASE_PATH = "/api/v1"`）。
- 请求/响应使用 JSON；外部输入必须使用 Zod 校验。
- 统一错误响应 envelope（`apiErrorResponseSchema`）：`{ error: { code, message, details? } }`。
- 错误处理：`AppError` 由 `toErrorPayload` 转换；`ZodError` → `400 VALIDATION_ERROR`；`HTTPException` 映射常见状态；未知错误 → `500 INTERNAL_ERROR`，不泄漏内部细节。
- 错误码：`BAD_REQUEST`、`VALIDATION_ERROR`、`UNAUTHORIZED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`SERVICE_UNAVAILABLE`、`INTERNAL_ERROR`。

## 当前接口

### `GET /api/v1/system/health`

- 实现：`apps/api/src/routes/system.ts`。
- 并行检查数据库（`SELECT 1`）与模块健康（通过注入的 Registry 调用 `checkHealth()`）。
- 响应 `checks.database` 为 `"ok" | "unavailable"`；可选 `checks.modules` 为 `Record<string, "ok" | "degraded">`。
- 数据库正常且所有模块 `ok` 时返回 `200`、`status: "ok"`；否则返回 `503`、`status: "degraded"`。
- 模块健康 details 仅记录服务端日志，不返回客户端；模块检查抛错时视为降级并返回空的 `checks.modules`。
- 未注入 Registry 时保持仅数据库检查的兼容响应（不包含 `checks.modules`）。
- 响应 schema 位于 `packages/shared/src/health.ts`；前端通过 `@ai-os/api-client` 调用并校验。

## API 组合根生命周期

- 全局服务：`apps/api/src/index.ts` 创建 `ModuleRegistry` 后、`initialize` 前通过 `registerGlobalService(databaseToken, database)` 注册数据库客户端；token 暂定义在组合根。
- 启动状态：`idle → initializing → initialized → mountingRoutes → routesMounted → startingModules → modulesStarted → startingHttp → running`。
- 启动顺序：`initialize(modules)` → `createApp({ registry })` → `registry.mountRoutes(app)` → `registry.start()` → `startHttpServer(...)`。
- 启动失败：按已执行阶段清理；清理幂等且单步失败不阻塞后续步骤；完成后状态保持 `failed`，抛出原始错误；数据库关闭、已启动模块按逆序停止。
- 关闭状态：`running → stopping → stopped`；信号处理与启动失败清理不覆盖 `failed`。
- 关闭顺序：停止 HTTP 接收新连接（默认宽限 10 秒）→ 停止模块 → 关闭数据库。
- HTTP 关闭超时后检测 Server 实际能力：优先 `closeAllConnections()`，其次 `closeIdleConnections()`（记录活动连接可能残留），均不支持则告警继续；记录超时及关闭结果，等待有界，避免无限阻塞。
- 保留路由前缀：`/api/v1/system` 保留，Core 在 `initialize` 阶段拒绝 `routePrefix: "system"`（含默认模块 id 与规范化边界）。

## CORS、认证与版本

- `CORS_ORIGINS` 逗号分隔白名单；允许方法 `GET, POST, PUT, PATCH, DELETE, OPTIONS`；允许头 `Content-Type, Authorization`；启用 `credentials`，不使用 `*`。
- **认证尚未实现**：`@ai-os/auth` 为占位包，规划接入 Better Auth；当前无认证中间件、会话或权限校验。
- 破坏性变更必须新增 `/api/v2`；兼容性变更可保留在 `/api/v1`。
- 前端/共享类型统一从 `@ai-os/shared` 与 `@ai-os/api-client` 获取。

## 测试

- `apps/api/tests/app.test.ts`：健康检查、模块健康聚合、404、CORS。
- `apps/api/tests/lifecycle.test.ts`：生命周期阶段、启动失败清理、幂等关闭、HTTP 宽限期与能力检测。
- 当前 API 共 2 个测试文件、18 项测试通过。
