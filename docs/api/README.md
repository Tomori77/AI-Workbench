# API 规范

## 基础约定

- 所有 API 统一挂载在 `/api/v1`（`@ai-os/shared` 导出 `API_VERSION = "v1"`、`API_BASE_PATH = "/api/v1"`）。
- 请求与响应均使用 JSON；外部输入必须使用 Zod 校验。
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

## 错误码（现有实现）

| 错误码                | 默认 HTTP 状态 | 说明                                         |
| --------------------- | -------------- | -------------------------------------------- |
| `BAD_REQUEST`         | 400            | 请求格式错误                                 |
| `VALIDATION_ERROR`    | 400            | Zod 输入校验失败（`details` 为字段错误列表） |
| `UNAUTHORIZED`        | 401            | 未认证                                       |
| `FORBIDDEN`           | 403            | 无权限                                       |
| `NOT_FOUND`           | 404            | 资源或路由不存在                             |
| `CONFLICT`            | 409            | 资源冲突                                     |
| `TOO_MANY_REQUESTS`   | 429            | 请求过多/登录限流锁定（可带 `Retry-After`）  |
| `SERVICE_UNAVAILABLE` | 503            | 依赖服务或认证配置不可用                     |
| `INTERNAL_ERROR`      | 500            | 未预期错误（不返回内部细节）                 |

应用代码通过 `@ai-os/core` 的 `AppError` 抛出业务错误，由 `apps/api/src/app.ts` 的 `onError` 统一转换；`AuthError` 映射为 `UNAUTHORIZED`/`TOO_MANY_REQUESTS`/`SERVICE_UNAVAILABLE`，`HTTPException` 补充映射 429。增强节点能力不可用建议复用 `TOOL_UNAVAILABLE`（工具层）/`SERVICE_UNAVAILABLE` 语义；是否新增独立错误码待确认。

## 系统接口

### `GET /api/v1/system/health`

真实执行一次数据库往返查询（`SELECT 1`）以检查数据库连接：Node 入口检查 PostgreSQL，Worker 入口通过 D1 适配器检查 D1。

**正常（200）** / **数据库不可用（503）** 响应 schema 定义于 `packages/shared/src/health.ts`（`healthResponseSchema`），前端通过 `@ai-os/api-client` 的 `system.health()` 调用并校验；模块 details 仅记录服务端日志，不返回客户端。该接口为公开白名单，不要求 Session，继续返回最小健康信息；Worker 中 `uptimeSeconds` 仅表示当前 isolate/入口启动时长，不等于服务连续运行时间。

## 访问认证与 API 安全（阶段 2 已实现）

实现位置：`packages/auth`、`apps/api/src/routes/auth.ts`、`apps/api/src/app.ts`；设计背景见 [`docs/architecture/workbench-auth.md`](../architecture/workbench-auth.md)。当前为**单用户工作台密码认证**，无注册、多用户、角色/RBAC、refresh token。

### 公开白名单与默认拒绝

- 公开精确白名单：`GET /api/v1/system/health`、`POST /api/v1/auth/login`、`GET /api/v1/auth/session`、`POST /api/v1/auth/logout`，以及所有 `OPTIONS` 预检请求。
- **所有其他 `/api/v1/*` 请求**（包括未知路径）在 `apps/api/src/app.ts` 中间件中校验 `__Host-ai_os_session` Cookie；缺失/无效/过期/撤销均返回 `401` + `{ "error": { "code": "UNAUTHORIZED", "message": "Authentication required" } }` envelope，不泄漏细节。已认证但路由不存在仍返回 JSON `404`。
- 写操作目前依赖 Cookie `SameSite=Lax` + CORS 白名单，未实现独立 CSRF Token/Origin 校验中间件。

### `POST /api/v1/auth/login`

