# 部署规划

> **状态说明（2026-12-18，阶段 C 部署向导 UI 更新）**：阶段 1 的 **Worker + Static Assets + D1 最小本地骨架**、阶段 2 的 **工作台密码登录、D1 Session、登录限流、API 默认拒绝认证与前端登录/退出**、阶段 3.1 的 **AI 模块 Workers 兼容修复与 Worker/Node 条件注册**、阶段 3.2 的 **AI 共享契约与受 Session 保护的 AI API/SSE 服务端**、阶段 3.3 的 **API Client AI 方法/独立 SSE Parser（离线测试）**、阶段 3.4 的 **工作台前端 AI 对话页面（Provider/模型选择、流式对话、停止与错误处理，内存对话无历史）**、**部署向导阶段 B 的本地一次性部署执行器**与**阶段 C 的独立静态向导 UI（`apps/deploy-wizard/static` + `src/ui`，由本地服务在 `127.0.0.1` 提供，严格 CSP、无第三方资源/浏览器存储）**已实现，并通过本地/Mock/jsdom 验证（阶段 2 另经真实浏览器与 Node 冒烟验证；阶段 3.2/3.4/部署向导使用本地 mock Provider/适配器/fake fetch，不调用真实 DeepSeek 或 Cloudflare API）；**未连接真实 Cloudflare 账号、未使用 Cloudflare API Token、未执行线上部署**。R2、页面工具运行时、增强节点脚本、AI Provider 密钥管理、聊天历史/持久化、部署向导真实账号/线上验证仍未实现；现有 Node.js + 本地 PostgreSQL 开发流程保留不变（Node 开发态认证使用内存存储）。
>
> 目标：**Cloudflare 轻量核心工作台**（前端始终在 Cloudflare、无需服务器）**+ 可选、可替换、可迁移的增强服务器节点**。两者不是两套独立系统；增强节点只是可插拔执行资源，离线不影响轻量核心。

> **2026-12-19 更新（首次上线优先）**：工作台内 AI Provider 配置（DeepSeek API Key 经 AES-256-GCM 加密存 D1、Settings 页面、动态解析与 env 回退）已实现；部署页不处理 AI API Key。首次上线最短路径为现有 Node CLI 部署向导（`pnpm --filter @ai-os/deploy-wizard start`，复用真实 `DeploymentExecutor`/Wrangler CLI/Cloudflare API/线上验证）；SEA EXE 仍为阶段 1 占位。本文中“未连接真实 Cloudflare/未执行线上部署”等为早期阶段记录；实际上线与线上登录/设置/AI 对话验证需用户手动执行并确认。
>
> **2026-12-19 更新（版本更新能力）**：部署向导新增独立「版本更新」入口（与首次部署入口并存，首次部署流程未改），基于 GitHub Releases 最新正式稳定版本、Release Manifest 差异对比与已校验 Release Bundle 执行更新；支持 Worker 后端、前端页面和 Static Assets、D1 数据库迁移组件选择、依赖/兼容性联动校验、更新前确认、逐组件结果与线上验证。更新流程不重建 D1、不重置密码、不覆盖或清除 Secrets/AI Key；仅 Mock/fake/本地测试验证，未执行真实 GitHub Release 更新或真实 Cloudflare 部署。

## 一、Cloudflare 轻量核心（阶段 1 本地骨架已实现，线上未部署）

```text
Browser
  │
  └─► Cloudflare Workers Static Assets（前端）
        │ /api/*
        └─► Cloudflare Workers + Hono（轻量核心 API）
              ├─► D1（轻量业务数据/配置/Session/节点与任务元数据/outbox）
              ├─► R2（文件/附件）
              ├─► KV（可选缓存，可丢弃）
              ├─► Cron Triggers（轻量周期任务）
              ├─► Queues（按需启用轻量异步任务）
              ├─► MCP HTTP Client/Server、外部用户自有 AI Provider
              ├─► 页面工具目录/元数据（D1）与静态资源（R2；独立来源运行时 Worker 提供，见 page-tools.md）
              └─► 增强节点控制面（节点出站连接）
```

