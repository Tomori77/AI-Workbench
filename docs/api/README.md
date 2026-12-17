# API 规范

## 基础约定

- 所有 API 统一挂载在 `/api/v1`（`@ai-os/shared` 导出 `API_VERSION = "v1"`、`API_BASE_PATH = "/api/v1"`）。
- 请求与响应均使用 JSON。
- 外部输入必须使用 Zod 校验。
- 统一错误响应格式（`apiErrorResponseSchema`）：

```json
{
  "error": {
    "code": "NOT_FOUND",
    "message": "Route not found: GET /api/v1/unknown",
    "details": null
  }
}
```

`details` 为可选字段，仅在提供额外上下文时出现。

## 错误码

| 错误码                | 默认 HTTP 状态 | 说明                                         |
| --------------------- | -------------- | -------------------------------------------- |
| `BAD_REQUEST`         | 400            | 请求格式错误                                 |
| `VALIDATION_ERROR`    | 400            | Zod 输入校验失败（`details` 为字段错误列表） |
| `UNAUTHORIZED`        | 401            | 未认证                                       |
| `FORBIDDEN`           | 403            | 无权限                                       |
| `NOT_FOUND`           | 404            | 资源或路由不存在                             |
| `CONFLICT`            | 409            | 资源冲突                                     |
| `SERVICE_UNAVAILABLE` | 503            | 依赖服务不可用                               |
| `INTERNAL_ERROR`      | 500            | 未预期错误（不返回内部细节）                 |

应用代码通过 `@ai-os/core` 的 `AppError` 抛出业务错误，由 `apps/api/src/app.ts` 的 `onError` 统一转换。

## 系统接口

### `GET /api/v1/system/health`

真实执行一次数据库往返查询（`SELECT 1`）以检查 PostgreSQL 连接。

**正常（200）**

```json
{
  "status": "ok",
  "service": "api",
  "version": "0.1.0",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "uptimeSeconds": 42,
  "checks": {
    "database": "ok"
  }
}
```

**数据库不可用（503）**

```json
{
  "status": "degraded",
  "service": "api",
  "version": "0.1.0",
  "timestamp": "2026-01-01T00:00:00.000Z",
  "uptimeSeconds": 42,
  "checks": {
    "database": "unavailable"
  }
}
```

响应 schema 定义于 `packages/shared/src/health.ts`（`healthResponseSchema`），前端通过 `@ai-os/api-client` 的 `system.health()` 调用并校验。

## CORS

- 允许来源由环境变量 `CORS_ORIGINS`（逗号分隔）配置。
- 允许方法：`GET, POST, PUT, PATCH, DELETE, OPTIONS`。
- 允许请求头：`Content-Type, Authorization`。
- 启用 `credentials`，因此不使用通配符 `*`。

## 版本策略

- 破坏性变更（删除字段、改变字段语义、改变错误结构等）必须新增 `/api/v2`。
- 兼容性变更（新增可选字段、新增接口）可保留在 `/api/v1`。
- 前端与共享类型统一从 `@ai-os/shared` / `@ai-os/api-client` 获取，避免契约漂移。