- 请求体 JSON：`{ "password": string }`（`packages/shared/src/auth.ts` 的 `loginRequestSchema`，密码非空、≤1024 字符）；非法 JSON 返回 `400 BAD_REQUEST`，字段校验失败返回 `400 VALIDATION_ERROR`。
- 成功：`200`，`Cache-Control: no-store`，设置 Cookie，响应 `{ "authenticated": true, "expiresAt": "<ISO 时间>" }`。
- Cookie：`__Host-ai_os_session=<32字节随机 token base64url>`；`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=<SESSION_TTL_SECONDS>`；不设置 `Domain`。
- 失败：错误密码统一 `401 UNAUTHORIZED`（`Invalid credentials`）；连续失败达到限制（默认 15 分钟窗口 5 次）后 `429 TOO_MANY_REQUESTS` + 整数 `Retry-After`；未配置/非法 `WORKBENCH_PASSWORD_HASH` 或存储不可用返回 `503 SERVICE_UNAVAILABLE`。密码、哈希、token 不写入日志或响应错误详情。

### `GET /api/v1/auth/session`

- 读取 Cookie 并查询 Session 存储（Worker 为 D1，Node 开发为内存），校验未撤销、未过期、`credential_version` 与当前 `WORKBENCH_PASSWORD_HASH` 匹配。
- 有效：`200`，`Cache-Control: no-store`，`{ "authenticated": true, "expiresAt": "<ISO>" }`。
- 无效/缺失/过期：`401 UNAUTHORIZED`；若请求带 Cookie 则同时 `Set-Cookie` 清除（`Max-Age=0`）。

### `POST /api/v1/auth/logout`

- 撤销当前 Cookie 对应 Session（设置 `revoked_at`），`Set-Cookie` 清除 Cookie，返回 `200 { "authenticated": false }`，`Cache-Control: no-store`；重复调用幂等。即使存储异常也在 `finally` 清 Cookie，存储错误按 503 处理。

### Session 与密码轮换约束

- Session token 为 32 字节随机值（base64url），D1 仅存其 SHA-256 十六进制；默认绝对过期 7 天，Worker 可用 `SESSION_TTL_SECONDS` 覆盖；无 refresh token、无滑动续期/空闲过期。
- `credential_version` 为当前 Secret 哈希的带域分隔 SHA-256；更新 `WORKBENCH_PASSWORD_HASH` 后旧 Session 校验失败需重新登录（需使 Worker 使用新 Secret，更新 Secret 后新 isolate/重启生效）。
- 登录限流状态按客户端标识（`cf-connecting-ip`，无则 `"local"`）哈希后存入 D1 `auth_login_limits`（Node/测试为内存存储）。
- 后续设计（尚未实现）：AI Provider 配置接口只写密钥（更新/撤销），读取只返回掩码/配置状态，绝不返回明文 Key；节点协议端点使用节点签名身份；部署向导在独立静态来源，不调用工作台 API、不共享 Session。

## AI 接口（阶段 3.2 已实现）

实现位置：`packages/shared/src/ai.ts`（共享契约）、`apps/api/src/routes/ai.ts`（路由与适配）、`apps/api/src/app.ts`（`options.ai` 可选注入）。不包含聊天历史/会话持久化，无数据库迁移；模型引用统一使用 `providerId:modelId`。

### 认证与配置边界

- 三个接口均受现有 Session 中间件保护，未认证返回 `401 UNAUTHORIZED`；**公开白名单未修改**。
- 共享契约 `packages/shared/src/ai.ts` 使用 Zod 校验，独立于内部 `@ai-os/ai` 类型以避免循环依赖；`apps/api` 显式转换 `AiService` 类型与 HTTP 契约，不直接透传内部对象。
- 路由只使用 `createApp` 注入的可选 `AiService`，不在路由内创建 Provider/AiService，也不改变 Node/Worker 组合根职责。没有注入 `AiService`（未配置/无效配置跳过注册）时：`GET providers`/`GET models` 返回 `200 { configured:false, providers:[] }` / `200 { configured:false, models:[] }`；`POST chat` 返回统一 envelope `503 SERVICE_UNAVAILABLE`（`AI service is not configured`）。
- 请求限制默认值：最多 `50` 条消息、单条 `16000` 字符、全部消息内容合计 `64000` 字符、请求体 `128 KiB`；超过请求体限制返回 `400 BAD_REQUEST`，Zod 校验失败返回 `400 VALIDATION_ERROR`。共享 schema 工厂 `createAiChatRequestSchema()` 与 `createAiRoutes({ chatLimits })` 保留后续配置化空间（当前组合根使用默认值）。

### `GET /api/v1/ai/providers`

- 已配置：`200 { configured:true, providers:[{ id }] }`（轻量元数据，不返回配置/密钥）。
- 未配置：`200 { configured:false, providers:[] }`。