| 组件           | 目标方案与边界                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Web            | Workers Static Assets，`apps/web/dist` 静态构建；**阶段 1 已配置本地静态资源、SPA fallback 与 `/api/*` Worker-first**；不托管到增强节点                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| API            | Workers + Hono；**阶段 1 已实现独立 Worker 入口**并复用 `createApp()`；**阶段 2 已接入认证中间件与登录/会话/登出路由**，其他业务 API 默认要求有效 Session（本地 workerd 验证）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| 数据           | D1（SQLite 方言）+ R2 为轻量版主存储；**阶段 1 已实现 D1 最小适配器/独立迁移目录与本地 D1 连接校验**；R2、KV、Vectorize/DO/Workflows/Queues 按需且尚未实现                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| AI             | 用户自己的 DeepSeek/OpenAI 等 Provider API Key，经 Worker 转发；**不使用 Cloudflare AI**；**阶段 3.1 已修复 AI 包 Workers 兼容并在组合根按配置条件注册 AI 模块**（`DEEPSEEK_API_KEY` 为 Worker Secret/本地 `.dev.vars` 或 Node env，不写入 `wrangler.jsonc` 普通 vars；未配置/无效配置跳过注册且健康保持 200）；**阶段 3.2 已实现受 Session 保护的 AI providers/models/chat（普通与 SSE）API**；**阶段 3.3 已实现 API Client AI 方法与独立 SSE Parser（离线测试）**；**阶段 3.4 已实现前端 AI 对话页面（经本地 mock Provider 浏览器验证）**；工作台内 DeepSeek API Key 已支持在“设置”页配置并 AES-GCM 加密存 D1（`0003_ai_provider_config.sql`；密钥由 `WORKBENCH_PASSWORD_HASH` 派生，哈希变更需重新填写；env `DEEPSEEK_API_KEY` 保留回退）；聊天历史持久化仍未实现 |
| 认证           | **阶段 2 已实现**（本地验证）：Workers Secret `WORKBENCH_PASSWORD_HASH`（PBKDF2-HMAC-SHA256，默认 10k 迭代，按本地 workerd 实测保守取值）；D1 `auth_sessions` 仅存 token 哈希 + 过期/撤销/`credential_version`；`__Host-ai_os_session` Cookie（HttpOnly/Secure/SameSite=Lax/Path=/）；D1 登录限流；Cloudflare Access 仍为可选外层设计                                                                                                                                                                                                                                                                                                                                                                                                                                |
| 增强节点控制面 | 节点注册/身份认证/能力快照/心跳/任务租约由 Cloudflare Worker + D1 提供；节点主动出站 HTTPS；节点离线只影响对应能力                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| 页面工具运行时 | 与工作台主来源分离的独立子域名/Worker 路由提供 R2 页面资源与安全头；不共享工作台 Session/Cookie；基本页面工具不依赖增强节点（设计见 `docs/architecture/page-tools.md`）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| 部署           | 一次性独立静态部署向导（阶段 B 本地执行器 + 阶段 C 静态 UI 已实现，不保存 Token/历史；首次上线使用现有 Node CLI 路径，SEA EXE 仍为阶段 1 占位）见 `deployment-wizard.md`；日常更新用 Workers Builds + Git                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

### 轻量核心密钥与配置

