# API

> 详细规范见 `docs/api/README.md`、`docs/architecture/cloudflare-only.md`、`docs/architecture/workbench-auth.md`、`docs/architecture/enhancement-nodes.md`、`docs/architecture/page-tools.md`；最后核对：2026-12-19。

## 基础约定

- 当前可运行后端：Hono；Node 本地入口 `apps/api/src/index.ts`（`@hono/node-server`）与 Cloudflare Worker 独立入口 `apps/api/src/worker.ts`；应用组装 `apps/api/src/app.ts`，生命周期 `apps/api/src/lifecycle.ts`（Node），HTTP 启动 `apps/api/src/http-server.ts`（Node）。Worker 入口不导入上述 Node 专用文件。
- 所有路由统一挂载在 `/api/v1`（`@ai-os/shared`：`API_VERSION = "v1"`、`API_BASE_PATH = "/api/v1"`）。
- 请求/响应使用 JSON；外部输入必须使用 Zod 校验。
- 统一错误响应 envelope（`apiErrorResponseSchema`）：`{ error: { code, message, details? } }`。
- 错误处理：`AppError` 由 `toErrorPayload` 转换；`ZodError` → `400 VALIDATION_ERROR`；`HTTPException` 映射常见状态；未知错误 → `500 INTERNAL_ERROR`，不泄漏内部细节。
- 错误码：`BAD_REQUEST`、`VALIDATION_ERROR`、`UNAUTHORIZED`、`FORBIDDEN`、`NOT_FOUND`、`CONFLICT`、`TOO_MANY_REQUESTS`（429）、`SERVICE_UNAVAILABLE`、`INTERNAL_ERROR`；`AuthError` 映射 `UNAUTHORIZED`/`TOO_MANY_REQUESTS`/`SERVICE_UNAVAILABLE`，可带整数 `Retry-After`。增强节点能力不可用建议复用 `TOOL_UNAVAILABLE`/`SERVICE_UNAVAILABLE` 语义，是否新增错误码待确认。

## 当前接口

### `GET /api/v1/system/health`

- 实现：`apps/api/src/routes/system.ts`。
- 并行检查数据库（`SELECT 1`：Node 为 PostgreSQL，Worker 为 D1）与模块健康（通过注入的 Registry 调用 `checkHealth()`）。
- 响应 `checks.database` 为 `"ok" | "unavailable"`；可选 `checks.modules` 为 `Record<string, "ok" | "degraded">`。
- 数据库正常且所有模块 `ok` 时返回 `200`、`status: "ok"`；否则返回 `503`、`status: "degraded"`。
- 模块健康 details 仅记录服务端日志，不返回客户端；模块检查抛错时视为降级并返回空的 `checks.modules`。
- 未注入 Registry 时保持仅数据库检查的兼容响应（不包含 `checks.modules`）。
- 响应 schema 位于 `packages/shared/src/health.ts`；前端通过 `@ai-os/api-client` 调用并校验。该接口为公开白名单，无需 Session。

### 认证接口（阶段 2 已实现）

- `POST /api/v1/auth/login`（`apps/api/src/routes/auth.ts`）：JSON `{ password }`（Zod `loginRequestSchema`，非空且 ≤1024）；成功 200 `{ authenticated: true, expiresAt }` + `Set-Cookie: __Host-ai_os_session=<32字节随机 token base64url>; Max-Age=<TTL>; Path=/; HttpOnly; Secure; SameSite=Lax`（无 Domain）+ `Cache-Control: no-store`；错误密码统一 401 `Invalid credentials`；限流锁定 429 + `Retry-After`；未配置/非法哈希/存储不可用 503；非法 JSON 400。
- `GET /api/v1/auth/session`：读取 Cookie 并查 D1/内存 store，校验存在、未撤销、未过期、`credential_version` 匹配；有效 200 `{ authenticated: true, expiresAt }` + `no-store`；否则 401 `{ error: { code: "UNAUTHORIZED", message: "Authentication required" } }`，带 Cookie 时同时清 Cookie（`Max-Age=0`）。
- `POST /api/v1/auth/logout`：撤销当前 Session + 清 Cookie，200 `{ authenticated: false }` + `no-store`；幂等。
- 公开白名单精确为 `GET /api/v1/system/health`、`POST /api/v1/auth/login`、`GET /api/v1/auth/session`、`POST /api/v1/auth/logout` 与 `OPTIONS`；其他所有 `/api/v1/*` 经 `apps/api/src/app.ts` 中间件默认要求有效 Session，未认证返回 401 envelope（包括未知路径），已认证未知路径返回 JSON 404。
- Cookie token 不透明；D1 只存 SHA-256（`auth_sessions`），默认 7 天绝对过期（Worker 可用 `SESSION_TTL_SECONDS` 覆盖）；`credential_version` 对应当前密码哈希，更新 Secret 后旧 Session 失效；无 refresh token/滑动续期/空闲过期。
- 登录限流：默认 15 分钟窗口 5 次失败，第 5 次失败锁 15 分钟返回 429；客户端标识（`cf-connecting-ip` 否则 `"local"`）哈希后存 D1 `auth_login_limits`（Node/测试内存存储）；成功登录重置。
- 写操作当前仅依赖 SameSite=Lax + CORS 白名单；独立 CSRF Token/Origin 写校验中间件未实现。

