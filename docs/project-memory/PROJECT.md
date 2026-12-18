# PROJECT

> 最后核对：2026-12-18（以实际代码与测试为准）

## 项目目标

Personal AI OS 是一个个人 AI 工作台，最终形态是：

**Cloudflare 轻量核心工作台 + 可选、可替换、可迁移的服务器增强节点。**

- 前端始终部署在 Cloudflare；轻量核心功能始终由 Cloudflare 提供，不要求 VPS、4C4G、Node 常驻进程或 PostgreSQL 守护进程。
- 轻量功能优先使用 Cloudflare 免费额度；**不使用 Cloudflare AI/Workers AI**，AI 使用用户自己的 DeepSeek/OpenAI 等兼容 Provider API Key，费用由用户 Provider 账户承担。
- 增强服务器只承载高资源消耗、复杂或 Cloudflare 不适合运行的能力（复杂 Agent、浏览器自动化、MCP stdio、长任务、大规模处理、批 Embedding、本地工具等），不托管前端、不是第二套完整工作台。
- 服务器可随时下线、更换供应商、迁移；离线只影响依赖它的增强能力，不影响前端、认证、收藏夹、文件管理、基础 AI 与轻量工具。
- Cloudflare 与增强节点共享 Core、Tools、AI 与业务模块公共契约，不维护两套业务代码。

## 当前阶段

