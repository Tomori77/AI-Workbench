# PROGRESS

> 最后更新：2026-12-18。记录已完成工作、当前状态与已知问题。

## 当前状态

- 分支：`main`；最近提交 `ff65018 feat(tools): 完成工具注册表和执行框架`（已推送 `origin/main`）；初始提交 `6a4f39c`。
- **V0.1 基础工程已完成**：Monorepo、Core、Database、Shared、Logger、API Client、Web 状态页、API、Worker 骨架、MCP Server 骨架、文档。
- **Core V0.1/V0.2 已完成**：模块定义/上下文、ServiceContainer 权限隔离、生命周期状态机、配置隔离、路由挂载与健康检查；API 组合根生命周期、全局数据库服务、健康聚合、关闭宽限期/幂等关闭、`system` 保留前缀。
- **Cloudflare 轻量核心阶段 1 本地骨架已完成（2026-12-18，未提交）**：新增独立 Worker 入口 `apps/api/src/worker.ts`（复用 `createApp()` 与 Core `ModuleRegistry`，显式映射字符串配置，每 isolate 初始化一次、并发共享初始化 Promise、初始化失败返回 503 JSON 并可重试）；新增 D1 适配器 `createD1Client().checkConnection()`（`SELECT 1`）与独立 D1 迁移目录 `packages/database/d1/migrations/`；新增根 `wrangler.jsonc`（`apps/web/dist` Static Assets、`/api/*` Worker-first、SPA fallback、D1 绑定 `DB`、`compatibility_date = 2026-01-01`、未启用 `nodejs_compat`）与 `worker:dev`/`worker:dry-run`/`d1:migrate:local` 脚本；新增 `.wrangler/`、`.dev.vars*` 忽略规则及 `.dev.vars.example`。已在本地 `wrangler dev --local` / workerd 验证：Wrangler 启动、健康检查 200、缺少 D1 绑定时 503 degraded、本地 D1 迁移与连接、首页/刷新/静态资源、未知 API JSON 404、模块仅初始化一次、pino 日志输出；未连接真实 Cloudflare 账号、未使用 API Token、未执行线上部署；未实现登录认证、AI、R2、Page Tools、增强节点。
- **阶段 2：工作台密码登录与 Session 已完成（2026-12-18，未提交，仅本地 workerd/真实浏览器验证）**：
  - `@ai-os/auth`：Web Crypto PBKDF2-HMAC-SHA256（默认 10,000 迭代；版本化哈希格式；随机盐/恒定时间比较；拒绝畸形哈希为 503）、AuthService（32 字节随机 token，D1 仅存 SHA-256；默认 7 天绝对过期；撤销；`credential_version` 使密码 Secret 更新后旧 Session 失效）、登录限流（15 分钟窗口 5 次失败锁 15 分钟；客户端标识哈希；D1/内存存储）、离线哈希 CLI `pnpm auth:hash-password`；新增 18 项单测（password/auth-service/d1-store，fake D1/内存）。
  - D1：新增 `packages/database/d1/migrations/0002_auth.sql`（`auth_sessions`、`auth_login_limits` 与过期索引）；扩展 `D1PreparedStatementLike` 支持 `bind/first/run/all`；本地 D1 迁移已应用。
  - API：`createApp` 新增 `auth` 依赖；`apps/api/src/routes/auth.ts` 实现 `POST /api/v1/auth/login`、`GET /api/v1/auth/session`、`POST /api/v1/auth/logout`；默认拒绝中间件仅白名单 `GET /api/v1/system/health` 与 auth 路由 + OPTIONS；Cookie `__Host-ai_os_session`（HttpOnly/Secure/SameSite=Lax/Path=/，无 Domain；Max-Age=TTL）；认证路径 `no-store`；错误映射 401/429（`Retry-After`）/503；共享错误码新增 `TOO_MANY_REQUESTS`；Worker 入口注入 D1 stores + `WORKBENCH_PASSWORD_HASH` Secret（不映射到模块 env），Node 入口使用内存 stores；新增 `apps/api/tests/auth.test.ts`（10 项），更新 app/worker 测试。
  - Web/API Client：`useAuth` 启动/focus/visibility/60 秒检查 Session；`LoginPage` 登录与通用错误提示；工作台头部退出；API client 所有请求 `credentials: "include"` 并新增 `auth.login/session/logout`；不保存 token 到浏览器存储；更新 Web 测试 8 项、API client 测试 7 项。
  - 本地 workerd（真实 D1）集成验证：公开 health 200；未认证保护 API 401；错误密码 401；正确密码 200 且 Set-Cookie 属性符合（`__Host-`、HttpOnly、Secure、SameSite=Lax、Path=/、Max-Age、无 Domain）；Cache-Control `no-store`；Session 200；已认证未知 API 404；登出清 Cookie 且旧 token 401；5 次失败后 429 `Retry-After: 900`（锁定期间正确密码也 429）；`SESSION_TTL_SECONDS=2` 过期后 401 并清 Cookie；重启 Wrangler 后旧 Cookie 仍 200（D1 跨 isolate/重启）；轮换 `.dev.vars` 密码哈希并重启后旧 Cookie 401/旧密码 401/新密码 200。
  - 真实浏览器（本地 Edge，`http://localhost:8787`）：未登录显示登录页；错误密码统一提示；正确密码进入工作台；刷新保持登录；退出回登录页且随后 session/业务 API 401；短 TTL 过期后 focus 检查自动回登录页；`document.cookie` 为空（HttpOnly）；未新增 localStorage/sessionStorage token（页面原有无关扩展键计数不变）。
  - PBKDF2 本地 workerd 实测：100k 迭代登录约 50ms（较基线增加约 38ms）；10k 约 15–20ms（增加约 4–6ms）；默认调整为 10,000 以保守避免 Workers Free 10ms CPU 风险。
  - Node 入口冒烟：PostgreSQL 不可达时健康 503 degraded；使用内存 store 的登录/Session/登出/失效流程通过，原 Node + PostgreSQL 流程未破坏。
  - 验证边界：上述为本地 workerd/真实浏览器与 Node 冒烟结果；**未线上部署、未实测线上 Workers CPU/限额、无真实 Cloudflare 账号**。未修改 Core/AI/Tools 公共接口。遗留：独立 CSRF Token/Origin 校验中间件、空闲过期/滑动续期、Session/限流 Cron 清理、Provider 密钥加密管理、R2、页面工具、增强节点、部署向导。