### AI 接口（阶段 3.2 已实现）

- 共享契约：`packages/shared/src/ai.ts`（经 `src/index.ts` 导出）提供 Provider/模型列表、AI Chat 请求、非流式响应、SSE start/delta/usage/done/error 的 Zod schema 与类型；HTTP 契约独立于 `@ai-os/ai`（避免循环依赖），`apps/api/src/routes/ai.ts` 显式转换 `AiService` 内部类型；模型引用 `providerId:modelId`；默认限制 50 条消息、单条 16000 字符、合计 64000 字符、请求体 128 KiB（`createAiChatRequestSchema()`/`createAiRoutes({ chatLimits })` 保留配置化空间）；无聊天历史/持久化/DB 迁移。
- 认证：`GET /api/v1/ai/providers`、`GET /api/v1/ai/models`、`POST /api/v1/ai/chat` 全部经现有 Session 中间件，公开白名单未修改，未认证 401。
- `GET providers`：已配置 `200 {configured:true, providers:[{id}]}`；未注入 `AiService` 时 `200 {configured:false, providers:[]}`。
- `GET models`：已配置直接使用 `listModels()` 并投影安全字段/能力；未注入时 `200 {configured:false, models:[]}`。
- `POST chat`：`stream` 默认 `false`；非流式调用 `complete()` 返回安全投影（`id?/model/content/finishReason/usage/metadata`），不透传 API Key/内部配置/Provider 原始响应体/堆栈；未配置 `AiService` 时 503 `SERVICE_UNAVAILABLE`（`AI service is not configured`）；非法 JSON 400 `BAD_REQUEST`，Zod 失败 400 `VALIDATION_ERROR`，请求体超限 400 `BAD_REQUEST`。
- 流式（`stream:true`）：使用现有 `stream()`，先拉取首个 `AiStreamEvent` 再决定响应类型；首事件前失败返回统一 JSON envelope；成功后 `text/event-stream` 按 `start` → `delta`* → `usage` → `done` 输出，事件名与 JSON `type` 一致；流中失败发送 `error` 事件并关闭、不发 `done`；客户端断开停止写入并通过每请求 `AbortController` 取消上游迭代器（非流式/首事件前取消返回 499）；API 层不重复 Provider SSE 解析/超时/重试，不用服务端 `EventSource`。
- 错误映射（API 适配层，不改 Core/shared 错误码）：`CONFIG`/`AUTH`/`TIMEOUT`/`NETWORK`/`PROVIDER_UNAVAILABLE`/`INVALID_RESPONSE` → 503 `SERVICE_UNAVAILABLE`；`INVALID_REQUEST` → 400 `BAD_REQUEST`；`RATE_LIMIT` → 429 `TOO_MANY_REQUESTS`（仅安全校验的有限正数 `Retry-After`，向上取整 1–86400 秒）；`ABORTED` 正常取消；`UNKNOWN` → 500 `INTERNAL_ERROR`；Provider 401/403 不等于工作台 Session 401；固定安全消息、不透传 Provider 错误体/密钥/头/堆栈，日志仅 `aiErrorCode`/`apiErrorCode`/`phase`、不记录 `AiError.cause`。
- `createApp` 复用阶段 3.1 可选 `ai` 注入并挂载 AI 路由；路由不创建 `AiService`/Provider，Node/Worker 组合根职责不变。
- 回归修复：本地 workerd 冒烟暴露 `packages/ai/src/service.ts` 在首个请求创建的长期 `stopController` 会被后续请求访问而触发跨请求 I/O 错误；已移除长期 `AbortController`，改为每请求 `AbortController` + 活动条目取消，不改变 `AiService`/Provider 公共接口或业务语义，既有停止/取消测试通过。
- 测试：`packages/shared/tests/ai.test.ts` 6 项、`apps/api/tests/ai.test.ts` 24 项（fake `AiService` + 内存认证/Hono）覆盖未认证、未配置、普通/SSE 输出、首事件前/流中失败、全部错误映射、429 `Retry-After`、取消/断开与错误隔离；另本地 Node HTTP mock 与 workerd mock 冒烟通过（均非真实 DeepSeek/线上验证）。
- API Client（阶段 3.3，`packages/api-client`）：`client.ai.providers(options?)`、`models(options?)`、`chat(request, options?)`、`streamChat(request, options?)`（返回 `AsyncIterable<AiSseEvent>`）；复用 shared Zod 类型/现有 `baseUrl`/`credentials: "include"`/`ApiClientError` envelope，支持 `AbortSignal`，流式不自动重试；独立通用 SSE Parser（`SseParser`/`createSseParser`/`parseSseStream`/`SseParseError`）处理跨 chunk、CRLF/LF、字段/注释/多行 data/UTF-8/EOF/reader 异常并释放资源；错误分为 `ApiClientError`、`SseParseError`、`AiStreamProtocolError`、`AiStreamApiError`、`AiStreamInterruptedError` 与不吞掉的 `AbortError`；事件名+JSON `type` 双校验 `aiSseEventSchema`，`error` 事件抛 `AiStreamApiError`，`done` 结束，缺 `done`/非法 JSON/schema 失败/名称不匹配抛 `AiStreamProtocolError`；不记录/返回密钥/Cookie/Authorization/完整请求头。新增测试 `sse.test.ts` 16 项 + `ai.test.ts` 17 项（mock fetch/可控 ReadableStream，不联网）；API Client 合计 40 项/3 文件。
- 前端 AI 对话接入（阶段 3.4，`apps/web`）：工作台局部视图切换（`system` 默认 / `ai-chat`，无路由）；`useAiChat` 通过 `apiClient.ai.providers()`/`models()` 加载并刷新 Provider/Model（按真实 `providerId` 过滤、模型 `ref` 作为请求 `model`、默认首个流式模型、刷新失败保留旧数据与选择、未配置刷新失败同时保留提示与错误/重试、AbortController+请求序号防陈旧响应含 StrictMode）；通过 `apiClient.ai.streamChat(request, { signal })` 流式对话（请求含 `stream: true`），仅消费 `AiSseEvent` 不重复解析 SSE；仅将已完成且非空白轮次按 `turnId` 配对后加入上下文并追加新用户消息，发送前经 shared Zod schema 与限制（50 条/16000 字符/64000 字符）及 `DEFAULT_AI_CHAT_LIMITS.maxRequestBytes`（实际 `JSON.stringify` 后 `TextEncoder` UTF-8 字节数）校验；停止生成保留已有内容并标记 `cancelled`（不参与后续上下文），unmount/切换/退出取消请求，退出登录先置未认证并卸载页面再调用 logout API（并发去重，失败保持未认证并在重新登录前暂停自动 Session 检查），同步活动锁与活动请求对象身份隔离防止重复发送和旧请求影响新请求；历史消息 `React.memo`/解析记忆化与引用稳定；安全中文错误映射，仅真实工作台 HTTP 401（`ApiClientError.status === 401`）调用 `useAuth.expireSession()`，SSE `error` 事件的 `UNAUTHORIZED` 不触发工作台退出（已核对服务端协议：Provider 鉴权错误映射为 503，Session 校验在 SSE 建立前返回 HTTP 401）；消息仅以 React 文本节点渲染纯文本与三反引号代码块（无 HTML 解析/链接/图片/外部资源/`dangerouslySetInnerHTML`/Markdown 依赖），仅页面内存保存，不写 localStorage/sessionStorage/IndexedDB。