- Worker 绑定：阶段 1 已配置 D1 绑定 `DB`（数据库名 `personal-ai-os-db`，本地迁移目录 `packages/database/d1/migrations`）；R2 及按需 KV/Queues 等绑定后续阶段确认。
- 运行密钥通过 Cloudflare Secret 注入：`WORKBENCH_PASSWORD_HASH`、`DEEPSEEK_API_KEY`、数据加密主密钥（用于加密保存用户 Provider Key，如启用）等；真实值不写入文档/仓库/日志。`DEEPSEEK_API_KEY` 不得放进 `wrangler.jsonc` 普通 `vars`。
- Worker 组合根将显式字符串配置传给 Core `ModuleRegistry`；阶段 1 映射 `APP_VERSION`、`CORS_ORIGINS`、`LOG_LEVEL`；阶段 3.1 增加 `DEEPSEEK_API_KEY`、`DEEPSEEK_MODELS`、`DEEPSEEK_BASE_URL`、`AI_REQUEST_TIMEOUT_MS`、`AI_STREAM_IDLE_TIMEOUT_MS`、`AI_MAX_RETRIES`，仍不把 `env`/`DB`/`WORKBENCH_PASSWORD_HASH` 等绑定或 Secret 透传给模块；业务模块不直接依赖 Cloudflare 绑定。
- AI 配置由组合根复用 `inspectAiModuleConfig()` 分类：`DEEPSEEK_API_KEY` 与至少一个 `DEEPSEEK_MODELS` 均有效才注册 AI 模块；未配置记录非敏感状态；无效配置记录仅字段路径的脱敏 warn 并跳过模块，不影响启动与健康；日志脱敏配置已覆盖 `DEEPSEEK_API_KEY`（顶层与嵌套）。
- 本地 Cloudflare 开发使用根目录 `wrangler.jsonc` + `wrangler dev --local`；`.wrangler/`、`.dev.vars`、`.dev.vars.*` 已加入 `.gitignore`（保留无敏感信息的 `.dev.vars.example`）。Vectorize 无本地模拟，启用时需远程连接（官方说明）。
- 部署向导与日常工作台 Worker 隔离：向导 Token 不得进入工作台 Worker/绑定/日志；日常部署不需要在工作台保存高权限 Token。

### 阶段 1 已实现与本地验证（仅本地 workerd）

- **入口**：`apps/api/src/worker.ts` 标准 `fetch` 导出；复用 `createApp()` 与 Core `ModuleRegistry`；不导入 Node 专用 `index.ts`、`http-server.ts`、`version.ts`、`env.ts` 或 `ApiLifecycle`。
- **初始化**：每 isolate 初始化一次；并发请求共享同一初始化 Promise；初始化失败返回 `503` JSON envelope（`SERVICE_UNAVAILABLE`），后续请求可重试；不将请求级数据放入全局状态。
- **D1**：`packages/database/src/d1/client.ts` 提供 `createD1Client().checkConnection()`（`SELECT 1`）；PostgreSQL 适配器与 `drizzle/` 迁移保持不变；D1 迁移独立目录 `packages/database/d1/migrations/`（`0001_init.sql` 占位基线 + 阶段 2 `0002_auth.sql` 认证表 + 2026-12-19 `0003_ai_provider_config.sql` AI 配置密文表；无业务/文件表）。
- **静态资源**：根 `wrangler.jsonc` 指向 `apps/web/dist`，`run_worker_first: ["/api/*"]`、`not_found_handling: "single-page-application"`；已认证用户未知 `/api/*` 路由由 Hono 返回 JSON 404，未认证默认 401。
- **兼容性与最小修复**：`compatibility_date = "2026-01-01"`，未声明 `nodejs_compat`。实测 `@ai-os/core` 的 `dotenv` 入口与 `@ai-os/database` 的 PG 入口会污染 Worker 打包，因此新增 `@ai-os/core/runtime`（排除 env/dotenv）与 `@ai-os/database/d1` 子路径，并将 3 个模块元数据包的 `defineModule` 导入切到 `@ai-os/core/runtime`；pino 经 Wrangler 浏览器入口在本地 workerd 可初始化并输出日志；未修改 Core/AI/Tools 公共接口或 AI/Tools 内部实现。
- **本地命令**：`pnpm d1:migrate:local`、`pnpm worker:dev`、`pnpm worker:dry-run`；阶段 2 新增 `pnpm auth:hash-password`（离线生成 `WORKBENCH_PASSWORD_HASH`，写入 `.dev.vars` 或 Cloudflare Secret，不提交）。本地验证覆盖 Wrangler 启动、健康检查 200/503（含缺少 D1 绑定场景）、Static Assets 首页/刷新/资源、并发初始化与初始化失败重试；**均不代表线上 Cloudflare 部署验证**。