### `GET /api/v1/ai/models`

- 已配置：直接读取 `AiService.listModels()`，投影为 `{ providerId, modelId, ref, displayName?, contextWindow?, maxOutputTokens?, capabilities }`，`ref` 必须等于 `providerId:modelId`。
- 未配置：`200 { configured:false, models:[] }`。

### `POST /api/v1/ai/chat`

请求体（`aiChatRequestSchema`）：`{ model, messages: [{ role: "system"|"user"|"assistant", content }], temperature?, maxOutputTokens?, stream? }`；`stream` 默认 `false`。所有外部输入由 Zod 校验，非法 JSON 返回 `400 BAD_REQUEST`，消息为空/超限、非法模型引用等返回 `400 VALIDATION_ERROR`。

**非流式（`stream:false`）**：调用 `AiService.complete()`，返回 `200 { id?, model, content, finishReason, usage: { inputTokens, outputTokens, totalTokens, source }, metadata: { providerId, modelId, requestId, durationMs, attempts } }`。响应经安全投影，不返回 API Key、内部配置、Provider 原始响应体或异常堆栈。

**流式（`stream:true`）**：使用现有 `AiService.stream()`（不在 API 层重复解析 Provider SSE、超时或重试），返回 `Content-Type: text/event-stream`，每帧为 `event: <type>\ndata: <JSON>\n\n`，事件数据结构由 `aiSseEventSchema` 校验：

1. `start`：`{ type, requestId, model }`
2. `delta`（0 或多个）：`{ type, text }`
3. `usage`：`{ type, usage }`
4. `done`：`{ type, finishReason, usage, metadata }`

**首事件前失败**：先拉取首个 `AiStreamEvent` 再决定响应类型；若在首个事件前失败，返回统一 JSON 错误 envelope（而不是 HTTP 200 SSE）。**流开始后失败**：发送 `{ type:"error", error:{ code, message } }` SSE 事件并关闭流，不发送 `done`。**客户端断开/取消**：`request.signal` 通过每请求 `AbortController` 传播给 `AiService`，服务端停止写入并取消上游迭代器；非流式或首事件前已取消返回 `499`（`REQUEST_ABORTED_STATUS`，非正常服务错误 envelope），SSE 断开后不再写事件。不提供服务端 `EventSource` 实现。

### AI 错误映射

路由适配层映射 `AiError`，不修改 Core/shared 现有错误码枚举或错误 envelope；固定安全消息，不透传 Provider 错误体，不返回密钥/请求头/堆栈，**日志仅记录 `aiErrorCode`/`apiErrorCode`/`phase`，不记录 `AiError.cause`**。

| `AiError.code`         | HTTP | API `error.code`      | 备注                                                            |
| ---------------------- | ---- | --------------------- | --------------------------------------------------------------- |
| `CONFIG`               | 503  | `SERVICE_UNAVAILABLE` | `AI service is not configured`                                  |
| `INVALID_REQUEST`      | 400  | `BAD_REQUEST`         | 不返回内部字段细节                                              |
| `AUTH`                 | 503  | `SERVICE_UNAVAILABLE` | Provider 401/403 不属于工作台 Session 认证失败                  |
| `RATE_LIMIT`           | 429  | `TOO_MANY_REQUESTS`   | 可选安全校验后的 `Retry-After`（有限正数，秒向上取整，1–86400） |
| `TIMEOUT`              | 503  | `SERVICE_UNAVAILABLE` |                                                                 |
| `NETWORK`              | 503  | `SERVICE_UNAVAILABLE` |                                                                 |
| `PROVIDER_UNAVAILABLE` | 503  | `SERVICE_UNAVAILABLE` |                                                                 |
| `INVALID_RESPONSE`     | 503  | `SERVICE_UNAVAILABLE` |                                                                 |
| `ABORTED`              | —    | —                     | 正常客户端取消（499/流静默结束），不是服务错误                  |
| `UNKNOWN`              | 500  | `INTERNAL_ERROR`      | 安全消息 `AI request failed`                                    |

### AI 测试与验证边界

