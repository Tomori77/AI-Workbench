# ARCHITECTURE

> 详细设计见 `docs/architecture/README.md`、`cloudflare-only.md`（Cloudflare 轻量核心）、`page-tools.md`（HTML 页面工具）、`enhancement-nodes.md`、`workbench-auth.md`、`deployment-wizard.md`、`mcp-v0.1.md`；本文件记录当前实际架构与边界。

## 架构形态

- **总体形态**：**Cloudflare 轻量核心工作台 + 可选、可替换、可迁移的服务器增强节点**；不是两套独立系统，不是把整个工作台迁到服务器。前端始终部署 Cloudflare；轻量核心始终由 Cloudflare 提供；增强节点只提供高资源/复杂能力。
- **模块化单体**：每个部署单元内模块化，不引入微服务；Core、Tools、AI、业务模块公共契约只有一套。
- **当前实现状态**：保留 Node.js + PostgreSQL 本地开发流程；**Cloudflare 轻量核心阶段 1 本地骨架已实现**（独立 Worker 入口 + Static Assets + D1 适配器/独立迁移，已用本地 Wrangler/workerd 验证，未线上部署）；**阶段 2 密码登录与 Session 已实现并本地 workerd/真实浏览器验证**（PBKDF2、D1 `auth_sessions`/`auth_login_limits`、默认拒绝中间件、登录页/退出，未线上部署）；**阶段 3.1 AI 模块 Workers 兼容与组合根接入已完成并本地 workerd/Node 验证**（AI 包移除 `node:crypto`、改用 Core runtime；Worker/Node 按配置条件注册 AI 模块并预留 `AiService`）；**阶段 3.2 AI API 与共享契约已实现并本地 workerd/Node mock 验证**（shared Zod AI 契约、受 Session 保护的 providers/models/chat、普通与 SSE 流、错误映射、取消；修复 AI 运行时长期 `AbortController` 跨请求 I/O 错误）；**阶段 3.3 API Client AI 接口与独立 SSE Parser 已实现**（`ai.providers/models/chat/streamChat`、增量 SSE 解析、错误分类、取消与资源释放，不联网单元测试）；**阶段 3.4 前端 AI 对话页面已实现**（工作台局部视图导航、Provider/模型选择与刷新、`apiClient.ai.streamChat` 流式对话、停止生成、完整轮次上下文、错误与 Session 失效处理、纯文本/围栏代码块安全展示；页面内存保存，无路由/全局状态/新依赖，经本地 mock Provider 浏览器验证）；聊天历史/持久化未实现。**部署向导阶段 B 已在 `apps/deploy-wizard` 实现本地一次性执行器（仅 `127.0.0.1`、固定 Cloudflare API/Wrangler/线上验证端口、显式确认、脱敏计划/结果与 Mock 测试），阶段 C 已实现独立静态向导 UI（同源静态页面/严格 CSP/无浏览器存储/第三方资源，表单、预检、审批确认、进度结果、取消与敏感输入清理，jsdom/fake 与本地服务测试），真实账号/线上验证未实现**。R2、Provider 密钥加密、增强节点、页面工具仍为文档设计，尚未实现。已实现的 Native Tools 为 `packages/tools` V0.1（尚未接入 API）；没有页面工具实现、R2 适配器、工具管理 UI 或工具中心路由。
- 分层：应用（Composition Root）→ 能力包 → 业务模块；Core Framework 位于能力包底层。
- 依赖方向：
  - `apps/*` 可依赖 `packages/*` 与 `modules/*`；未来增强节点执行器通过适配器/独立部署目录接入，不复制业务模块。
  - `modules/*` 只能依赖 `@ai-os/core` 及显式声明的能力包；不得访问其他模块内部实现或数据，不得直接依赖 Cloudflare/Node 专有 API。
  - `packages/core` 不依赖任何业务模块或应用。
  - 能力包之间保持单向依赖，禁止循环依赖。

## 目录与职责

| 层次     | 位置            | 职责                                                               |
| -------- | --------------- | ------------------------------------------------------------------ |
| 应用     | `apps/*`        | 运行时入口/组合根、依赖装配、HTTP 路由挂载、模块生命周期、平台适配 |
| 能力包   | `packages/*`    | Core、Database、Logger、Shared、API Client、AI、Tools 等基础设施   |
| 业务模块 | `modules/*`     | 具体业务功能，通过 `ModuleContext` / Service Token 接入 Core       |
| 核心框架 | `packages/core` | 错误模型、环境校验、模块注册/生命周期/权限、配置、路由、健康检查   |
| 专题文档 | `docs/*`        | 架构、数据库、API、模块、部署与专项设计说明                        |