### 阶段 2 已实现与本地验证（密码登录与 Session，仅本地 workerd + 真实浏览器）

- **入口与配置**：`WORKBENCH_PASSWORD_HASH` 作为 Worker Secret（本地 `.dev.vars`，gitignored）；`SESSION_TTL_SECONDS` 可选（默认 604800 秒 = 7 天）；不映射到模块 env/日志。Node 本地入口 `apps/api/src/index.ts` 使用内存 Session/限流存储，未配置哈希时启动仅告警、登录返回 503。
- **API**：`POST /api/v1/auth/login`、`GET /api/v1/auth/session`、`POST /api/v1/auth/logout`；公开白名单仅 `GET /api/v1/system/health` 与上述登录相关接口 + `OPTIONS`，其余 `/api/v1/*` 默认要求 Session（401 JSON envelope）。成功登录设置 `__Host-ai_os_session`（`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age`，无 Domain）；登出/无效 Session 清除；认证路径 `Cache-Control: no-store`。
- **D1**：`0002_auth.sql` 创建 `auth_sessions`（token 哈希、过期、撤销、credential_version）与 `auth_login_limits`；Worker 组合根用 `@ai-os/auth` 的 D1 stores；Node 组合根用内存 stores。
- **限流**：默认 15 分钟窗口最多 5 次失败，第 5 次失败锁 15 分钟并返回 `429` + `Retry-After`；锁定期间正确密码也返回 429；成功登录重置。
- **PBKDF2 迭代实测**：本地 workerd 下 100k 迭代登录请求增加约 38ms（总约 50ms），可能超过 Workers Free 10ms CPU 预算；10k 迭代增加约 4–6ms（总约 15–20ms，含 D1/HTTP），故默认采用 10,000，哈希格式记录迭代次数可后续调整。**线上 Workers CPU 未实测。**
- **本地 workerd 集成验证**（真实本地 D1）：健康公开 200、未认证业务 API 401、错误密码 401、正确密码 200 且 Cookie 属性正确、`Cache-Control: no-store`、Session 查询 200、已认证未知 API 404、登出清 Cookie 且旧 token 401、5 次失败后 429 + `Retry-After: 900`、锁定期间正确密码 429、`SESSION_TTL_SECONDS=2` 登录后立即 200/3 秒后 401 并清 Cookie、停止并重启 Wrangler 后旧 Cookie 仍 200（D1 跨 isolate/重启持久化）、更新 `.dev.vars` 哈希并重启后旧 Cookie 401/旧密码 401/新密码 200。
- **真实浏览器验证**（本机 Edge，`http://localhost:8787`）：未登录显示登录页；错误密码显示统一提示；正确密码进入工作台；刷新后保持登录；`document.cookie` 为空（HttpOnly 生效）；未新增 localStorage/sessionStorage token（页面原本已有无关扩展键，数量未变）；点击退出返回登录页且随后 `/auth/session` 与业务 API 均 401；`SESSION_TTL_SECONDS=2` 下过期触发 `focus` 检查后自动返回登录页（`/auth/session` 401）。
- **Node 本地入口冒烟**：在 PostgreSQL 不可达（健康 503 degraded）情况下，使用内存存储完成登录 200（设置相同 Cookie 属性）/Session 200/登出 200/登出后 Session 401；原有 Node/PG 启动与健康流程保持不变。
- **未实现/未验证**：线上 Cloudflare 部署与 Free CPU 实测、过期 Session/限流行 Cron 清理、独立 CSRF Token/Origin 写校验中间件、空闲 Session 过期/滑动续期、Provider 密钥管理、R2、部署向导、页面工具与增强节点。

### 阶段 3.1 已实现与本地验证（AI 模块 Workers 兼容与条件注册，仅本地 workerd/Node）