- `packages/shared/tests/ai.test.ts`（6 项）：请求校验/默认值/可配置限制、Provider/模型/非流式响应与 SSE 事件 schema。
- `apps/api/tests/ai.test.ts`（24 项，fake `AiService` + 真实内存认证/Hono）：未认证 401、未配置 200/503、普通与 SSE 流顺序/内容/用量元数据、首事件前同步/异步失败统一 JSON、流中失败 `error` 无 `done`、全部 `AiError` 映射、429 `Retry-After` 校验、客户端取消传播、断开上游取消与断开后停止写入、AI 错误隔离及未知错误 envelope。
- 本地 Node HTTP + mock DeepSeek 兼容服务与本地 workerd + mock Provider 冒烟验证了登录 Cookie、普通/SSE 输出与无测试 Key 泄漏；**均为本地 mock/fake，未调用真实 DeepSeek API，不代表真实 Provider 或线上 Cloudflare 验证**。

### API Client 与 SSE 解析（阶段 3.3 已实现）

实现位置：`packages/api-client/src/index.ts`（AI 方法、错误类型）与 `packages/api-client/src/sse.ts`（独立通用 SSE Parser，经 index 导出）。不修改服务端 AI SSE 事件结构、不修改 `@ai-os/shared` 契约。

- **AI 方法**（复用现有 `request`：`baseUrl`、`credentials: "include"`、`ApiClientError` 错误 envelope；均支持可选 `{ signal?: AbortSignal }`）：
  - `client.ai.providers(options?)`：`GET /api/v1/ai/providers`，返回 `AiProviderListResponse`。
  - `client.ai.models(options?)`：`GET /api/v1/ai/models`，返回 `AiModelListResponse`。
  - `client.ai.chat(request, options?)`：`POST /api/v1/ai/chat`，请求体 `{ ...request, stream: false }`，返回 `AiChatResponse`。
  - `client.ai.streamChat(request, options?)`：返回 `AsyncIterable<AiSseEvent>`（异步生成器，调用时不发起请求，迭代时才发起）；请求体 `{ ...request, stream: true }`，仅在 `done` 事件后正常结束。
- 所有响应使用 shared Zod schema 校验；非 2xx 响应复用 `ApiClientError`（保留 `status`/`code`/`message`/`details`）；AI 流式请求不自动重试，避免重复产生模型调用费用；信号传递到 `fetch` 与读取器。
- **独立 SSE Parser**（`SseParser` / `createSseParser()` / `parseSseStream()` / `SseParseError`）：
  - 仅使用 Web 标准 `TextDecoder`、`ReadableStream`、`Uint8Array`，无 Node 专属流 API 依赖，可同时用于浏览器与 Workers。
  - 增量解析任意 chunk 边界：事件跨 chunk、单 chunk 多事件、CRLF/LF、字段 `data`/`event`/`id`/`retry`、注释行、空行派发、多行 `data` 以 `\n` 连接、UTF-8 多字节字符跨 chunk、空 chunk。
  - 正常 EOF 时刷新 decoder 并派发末尾未跟空行但已有 `data` 的事件；读取器异常时不派发未完成事件，抛出 `SseParseError`（保留 `cause`）。
  - `parseSseStream` 按需拉取，不启动后台读取；正常结束、异常、取消或消费者提前退出时取消 reader 并 `releaseLock()`。
- **AI SSE 事件映射**：按事件名与 JSON `type` 双重匹配 `aiSseEventSchema`；`error` 事件转为 `AiStreamApiError`；`done` 后结束迭代；未收到 `done` 即 EOF 视为协议错误；非法 JSON、schema 失败、事件名不匹配、未知事件均抛 `AiStreamProtocolError`，不静默成功。
- **错误分类**（不记录/返回 API Key、Cookie、Authorization 或完整请求头）：
  - HTTP 非 2xx 或非流式响应校验失败：`ApiClientError`
  - 通用 SSE 读取/解析失败：`SseParseError`
  - AI 事件协议错误（非法 JSON、Zod 失败、名称不匹配、缺失 `done`）：`AiStreamProtocolError`
  - 服务端 `error` SSE 事件：`AiStreamApiError`（`code`/`message`）
  - 网络中断（fetch 拒绝或 reader 异常）：`AiStreamInterruptedError`（保留 `cause`）
  - 主动取消：不吞掉 `AbortError`/`signal.reason`；取消后不再产出事件