### AI 设置接口（2026-12-19 已实现最小版）

- `GET /api/v1/settings/ai`、`PUT /api/v1/settings/ai`、`DELETE /api/v1/settings/ai`（`apps/api/src/routes/ai-settings.ts`）全部经现有 Session 中间件、响应 `Cache-Control: no-store`。
- GET 返回 `{ provider: "deepseek", configured, baseUrl, models, updatedAt, needsReconfiguration? }`，永不返回 API Key；PUT JSON `{ apiKey?, baseUrl?, models? }`（Zod 校验，至少一项；`apiKey` 省略时保留已保存密钥，未配置/无法解密时必须提供；请求体上限 16 KiB）；DELETE 清除配置；未配置服务运行时返回 503。
- 实现：`apps/api/src/ai-settings.ts` 将 API Key 以 AES-256-GCM 加密存 D1 `ai_provider_config`（随机 96-bit IV、AAD 绑定 provider、密钥由 `WORKBENCH_PASSWORD_HASH` 域分离 SHA-256 派生，D1 不存明文）；`resolveAiService()` 按请求构建 DeepSeek `AiService`，无 D1 配置/解密失败时回退 env `DEEPSEEK_API_KEY`；存储不可用或解密失败仅安全日志，不泄漏 Key；未改 `AiService`/Provider 公共接口。
- 客户端/前端：`@ai-os/api-client` 新增 `settings.ai.get/update/clear`；Web 新增设置页与顶部“设置”导航；未配置 AI 对话提示指向设置页；不写浏览器存储。