- **包修复**：`@ai-os/ai` 的 `service.ts` 移除 `node:crypto`，改用 Web Crypto `globalThis.crypto.randomUUID()`；`module.ts` 改用 `@ai-os/core/runtime`；导出 `inspectAiModuleConfig()` 复用现有 `aiModuleConfigSchema` 分类 `unconfigured`/`configured`/`invalid`；未修改 `AiService`/DeepSeek 逻辑、未新增第三方依赖、未启用 `nodejs_compat`。
- **Worker 配置接入**：`WorkerEnv`/`toModuleEnv()` 允许 6 个 AI 字段，仍排除 `WORKBENCH_PASSWORD_HASH`、`DB`、未映射 env；`.dev.vars.example`/`.env.example` 增加 AI 占位注释（无真实密钥），`wrangler.jsonc` 未加入密钥。
- **条件注册与健康隔离**：Worker 与 Node 组合根仅在配置完整有效时注册 AI 模块，通过 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 解析并预留 `AiService`；未配置/无效配置不注册 AI 模块、记录脱敏状态/警告、基础健康保持正常；已注册 AI 模块保持自身健康；未修改 Core 公共接口或全局健康语义。
- **本地验证**：`pnpm worker:dry-run` 成功（969.35 KiB / gzip 164.00 KiB），bundle 无 `node:crypto`/`dotenv`/PG；本地 workerd（真实本地 D1）验证未配置健康 200/无 `ai`、完整配置健康 200 且 `ai: "ok"`、无效配置健康 200/跳过 AI 且日志仅字段路径；Node 入口以相同三种配置冒烟验证（PostgreSQL 不可达时健康 503 仅因 database，模块注册符合预期）；未配置/无效配置日志与构建产物不含测试 Key；`packages/ai` 66 项（含原有 63 项）、API 39 项等全仓 286 项测试通过。**未线上部署、未实测 Workers Free CPU/SSE、未实现 AI API/SSE/前端聊天与 D1 加密密钥管理。**

### 阶段 3.2 已实现与本地验证（AI API 与共享契约，本地 mock/workerd/Node）

- **共享契约**：`packages/shared/src/ai.ts` 提供 Provider/模型列表、chat 请求/非流式响应与 SSE start/delta/usage/done/error Zod schema/类型；默认限制 50 消息/16000 字符/合计 64000 字符/请求体 128 KiB；无聊天历史/DB 迁移。
- **API**：`GET /api/v1/ai/providers`、`GET /api/v1/ai/models`、`POST /api/v1/ai/chat` 全部沿用现有 Session 中间件与白名单；无 `AiService` 时列表 200 `configured:false`、聊天 503；普通调用 `complete()` 安全投影；流式先取首个事件再决定 SSE/JSON，按 `start`→`delta`*→`usage`→`done` 输出，流中错误 `error` 无 `done`，服务器断开/客户端取消停止写入并取消上游；API 适配层完成 `AiError` 安全映射与有限 `Retry-After`，不记录 `AiError.cause`。
- **Workers 修复**：本地 workerd 冒烟发现 `packages/ai/src/service.ts` 长期 `AbortController` 跨请求 I/O 错误，已改为每请求 `AbortController` + 活动条目取消，不改 Provider 业务逻辑/公共接口。
- **验证边界**：shared 16 项（AI 6 项）、API 63 项/6 文件（AI 24 项）、AI 66 项，全仓 316 项/35 文件通过；本地 workerd + mock Provider 与 Node HTTP + mock Provider 冒烟验证登录 Cookie、providers/models、普通/SSE 输出及无测试 Key 泄漏；**均为 mock/fake，不是真实 DeepSeek/真实 Provider 验证；未线上部署、未实测 Workers Free CPU/SSE**。

### 免费额度前提