- 测试：`packages/api-client/tests/sse.test.ts`（16 项）与 `packages/api-client/tests/ai.test.ts`（17 项，mock fetch/可控 ReadableStream，不联网），覆盖不同 chunk 分割、字段/注释/多行 data/UTF-8/EOF/reader 异常、请求路径/方法/body/credentials、AbortSignal、非 2xx、Content-Type、空 body、正常/error/invalid/schema/no-done 事件、取消与 reader 释放。

### 前端 AI 对话接入（阶段 3.4 已实现）

实现位置：`apps/web/src/components/ai-chat/`、`apps/web/src/hooks/use-ai-chat.ts`、`apps/web/src/lib/ai-chat.ts`、`apps/web/src/lib/chat-content.ts`；不修改服务端 AI API 契约，不新增依赖、路由库或全局状态库。

- **页面与导航**：已登录工作台内使用局部视图状态在“系统状态 / AI 对话”之间切换，默认系统状态页；切换/卸载时取消目录请求与活动流并忽略后续状态更新；点击退出登录会立即进入未认证状态并卸载 AI 页面（先取消请求再继续 logout API，失败仍保持安全未认证状态）。
- **目录加载**：进入页面后调用 `apiClient.ai.providers({ signal })`；`configured:false` 显示未配置提示且不请求模型；已配置且有 Provider 时调用 `apiClient.ai.models({ signal })`，按 `providerId` 过滤模型并以实际 `ref` 作为请求 `model`；默认选择第一个 `capabilities.streaming` 为 true 的模型，切换 Provider/刷新后保留仍存在的流式模型或回退到该 Provider 第一个流式模型；刷新失败保留已有可用数据与未配置提示，同时显示本次失败信息与重试，首次失败提供重试；使用 `AbortController` 与请求序号忽略旧响应（含 StrictMode 双 effect）。
- **请求与上下文**：发送前使用 Shared `aiChatRequestSchema` 与 `DEFAULT_AI_CHAT_LIMITS` 校验模型引用、消息数量（50）、单条长度（16000）、总长度（64000）及实际发送对象 `JSON.stringify` 后的 UTF-8 字节数（`maxRequestBytes`，使用 `TextEncoder`，超限不发送并显示明确中文提示）；按 `turnId` 配对，仅把用户消息存在、助手状态为 `completed` 且内容非空白的完整轮次按原顺序加入历史，最后追加新用户消息；失败/取消/pending/streaming/空回复轮次不进入后续上下文。
- **流式与取消**：复用 `apiClient.ai.streamChat(request, { signal })`，请求体含 `stream: true`；`start` 转 streaming、`delta` 追加文本、`usage` 不结束生成、`done` 转 completed、`error` 由 API Client 抛 `AiStreamApiError` 后安全映射；停止生成设置 `stopRequested` 并 abort，保留已生成内容标记 cancelled，不显示普通错误、不自动重试；同步活动锁阻止快速重复发送，事件更新与 `finally` 清理均按当前活动请求对象身份隔离（历史消息对象引用保持稳定，旧请求事件/清理不影响新请求）；卸载/切页/退出取消请求并忽略后续事件（含迟到 delta/done/error）。
- **错误与 Session**：仅真实工作台 HTTP 401（`ApiClientError.status === 401`）触发 `useAuth.expireSession()` 回登录页；Provider 鉴权失败由服务端映射为 503；已核对服务端协议，SSE `error` 事件中的 `UNAUTHORIZED` 不代表工作台 Session 失效，不触发退出登录。错误提示使用安全中文映射，不展示 Provider 原始错误信息。
- **安全渲染与输入**：不使用 `dangerouslySetInnerHTML`，仅以 React 文本节点渲染普通文本和三反引号围栏代码块（未闭合围栏按代码块安全显示）；历史消息使用 `React.memo` 与内容解析记忆化，流式只更新当前消息；不解析 HTML、不自动生成链接、不加载外部资源；输入支持 Enter 发送、Shift+Enter 换行、IME composition / `keyCode === 229` 不发送、空白禁止发送与字符/字节超限提示。
- **存储边界**：对话仅保存在页面组件内存；不写入 `localStorage`/`sessionStorage`/IndexedDB，不持久化聊天历史，不实现多会话/消息编辑/重新生成/附件/工具调用/高级参数；刷新或离开页面后对话清空。
- **测试**：`apps/web` 共 7 个测试文件、69 项测试（`ai-chat` 18、`chat-content` 6、`use-auth` 3、`ai-chat-page` 19、`use-ai-chat` 10、`chat-message-list` 2、`App` 11），覆盖纯逻辑、目录、字节预检、流式/停止/错误/401/卸载/竞态、StrictMode、安全渲染、输入与导航回归；均使用 mock fetch/可控流，不联网。