规划中的可选增强节点部署包位于 `enhancement-node/`（尚未创建），只包含节点适配器/执行器与 Docker Compose 配置，不托管前端，不复制完整工作台。

## 模块边界

- 每个模块有唯一 `id`、`name`、`version`，可声明 `dependsOn`、`routePrefix`、`configSchema`。
- 模块配置只能通过自身 Zod schema 解析后注入 `context.config`，不能直接访问完整 env/Worker 绑定；Worker 组合根显式传字符串配置映射。
- 模块路由由 `createRoutes(context)` 返回 Hono 子应用，由 Registry 挂载到 `/api/v1/<routePrefix>`；`/api/v1/system` 为保留前缀，业务模块不得使用 `system`。
- 模块健康检查由 `healthCheck(context)` 提供，由 Registry 聚合；API 健康接口合并数据库与模块状态；增强节点离线不得导致模块启动失败或整体不可用。
- 模块间能力交换只能使用 `createServiceToken<T>(id)`；`ServiceContainer` 记录 owner 并按依赖闭包校验权限。
- 核心模块契约细节见 `CORE.md`。

## 能力模型与隔离

不在 Core 中加入套餐/计费逻辑。后端执行入口必须联合判断：

- **Module**：模块是否注册/初始化。
- **Feature**：功能是否启用（模块配置/功能开关）。
- **Runtime Capability**：当前运行环境（Cloudflare 轻量核心或具体节点适配器）是否支持。
- **Permission**：Session/调用者/ToolCaller 是否有权限。
- **Node Capability**：某增强节点实际声明且当前健康的能力、版本与约束（心跳成功不等于业务能力可用）。

例如 `browser.automation` 在轻量核心不可用；仅在在线、健康、版本兼容的节点提供该能力且用户有权限时可用；节点离线返回明确能力不可用错误，不影响其他轻量工具。UI 隐藏按钮不是安全边界。详见 `enhancement-nodes.md`。

## 平台隔离、节点与数据边界