轻量核心不要求 Cloudflare 付费套餐、不要求服务器；设计以 Workers Free（100k 请求/天、10ms CPU/调用）、D1 Free（5M 行读/天、100k 写/天、5GB、单库 500MB）、R2 Free（10GB、1M Class A、10M Class B/月）、KV 可选（100k 读/1k 写/天）、Queues 按需（10k 操作/天）、Cron Free 5 个触发器为预算基线。接近额度时按 `docs/architecture/cloudflare-only.md` 的降级策略限流/分页/暂停非关键功能，**不把请求转交增强服务器，也不要求升级套餐才能使用轻量核心**；不承诺免费额度无限。

## 二、增强服务器节点（可选、可移植）

详细架构、注册/认证/心跳/任务协议、能力模型与数据迁移见 [`docs/architecture/enhancement-nodes.md`](../architecture/enhancement-nodes.md)。

- 技术：Node.js + TypeScript + Docker Compose；浏览器自动化/MCP stdio/子进程/本地系统工具/大规模解析/批 Embedding 等按需启用；本地 PostgreSQL/Redis/文件系统仅在节点自身需要时使用。
- 不托管前端，不复制完整工作台；与 Cloudflare 共享 Core/Tools/AI/业务模块契约（节点工具以普通 ToolDefinition/任务适配器接入）。
- 部署包目标结构（**尚未创建**）：

```text
enhancement-node/
  docker-compose.yml
  .env.example
  config/
  data/
  backups/
  scripts/{install,upgrade,backup,restore,migrate}.sh
  README.md
```

- 镜像与持久数据分离；配置/密钥与镜像分离（Docker secrets/权限受限文件，不写仓库/镜像）；数据目录可独立备份；不依赖固定 IP 或云厂商专有服务；节点通过 HTTPS 主动出站到 Cloudflare 控制面，可部署在 NAT/防火墙后。
- 迁移/更换服务器：旧节点 drain → 备份必要数据/配置（备份加密）→ 新服务器安装 Docker → 部署部署包 → 恢复必要数据 → 用新一次性注册令牌生成新节点身份/Ed25519 密钥 → 连接控制面并验证能力健康 → 切换任务 → 禁用/注销旧节点。Cloudflare 轻量核心全程不受影响。
- 必须保留在 Cloudflare 的数据：认证/Session、个人配置、收藏夹、文件元数据、权限、Provider Key 密文/元数据、节点与任务权威状态/结果；节点只存执行临时文件、缓存、必要执行状态/检查点及敏感浏览器 profile（需备份和权限策略）。详见数据库文档。
- 升级/回滚：节点进入 `upgrading`/drain → 备份 → 切换固定版本镜像 → 执行迁移/健康预检 → 恢复调度；失败回滚旧镜像 + 备份；具体脚本待实现与测试。

## 三、当前本地开发环境（已实现，保留用于开发调试）

| 组件                   | 方式                                                                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PostgreSQL + pgvector  | 根目录 `docker-compose.yml`，`pnpm docker:db:up`                                                                                                                                                                      |
| API                    | `pnpm dev:api` / `pnpm --filter @ai-os/api build && node apps/api/dist/index.js`（Node 本地入口）                                                                                                                     |
| Web                    | `pnpm dev:web` / `pnpm --filter @ai-os/web build` 产出 `apps/web/dist`                                                                                                                                                |
| Cloudflare Worker 本地 | `pnpm auth:hash-password` 生成哈希写入 `.dev.vars` → `pnpm d1:migrate:local`（本地 D1，含 `0002_auth`）→ `pnpm worker:dev`（Wrangler 本地 workerd + Static Assets，默认 `http://localhost:8787`）；仅本地验证，不上传 |
| Worker                 | `apps/worker` 仅启动骨架，任务引擎尚未接入；不属于 Cloudflare 轻量核心必需进程                                                                                                                                        |
| MCP Server             | `apps/mcp-server` Node stdio 最小骨架；未来属于节点 `mcp.stdio` 能力/可选 Node 工具，非轻量核心必需                                                                                                                   |