- **阶段 3.4：前端 AI 对话功能已完成（含 2026-12-18 收尾修复，未提交；本地单元/组件测试 + mock Provider 浏览器验证）**：
  - 工作台/认证：`apps/web/src/App.tsx` 新增局部视图状态 `WorkbenchView = "system" | "ai-chat"`（默认系统状态页、头部两个切换入口、切换时卸载页面、刷新回默认，无路由依赖），保留登录/退出/原系统状态页；`use-auth.ts` 最小新增 `expireSession` 与认证 epoch，使在途 Session 检查失效、重复失效无副作用；仅真实工作台 HTTP 401（`ApiClientError`）触发 Session 失效，Provider 鉴权错误（服务端映射 503）与 SSE `error` 的 `UNAUTHORIZED` 不退出（已核对服务端协议）。退出登录改为先置未认证并卸载页面（立即取消流与目录请求）再执行 logout API；并发 logout 请求去重，失败保持未认证且重新登录前暂停自动 Session 检查。
  - 逻辑/组件：新增 `lib/ai-chat.ts`（消息/轮次类型与 ID、仅已完成且非空白轮次按 `turnId` 配对上下文、shared Zod/限制 50/16000/64000 及 `maxRequestBytes` 实际 JSON UTF-8 字节预检、安全错误映射、目录选择）、`lib/chat-content.ts`（纯文本 + 三反引号围栏代码块安全解析，支持未闭合围栏，不解析 HTML/链接/图片）、`hooks/use-ai-chat.ts`（Provider/Model 加载刷新、陈旧响应序号/Abort 防护、`apiClient.ai.streamChat` 增量流式、同步活动锁/活动请求对象身份隔离、不重复解析 SSE、不持久化聊天）、`components/ai-chat/` 下的 `ai-chat-page`、`ai-model-selector`、`ai-chat-notice`、`chat-message-list`、`chat-message`、`chat-composer`（状态展示、安全渲染、`React.memo` + 内容解析记忆化、自动滚动不抢用户滚动、Enter/Shift+Enter/IME composition 与 `keyCode === 229`、字符/字节超限与停止）。不修改 `packages/ai`/`apps/api`/`packages/shared`/`packages/api-client` 协议实现，不新增依赖。
  - 收尾修复（2026-12-18 审查后续）：流式历史消息 `React.memo` + `useMemo` 解析缓存、消息对象引用稳定性；Shared `maxRequestBytes` 字节预检与中文/转义测试；移除未使用 `runId` 并统一活动请求对象身份隔离描述；IME `keyCode === 229` 兜底；未配置状态刷新失败同时展示失败信息与重试；退出登录立即卸载/取消请求及失败安全未认证；补充 StrictMode 双 effect、stop/done、旧请求迟到事件、卸载后迟到 delta/done/401、models 401、组件字节超限等竞态测试。
  - 测试：Web 合计 **69 项/7 文件**（`App.test.tsx` 11、`ai-chat.test.ts` 18、`chat-content.test.ts` 6、`use-auth.test.ts` 3、`use-ai-chat.test.tsx` 10、`chat-message-list.test.tsx` 2、`ai-chat-page.test.tsx` 19）；全仓 **410 项/43 文件**通过。
  - 浏览器验证：本地 Node API（内存认证 store + 占位配置）+ Vite 开发代理 + 本地临时 mock Provider（非真实 Key/Provider），验证登录、默认系统页、导航切换、Provider/Model 列表与选择（请求使用 mock 模型真实 `ref`）、增量流式与代码块、停止保留内容、中文 IME 组合输入不发送、生成中切换页面取消上游流、刷新默认视图、会话失效回登录页、无应用浏览器持久存储/`document.cookie` 为空、交互期间控制台无错误；临时 mock 与本地服务已停止/清理。
  - 未实现/边界：聊天历史与持久化、多会话、消息编辑/重新生成、文件/图片上传、工具调用 UI、MCP/Agent、Provider Key 管理、高级模型参数、完整 Markdown、真实 Provider 与线上 Cloudflare 验证；**等待审查，不自动进入下一阶段**。