- **Core/业务模块平台无关**：不直接 import D1/R2/Vectorize/KV/Queues/Workflows/DO 绑定或 Node 专有模块；通过能力包接口 + 组合根适配器注入。
- **增强节点**：Node.js + Docker Compose 可移植部署；节点主动出站 HTTPS 注册/认证/心跳/任务领取；Ed25519 签名（Workers Web Crypto 支持，实际互操作待验证）+ 一次性注册令牌 + 时间戳/nonce 防重放；节点状态 `registering/online/degraded/offline/disabled/upgrading`；任务租约/超时/幂等/重排；心跳、能力声明、能力健康分开；节点离线不阻塞轻量核心。
- **存储分离**：R2 文件/大产物（强一致，无 CDN 缓存时）；D1 元数据/配置/权限/Session/节点与任务元数据/outbox；Vectorize 按需而非默认；KV 仅可丢弃缓存（最终一致，禁止锁/计数/权威状态）。
- **跨存储一致性**：D1 权威记录 + outbox（同事务 `batch()`）→ 异步 R2/Vectorize/节点处理（确定性 ID、幂等、重试/DLQ）→ 对账清理；无跨存储事务；节点结果先写 R2 临时/任务 key，再由 D1 原子完成并对外可见；未完成任务随租约过期重排。
- **认证与密钥**：阶段 2 已实现单用户密码认证：`WORKBENCH_PASSWORD_HASH` 存 Workers Secrets/本地 `.dev.vars`（Web Crypto PBKDF2-HMAC-SHA256，默认 10k 迭代，版本化格式含迭代次数/salt/hash）；Session token 明文只在 Cookie、D1 仅存 SHA-256，`credential_version` 绑定当前哈希，`__Host-ai_os_session`（HttpOnly/Secure/SameSite.Lax/Path=/，无 Domain），无 Worker 内存 Session；`apps/api` 对所有 `/api/v1/*` 默认拒绝（仅 health 与 auth 路由 + OPTIONS 白名单）；D1 登录限流（15 分钟 5 次失败锁 15 分钟）；Node 开发态用内存 Session/限流存储；无 refresh token/空闲续期/独立 CSRF 中间件。AI Provider Key 使用用户自己的 Key（不使用 Cloudflare AI），Secret 或 Workers Secret 主密钥 AES-GCM 加密存 D1、脱敏/更新/撤销、不落日志/任务消息，节点默认不接收明文 Key——**Provider Key 加密/管理尚未实现**。
- **页面工具（HTML Page Tools）**：单 HTML/多文件 HTML 工具包/外部 URL；D1 元数据/权限/版本、R2 静态资源、独立来源 Worker 受控提供资源；浏览器 iframe 使用 `sandbox="allow-scripts"`、默认无 `allow-same-origin`/顶层导航/弹窗/下载/表单/文件/模态；**sandbox 不是网络防火墙**，上传工具由运行时响应 CSP 默认锁定外部网络（`default-src 'none'`、`connect-src 'none'`、禁止远程脚本/CSS/字体/图片/媒体、`frame-src`/`object-src`/`base-uri`/`form-action 'none'`、仅允许工具来源兼容内联脚本/样式或严格模式、无 `unsafe-eval`）；外部 URL 由浏览器直接加载、不代理/不绕过 X-Frame-Options/frame-ancestors、无 Bridge 且无工作台权限；启动令牌为 ≥256-bit 不透明路径绑定短期只读令牌，仅限单工具/不可变版本/实例/允许资源路径，不存明文/不等同 Session/API 授权，运行时 Worker **每次请求**校验 D1 状态/版本/权限版本/路径/限额，禁用/删除/权限变更/版本更新立即拒绝并销毁 iframe；资源响应 `private, no-store` 防缓存绕过；ZIP 校验覆盖路径穿越/绝对路径/盘符/重复/Unicode NFC/符号链接/炸弹/高压缩比/嵌套/加密/类型魔数/入口；推荐浏览器辅助解包 + 服务端逐文件重校验（浏览器结果不可信），具体 A/B 与限额待实测/确认；受限 `postMessage` 通过 `event.source` + 实例/nonce + schema 校验（不透明 origin 的 `event.origin` 为 `"null"`，不能单独作为身份），后端能力端点每次校验 Session/工具状态/授权；页面工具不注册进 `ToolRegistry`/`ToolExecutor`，基本运行不依赖增强节点；仅未来显式重型能力经节点协议。详见 `page-tools.md`（设计未实现/未实测）。
- **部署向导**：已确认独立静态向导页 + 仅监听 `127.0.0.1` 的一次性本地执行器（不保存 Token/Account ID/部署历史，不写入 URL/storage/D1/R2/日志/前端构建产物，不经过日常工作台 Worker；固定 Cloudflare API/Wrangler 操作、显式确认、同名资源检测、失败停止且不自动删除）；阶段 B 执行器与阶段 C 独立静态向导 UI 已在 `apps/deploy-wizard` 实现并经 Mock/jsdom/fake 与本地服务测试，真实账号/线上验证未实现；日常更新用 Workers Builds + Git。
- **Worker 运行约束**：不保证 isolate 长期存活、无 SIGTERM/可靠 `stop()`、无常驻定时器；`start` 不创建长期连接；请求级状态按请求隔离；取消从 `request.signal` 显式传播（阶段 3.2 已在 AI chat 路由用于取消并传递至 `AiService`；其他路由尚未使用）；`waitUntil` 仅 30 秒尽力窗口；轻量 Queues/Cron 按需，Vectorize/Workflows/DO 非默认依赖。Worker 入口经 Core `@ai-os/core/runtime` 与 Database `@ai-os/database/d1` 子路径避免打包 `dotenv`/PostgreSQL 驱动；本地 workerd 已验证 pino 浏览器入口可初始化并输出日志。阶段 3.1 的 `packages/ai` 同样改用 Core runtime，并用 Web Crypto `globalThis.crypto.randomUUID()` 替代 `node:crypto`，Worker bundle 无 `dotenv`/PG/Node crypto 污染；阶段 3.1 本地 workerd 验证 AI 模块三态配置启动与健康行为，阶段 3.2 本地 workerd 冒烟验证 AI API/SSE 并修复运行时长期 `AbortController` 跨请求 I/O 错误（改为每请求 `AbortController`）。Worker 模块 env 白名单包含基础配置与 6 个 AI 字段，继续排除 `WORKBENCH_PASSWORD_HASH`/D1 绑定/未知 env。

## 应用与基础设施现状