## 访问认证与后续接口设计（阶段 2 已实现部分 + 未实现部分）

- 已实现：单用户工作台密码认证、D1 Session/限流、默认拒绝中间件、前端登录/退出、`WORKBENCH_PASSWORD_HASH`（PBKDF2-HMAC-SHA256 默认 10k 迭代，离线 CLI 生成）与 `credential_version` 轮换失效；Node 开发态使用内存 Session/限流存储。
- 未实现：注册/多用户/RBAC、密码修改 API、Session 空闲过期/滑动续期/refresh token、过期 Session/限流记录清理 Cron、独立 CSRF 校验中间件、Cloudflare Access。
- AI Provider 配置（2026-12-19 已实现最小版）：写操作接受新密钥并加密保存（AES-256-GCM 密文存 D1，密钥由 `WORKBENCH_PASSWORD_HASH` 域分离派生），读取只返回配置状态、永不返回明文 Key；日志/错误脱敏；密码哈希变更后需重新填写；独立主密钥轮换/多 Provider/撤销未实现。
- 增强节点管理（未实现）：管理员 Session 生成一次性注册令牌、审批/查看/禁用/注销节点；节点协议端点为注册、心跳、能力更新、任务领取/租约、进度、结果（节点签名身份，非用户 Session）；任务不阻塞 HTTP 同步等待，节点离线返回能力不可用，不影响其他轻量 API。
- 部署向导（未实现）：独立静态来源，不调用工作台业务 API、不共享 Session。

## API 组合根生命周期（当前 Node 入口）

- 全局服务：`apps/api/src/index.ts` 创建 `ModuleRegistry` 后、`initialize` 前通过 `registerGlobalService(databaseToken, database)` 注册数据库客户端；token 暂定义在组合根。Node 入口另创建使用内存 Session/限流 store 的 `AuthService` 并通过 `createApp({ auth })` 注入；未配置 `WORKBENCH_PASSWORD_HASH` 启动时仅告警，登录不可用。
- 启动状态：`idle → initializing → initialized → mountingRoutes → routesMounted → startingModules → modulesStarted → startingHttp → running`。
- 启动顺序：`initialize(modules)` → `createApp({ registry })` → `registry.mountRoutes(app)` → `registry.start()` → `startHttpServer(...)`。
- 启动失败：按已执行阶段清理；清理幂等且单步失败不阻塞后续步骤；完成后状态保持 `failed`，抛出原始错误；数据库关闭、已启动模块按逆序停止。
- 关闭状态：`running → stopping → stopped`；信号处理与启动失败清理不覆盖 `failed`。
- 关闭顺序：停止 HTTP 接收新连接（默认宽限 10 秒）→ 停止模块 → 关闭数据库。
- HTTP 关闭超时后检测 Server 实际能力：优先 `closeAllConnections()`，其次 `closeIdleConnections()`（记录活动连接可能残留），均不支持则告警继续；记录超时及关闭结果，等待有界，避免无限阻塞。
- 保留路由前缀：`/api/v1/system` 保留，Core 在 `initialize` 阶段拒绝 `routePrefix: "system"`（含默认模块 id 与规范化边界）。