## 页面工具接口（目标设计，尚未实现）

详见 [`docs/architecture/page-tools.md`](../architecture/page-tools.md)：

- 管理接口位于主 API（`/api/v1/page-tools` 及版本/权限子资源，最终路径实现阶段冻结），全部要求有效 Session、管理权限 `page_tools.manage`、Feature/Runtime 检查与写操作 Origin/CSRF 校验；支持列表/详情、添加单 HTML/工具包、添加外部 URL、更新版本/URL、启用/禁用、删除、读取/更新权限、获取运行启动描述。
- 启动/运行需 `page_tools.run` 权限；本地上传工具获取短期只读启动令牌与授权摘要，前端据此构造独立来源 iframe；**资源内容路由位于独立来源的运行时 Worker，不挂载在 `/api/v1`，不读取工作台 Session、不设置 Cookie**。
- Bridge 后端能力端点（如首期启用）对每次调用重新校验 Session、工具启用状态/版本、能力授权、参数 Schema 与限额；不允许通用 URL/API 代理、任意内部 API 调用；不得返回 Session/API Key；外部 URL 工具默认无 Bridge。
- 页面工具不是 Native `ToolDefinition`，不通过 `ToolService.execute()` 执行，不自动注册 AI/MCP 工具；不修改 `packages/tools` 公共接口。所有接口与表结构均为设计，当前不存在。

## 增强节点控制面接口（目标设计，尚未实现）

详见 [`docs/architecture/enhancement-nodes.md`](../architecture/enhancement-nodes.md)：

- 管理员端点（Session 认证）：生成一次性节点注册令牌、审批/查看节点、禁用/注销节点、查看能力/任务状态。不得暴露任意 Cloudflare API 或用户 Provider 明文 Key。
- 节点端点（节点 Ed25519 签名 + 时间戳/nonce 防重放，独立于用户 Session）：注册、心跳、能力更新、任务领取/租约续期、进度/取消查询、结果回报、注销；节点主动出站 HTTPS，固定控制面 host。
- 任务执行不采用同步 HTTP 阻塞等待节点完成；返回任务/能力不可用状态或异步任务句柄；节点离线时返回明确的能力不可用错误，不拖垮其他 API。
- 节点工具仍通过 `ToolService` 暴露与执行；API 层仅做认证/请求校验/结果映射，不在 API 层重复实现业务权限判定。

## CORS

- 允许来源由环境变量/绑定配置（Node 当前为 `CORS_ORIGINS`；Worker 使用 `wrangler.jsonc` 的 `CORS_ORIGINS` 或 `.dev.vars`）白名单控制。
- 允许方法：`GET, POST, PUT, PATCH, DELETE, OPTIONS`。
- 允许请求头：`Content-Type, Authorization`（Cookie 认证时按需限制）。
- 启用 `credentials` 时不得使用通配符 `*`；浏览器请求需带 Cookie（`@ai-os/api-client` 统一设置 `credentials: "include"`）。写操作当前依赖 `SameSite=Lax` + Origin 白名单，独立 CSRF Token/Origin 校验中间件待后续需要时补充。

## 运行边界与 Cloudflare Workers（阶段 1–3.4 本地已实现，线上未部署）

当前同时保留 Node.js 本地入口与 Cloudflare Worker 入口（详见 [`docs/architecture/cloudflare-only.md`](../architecture/cloudflare-only.md) 与 [`docs/deployment/README.md`](../deployment/README.md)）：