- **API**：Node Hono + `@hono/node-server` 本地入口与 Cloudflare Worker 独立入口（`apps/api/src/worker.ts`）共用 `createApp()`；所有路由挂载 `/api/v1`；统一错误 envelope（含 429）；CORS 白名单；已接入 Core 生命周期与健康聚合；阶段 2 已接入默认拒绝认证中间件、`/api/v1/auth/{login,session,logout}` 与 401/429/503 映射；阶段 3.2 已接入 `/api/v1/ai/{providers,models,chat}`（共享 `packages/shared/src/ai.ts` Zod 契约、可选 `AiService` 注入、安全投影、首事件预取后决定 SSE/JSON、事件顺序、客户端断开取消、AiError 安全映射与有限 `Retry-After`；公开白名单不变，无聊天历史/DB 迁移）。Worker 使用显式字符串 env 映射（基础字段 + 6 个 AI 字段；`WORKBENCH_PASSWORD_HASH`/`DB`/未知 env 不映射）、每 isolate 一次初始化、并发共享初始化 Promise、失败返回 503 JSON 并可重试；阶段 3.1 在 Worker/Node 组合根按 AI 配置分类条件注册 `createAiModule()`，解析 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 并通过 `createApp` 可选 `ai` 预留；未配置/无效配置跳过 AI 模块（无 `ai` health 项、不影响启动），无效配置仅记录字段路径 warn；未修改 Core 全局健康语义；聊天历史/持久化尚未实现（前端 AI 页面阶段 3.4 已接入）。`wrangler.jsonc` 配置 Static Assets（`apps/web/dist`、`/api/*` Worker-first、SPA fallback）与 D1 绑定 `DB`；`compatibility_date = 2026-01-01`，未启用 `nodejs_compat`。Node 入口使用内存 Session/限流存储并保留原 PostgreSQL 流程及 `.env`/`process.env` 配置方式。尚无节点协议、页面工具/工具管理或 Tools/业务路由；线上 Cloudflare 部署未执行。
- **API Client（`@ai-os/api-client`）**：阶段 3.3 新增 `ai` 分组（`providers`/`models`/`chat`/`streamChat`），复用 shared AI Zod 类型与现有请求基础（`baseUrl`、`credentials: "include"`、`ApiClientError` 错误 envelope），支持 `AbortSignal`，流式不自动重试；新增独立通用 SSE Parser（`src/sse.ts`，仅 Web 标准 `TextDecoder`/`ReadableStream`/`Uint8Array`）处理任意 chunk 边界、CRLF/LF、`data/event/id/retry`、注释、多行 data、UTF-8、EOF flush 与 reader 异常，按需拉取并在结束/取消/早退时取消 reader 并释放锁。AI 事件按事件名+JSON `type` 双重校验为 shared `AiSseEvent`；错误分类为 `ApiClientError`（HTTP/响应校验）、`SseParseError`（SSE 读取/解析）、`AiStreamProtocolError`（非法 JSON/schema/名称不匹配/缺 `done`）、`AiStreamApiError`（服务端 `error` 事件）、`AiStreamInterruptedError`（网络中断）与不吞掉的 `AbortError`（主动取消）；不记录/返回密钥、Cookie、Authorization 或完整请求头。测试 40 项/3 文件（原 client 7 + SSE 16 + AI 17，mock fetch/可控流，不联网）。
- **Web**：React + Vite + Tailwind v4 + shadcn/ui；开发代理 `/api`；构建产物 `apps/web/dist` 已由本地 Workers Static Assets 提供并验证；阶段 2 新增登录页、`useAuth` 会话检查（启动/focus/visibility/60 秒）、退出按钮与错误提示，API 请求带 `credentials: include`，不使用 localStorage/sessionStorage 保存 token；真实浏览器已本地验证登录/刷新保持/退出/过期回登录页。阶段 3.4 新增工作台局部视图切换（默认系统状态页 / AI 对话，无路由依赖，切换卸载 AI 页面）、`AiChatPage` 及模型选择/消息列表/消息/输入/提示组件、`useAiChat`（加载/刷新 Provider 与 Model、生成中禁用切换、校验完整请求含 Shared `maxRequestBytes` UTF-8 字节预检、流式增量、停止、取消、请求序号与活动请求对象身份隔离、仅真实 HTTP 401 调用 `useAuth.expireSession()`）、退出登录立即卸载/取消请求且失败保持安全未认证、历史消息 `React.memo`/解析记忆化、安全纯文本/围栏代码块渲染（无 Markdown 依赖、无 `dangerouslySetInnerHTML`）；聊天内容仅存在页面内存，不写浏览器持久存储；Web 测试 69 项/7 文件；已用本地 Node API + Vite + mock Provider 完成真实浏览器验证（登录/导航/模型选择/流式/停止/中文 IME/切换取消/刷新默认视图/无应用存储，无真实 Key/Provider）。**当前没有路由、工具中心或页面工具管理界面**。
- **Worker**：当前 Node 启动骨架，任务引擎未接入；不属于 Cloudflare 轻量核心必需进程。
- **MCP Server**：当前 Node stdio 最小骨架（v1 SDK），未注册工具；未来属于增强节点 `mcp.stdio`/本地 Node 工具，非轻量核心必需进程；轻量 MCP HTTP 见设计文档。
- **AI（`@ai-os/ai`）**：`createAiModule()` 提供 `ai.service`；DeepSeek 基于内置 `fetch` 实现对话/SSE；超时/取消/重试、Usage 校验/估算、Core 生命周期；保留 `AiService`/DeepSeek 公共业务接口（V0.1 提交 `4794675`）。阶段 3.1 修复 Workers 兼容（Web Crypto `randomUUID`、`@ai-os/core/runtime`），导出 `inspectAiModuleConfig()`（复用 `aiModuleConfigSchema`）分类 `unconfigured`/`configured`/`invalid`；Worker/Node 仅在配置完整有效时注册 AI 模块。阶段 3.2 修复运行时长期 `AbortController` 在 workerd 引发的跨请求 I/O 错误（改为每请求 `AbortController`/活动条目取消），并通过 `apps/api/src/routes/ai.ts` 接入 providers/models/chat（普通与 SSE）API；聊天历史/持久化、D1 加密动态 Key 适配器、Embedding 与真实 Provider 验证尚未实现。
- **Tools（`@ai-os/tools`）**：`createToolModule()` 提供 `tools.service`；Registry/Executor/有界 stop/健康检查；节点工具以普通 ToolDefinition 适配，公共接口不改；尚未接入 API/AI/MCP（V0.1 提交 `ff65018`）。
- **Database**：本地 PostgreSQL 17 + pgvector + Drizzle/pg（无业务表，保留原迁移）；阶段 1 新增 D1 适配器 `createD1Client().checkConnection()` 与独立 D1 迁移目录；阶段 2 新增 `0002_auth.sql`（`auth_sessions` 仅存 token 哈希/过期/撤销/credential_version，`auth_login_limits`）及 `packages/auth/src/d1-store.ts` D1 store；本地 Wrangler D1 迁移与认证集成已验证；R2、D1 业务/文件 schema 与 Repository 未实现。
- **认证（`@ai-os/auth`）**：阶段 2 已实现 PBKDF2 密码哈希/校验、AuthService、D1/内存 store、登录限流、离线哈希 CLI、默认 Cookie 名/常量与错误；单测 18 项通过；未实现 Provider 密钥加密、注册/多用户/RBAC、refresh token、密码修改 API；节点/页面工具仍仅设计文档（`enhancement-nodes.md`、`page-tools.md`），未实现；部署向导阶段 B/C 本地执行器与独立静态 UI 已实现（`apps/deploy-wizard`，复用 `hashPassword`，Mock/jsdom/fake 验证），真实账号/线上验证未实现。