- **阶段 3.3：AI API Client 与 SSE 流式解析已完成（2026-12-18，前序，未提交，离线单元测试）**：
  - API Client：`packages/api-client/src/index.ts` 新增 `ai` 分组：`providers(options?)`、`models(options?)`、`chat(request, options?)`、`streamChat(request, options?)`（`AsyncIterable<AiSseEvent>`）；复用 `packages/shared` 的 Zod schema/类型与现有 `request`/`credentials: "include"`/`baseUrl`/`ApiClientError` 机制；`chat` 强制 `stream:false`、`streamChat` 强制 `stream:true`；支持可选 `AbortSignal`；AI 流式不自动重试；响应经 schema 校验；非 2xx 复用 envelope 错误。
  - SSE Parser：新增 `packages/api-client/src/sse.ts` 独立通用解析器（`SseParser`/`createSseParser`/`parseSseStream`/`SseParseError`，经 index 导出）；使用标准 `TextDecoder`（流式解码+最终 flush）、`ReadableStream`、`Uint8Array`，无 Node 专属流 API；支持任意 chunk 分割、单 chunk 多事件、CRLF/LF、 `data`/`event`/`id`/`retry` 字段、注释、多行 data、空 data、UTF-8 多字节跨 chunk、空 chunk、正常 EOF 刷新末尾无空行事件、reader 异常；按需拉取并在正常/异常/取消/提前退出时取消 reader 与释放锁。
  - AI 事件与错误：事件名与 JSON `type` 匹配后通过 `aiSseEventSchema` 校验；`error` 事件抛 `AiStreamApiError`；`done` 结束迭代；缺 `done` EOF、非法 JSON、Zod 失败、名称不匹配均抛 `AiStreamProtocolError`；fetch/reader 网络中断抛 `AiStreamInterruptedError`（保留 `cause`）；HTTP/非流式响应校验失败复用 `ApiClientError`；主动取消不吞 `AbortError`/`signal.reason`，取消后不再产生事件；错误不记录/返回 Key、Cookie、Authorization 或完整请求头。
  - 测试：新增 `packages/api-client/tests/sse.test.ts` 16 项、`packages/api-client/tests/ai.test.ts` 17 项（mock fetch + 可控 ReadableStream，不联网），原 `client.test.ts` 7 项保留；API Client 合计 40 项/3 文件；全仓 **349 项/37 文件**通过（shared 16、API 63、AI 66 等回归通过）。
  - 验证：`pnpm build` 18/18、`pnpm typecheck` 28 任务、`pnpm lint`、`pnpm format:check`、`pnpm worker:dry-run` 通过（991.89 KiB / gzip 168.62 KiB）；Worker bundle 无 `node:crypto`/`dotenv`/PG/Node 流 API 污染，API Client 源码/构建产物无 `node:` 导入与 `Buffer`/`process` 使用；未进行真实网络/真实 Provider 验证。
  - 未实现：聊天历史/持久化、Provider Key 管理；当时未实现的前端 AI 对话 UI 已由阶段 3.4 完成。
- **阶段 3.2：AI API 与共享契约已完成（2026-12-18，未提交，仅本地 mock/workerd/Node 验证）**：
  - 共享契约：新增 `packages/shared/src/ai.ts`（导出 `aiChatRequestSchema`/`createAiChatRequestSchema()`、`aiChatResponseSchema`、Provider/模型列表 schema、SSE start/delta/usage/done/error 与联合 schema/类型，经 `src/index.ts` 导出）；默认限制 50 条消息/单条 16000 字符/总 64000 字符/请求体 128 KiB；Wire 契约不依赖 `@ai-os/ai`，避免循环依赖；新增 `packages/shared/tests/ai.test.ts` 6 项。
  - API：新增 `apps/api/src/routes/ai.ts`，提供 `GET /api/v1/ai/providers`、`GET /api/v1/ai/models`、`POST /api/v1/ai/chat`；全部继续受现有 Session 中间件保护，公开白名单未改；未配置 AI 时列表 200 `configured:false`、聊天 503；普通对话调用 `complete()` 安全投影；流式先获取首个事件再决定 SSE/JSON，使用 `stream()`，SSE 顺序 `start`→`delta`*→`usage`→`done`，流中错误发 `error` 不发 `done`，客户端断开停止写入并取消上游；`request.signal` 取消传播（非流式/首事件前 499）；API 层完成 `AiError` 映射与安全 `Retry-After`，不记录 `AiError.cause`；`createApp` 复用可选 `ai` 注入，路由不创建 AiService/Provider；无聊天历史/DB 迁移。
  - Workers 必要修复：本地 workerd 冒烟发现 `packages/ai/src/service.ts` 长期 `stopController` 跨请求 I/O 错误（`Cannot perform I/O on behalf of a different request ... RefcountedCanceler`）；移除长期 `AbortController`，改为每请求 `AbortController` + 活动条目取消；未改 Provider 业务逻辑/公共接口，AI 既有停止/取消测试通过。
  - 测试：`packages/shared/tests/ai.test.ts` 6 项、`apps/api/tests/ai.test.ts` 24 项（fake `AiService`/内存认证/Hono）覆盖未认证、未配置、普通/SSE 顺序及内容/用量元数据、首事件前同步与异步失败统一 JSON、流中失败 `error` 无 `done`、全部 `AiError` 映射、429 `Retry-After`、客户端取消传播、断开取消与停止写入、AI 错误隔离；API 63 项/6 文件、AI 66 项、全仓 316 项/35 文件通过。
  - 本地集成冒烟（非真实 DeepSeek）：Node HTTP + 本地 mock DeepSeek 兼容服务验证登录 Cookie、providers/models、普通/SSE 与无测试 Key 泄漏；本地 workerd + 本地 mock Provider（真实本地 D1、真实认证）验证同样流程，SSE 响应头 `text/event-stream`/chunked、事件顺序与内容正确；**均为 mock/fake，不代表真实 Provider 或线上 Cloudflare 验证；未实测线上 Workers Free CPU/SSE**。
  - 当时未实现：前端 AI 对话（阶段 3.4 已实现）、API Client SSE 解析（阶段 3.3 已实现）、用户 Provider Key 加密管理、真实 Provider 验证、聊天历史/持久化。