- **V0.1 基础工程**已完成：Monorepo、Core Framework、数据库、API、Web 状态页、Worker/MCP 骨架、文档。
- **Core V0.1 模块管理系统**已实现并通过审查修复：生命周期、服务权限隔离、配置校验、路由挂载、健康检查。
- **Core V0.2 API 组合根接入**已完成：API 使用 Core 生命周期、模块路由挂载、全局数据库服务、健康聚合与带宽限期的幂等关闭。
- **AI Provider V0.1** 已在 `@ai-os/ai` 实现并提交 `4794675`：统一 Provider Adapter、DeepSeek 对话/SSE 适配器、静态模型配置、`AiService` 运行时、用量校验/估算、超时/重试/取消与 Core 模块接入；后续阶段 3.2 已接入 `apps/api`（无 Embedding 能力）。
- **Tool Registry V0.1** 已在 `@ai-os/tools` 实现并提交 `ff65018`（已推送 `origin/main`）：类型契约与错误、ID 规范化、`ToolRegistryImpl`、`ToolExecutorImpl`、`ToolServiceImpl`、`createToolModule()` Core 接入、配置/权限/生命周期/有界停止与测试；尚未接入 `apps/api`、AI 或 MCP。
- **Cloudflare 轻量核心阶段 1 本地骨架（2026-12-18，阶段 1 当时）**：已实现 `apps/api/src/worker.ts`（复用 `createApp()`/Core `ModuleRegistry`，显式 env 映射、每 isolate 初始化一次、并发初始化共享 Promise、失败返回 503 JSON 并可重试）、最小 D1 适配器 `createD1Client().checkConnection()`（`SELECT 1`）、独立 D1 迁移目录 `packages/database/d1/migrations/`、根 `wrangler.jsonc`（`apps/web/dist` Static Assets、`/api/*` Worker-first、SPA fallback、D1 绑定 `DB`、`compatibility_date = 2026-01-01`、未启用 `nodejs_compat`）与本地脚本/忽略规则。已在本地 `wrangler dev --local` / workerd 验证 Worker 启动、健康检查 200/503、D1 本地迁移与连接、前端首页/刷新、未知 API JSON 404；**未连接真实 Cloudflare 账号、未使用 API Token、未执行线上部署**；阶段 1 当时登录认证、AI 路由、R2、Page Tools、增强节点与部署向导尚未实现（后续阶段已完成登录认证、AI API 与前端 AI 对话；R2、Page Tools、增强节点与部署向导仍未实现）。
- **阶段 2：工作台密码登录与 Session（2026-12-18，阶段 2 当时，已本地验证、未提交）**：`@ai-os/auth` 实现 Web Crypto PBKDF2-HMAC-SHA256（默认 10,000 迭代、随机盐、版本化哈希，离线 CLI `pnpm auth:hash-password`）、AuthService（32 字节随机 token，仅 SHA-256 存 D1；默认 7 天绝对过期；`credential_version` 绑定当前密码哈希）、登录限流（15 分钟窗口 5 次失败锁 15 分钟，D1/内存存储）、D1 迁移 `0002_auth.sql`（`auth_sessions`/`auth_login_limits`）；`apps/api` 默认拒绝认证中间件与 `/api/v1/auth/{login,session,logout}` 路由（Cookie `__Host-ai_os_session`，HttpOnly/Secure/SameSite=Lax/Path=/，无 Domain；401/429/503 envelope；`Retry-After`），Node 入口使用内存存储且保留原 PostgreSQL 流程；Web 新增登录页/会话检查/退出，API 请求带 `credentials: include`，不把 token 写 localStorage/sessionStorage。已在本地 workerd（真实 D1）与真实浏览器验证登录、错误密码、Cookie 属性、跨重启 Session、过期 401、登出撤销、密码哈希轮换失效、限流 429 与默认拒绝；PBKDF2 迭代已本地实测（100k 约增 38ms，10k 约增 4–6ms，选 10k 以保守适配 Workers Free 10ms CPU 预算）。**未线上部署/未实测线上 CPU；未修改 Core/AI/Tools 公共接口。**
- **总体架构修订（2026-12-18，仅文档，未提交）**：从“Cloudflare-only 主目标 + Node 可选部署”修订为“Cloudflare 轻量核心 + 可选、可移植增强节点”；新增增强节点协议/能力模型/部署迁移设计、工作台密码认证与 AI 密钥安全设计、一次性静态部署向导设计；更新架构/部署/数据库/API/模块/README 与项目记忆。未修改业务代码、依赖、`package.json`、数据库结构或部署配置。
- **MCP V0.1 设计**已按 Cloudflare 轻量核心 + 增强节点修订（HTTP 留在轻量核心，stdio 走节点 `mcp.stdio` 能力）；尚未开始阶段 1。
- **HTML 页面工具（Page Tools）架构设计（2026-12-18，仅文档，未实现）**：新增 `docs/architecture/page-tools.md`，支持单 HTML/多文件工具包/外部 URL；与 Native Tools 边界、独立来源 iframe 沙箱、受限 postMessage Bridge、D1/R2 资源服务、五层权限模型、增强节点关系与前端工具中心设计完成；不修改 `packages/tools`，页面工具不是 Native `ToolDefinition`/`ToolExecutor` 对象。**仅完成设计文档，未实现代码/接口/表/Migration/前端/依赖，未提交。**
- **Page Tools 安全补充审查（2026-12-18，仅文档，未实现/未实测）**：补充 iframe 网络隔离与完整 CSP（compat/strict 模式、内联/ES Modules/Blob/Worker 分析、导航限制、外部 URL 不同策略）、路径绑定启动令牌（传递方式比较、TTL/撤销/逐请求校验、`no-store` 防缓存撤销绕过）、ZIP 安全校验与推荐限额、Workers Free A/B 解包处理方案、分层安全测试计划；未修改业务代码/Core/Tools/AI/DB/依赖，未执行 Git 提交。
- **阶段 3.1：AI 模块 Workers 兼容性修复与接入（2026-12-18，前序，已本地验证、未提交）**：`packages/ai` 移除 `node:crypto`（改用 Web Crypto `globalThis.crypto.randomUUID()`），`module.ts` 改用 `@ai-os/core/runtime`（Worker bundle 无 `dotenv`/PG），新增 `inspectAiModuleConfig()` 复用现有配置规则区分 `unconfigured`（带缺失原因）/`configured`/`invalid`（仅字段路径/消息），未改变 `AiModule` 配置合同或 `AiService`/DeepSeek 业务逻辑；`apps/api` Worker/Node 组合根仅在配置完整有效时注册 AI 模块，通过 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 解析并预留 `AiService`，未配置/无效配置跳过注册并保持基础启动与健康正常（无效仅脱敏 warn），已注册 AI 保持自身健康；`WorkerEnv`/`toModuleEnv` 白名单扩展 6 个 AI 字段并继续排除密码哈希/绑定；Logger 补充 `DEEPSEEK_API_KEY` 脱敏；配置示例补占位注释；本地 workerd（真实 D1）验证未配置/有效/无效三种配置健康 200 及 AI 注册行为，Node 入口三态冒烟通过，bundle 无 Node/dotenv/PG 污染；未线上部署、未实测 Workers Free CPU/SSE。
- **阶段 3.2：AI API 与共享契约（2026-12-18，前序，已本地验证、未提交）**：新增 `packages/shared/src/ai.ts`（Provider/模型列表、AI Chat 请求、非流式响应、SSE start/delta/usage/done/error 的 Zod schema/类型并导出；默认限制 50 条消息、单条 16000 字符、合计 64000 字符、请求体 128 KiB，保留可配置工厂）；新增 `apps/api/src/routes/ai.ts` 与 `createApp` 可选 `ai` 集成：`GET /api/v1/ai/providers`、`GET /api/v1/ai/models`、`POST /api/v1/ai/chat` 全部受现有 Session 保护且白名单不变；未配置 AI 时列表返回 `configured:false`，聊天返回 503；非流式调用 `AiService.complete()` 并安全投影；流式先取首个 `AiStreamEvent` 再决定 SSE/JSON，使用现有 `AiService.stream()`，SSE 顺序 `start`→`delta`*→`usage`→`done`，流中错误发送 `error` 不发 `done`，客户端断开停止写入并取消上游；API 适配层完成 `AiError` 安全映射（429 仅安全校验 `Retry-After`，不透传 Provider 错误体、不记录 `AiError.cause`）；无聊天历史/DB 迁移。本地 workerd + mock Provider 冒烟暴露并最小修复 `packages/ai/src/service.ts` 长期 `AbortController` 跨请求 I/O 错误（改为每请求 `AbortController`，未改 Provider 业务逻辑）；新增 shared 测试 6 项、API 测试 24 项；全仓 316 项测试通过；阶段 3.2 当时未实现前端 AI 对话/聊天历史（前端 AI 对话已由阶段 3.4 实现），未进行真实 DeepSeek 验证或线上部署。
- **阶段 3.3：AI API Client 与 SSE 流式解析（2026-12-18，前序，已完成、未提交）**：在 `packages/api-client` 新增 `ai` 分组：`ai.providers(options?)`、`ai.models(options?)`、`ai.chat(request, options?)`、`ai.streamChat(request, options?)`；复用 shared Zod 类型与现有请求基础（`baseUrl`、`credentials: "include"`、`ApiClientError` envelope），普通/流式请求强制设置 `stream:false/true`，支持可选 `AbortSignal`，AI 流不自动重试。新增独立通用 SSE Parser（`src/sse.ts`：`SseParser`/`createSseParser`/`parseSseStream`/`SseParseError`），基于标准 `TextDecoder`/`ReadableStream`/`Uint8Array`，增量处理跨 chunk 事件、单 chunk 多事件、CRLF/LF、字段 `data/event/id/retry`、注释、多行 data、UTF-8 跨 chunk、空 chunk、正常 EOF flush、reader 异常与资源释放。AI 流将 SSE 事件按事件名+JSON `type` 双重校验后映射为 shared `AiSseEvent`；`error` 事件抛 `AiStreamApiError`，`done` 结束，缺 `done` 抛 `AiStreamProtocolError`，非法 JSON/schema/名称不匹配抛 `AiStreamProtocolError`，网络中断/reader 异常抛 `AiStreamInterruptedError`（保留 cause），取消不吞 `AbortError`、取消后不再发事件。新增 SSE 测试 16 项 + AI Client 测试 17 项（mock fetch/可控 ReadableStream，不联网），API Client 合计 40 项/3 文件；全仓 349 项测试/37 文件通过；**阶段 3.3 当时未实现前端聊天 UI（阶段 3.4 已实现）、聊天历史/持久化、Provider Key 管理，也未进行真实网络/真实 Provider 验证**。
- **阶段 3.4：前端 AI 对话功能（2026-12-18，已完成、未提交，含收尾修复）**：工作台新增局部视图导航 `system`/`ai-chat`（默认系统状态页、刷新回默认、切换卸载 AI 页面，无路由/全局状态库/新依赖），保留登录/退出/原系统状态页；`AiChatPage`/`AiModelSelector`/`ChatMessageList`/`ChatMessage`/`ChatComposer`/`AiChatNotice` 与 `useAiChat`：加载并刷新 Provider/Model（`apiClient.ai.providers/models`，按真实 `providerId` 过滤、模型 `ref` 请求、默认首个流式模型、刷新失败保留旧数据与选择、未配置刷新失败保留提示并显示错误/重试、AbortController+序号防陈旧响应）、生成时禁用切换；`apiClient.ai.streamChat({signal})` 流式对话（`stream:true`）、SSE `start/delta/usage/done/error` 状态更新、同步活动锁与活动请求对象身份隔离防重复发送/旧请求影响新请求、停止保留已生成内容并按 `cancelled` 处理、unmount/切换/退出取消请求（退出登录先置未认证并卸载页面再执行 logout API，失败保持未认证）、历史消息 `React.memo`/解析记忆化与引用稳定；仅将已完成且非空白的轮次加入上下文并按 `turnId` 配对，使用 shared Zod schema 与限制（50/16000/64000/128 KiB 字节）在发送前校验；安全中文错误、仅真实工作台 HTTP 401 触发 `useAuth.expireSession()`（SSE `UNAUTHORIZED` 不退出），IME 支持 composition 与 `keyCode === 229`，安全渲染纯文本/围栏代码块（无 HTML 解析、无 Markdown 库、无 `dangerouslySetInnerHTML`）；聊天仅保存页面内存，不写 localStorage/sessionStorage/IndexedDB；Web 测试 69 项/7 文件（阶段 3.4 及收尾修复新增 61 项）与本地 Node API + Vite + mock Provider 浏览器验证（无真实 Key/Provider），全仓 410 项/43 文件通过。
- **Windows 独立部署器阶段 2（Release 流水线与下载校验，2026-12-18，已完成本地验证、未提交）**：新增 `.github/workflows/release.yml`（仅 Windows、`push` 稳定 tag `vX.Y.Z`、固定仓库 `Tomori77/AI-Workbench`、仅 `GITHUB_TOKEN`、Node 24.18.1/pnpm 10.16.1），构建 Worker dry-run/Web/迁移/SEA EXE，产出 `deploy-manifest.json`、`checksums.txt`、`personal-ai-os-<version>-bundle.zip`、`deploy-wizard.exe` 并以 `draft=false`/`prerelease=false` 发布；新增 `apps/deploy-wizard/src/release/` 实现多模块 Manifest（`main_module`/模块/资产/迁移路径/Content-Type/size/SHA-256、runtime 无 Secret 值）、checksums、确定性安全 ZIP 读写（拒绝穿越/绝对路径/符号链接/目录/重复/加密/ZIP64/隐藏数据/超限/校验错）、Artifact 精确文件集校验、固定仓库 GitHub Release 下载校验（HTTPS + GitHub 官方资产域逐跳重定向校验）与 builder/CLI（排除 source maps/测试/`.env`/`.dev.vars`/`local/`/`node_modules`/临时文件、拒绝敏感 var 名）。设计约束：Secret 继承使用实际 Version ID 而非 latest；D1 REST 批量事务原子性未验证（阶段 3）；迁移 Expand/Contract；本阶段不实现 Cloudflare 直接部署/D1 runner/Worker Versions/Deployments API。验证：部署向导 15 个测试文件/84 项通过（新增 27 项），typecheck/build/目标 ESLint/Prettier 通过；使用真实 Wrangler dry-run 输出/Web dist/迁移/Stage 1 EXE 运行 CLI 生成并自校验产物。未推送 tag/未触发 Actions/未发布真实 Release；未提交 Git。
- 业务模块（dashboard / ai-chat / settings）目前仅导出模块元数据，无业务实现。
- AI Provider 密钥加密/管理、聊天历史/持久化、Task Engine、MCP、R2 Storage、增强节点、部署向导、页面工具仍为占位包或规划/设计项；工作台密码认证与 Session（阶段 2）、AI 模块 Workers 兼容与条件注册（阶段 3.1）、AI API/SSE 服务端与共享契约（阶段 3.2）、API Client AI 接口与 SSE 解析（阶段 3.3）、前端 AI 对话页面（阶段 3.4）已实现并本地验证。