本地 PostgreSQL 代码是开发/可选适配器，保留现有 Migration 工作流；不构成 Cloudflare 轻量核心或增强节点必须使用 PostgreSQL。Hyperdrive 不作为轻量核心依赖；增强节点如使用 PostgreSQL 由节点本地/自带数据库管理，不要求 Workers 连接外部 PG。

## 四、部署前检查清单（当前可用部分）

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm lint
pnpm format:check
```

当前数据库迁移分为两条独立链路：本地/Node PostgreSQL 使用 `pnpm db:migrate`；本地 Cloudflare D1 使用 `pnpm d1:migrate:local`（`wrangler.jsonc` 指向 `packages/database/d1/migrations`）。Worker 入口、Static Assets、D1 适配器/本地迁移、阶段 2 密码登录/Session/限流/前端登录退出、阶段 3.1 AI 模块 Workers 兼容与条件注册、阶段 3.2 AI API/SSE 服务端、阶段 3.3 API Client AI/SSE 解析、阶段 3.4 前端 AI 对话页面、部署向导阶段 B 本地一次性部署执行器与阶段 C 独立静态向导 UI（`apps/deploy-wizard`，Mock/jsdom/fake fetch 与本地服务测试）已实现并仅在本地/Mock 验证（workerd、Node mock 冒烟、阶段 2/3.4 真实浏览器；阶段 3.3 为离线单元测试；部署向导不调用真实 Cloudflare/Wrangler/DeepSeek）；R2、Provider 密钥加密、部署向导真实账号/线上验证、页面工具运行时与独立来源、增强节点部署包、聊天历史/持久化、真实 Provider 验证、Workers Builds 配置及线上 Cloudflare 部署均未实现/未执行；实施前需按官方文档重新核对限额、权限与 API 行为。

## 五、Windows 独立部署器发布流水线（阶段 2，未实际触发）

- `.github/workflows/release.yml`：仅 Windows `windows-latest`、`push` 正式稳定 tag `vX.Y.Z`、仓库限定 `Tomori77/AI-Workbench`、仅 `GITHUB_TOKEN`；校验 tag/根版本一致，构建 Worker dry-run、Web 静态资源、迁移、SEA `deploy-wizard.exe`，产出 `deploy-manifest.json`、`checksums.txt`、`personal-ai-os-<version>-bundle.zip`、`deploy-wizard.exe`，通过 `gh release create` 创建 `draft=false`、`prerelease=false` 的正式 Release。
- 下载/校验实现位于 `apps/deploy-wizard/src/release/`：固定仓库、HTTPS + GitHub 官方资产域逐跳重定向校验、Manifest/ZIP/EXE SHA-256、严格 ZIP 解包（路径穿越/绝对路径/符号链接/重复/缺失/多余/超限拒绝）；Manifest 支持多 Worker 模块并记录 `main_module`；不写入任何 Token/Account ID/密码/哈希/AI Key。
- 后续设计约束：Secret 更新继承使用当前正式 Deployment 的实际 Version ID（非 `latest`）；D1 REST 批量事务原子性尚未验证（阶段 3 验证）；迁移采用 Expand/Contract；阶段 2 未实现 Cloudflare 直接部署、D1 migration runner、Worker Versions/Deployments API。未实际推送 tag/触发 Actions/发布 Release。

## 六、首次上线最短路径（2026-12-19）

当前目标：先让个人工作台在线可用，不等待完整部署器/Cloudflare 直接 REST API/复杂更新系统。

1. 本地准备：`pnpm install` → `pnpm build`。
2. 启动现有 Node CLI 部署向导：`pnpm --filter @ai-os/deploy-wizard start`，打开终端输出的 `http://127.0.0.1:<port>/`（不要使用仍为阶段 1 占位的 SEA EXE 执行部署）。
3. 在部署页手动输入 Cloudflare Account ID、临时最小权限 API Token（Workers Scripts Edit、D1 Edit、Account Settings Read）和现有工作台密码；部署页不填写 AI API Key。
4. 预检/计划阶段核对同名 Worker（默认更新）与同名 D1（默认复用，不删除/不重建，保留已有数据），勾选确认后执行部署；部署流程会构建、应用远程 D1 迁移（含 `0003_ai_provider_config.sql`）、部署 Worker/Static Assets、写入 `WORKBENCH_PASSWORD_HASH` 并执行线上验证。
5. 打开返回的 workers.dev 地址：用现有工作台密码登录 → 系统状态页确认健康检查与数据库正常 → 进入“设置”填写 DeepSeek API Key/Base URL/模型并保存 → 进入“AI 对话”验证对话 → 刷新页面/重新登录确认 Session、D1 数据与 AI 配置仍正常。
6. 部署完成后撤销临时 Cloudflare API Token；不把 Token、Account ID、密码、密码哈希或 AI API Key 写入文档/仓库/日志。