- **阶段 3.1：AI 模块 Workers 兼容性修复与接入已完成（2026-12-18，未提交，仅本地 workerd/Node 验证）**：
  - `packages/ai`：`service.ts` 移除 `node:crypto` 改用 Web Crypto `globalThis.crypto.randomUUID()`；`module.ts` 改用 `@ai-os/core/runtime`；导出 `inspectAiModuleConfig()`（复用 `aiModuleConfigSchema` 区分 `unconfigured` 及原因/`configured`/`invalid`，仅返回字段路径与消息）；未改 `AiService` 公共接口或 DeepSeek 业务逻辑，未新增第三方依赖，未启用 `nodejs_compat`。
  - `apps/api`：新增 `ai-integration.ts`（`prepareAiModules`/`resolveAiService`）；Worker `WorkerEnv`/`toModuleEnv` allowlist 增加 6 个 AI 字段并继续排除 `WORKBENCH_PASSWORD_HASH`/`DB`/未知 env；Worker 与 Node 组合根仅在配置完整有效时注册 AI 模块并经 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 解析预留 `AiService`；未配置/无效配置跳过注册并保持健康正常，无效配置仅 warn 字段路径；`CreateAppOptions` 增加可选 `ai` 预留位；Logger redact 补充 `DEEPSEEK_API_KEY` 顶层/嵌套；`.env.example`/`.dev.vars.example` 增加占位说明（无真实密钥）；`wrangler.jsonc` 不放密钥。
  - 验证：全仓 286 项测试通过（33 文件；`packages/ai` 66 项含原有 63 项，API 39 项含新增 `ai-integration` 4 项与 Worker 3 项）；`pnpm build` 18/18、`pnpm typecheck` 28 任务、`pnpm lint`、`pnpm format:check` 通过；`pnpm worker:dry-run` 成功（969.35 KiB / gzip 164.00 KiB），bundle 无 `node:crypto`/`dotenv`/PG 引用，使用 `globalThis.crypto.randomUUID`；本地 workerd（真实本地 D1）验证未配置健康 200 且无 `ai`、完整配置健康 200 且 `ai: "ok"`、无效配置健康 200 且跳过 AI、日志仅字段路径且不含测试 Key；Node 入口三态冒烟验证（PostgreSQL 不可达时健康 503 仅因 database；有效配置模块列表含 `ai`，无效配置脱敏 warn 且不注册）；测试用 `.dev.vars.*` 临时文件与 `.wrangler` 状态已清理。
  - 当时未实现：AI API 路由/SSE 客户端/前端对话（后续阶段已完成）、聊天历史、D1 加密 Provider Key；未线上部署/未实测 Workers Free CPU 与 SSE；未修改 Core/Tools/Auth/DB 公共接口。