## 技术栈

| 层次      | 技术                                                                                                                                                                                                                                                         |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 语言      | TypeScript（strict，当前锁定 6.0.3）                                                                                                                                                                                                                         |
| 运行时    | 轻量核心：Cloudflare Workers（阶段 1/2 本地 `compatibility_date = 2026-01-01`，未启用 `nodejs_compat`；Workers Free 优先）；本地开发：Node.js >= 22；增强节点：Node.js + Docker Compose                                                                      |
| 前端      | React 19 + Vite + Tailwind CSS v4 + shadcn/ui（始终部署 Cloudflare Static Assets）                                                                                                                                                                           |
| 后端      | Hono 5（Workers 轻量核心 / Node 本地开发入口）、Zod；Node 日志 pino / Worker 日志适配待验证                                                                                                                                                                  |
| 数据库    | 轻量核心：Cloudflare D1 + R2 为主（阶段 1 已实现 D1 适配器/独立本地迁移；阶段 2 新增认证表迁移 `0002_auth.sql`；R2/KV/Vectorize 未实现）；本地开发：PostgreSQL 17 + pgvector（Drizzle + `pg`；Node 开发态认证使用内存存储）；增强节点可按需使用自身 PG/Redis |
| 测试/规范 | Vitest、ESLint 9 flat config、Prettier、Wrangler 4.125.0（本地 dev/dry-run；阶段 1/2 本地 workerd 验证）                                                                                                                                                     |
| 后续规划  | AI Provider 密钥安全、增强节点协议、MCP TypeScript SDK、可移植节点部署包、Workers Builds/一次性部署向导                                                                                                                                                      |

