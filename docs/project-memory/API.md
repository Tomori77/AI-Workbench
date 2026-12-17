# API

> 详细规范见 `docs/api/README.md`；最后核对：2026-12-17。

## 基础约定

- 后端：Hono + `@hono/node-server`，入口 `apps/api/src/index.ts`，应用组装 `apps/api/src/app.ts`。
- 所有路由统一挂载在 `/api/v1`（`@ai-os/shared`：`API_VERSION = "v1"`、`API_BASE_PATH = "/api/v1"`）。
- 请求/响应使用 JSON；外部输入必须使用 Zod 校验。
- 统一错误响应 envelope（`apiErrorResponseSchema`）：
  - `{ error: { code, message, details? } }`。
- 错误处理：
  - `AppError` 由 `toErrorPayload` 转换为对应状态码与 envelope。
  - `ZodError` → `400 VALIDATION_ERROR`，`details` 为字段问题列表。
  - `HTTPException` 映射到 `UNAUTHORIZED/FORBIDDEN/NOT_FOUND/CONFLICT/BAD_REQUEST`。
  - 未知错误 → `500 INTERNAL_ERROR`，不向客户端泄漏内部细节。
- 错误码：`BAD_REQUEST`、`VALIDATION_ERROR`、`UNAUTHORIZED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`SERVICE_UNAVAILABLE`、`INTERNAL_ERROR`。

## 当前接口

### `GET /api/v1/system/health`

- 实现：`apps/api/src/routes/system.ts`。
- 真实执行数据库 `SELECT 1` 检查。
- 正常返回 `200`，`status: "ok"`，`checks.database: "ok"`。
- 数据库不可用返回 `503`，`status: "degraded"`，`checks.database: "unavailable"`。
- 响应包含 `service: "api"`、`version`（读取 `apps/api/package.json`）、`timestamp`、`uptimeSeconds`。
- 响应 schema 位于 `packages/shared/src/health.ts`；前端通过 `@ai-os/api-client` 调用并校验。

## CORS 与启动

- `CORS_ORIGINS` 逗号分隔白名单；允许方法 `GET, POST, PUT, PATCH, DELETE, OPTIONS`；允许头 `Content-Type, Authorization`；启用 `credentials`，不使用 `*`。
- API 启动流程：加载环境变量（`local/.env` > 根 `.env` > `apps/api/.env`）→ Zod 校验 → 创建 Logger/DatabaseClient → 尝试数据库连接（失败仅告警）→ `ModuleRegistry.register` 注册模块元数据 → 创建 Hono 应用 → 监听端口。
- 当前 `apps/api/src/index.ts` 仅使用兼容别名 `registry.register([...])`，尚未调用 Core 的 `initialize/start/stop`、`mountRoutes`、`checkHealth`；模块路由与模块健康聚合尚未接入 API（TODO）。
- 当前优雅关闭未等待 `server.close()` 完成（已知告警，待修复）。

## 认证与版本

- **认证尚未实现**：`@ai-os/auth` 为占位包，规划接入 Better Auth；当前无认证中间件、会话或权限校验。
- 破坏性变更必须新增 `/api/v2`；兼容性变更（新增可选字段、新增接口）可保留在 `/api/v1`。
- 前端/共享类型统一从 `@ai-os/shared` 与 `@ai-os/api-client` 获取，避免契约漂移。

## 测试

- `apps/api/tests/app.test.ts`：健康检查 200/503、统一 404 envelope、CORS；当前 4 项测试通过。