- **AI Provider V0.1 已完成并提交 `4794675`（未接入 API）**：`@ai-os/ai` Provider 接口/Registry、DeepSeek 对话/SSE、`AiService`（重试/超时/取消/用量/错误）、`createAiModule()`；无 Embedding 能力；公共接口保留。
- **Tool Registry V0.1 已完成并提交 `ff65018`**：`@ai-os/tools` 契约/错误/ID/配置、Registry、Executor、Service、`createToolModule()`、最终审查修复与测试；公共接口保留。
- **总体架构修订（2026-12-18，前序任务，仅文档，未提交）**：用户明确最终方向为 **Cloudflare 轻量核心工作台 + 可选、可替换、可迁移的增强服务器节点**（前端始终 Cloudflare；轻量核心不依赖服务器；AI 用用户自己的第三方 Key、不使用 Cloudflare AI；服务器只承载增强能力）。本次完成：
  - 新增 `docs/architecture/enhancement-nodes.md`（节点定位、能力模型、注册/认证/心跳/任务协议、状态、多节点、故障隔离、Docker 部署/备份/迁移、数据分类）；
  - 新增 `docs/architecture/workbench-auth.md`（强制密码认证、Workers Secret 密码哈希与 Argon2id/PBKDF2 可行性、D1 Session/Cookie/限流、Cloudflare Access 评估、AI Provider Key 加密/脱敏/撤销/节点安全传递）；
  - 新增 `docs/architecture/deployment-wizard.md`（一次性独立静态部署向导、Token 不持久化/不进入工作台 Worker、权限最小化、部署流程、Workers Builds + Git 持续部署）；
  - 修订 `docs/architecture/cloudflare-only.md`（改为 Cloudflare 轻量核心架构，路径保留）、`README.md`、`docs/architecture/README.md`、`docs/deployment/README.md`、`docs/database/README.md`、`docs/api/README.md`、`docs/modules/README.md`、`docs/architecture/mcp-v0.1.md`、相关包/应用 README 与项目记忆 `PROJECT/ARCHITECTURE/CORE/DATABASE/API/DECISIONS/PROGRESS/TASKS`。
- **HTML 页面工具（Page Tools）架构设计（2026-12-18，仅文档，未提交）**：新增 `docs/architecture/page-tools.md`（单 HTML/多文件工具包/外部 URL、Native vs Page 边界、独立来源 iframe 沙箱与 CSP、受限 postMessage Bridge、D1/R2/Worker 资源服务、五层权限/默认拒绝/撤销、增强节点关系、前端管理与工具中心 UX、待验证/待确认清单）；同步更新 `docs/architecture/{README,cloudflare-only,enhancement-nodes,workbench-auth}.md`、`README.md`、`docs/api/README.md`、`docs/database/README.md`、`docs/modules/README.md` 与项目记忆 `PROJECT/ARCHITECTURE/DECISIONS/PROGRESS/TASKS/API/DATABASE`。**未实现页面工具代码/接口/表/Migration/UI/依赖，未修改 `packages/tools`/Core/AI，未执行 Git 提交。**
- **Page Tools 安全补充审查（2026-12-18，仅文档，未提交）**：更新 `docs/architecture/page-tools.md` 增加 iframe 网络隔离/完整 CSP 与兼容/严格模式、浏览器能力矩阵、外部 URL 策略差异、路径绑定启动令牌传递/生命周期/逐请求校验/防缓存撤销绕过、ZIP 校验与推荐资源限额、Workers Free A/B 处理方案、分层安全测试计划；同步项目记忆 `PROJECT/ARCHITECTURE/DECISIONS/PROGRESS/TASKS` 与架构索引。所有 CSP/令牌/ZIP/Workers 行为均为设计/待验证，未实测；未修改业务代码/Core/Tools/AI/DB/依赖，未提交。
- **MCP V0.1 设计**：HTTP 留在 Cloudflare 轻量核心，stdio 走增强节点 `mcp.stdio`/本地 Node；请求级无状态、无 DO/长连接 Session；尚未开始阶段 1。
- 当前可运行代码包含 Node.js + 本地 PostgreSQL 开发流程，以及**本地 Wrangler/workerd 验证的 Cloudflare 轻量核心阶段 1 骨架 + 阶段 2 认证/Session + 阶段 3.1 AI 模块条件注册 + 阶段 3.2 AI API/SSE 服务端 + 阶段 3.3 API Client AI/SSE 解析 + 阶段 3.4 前端 AI 对话页面**（Worker + Static Assets + D1 + PBKDF2 登录 + D1 Session/限流 + 前端登录 + AI 配置分类/Workers 兼容 + 受 Session 保护的 AI providers/models/chat 普通与流式接口 + API Client AI 方法与独立 SSE Parser + 工作台局部导航的流式 AI 对话页面）；Provider 密钥加密、聊天历史/持久化、增强节点、部署向导、R2、Page Tools 与线上 Cloudflare 部署均未实现/未执行。
- 最近一次代码验证（2026-12-18 阶段 3.4 收尾修复后）：全仓 **410 项测试通过**（43 个测试文件）；Web 69 项/7 文件，API Client 40 项/3 文件，shared 16 项、API 63 项、AI 66 项等回归通过；`pnpm build` 18/18、`pnpm typecheck` 28 任务、`pnpm lint`、`pnpm format:check`、`git diff --check` 通过；`pnpm worker:dry-run` 成功（991.89 KiB / gzip 168.62 KiB，bundle 无 `node:crypto`/`dotenv`/PG 污染）；阶段 3.4 单元/组件测试与本地 mock Provider 浏览器验证分开记录，不代表真实 Provider/线上部署验证。
- 数据库：本地 Docker PostgreSQL 17 + pgvector，迁移 `0000_init_pgvector`，无业务表。
- 应用：`GET /api/v1/system/health` 可用并聚合数据库/模块状态；Web 状态页可展示健康，工作台可切换至 AI 对话页面；Worker/MCP 仅骨架。