## 部署方式

- **轻量核心（阶段 1 骨架 + 阶段 2 认证 + 阶段 3.1 AI 条件注册 + 阶段 3.2 AI API + 阶段 3.3 API Client AI/SSE 解析 + 阶段 3.4 前端 AI 对话已本地实现，线上部署未执行）**：Workers Static Assets（Web，`apps/web/dist`）+ Workers/Hono（API，`apps/api/src/worker.ts`）+ D1（`auth_sessions`/`auth_login_limits` 等，独立迁移目录 `packages/database/d1/migrations`）+ 根 `wrangler.jsonc`（本地 `wrangler dev --local` / workerd 验证）；`WORKBENCH_PASSWORD_HASH` 与 `DEEPSEEK_API_KEY` 通过 Secret、`SESSION_TTL_SECONDS` 可选；AI 模块仅在 `DEEPSEEK_API_KEY` + 有效 `DEEPSEEK_MODELS` 配置完整时注册；已提供受 Session 保护的 AI providers/models/chat（普通与 SSE）接口、`@ai-os/api-client` 的 `ai` 方法/独立 SSE Parser，以及工作台内前端 AI 对话页面（仅页面内存，不持久化聊天）；不使用 Cloudflare AI；AI Provider 密钥加密、聊天历史/持久化、R2、KV、Queues 等尚未实现，线上账号绑定/部署未执行。
- **增强节点（可选，规划未实现）**：独立 `enhancement-node/` Docker Compose 部署包，镜像/配置/数据分离，节点主动出站 HTTPS 注册到 Cloudflare 控制面；可随时下线/迁移/替换；不要求固定 IP 或云厂商专有服务。
- **部署向导（规划未实现）**：独立静态一次性向导，不保存 Token/Account ID/历史；日常更新优先 Workers Builds + Git 自动部署；部署向导不是运行依赖。
- **当前本地开发（已实现）**：Docker Compose PostgreSQL + pnpm/Turborepo 运行 API/Web/Worker/MCP 骨架；阶段 1 另提供本地 Wrangler Worker + Static Assets + 本地 D1（`pnpm worker:dev` / `pnpm d1:migrate:local`，状态在 `.wrangler/`）；均仅开发调试用途，不是第二套生产工作台。详见 `docs/deployment/README.md`。