- `apps/api/src/app.ts` 的 `createApp()` 只依赖 Hono 与运行时无关接口，已由 Node 与 Worker 共用；健康检查只依赖 `checkConnection()`，PostgreSQL 与 D1 适配器实现同一端口；认证由 `options.auth`（`AuthService`）注入，Node 使用内存 Session/限流存储，Worker 使用 D1 Session/限流存储。
- Worker 独立入口 `apps/api/src/worker.ts` 导出标准 `fetch`；不导入 Node 专用 `index.ts`、`http-server.ts`、`version.ts`、`env.ts`、`ApiLifecycle`，不包含 `process`/Node HTTP 服务器/进程信号。
- Worker 组合根使用显式字符串配置映射（`APP_VERSION`、`CORS_ORIGINS`、`LOG_LEVEL` 及阶段 3.1 的 6 个 AI 字段）传给 Core `ModuleRegistry({ env })`；`WORKBENCH_PASSWORD_HASH` 仅作为 Secret 注入认证服务，不进入模块 env 映射或日志；`SESSION_TTL_SECONDS` 可选正整数；D1 客户端经 `@ai-os/database/d1` 注入，不向模块暴露 raw env/绑定。
- 每 isolate 仅初始化一次模块并复用同一个 Hono app；并发请求共享初始化 Promise；初始化失败返回 `503` JSON envelope（`SERVICE_UNAVAILABLE`）且后续请求可重试；请求级数据不存入全局状态。
- 根 `wrangler.jsonc` 配置 `compatibility_date: "2026-01-01"`，未启用 `nodejs_compat`；通过 Core `@ai-os/core/runtime` 子路径避免 Worker 打包 `dotenv`，通过 `@ai-os/database/d1` 避免打包 PostgreSQL 驱动；pino 在本地 workerd 验证可用。
- Workers Static Assets 托管 `apps/web/dist`：`/api/*` Worker-first，普通页面使用 SPA fallback；同源部署时 `VITE_API_BASE_URL` 留空；前端首页为登录门禁（未登录显示登录页；已登录显示工作台，可在系统状态页与 AI 对话页间切换并可退出）。
- 认证与 Session 已在本地 workerd 验证（登录/错误密码/限流 429/`Retry-After`/Cookie 属性/跨重启 D1 Session/过期 401/登出撤销/密码哈希轮换失效/业务 API 未认证 401）；真实浏览器验证登录、刷新保持、退出、过期返回登录页、`document.cookie` 读不到 HttpOnly Cookie、无新增本地存储 token。**未连接真实 Cloudflare 账号、未执行线上部署。**
- 阶段 3.2 已在本地 workerd 验证 AI `providers`/`models`/普通对话/SSE 流（使用本地 mock Provider，未调用真实 DeepSeek）；并修复 `packages/ai` 运行时长期复用 `AbortController` 导致 workerd 跨请求 I/O 错误的问题（改为每请求 `AbortController`）。
- 其余未实现：R2、节点协议端点、业务模块路由、页面工具、Provider 密钥管理、聊天历史持久化；前端 AI 对话页面已在阶段 3.4 实现（仅页面内存保存）；`request.signal` 已在 AI chat 路由用于取消；API Client AI 接口与 SSE 解析已在阶段 3.3 实现；`ctx.waitUntil` 仅有响应/断开后最多 30 秒窗口，可靠后台工作交给后续按需启用的 Queues 或增强节点任务（不得无限等待节点）。
- 部署向导是独立静态页面/来源，不挂载在业务 API 路由下，也不持有工作台 Session。
- 测试分层：`packages/auth/tests`（18 项，内存/fake D1）、`packages/shared`（16 项，含 AI schema 6 项）、`apps/api/tests`（63 项/6 文件：`app` 7、`lifecycle` 11、`auth` 10、`worker` 7、`ai-integration` 4、`ai` 24）、`packages/ai`（66 项）、`packages/api-client`（40 项/3 文件：现有 client 7、SSE parser 16、AI client 17）、`apps/web`（69 项/7 文件）等单元/接口测试；本地 workerd/Node mock 冒烟、阶段 3.4 本地 Node API + Vite + mock Provider 真实浏览器验证与单元测试分开，不与单元测试混同，且未调用真实 DeepSeek API。

## 版本策略

- 破坏性变更（删除字段、改变字段语义、改变错误结构等）必须新增 `/api/v2`。
- 兼容性变更（新增可选字段、新增接口）可保留在 `/api/v1`。
- 前端与共享类型统一从 `@ai-os/shared` / `@ai-os/api-client` 获取，避免契约漂移。