## 提交状态

- 上次提交：`ff65018 feat(tools): 完成工具注册表和执行框架`，已推送至 `origin/main`。
- 当前工作区：**未提交代码/配置/测试/文档变更**（前序 Cloudflare-only 架构、总体架构/认证/部署向导/Page Tools 设计与安全补充文档；阶段 1 的 Worker 入口、D1 适配器/迁移、`wrangler.jsonc`、Core `runtime`/Database `d1` 子路径、脚本/忽略规则、测试；阶段 2 的 `@ai-os/auth` 实现、D1 `0002_auth.sql`、认证路由/中间件、前端登录/退出、共享 schema/错误码、API client、测试与同步文档；阶段 3.1 的 AI 包兼容修复/配置分类导出、组合根条件注册、Worker env allowlist、Logger 脱敏、配置示例、测试与同步文档；阶段 3.2 的 shared AI 契约、API AI 路由与错误/SSE/取消适配、`createApp` 集成、AI 运行时跨请求 `AbortController` 最小修复、测试与同步文档；阶段 3.3 的 API Client AI 方法、独立 SSE Parser、错误/取消处理、测试与同步文档；阶段 3.4 的前端工作台局部视图导航、`useAuth.expireSession` 与退出立即取消、AI 对话逻辑/安全内容解析/`useAiChat`/对话组件、字节预检/IME 兼容/刷新错误/性能优化/竞态测试、69 项 Web 测试与同步文档）；等待用户审阅确认，不自动 commit/push。
- 阶段 1/2/3.1/3.2/3.3/3.4 均未执行 Git commit/push，未连接真实 Cloudflare 账号，未使用 Cloudflare API Token，未执行线上部署；阶段 3.1 新增 `@ai-os/ai` workspace 依赖并更新锁文件，阶段 3.2/3.3/3.4 未新增第三方运行时依赖；未修改 Core/Tools/Auth/DB 公共接口或 AI Provider 业务逻辑（Core 仅阶段 2 错误状态映射新增 429、shared 新增认证与阶段 3.2 AI schema/类型；阶段 3.1 仅新增 AI 配置导出并要求 `apps/api` 依赖 `@ai-os/ai`；阶段 3.2 修复 `packages/ai/src/service.ts` 运行时长期 `AbortController` 跨请求问题；阶段 3.3 仅修改 `packages/api-client` 及文档；阶段 3.4 仅修改 `apps/web` 与文档，未修改 `packages/ai`/`apps/api`/`packages/shared`/`packages/api-client`）.
- 阶段 2/3.1 新增/修改的本地测试文件 `.dev.vars`/`.dev.vars.*`、`.wrangler` 状态与临时 cookie/token 文件已在完成验证后清理，`.dev.vars` 不残留；`.dev.vars.example` 仅含占位注释、无真实哈希/密钥。
- `local/` 仍被 `.gitignore` 排除，禁止提交。

## 已完成工作