## Cloudflare 轻量核心运行时（阶段 1 骨架 + 阶段 2 认证 + 阶段 3.2 AI API + 阶段 3.4 前端 AI 对话已本地实现）

- 独立入口：`apps/api/src/worker.ts` 标准 `fetch` 导出；复用 `createApp()` 与 Core `ModuleRegistry`；不导入 Node 专用 `index.ts`/`http-server.ts`/`version.ts`/`env.ts`/`ApiLifecycle`，无 `process`/Node HTTP 服务器/进程信号。
- 初始化：每 isolate 初始化一次（`createWorkerFetchHandler` 闭包 Promise）；并发请求共享同一 Promise；初始化失败返回 `503` JSON envelope（`SERVICE_UNAVAILABLE`）并重置 Promise 供后续请求重试；不将请求级数据存入全局状态；Worker runtime 注入 D1 Session/限流 stores 与 `WORKBENCH_PASSWORD_HASH` Secret，`SESSION_TTL_SECONDS` 可选覆盖默认 7 天 TTL。
- 配置映射：`toModuleEnv()` 显式映射 `APP_VERSION`/`CORS_ORIGINS`/`LOG_LEVEL` 与阶段 3.1 的 6 个 AI 字段（`DEEPSEEK_API_KEY`/`DEEPSEEK_MODELS`/`DEEPSEEK_BASE_URL`/`AI_REQUEST_TIMEOUT_MS`/`AI_STREAM_IDLE_TIMEOUT_MS`/`AI_MAX_RETRIES`），不传递 `DB` 绑定、`WORKBENCH_PASSWORD_HASH` Secret 或其他未知 env 给模块；D1 客户端经 `@ai-os/database/d1` 注入；`createApp` 注入可选 `AiService` 并挂载阶段 3.2 AI 路由。
- 静态资源与路由：根 `wrangler.jsonc` 指向 `apps/web/dist`，`run_worker_first: ["/api/*"]`、`not_found_handling: "single-page-application"`；本地 workerd 验证首页/登录页/刷新、静态资源、未认证 API 401 与已认证未知 API JSON 404。
- 兼容性：`compatibility_date = "2026-01-01"`，未声明 `nodejs_compat`；Core `@ai-os/core/runtime` 排除 `dotenv`，Database `@ai-os/database/d1` 排除 PG；3 个模块元数据包改用 `@ai-os/core/runtime` 导入；pino 经 Wrangler 浏览器入口在本地 workerd 可用。阶段 3.2 修复 `packages/ai` 运行时长期 `AbortController` 跨请求 I/O 错误，改用每请求 `AbortController`；未修改 Core/Tools/Auth/DB 公共接口或 AI Provider 业务逻辑。
- Workers 无 SIGINT/SIGTERM 与可靠 `stop()`；请求级状态不存模块单例。AI chat 路由已使用 `request.signal` 传播客户端取消（非流式/流式）；`ctx.waitUntil` 最多 30 秒尽力窗口，可靠后台任务后续用按需 Queues 或节点任务（不无限等待节点）。
- 健康响应 `uptimeSeconds` 在 Worker 中只表示当前 isolate/入口启动时长，不等于服务连续运行时间。
- 认证 Session 已在本地 workerd 验证（真实 D1：登录/Cookie/限流/过期/登出/跨重启持久化/密码哈希轮换失效/默认拒绝），真实浏览器验证登录/刷新保持/退出/过期回登录页/无本地存储 token；阶段 3.2 AI API/SSE 已用本地 workerd + mock Provider 冒烟验证并通过 Node HTTP mock 冒烟；阶段 3.3 API Client AI/SSE 解析已完成离线 mock 单元测试；阶段 3.4 前端 AI 对话已通过单元/组件测试与本地 Node API + Vite + mock Provider 真实浏览器验证（流式、模型选择、停止、IME、切换取消、默认视图、无应用存储；无真实 Key/真实 Provider）；Node 入口使用内存 stores 并已冒烟。仅本地 Wrangler/workerd/浏览器/mock 验证；未连接真实 Cloudflare 账号、未使用 API Token、未执行线上部署、未调用真实 DeepSeek；R2、节点端点、页面工具、独立主密钥轮换/多 Provider、聊天历史/持久化均未实现；工作台内 AI Provider 配置（D1 加密 + Settings 页面 + 动态解析）已于 2026-12-19 实现。
- 面向 MCP 的 `/api/v1/mcp` 路由属于后续 MCP 阶段，当前不存在。
- **页面工具接口（目标设计，尚未实现）**：管理 API `/api/v1/page-tools`（Session + `page_tools.manage` + Feature/Runtime + Origin/CSRF）用于单 HTML/工具包/外部 URL 的 CRUD、版本更新、启用/禁用、删除、权限与启动描述；运行需 `page_tools.run`；资源由独立来源运行时 Worker 提供（不挂 `/api/v1`、不读 Session、不设 Cookie）；Bridge 后端端点逐次校验 Session/工具状态/版本/授权/参数/限额，禁止任意代理；不通过 `ToolService.execute()`、不自动暴露 AI/MCP。