## 架构原则

1. Cloudflare 轻量核心独立可用；增强节点可选、可替换、可迁移，不是第二套工作台。
2. 模块化单体与 Service Token 隔离；Core/业务模块保持运行时/平台无关。
3. 不假设数据库可互换；Repository 端口、独立方言 schema/migration、outbox/幂等/对账。
4. 五层能力模型后端校验，不把套餐/计费逻辑放进 Core；心跳 ≠ 能力可用。
5. 认证与密钥安全默认拒绝；用户 AI Key 不落明文、不进日志/任务；节点默认不拿明文 Key。
6. 免费额度优先、优雅降级，不把服务器作为额度补丁，不默认引入付费 Cloudflare 服务或 Cloudflare AI。
7. 接口简单、外部输入 Zod 校验、错误统一模型；数据库变更通过 Migration。
8. 私有配置/凭据只放 `local/` 或平台 Secret，禁止提交/写入文档。
9. 页面工具是不可信浏览器内容：独立来源 + 不透明 origin 沙箱（sandbox 不等同网络防火墙），服务端响应 CSP 默认锁定网络/外部资源/嵌套/对象/表单，默认无桥接/默认拒绝权限；启动令牌仅短期只读单工具单版本资源访问并逐请求校验、响应不缓存；不注册为 Native Tool，不直接访问工作台 Session/API/数据，不以增强节点替代轻量核心托管。