1. V0.1 基础工程初始化与验证。
2. Git 仓库初始化并推送到 `Tomori77/AI-Workbench`（排除 `local/`）。
3. 第二阶段项目审查，创建 `AGENTS.md` Token 节省规则。
4. Core 模块契约设计（两轮补充与确认）。
5. Core V0.1 实现、单元测试、全仓验证。
6. Core 针对性审查及两个 WARNING 修复。
7. 建立 `docs/project-memory/` 长期项目记忆文件。
8. 新增项目记忆与 Git 管理规则。
9. Core V0.2 API 组合根接入与测试。
10. 同步架构/模块专题文档。
11. AI Provider V0.1 实现与测试。
12. AI Provider 审查后最小修复。
13. AI Provider 文档同步与提交 `4794675`。
14. Tool Registry V0.1 阶段 1：基础包/契约/错误/ID/配置。
15. Tool Registry V0.1 阶段 2：Registry 实现与测试。
16. Tool Registry V0.1 阶段 3：Executor 实现与测试。
17. Tool Registry V0.1 阶段 4：Service/Module 接入与测试。
18. Tool Registry V0.1 最终验收审查与回归测试。
19. Tool Registry 提交 `ff65018` 并推送。
20. MCP 基础设施 V0.1 原始设计（未改文件）。
21. Cloudflare-only 架构审查与文档修订（上一轮，未提交；随后被本次总体架构修订更新）。
22. 本次总体架构修订（仅文档）：完成 Cloudflare 轻量核心 + 可移植增强节点、访问认证与密钥安全、一次性静态部署向导、MCP 边界、免费额度与现有模块兼容性审查并同步文档；未改代码/依赖/DB/未提交。
23. HTML 页面工具（Page Tools）架构设计（仅文档）：新增 `docs/architecture/page-tools.md`，同步架构/API/数据库/模块/README 与项目记忆；未改代码/依赖/DB/未提交。
24. Page Tools 安全补充审查（仅文档）：补充 CSP 网络隔离/严格兼容模式、路径绑定启动令牌生命周期/逐请求校验、ZIP 校验与限额、Workers Free A/B、分层测试计划；未改代码/依赖/DB/未提交、未实测。
25. Cloudflare 轻量核心阶段 1 本地骨架：Worker 入口/并发初始化与失败处理、D1 最小适配器与独立迁移、Wrangler Static Assets 配置、本地开发脚本/忽略规则、新增 7 项测试、同步项目文档与记忆；仅本地 workerd 验证，未线上部署、未提交。
26. 阶段 2 工作台密码登录与 Session：实现 `@ai-os/auth`（PBKDF2 哈希/CLI、AuthService、D1/内存 store、登录限流）、D1 `0002_auth.sql`、API 默认拒绝认证中间件与 auth 路由、共享错误码/schema、API client `credentials: include` 与 auth 方法、Web 登录页/useAuth/退出、新增加固测试；本地 workerd（真实 D1）、真实浏览器与 Node 冒烟验证通过；文档与项目记忆同步；未线上部署、未提交。
27. 阶段 3.1 AI 模块 Workers 兼容与接入：修复 AI 包 `node:crypto`/Core root 导入，新增配置分类辅助，Worker/Node 条件注册并预留 `AiService`，Worker env allowlist、Logger 脱敏、配置示例与测试；本地 workerd/Node 三态验证、bundle 检查、文档与项目记忆同步；阶段 3.1 当时未开发 AI API/SSE/前端（后续阶段已完成），未提交 Git。
28. 阶段 3.2 AI API 与共享契约：新增 shared AI Zod 契约/类型与 6 项测试，实现 `apps/api/src/routes/ai.ts` providers/models/chat（普通与 SSE）、错误映射/安全投影/请求限制/取消、`createApp` 可选 `AiService` 集成与 24 项路由测试；本地 workerd/Node mock 冒烟暴露并最小修复 `packages/ai` 运行时跨请求 `AbortController` 问题；文档与项目记忆同步；阶段 3.2 当时未实现前端对话/API Client SSE 解析/聊天历史（前两项后续阶段已完成），未真实调用 DeepSeek，未提交 Git。
29. 阶段 3.3 AI API Client 与 SSE 流式解析：新增 API Client `ai` 分组（providers/models/chat/streamChat）、独立通用 SSE Parser（增量 chunk/CRLF/LF/字段/注释/多行 data/UTF-8/EOF/reader 异常/资源释放）、错误分类与取消处理，以及 16 项 SSE 测试 + 17 项 AI Client 测试；文档与项目记忆同步；阶段 3.3 当时未开发前端聊天 UI（阶段 3.4 已实现）/聊天历史/Provider Key 管理，未联网/未真实 Provider/未提交 Git。
30. 阶段 3.4 前端 AI 对话功能：工作台局部视图导航（system/ai-chat）、`useAuth.expireSession` 与真实 HTTP 401 会话过期、Provider/Model 加载选择刷新、`useAiChat` 流式对话/停止/取消/并发保护、安全文本与围栏代码块渲染、输入/IME/自动滚动、初始 48 项新增 Web 测试与本地 mock Provider 浏览器验证；文档与项目记忆同步；未实现聊天历史/持久化/多会话/编辑重生成/上传/工具 UI/Provider Key 管理/真实 Provider/线上部署，未新增依赖，未修改服务端/AI/Shared/API Client 协议，未提交 Git。
31. 阶段 3.4 收尾修复：`React.memo`/解析记忆化与消息对象引用稳定；Shared `maxRequestBytes` UTF-8 字节预检；移除未使用 `runId` 并统一活动请求对象身份隔离描述；IME `keyCode === 229`；未配置刷新失败提示；退出登录立即卸载/取消请求及失败安全状态；新增 13 项竞态/边界测试（Web 合计 69 项/7 文件，全仓 410 项/43 文件）；文档与项目记忆同步；未改服务端/AI/Shared/API Client 协议、未新增依赖、未提交 Git。

- **Windows 独立部署器阶段 2（Release 流水线与下载校验，2026-12-18，已完成本地验证、未提交）**：新增 `.github/workflows/release.yml`（仅 Windows、`push` tag `v*`、限定 `Tomori77/AI-Workbench`、仅 `GITHUB_TOKEN`、固定 Node 24.18.1/pnpm 10.16.1、校验稳定 `vX.Y.Z` 与根 `package.json` 版本、构建 Worker dry-run/Web/迁移/SEA EXE、产出四类资产并 `gh release create --draft=false --prerelease=false`）。新增 `apps/deploy-wizard/src/release/`：多模块 Manifest（`main_module`、模块/资产/迁移路径/Content-Type/size/SHA-256、runtime 无 Secret 值）、确定性安全 ZIP 写入/严格解包（拒绝穿越/绝对路径/符号链接/目录/重复/加密/ZIP64/隐藏数据/超限/校验错）、Artifact 精确文件集与 SHA-256 校验、固定仓库 GitHub Release 下载器（HTTPS + 官方资产域逐跳重定向校验、draft/prerelease/tag/commit/版本/资产/大小/哈希校验）、Release builder/CLI（排除 source maps/测试/`.env`/`.dev.vars`/`local/`/`node_modules`/临时文件、拒绝敏感 var 名）。设计修正已记录：多模块 Manifest、Secret 继承使用实际 Version ID 而非 latest、D1 REST 批量事务原子性未验证留待阶段 3、迁移 Expand/Contract。验证：部署向导 15 个测试文件/84 项通过（新增 27 项），typecheck/build/目标 ESLint/Prettier 通过；使用真实 dry-run 输出/Web dist/迁移/Stage 1 EXE 运行 CLI 生成并自校验 Manifest/ZIP/checksums（1 Worker 模块、3 Web 文件、2 迁移、ZIP 296,594 字节）。未推送 tag/未触发 Actions/未发布真实 Release；未实现 Cloudflare 直接部署/D1 runner/Worker Versions/Deployments API；未提交 Git。