## 长期约束

- 不引入微服务架构；模块必须是同一部署单元内的进程/运行时模块。
- 模块只通过 Core 的 `ModuleContext` 与 Service Token 交互；不直接依赖 Cloudflare 专有 API 或 Node 专有运行时。
- 前端始终在 Cloudflare；轻量核心不得依赖增强服务器；节点离线不得使 Core 模块启动失败或让任务无限等待。
- 长期约束：AI 使用用户自己的第三方 Provider API Key，不使用 Cloudflare AI；密钥不进前端明文、D1 明文、日志、任务消息，加密/隔离/脱敏/撤销。页面工具是浏览器隔离内容，不是 Native Tools；基本页面工具不依赖增强节点，页面工具/外部网页不得访问工作台 DOM/Session/Cookie/API Key 或内部敏感 API；sandbox 不等于网络防火墙，上传工具必须由服务端响应 CSP 默认拒绝外部网络/外部脚本/API/WebSocket，启动令牌只作短期只读单工具单版本资源凭证并逐请求校验，ZIP/上传内容由服务端重校验与限额；所有 CSP/令牌/ZIP/Workers Free 行为尚待实测。
- 能力模型：Module / Feature / Runtime Capability / Permission / Node Capability 分层判断；不把套餐/计费逻辑放入 Core；执行入口后端校验，不能只隐藏 UI。
- 不假设 PostgreSQL 与 D1 可互换，不假设 Workers 支持完整 Node 运行时；Repository 接口与方言独立 schema/migration；不设计过度通用 SQL 抽象。
- 节点身份、心跳、能力健康、任务租约分离；心跳成功不等于业务能力可用；任务有租约/超时/幂等，不无限等待。
- 所有外部输入 Zod 校验；数据库结构变更必须通过 Migration，历史 Migration 禁止修改。
- 私有配置和凭据只放在被 `.gitignore` 排除的 `local/` 或部署平台 Secret 中；禁止写入文档/仓库/日志/镜像。
- 未经用户确认，不自动执行 Git commit 和 push。

## 文档索引

- 专题文档：`README.md`、`docs/architecture/README.md`、`docs/architecture/cloudflare-only.md`（Cloudflare 轻量核心架构，文件名保留历史路径）、`docs/architecture/page-tools.md`（HTML 页面工具设计）、`docs/architecture/enhancement-nodes.md`、`docs/architecture/workbench-auth.md`、`docs/architecture/deployment-wizard.md`、`docs/architecture/mcp-v0.1.md`、`docs/database/README.md`、`docs/api/README.md`、`docs/modules/README.md`、`docs/deployment/README.md`。
- 长期项目记忆：本目录下 8 个文件（PROJECT / ARCHITECTURE / CORE / DATABASE / API / DECISIONS / PROGRESS / TASKS）。