## 七、版本更新（2026-12-19，本地/Mock 实现，未执行真实更新）

- **入口与边界**：部署器页保留「首次部署」入口，并新增独立「版本更新」入口；更新不执行本地构建、不重建/删除 D1、不重置工作台密码、不写入或清除 Secrets/AI Key、不修改未选中组件、不执行 Git 操作。
- **版本与发布说明**：读取当前已部署版本（Worker `/api/v1/system/health` 的 `version`）与 GitHub Releases 最新正式稳定版本（`draft=false`、`prerelease=false`、`vX.Y.Z` 且资产/commit 校验通过）；更高版本才生成更新计划，同版本或更低版本只提示无需更新/不降级；显示目标 Release Notes（纯文本、有界）。
- **组件变化判定**：按当前版本与目标版本 Release Manifest 对比 Worker 模块/配置、Static Assets 文件/配置、迁移文件/哈希，不按版本号推断；未变化组件显示「无需更新」；当前版本 Manifest 不可用时将目标版本包含的组件按已变化处理并提示无法证明未变化。
- **组件与依赖规则**：组件为 `worker`（Worker 后端）、`assets`（前端页面和 Static Assets）、`migrations`（D1 数据库迁移）。Worker 与 Static Assets 由同一次 Wrangler deploy 原子发布，变化时必须同时选择；若应用代码与迁移同时变化，所有已变化组件自动标记为必需并必须一起更新；仅迁移变化时可单独选择迁移；空选择、选择未变化/未知组件、缺少必需或联动组件、只更新应用不更新迁移或只更新迁移不更新应用均被拒绝（`UPDATE_SELECTION_INVALID` / `UPDATE_INCOMPATIBLE`）。
- **执行与保护**：更新计划包含当前/目标版本、Release Notes、已选/必须同步组件、操作/不操作清单、迁移 SQL 预览与影响；用户显式确认后执行，顺序为（若选择）远程 D1 迁移 → 使用已校验 Release Bundle 部署 Worker/Static Assets → 线上验证 → 读取最终版本。迁移仅在目标版本存在待执行迁移且依赖选择通过时运行；Release 部署临时配置使用 `no_bundle: true` 与 `keep_vars: true` 以保留现有 Worker Secrets，不调用 Secret 写入、不创建/重建 D1。
- **结果与安全**：逐组件返回 `updated`（已更新）/`no-update`（无需更新）/`skipped`（已跳过）/`failed`（更新失败）、最终版本、线上验证逐项检查与失败原因；本地 API 为 `/api/update/plan`、`/api/update/execute`、`/api/update/cancel`，沿用本地访问 Token/Origin 校验、内存持有敏感输入、取消/pagehide 清理；不新增浏览器存储或第三方资源。
- **验证与限制**：部署向导 `typecheck`、`build`、目标 ESLint/Prettier 通过；16 个测试文件/129 项测试通过（新增/扩展 `update-plan`、`github-release`、`wrangler-cli`、`executor`、`local-server`、`ui` 及测试夹具）。未执行真实 GitHub Release 拉取、真实 Cloudflare 更新、真实线上验证或 Git add/commit/push。