## CORS、认证与版本

- `CORS_ORIGINS` 逗号分隔白名单（Node 通过 env，Worker 通过 `wrangler.jsonc` vars/`.dev.vars`）；允许方法 `GET, POST, PUT, PATCH, DELETE, OPTIONS`；允许头 `Content-Type, Authorization`；启用 `credentials`，不使用 `*`。页面工具运行时独立来源不得加入工作台 API 的 credentials 白名单，不共享工作台 Cookie/Session。
- **阶段 2 认证已实现**：`@ai-os/auth` 提供 PBKDF2 哈希/CLI、`AuthService`、D1/内存 stores 与限流；`apps/api` 默认拒绝中间件；Cookie 认证写操作目前依赖 `SameSite=Lax` + CORS 白名单，**独立 CSRF Token/Origin 校验中间件尚未实现**；Cloudflare Access 仍为可选外层设计。
- 破坏性变更必须新增 `/api/v2`；兼容性变更可保留在 `/api/v1`。
- 前端/共享类型统一从 `@ai-os/shared` 与 `@ai-os/api-client` 获取；API client 所有请求设置 `credentials: "include"`，并提供 `auth.login/session/logout`。

## 测试

- `apps/api/tests/app.test.ts`：健康检查、模块健康聚合、认证默认拒绝 401、404、CORS（7 项）。
- `apps/api/tests/lifecycle.test.ts`：生命周期阶段、启动失败清理、幂等关闭、HTTP 宽限期与能力检测（11 项）。
- `apps/api/tests/auth.test.ts`：登录/错误密码/Cookie 属性/限流 429+`Retry-After`/Session/过期/登出/密码轮换/白名单/非法 JSON/缺少配置 503（10 项，内存 stores + Hono）。
- `apps/api/tests/ai-integration.test.ts`：AI 配置分类与 `AiService` 解析/注入（4 项）。
- `apps/api/tests/ai.test.ts`：fake `AiService` 路由测试覆盖未认证/未配置/普通/SSE/错误映射/首事件前后失败/Retry-After/取消/断开/错误隔离（24 项）。
- `apps/api/tests/ai-settings.test.ts`（2026-12-19 新增）：AES-GCM 加密落库/不回显/动态 AI 调用/解密失败回退/鉴权/校验/503（5 项）。
- `apps/api/tests/worker.test.ts`：显式 env 映射（Secret 不映射）、并发/重复初始化仅一次、D1 不可用降级、初始化失败 503 与重试、受保护路由 401 等（7 项，fake D1）。
- `packages/api-client/tests`：原 client 7 项 + `sse.test.ts` 16 项 + `ai.test.ts` 17 项 = 40 项/3 文件（mock fetch/可控流，不联网）。
- Web 测试 69 项/7 文件（阶段 3.4 及收尾修复新增 AI 对话逻辑/组件/目录/会话过期/竞态/字节预检等测试）；当前 API 共 6 个测试文件、63 项测试通过；全仓 410 项测试（43 个测试文件）、typecheck、build、lint、format 通过（2026-12-18 阶段 3.4 收尾修复后；详见 PROGRESS）。2026-12-19 新增 SettingsPage 3 项、API Client settings 1 项、API AI 设置 5 项，并回归相关 AI/Worker/Web 测试；本地 workerd/Node mock/真实浏览器验证与上述单元/接口测试分开记录。