## 已知问题 / 风险

- 业务模块（dashboard / ai-chat / settings）无业务实现；Tasks、MCP、Storage 为占位或规划；Tools V0.1 已完成但尚未接入 AI/MCP/API。
- AI 服务端 API/SSE 已在阶段 3.2 实现并接入 `apps/api`（不持久化聊天历史）；阶段 3.3 已实现 API Client AI 接口与独立 SSE 解析（离线 mock/可控流测试，无真实网络请求）；阶段 3.4 已实现前端 AI 对话页面（单元/组件测试与本地 mock Provider 浏览器验证，聊天仅页面内存）；聊天历史/持久化仍待后续；无真实 DeepSeek API 冒烟（测试用 mock/fake）、无用户 Provider 密钥加密管理、无 Embedding Provider；**Workers 下 AI SSE 已本地 workerd mock 验证，但真实 Provider 网络行为、取消边界与 10ms Free CPU 线上表现仍未实测**；pino 已在本地 workerd 验证，Logger redact 已覆盖 `DEEPSEEK_API_KEY`。
- **认证实现遗留与风险**：PBKDF2 迭代次数按本地 workerd 实测保守取 10k（100k 约增 38ms）；**线上 Workers Free/Paid 10ms CPU 限额未实测**，若线上超限需调整迭代次数/部署配置；密码 Secret 更新依赖新部署/新 isolate 生效（本地通过重启验证）；无独立 CSRF Token/Origin 写校验中间件（当前 SameSite=Lax + CORS 白名单）；无 Session 空闲过期/滑动续期/refresh token；过期 Session/限流记录无 Cron 清理；Node 开发态内存 Session/限流重启即丢失；未实现“退出全部设备”。
- **密钥安全**：D1 加密 Provider Key 的主密钥轮换、与现有 `createAiModule()` 静态模块 env 读取的凭据适配器、节点调用 Provider 的安全代理/短期凭证端点均未实现/待验证。
- **增强节点**：协议路径/签名 canonicalization/Ed25519 Node↔Workers 互操作、D1 心跳/租约写入预算、任务租约与结果一致性、R2 大文件传输、备份加密/升级回滚脚本均待验证/实现；节点离线不影响轻量核心仍是待实现验收项。
- **部署向导**：Cloudflare API 浏览器 CORS、Workers 脚本/Static Assets 上传 API、D1 Migration API、Token 权限精确名称/资源级作用域（官方权限多为 Account 级）、版本回滚流程均待验证；三套临时执行方案的最终选择待确认。
- **Cloudflare 基础**：阶段 1 Worker 入口/Static Assets/Wrangler 配置/D1 适配器与本地迁移、阶段 2 认证/Session 表与登录流程已实现并仅在本地 workerd/真实浏览器验证；`compatibility_date = 2026-01-01`、未启用 `nodejs_compat`；pino 本地 workerd 可用；R2、节点/任务/outbox、D1 业务 Repository、Provider 密钥加密、线上账号绑定/部署与 Workers Builds 均未实现/未验证；线上 Workers Free 10ms CPU 对登录/SSE 的影响仍待部署后实测。
- **页面工具（设计未实现/未实测）**：无后端接口/表/R2 上传/运行时 Worker/前端管理 UI；安全补充已定义但未验证：sandbox ≠ 网络隔离、CSP/外部网络/导航残余、CSP 兼容/严格模式及 ES Modules/字体 CORS、路径令牌日志/历史暴露与每请求 D1 成本、ZIP A/B 在 Workers Free CPU/内存/请求体限制、缓存撤销、文件选择器等浏览器行为、localhost/私有地址限制均待真实 workerd/真实浏览器验证/用户确认；测试计划未执行，不能把设计当已验证；浏览器已执行副作用无法追溯撤回。
- 测试服务器 `ai_os_test` 因 PostgreSQL 缺少 pgvector 暂不可用于迁移；当前使用本地 Docker 数据库。
- API 认证、登录限流、Session、默认拒绝中间件与前端登录/退出已在阶段 2 实现并本地验证；权限/多用户、独立 CSRF 校验、Provider 密钥管理及业务模块路由尚未实现。
