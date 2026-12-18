# Personal AI OS

个人 AI 工作台（Personal AI OS）— 采用模块化单体（Modular Monolith）架构，所有业务功能基于 Core Framework 扩展。

> **当前阶段：V0.1 基础工程 + Core V0.1/V0.2 + AI Provider V0.1 + Tool Registry V0.1 + Cloudflare 轻量核心阶段 1（Worker/Static Assets/D1 本地骨架）+ 阶段 2（工作台密码登录与 Session）+ 阶段 3.1（AI 模块 Workers 兼容与条件注册）+ 阶段 3.2（AI API 与 SSE 服务端）+ 阶段 3.3（API Client 与 SSE Parser）+ 阶段 3.4（AI 对话前端及收尾修复）+ 部署向导阶段 B（本地一次性部署执行器及 Mock 适配器）+ 部署向导阶段 C（独立静态向导 UI，jsdom/fake 与本地服务测试）均已实现并完成本地/Mock 验证**。Core 模块系统与 API 生命周期已接入；AI Provider 与 Tool Registry 已在能力包实现；**工作台密码登录、D1 Session、登录限流、默认拒绝认证中间件、前端登录/退出、受 Session 保护的 AI providers/models/chat（普通与 SSE）、`@ai-os/api-client` 的 AI 方法与独立 SSE Parser，以及工作台内 AI 对话页面（Provider/模型选择、流式输出、停止生成、安全文本/代码块展示、仅页面内存保存）均已实现**。部署向导在 `apps/deploy-wizard` 实现仅监听 `127.0.0.1` 的本地一次性执行器、固定 Cloudflare API/Wrangler/线上验证端口、独立静态向导 UI（预检、审批确认、进度/结果、取消、敏感输入清理）与 Mock/本地测试。所有验证仅限本地单元/组件测试、本地 `wrangler dev --local`/workerd、Node mock、jsdom/fake 及本地 mock Provider 浏览器验证，**未调用真实 DeepSeek API、未连接真实 Cloudflare 账号、未使用 Cloudflare API Token、未执行线上部署**；业务模块（`modules/*` 仍仅元数据）、聊天历史/持久化、AI Provider API Key 加密管理、R2、Page Tools、增强节点与部署向导真实账号/线上验证尚未实现。

## 技术栈

| 层次         | 技术                                                                                                                                                                                                                                     |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 语言         | TypeScript（strict，锁定 6.0.3 以兼容 typescript-eslint）                                                                                                                                                                                |
| 前端         | React 19 + Vite + Tailwind CSS v4 + shadcn/ui                                                                                                                                                                                            |
| 后端         | Hono 5（Node.js 本地开发入口 + Cloudflare Workers 独立入口；阶段 1–3.4 本地已实现，线上未部署）                                                                                                                                          |
| 数据库       | 轻量核心：Cloudflare D1 + R2 为主（阶段 1 已实现 D1 适配器/本地迁移；阶段 2 新增 `auth_sessions`/`auth_login_limits` 迁移；R2、KV、Vectorize 未实现）；本地开发：PostgreSQL 17 + pgvector（Drizzle + `pg`；Node 开发态认证使用内存存储） |
| 工程化       | pnpm workspace + Turborepo、ESLint 9 flat config、Prettier、Vitest、Wrangler（本地 dev/dry-run）                                                                                                                                         |
| 后续阶段接入 | AI Provider 密钥安全、MCP TypeScript SDK、可移植增强节点（Docker Compose）、Cloudflare Workers Builds / 部署向导真实账号与线上验证（阶段 B 执行器与阶段 C 静态 UI 已实现）                                                               |

## 目录结构

```text
apps/
  web/          React + Vite 前端（登录页 + 系统状态页 + AI 对话页）
  api/          Hono API 服务（/api/v1；Node 本地入口 + Cloudflare Worker 入口）
  deploy-wizard/ 一次性本地部署向导（阶段 B 执行器 + 阶段 C 独立静态 UI：127.0.0.1 本地 HTTP、固定 Cloudflare/Wrangler/验证端口；无真实账号/线上部署）
  worker/       后台任务进程骨架（任务引擎后续接入）
  mcp-server/   MCP Server（stdio 最小骨架，未注册工具）
packages/
  core/         Core Framework：错误模型、环境校验、模块系统、服务容器（`runtime` 子路径供 Worker 使用）
  database/     Drizzle ORM 客户端、schema 入口、PostgreSQL Migration、D1 最小适配器与独立 D1 Migration
  shared/       共享常量、Zod schema 与类型
  api-client/   类型化 API 客户端
  logger/       pino 结构化日志（敏感字段脱敏）
  auth/         密码认证能力包（PBKDF2 哈希、Session 校验/撤销、D1/内存存储、登录限流）
  ai/           AI Provider 能力包（V0.1：AiService、DeepSeek、流式、超时/取消/重试、用量、Core Module；使用用户自己的 Provider Key）
  tools/        Tool Registry 能力包（V0.1：Registry、Executor、ToolService、Core Module）
  mcp/          占位包（规划：MCP 核心 + 轻量核心 HTTP 适配器 + 节点/可选 Node stdio 子路径）
  tasks/        占位包（规划：运行时无关 Task Engine；轻量核心按需 Queues/Cron，增强节点执行长任务）
  storage/      占位包（规划：对象存储接口 + R2 适配器）
modules/
  dashboard/    模块元数据骨架
  ai-chat/      模块元数据骨架
  settings/     模块元数据骨架
docs/
  architecture/ 架构设计
  database/     数据库与 Migration
  api/          API 规范
  modules/      模块开发规范
  deployment/   部署规划（阶段 1 本地骨架 + Cloudflare 轻量核心/增强节点设计）
wrangler.jsonc  Cloudflare Worker、Static Assets 与本地 D1 配置（阶段 1）
```

> **总体架构**：**Cloudflare 轻量核心工作台 + 可选、可替换、可迁移的服务器增强节点**。前端始终部署在 Cloudflare；认证、收藏夹、文件、基础工具、HTML 页面工具（隔离 iframe 容器，非 Native Tools）、AI（用户自己的第三方 Provider Key，不使用 Cloudflare AI）、MCP HTTP 与轻量定时任务均可完全在 Cloudflare 独立运行，不依赖 VPS/4C4G/Node 常驻进程/PostgreSQL 守护进程；增强节点只承载复杂 Agent、浏览器自动化、MCP stdio、长任务、大规模处理等能力，离线不影响轻量核心。当前可运行代码包含 Node.js + 本地 PostgreSQL 开发流程，以及**仅在本地验证的 Cloudflare 轻量核心：Worker + Static Assets + D1 + 密码认证/Session + AI API/SSE + API Client + 前端 AI 对话页面**；另有**已用 Mock 验证的部署向导阶段 B 本地一次性执行器**（无 UI、无真实账号/线上部署）；认证与 AI API/SSE 经本地 workerd/Node mock 验证，前端 AI 对话经本地 mock Provider 浏览器验证，未调用真实 DeepSeek API、未连接真实 Cloudflare 账号、未执行线上部署；聊天历史/持久化、AI Provider API Key 加密管理、R2、页面工具、增强节点、部署向导 UI 与真实账号验证等仍未实现。详见 [Cloudflare 轻量核心架构](docs/architecture/cloudflare-only.md)、[HTML 页面工具设计](docs/architecture/page-tools.md)、[增强节点架构](docs/architecture/enhancement-nodes.md)、[认证与密钥安全](docs/architecture/workbench-auth.md)、[一次性静态部署向导](docs/architecture/deployment-wizard.md)。

## 环境要求

- Node.js >= 22（已验证：v24.18.1）
- pnpm 10（已验证：10.16.1）
- Docker + Docker Compose（本地 PostgreSQL）
- Git Bash / 任意 POSIX 风格 shell（Windows 下推荐 Git Bash）

## 快速开始

```bash
# 1. 安装依赖
pnpm install

# 2. 准备本地环境变量（放在 gitignored 的 local/ 目录）
mkdir -p local && cp .env.example local/.env

# 3. 生成工作台密码哈希并填入 local/.env 的 WORKBENCH_PASSWORD_HASH
pnpm auth:hash-password
# 未配置哈希时服务仍可启动，但登录接口返回 503（认证不可用）

# 4. 启动 PostgreSQL + pgvector
pnpm docker:db:up

# 5. 执行数据库 Migration（启用 pgvector 扩展）
pnpm db:migrate

# 6. （可选）验证数据库连接与 pgvector 状态
pnpm db:check

# 7. 启动开发环境（web + api + worker + mcp-server + 包 watcher）
pnpm dev
```

启动后：

- Web：<http://localhost:5173>
- API 健康检查：<http://localhost:3001/api/v1/system/health>
- Web 开发服务器已将 `/api` 代理到 `http://localhost:3001`

也可以分开启动：

```bash
pnpm dev:api   # 仅 API（自动先构建依赖包）
pnpm dev:web   # 仅 Web（自动先构建依赖包）
```

## Cloudflare 轻量核心本地骨架（阶段 1 + 阶段 2 认证 + 阶段 3.2 AI API + 阶段 3.3 API Client/SSE + 阶段 3.4 前端 AI 对话）

阶段 1 建立 Worker/Static Assets/D1 骨架；阶段 2 在其上实现工作台密码登录与 Session；阶段 3.1/3.2 完成 AI 模块 Workers 兼容、条件注册与受 Session 保护的 AI providers/models/chat（普通与 SSE）服务端 API；阶段 3.3 完成 `@ai-os/api-client` 的 AI 方法与独立 SSE 解析器；阶段 3.4 在工作台 Web 前端接入 AI 对话页面（Provider/模型选择、流式输出、停止生成、安全文本/代码块展示与错误处理，对话仅保存在页面内存），并完成收尾修复；部署向导阶段 B 实现 `apps/deploy-wizard` 本地一次性执行器，阶段 C 接入独立静态向导 UI（仅 `127.0.0.1` 本地服务、严格 CSP、密码输入、预检计划与同名资源审批确认、进度/结果、失败阶段映射、取消与敏感输入清理，jsdom/fake 与本地服务测试）。**聊天历史/持久化、AI Provider API Key 加密管理、R2、Page Tools、增强节点、部署向导真实账号/线上验证尚未实现**；原有 Node.js + PostgreSQL 开发流程保留：

- **Worker 入口**：`apps/api/src/worker.ts` 标准 `fetch` 导出，复用 `createApp()` 与 Core `ModuleRegistry`；显式映射字符串配置，每 isolate 初始化一次，并发请求共享初始化 Promise；初始化失败返回 503 JSON envelope 并允许后续请求重试。阶段 3.1 起模块 env 白名单包含 AI 配置字段（`DEEPSEEK_API_KEY`/`DEEPSEEK_MODELS`/`DEEPSEEK_BASE_URL`/`AI_REQUEST_TIMEOUT_MS`/`AI_STREAM_IDLE_TIMEOUT_MS`/`AI_MAX_RETRIES`），仍排除 `WORKBENCH_PASSWORD_HASH` 与 D1 `DB` 绑定；仅配置完整有效时注册 AI 模块，未配置/无效配置跳过注册且健康检查保持 200。
- **认证（阶段 2）**：`POST /api/v1/auth/login`、`GET /api/v1/auth/session`、`POST /api/v1/auth/logout`；`WORKBENCH_PASSWORD_HASH` 通过 Workers Secret（本地 `.dev.vars`）注入；Worker 使用 D1 存储 Session（仅存 token 哈希）与登录限流；Cookie 为 `__Host-ai_os_session`（`HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/`、`Max-Age`，无 `Domain`）；除健康检查与登录相关接口外的 `/api/v1/*` 默认要求有效 Session，未认证返回 401 envelope。
- **AI API（阶段 3.2）**：`GET /api/v1/ai/providers`、`GET /api/v1/ai/models`、`POST /api/v1/ai/chat`（`stream:false` 普通 / `stream:true` SSE）；全部受现有 Session 保护，公开白名单不变；未配置 AI 时列表 200 `configured:false`、聊天 503 `SERVICE_UNAVAILABLE`；请求限制与错误映射/安全投影/取消路径见 `docs/api/README.md`；无聊天历史/DB 迁移。
- **API Client AI/SSE（阶段 3.3）**：`client.ai.providers()`、`models()`、`chat()`、`streamChat()`（`AsyncIterable<AiSseEvent>`），复用 shared 类型与现有 `credentials: "include"`/错误 envelope；独立通用 SSE Parser 处理任意 chunk、CRLF/LF、字段/注释/多行 data/UTF-8/EOF/reader 异常，支持 `AbortSignal` 取消与资源释放；错误分类与用法见 `docs/api/README.md`。
- **前端 AI 对话（阶段 3.4）**：已登录工作台通过顶部导航在“系统状态 / AI 对话”间切换；AI 页面经 `apiClient.ai` 加载 Provider/模型并默认选择首个支持流式的模型，使用 `streamChat()` 流式展示回复，支持停止生成、错误/断线保留已生成内容、未配置/加载失败空状态与重试；发送前按 Shared 字符与请求体字节限制（`maxRequestBytes`，按实际 JSON UTF-8 字节）校验，退出登录立即卸载工作台并取消活动请求；历史消息使用 `React.memo` 与解析缓存减少流式更新开销；Session 失效仅由工作台 HTTP 401 触发回登录页；对话仅保存在当前页面内存，不写入 `localStorage`/`sessionStorage`/IndexedDB，无聊天历史持久化。
- **D1 适配器与迁移**：`@ai-os/database/d1` 的 `createD1Client().checkConnection()` 执行 `SELECT 1`；迁移独立位于 `packages/database/d1/migrations/`（`0001_init.sql` 基线、`0002_auth.sql` 创建 `auth_sessions` 与 `auth_login_limits`），PostgreSQL 适配器与 `drizzle/` 迁移保持不变。
- **Static Assets**：根目录 `wrangler.jsonc` 将 `apps/web/dist` 作为静态资源；`/api/*` 先交给 Worker，普通页面使用 SPA fallback；不存在的 API 路由未认证返回 401，已认证返回 JSON 404。
- **运行时配置**：`compatibility_date = "2026-01-01"`，未启用 `nodejs_compat`；D1 绑定名为 `DB`；本地变量通过 `wrangler.jsonc` 的 `vars` 或 `.dev.vars` 提供（`.dev.vars`/`.dev.vars.*` 已忽略，模板 `.dev.vars.example`）。

```bash
pnpm install
pnpm auth:hash-password  # 交互式生成哈希，粘贴到 .dev.vars 的 WORKBENCH_PASSWORD_HASH
pnpm d1:migrate:local   # 应用本地 D1 迁移（含 0002_auth；状态写入 .wrangler/，已忽略）
pnpm worker:dev         # 构建 workspace 后启动本地 Worker + Static Assets（默认 http://localhost:8787）
pnpm worker:dry-run     # 仅本地编译 Worker bundle，不上传
```

本地访问 <http://localhost:8787>，未登录显示工作台登录页；健康检查 <http://localhost:8787/api/v1/system/health> 保持公开。**上述验证仅限本地 `wrangler dev --local` / workerd 与真实浏览器，未连接真实 Cloudflare 账号、未使用 Cloudflare API Token、未执行线上部署。**

Node.js 本地入口使用内存 Session/限流存储（重启后登录态丢失，仅用于本地开发/测试）；Worker 入口使用 D1 以支持跨 isolate 共享登录态。

## 环境变量

统一模板见 [`.env.example`](.env.example)，本地复制为 `local/.env`（`local/` 目录已加入 `.gitignore`，用于存放本地环境变量、数据库凭据等私有信息，**禁止提交**）。环境变量加载优先级：`local/.env` > 根目录 `.env` > 应用目录 `.env`。

| 变量                                                  | 默认值                                                       | 说明                                                                                                   |
| ----------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------ |
| `NODE_ENV`                                            | `development`                                                | 运行环境：`development` / `test` / `production`                                                        |
| `LOG_LEVEL`                                           | `info`（模板中为 `debug`）                                   | pino 日志级别                                                                                          |
| `API_HOST`                                            | `0.0.0.0`                                                    | API 监听地址                                                                                           |
| `API_PORT`                                            | `3001`                                                       | API 监听端口                                                                                           |
| `CORS_ORIGINS`                                        | `http://localhost:5173`                                      | 允许的浏览器来源，逗号分隔                                                                             |
| `WORKBENCH_PASSWORD_HASH`                             | 无（未配置时登录接口返回 503）                               | 工作台密码 PBKDF2 哈希；本地放 gitignored 配置，线上用 Workers Secret                                  |
| `SESSION_TTL_SECONDS`                                 | Worker 默认 `604800`（7 天）                                 | Worker Session 绝对过期秒数（可选，本地测试覆盖用）；Node 入口当前未接入该变量                         |
| `DEEPSEEK_API_KEY`                                    | 无（未配置时跳过 AI 模块注册）                               | DeepSeek API Key；Worker Secret / `.dev.vars` / Node `local/.env`，禁止写入 `wrangler.jsonc` 普通 vars |
| `DEEPSEEK_MODELS`                                     | 无（未配置/空数组时跳过 AI 模块注册）                        | 模型定义 JSON 数组（`id` + `capabilities` 等），格式见 `packages/ai/README.md`                         |
| `DEEPSEEK_BASE_URL`                                   | `https://api.deepseek.com`（Provider 默认）                  | DeepSeek 兼容基础地址（http/https）                                                                    |
| `AI_REQUEST_TIMEOUT_MS` / `AI_STREAM_IDLE_TIMEOUT_MS` | `30000`                                                      | AI 请求/首包超时与流式空闲超时（毫秒）                                                                 |
| `AI_MAX_RETRIES`                                      | `2`                                                          | AI 最大重试次数（总尝试次数为 `maxRetries + 1`）                                                       |
| `DATABASE_URL`                                        | `postgresql://ai_os:ai_os_dev_password@localhost:5432/ai_os` | PostgreSQL 连接串                                                                                      |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `ai_os` / `ai_os_dev_password` / `ai_os`                     | Docker Compose 数据库初始化参数                                                                        |
| `POSTGRES_PORT`                                       | `5432`                                                       | 宿主机映射端口                                                                                         |
| `VITE_API_BASE_URL`                                   | 空                                                           | Web 请求 API 的基础地址；留空时使用同源 `/api`（开发态由 Vite 代理）                                   |

Cloudflare Worker 本地变量通过 `wrangler.jsonc` 的 `vars` 或 `.dev.vars` 提供：`APP_VERSION`、`CORS_ORIGINS`、`LOG_LEVEL`、`SESSION_TTL_SECONDS`（可选）；`WORKBENCH_PASSWORD_HASH` 与 `DEEPSEEK_API_KEY` 作为 Secret 放 `.dev.vars` 或 Cloudflare Secret，不写入 `wrangler.jsonc` 的普通 vars；D1 绑定名为 `DB`。`.dev.vars`/`.dev.vars.*` 已加入 `.gitignore`（仅保留无敏感信息的 `.dev.vars.example`）。

## 常用脚本

| 命令                                  | 说明                                      |
| ------------------------------------- | ----------------------------------------- |
| `pnpm dev`                            | 通过 Turborepo 启动全部开发任务           |
| `pnpm dev:api` / `pnpm dev:web`       | 仅启动 API / Web                          |
| `pnpm build`                          | 构建全部 workspace 包与应用               |
| `pnpm typecheck`                      | 全量 TypeScript 类型检查                  |
| `pnpm test`                           | 运行全部 Vitest 测试                      |
| `pnpm lint`                           | ESLint 检查                               |
| `pnpm format` / `pnpm format:check`   | Prettier 格式化 / 检查                    |
| `pnpm db:generate`                    | 根据 schema 生成新的 Drizzle Migration    |
| `pnpm db:migrate`                     | 执行 Migration                            |
| `pnpm db:check`                       | 验证数据库连接与 pgvector 扩展            |
| `pnpm d1:migrate:local`               | 应用本地 D1 Migration（`.wrangler/`）     |
| `pnpm auth:hash-password`             | 离线生成 `WORKBENCH_PASSWORD_HASH` 哈希   |
| `pnpm worker:dev`                     | 构建后启动本地 Wrangler Worker + 静态资源 |
| `pnpm worker:dry-run`                 | 本地编译 Worker bundle（不上传）          |
| `pnpm docker:db:up` / `down` / `logs` | 管理本地 PostgreSQL 容器                  |

## AI Provider（V0.1）

`@ai-os/ai` 已实现统一 AI Provider 能力包，详见 [`packages/ai/README.md`](packages/ai/README.md)：

- **AiService**：统一 Provider/模型目录与 `complete` / `stream` 调用入口
- **DeepSeek Provider**：基于内置 `fetch` 的普通对话与 SSE 流式请求
- **超时、取消与重试**：首包/流式空闲超时、`AbortSignal` 取消、可重试错误指数退避
- **Token Usage 统计**：Provider 用量校验；不完整或非法时整体估算并标记来源
- **Core Module 生命周期集成**：`createAiModule()` / `aiServiceToken`、配置校验、健康检查、`start` / `stop`；缺少密钥时降级且不发起网络请求
- **Workers 兼容与组合根接入（阶段 3.1/3.2）**：AI 包不再导入 `node:crypto`，改用 Web Crypto `crypto.randomUUID()`；`module.ts` 导入 `@ai-os/core/runtime`；导出 `inspectAiModuleConfig()` 区分未配置/已配置/无效配置；Worker 与 Node 组合根仅在配置完整有效时注册 AI 模块并通过 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 注入 `createApp` 可选 `ai`；无效配置仅记录脱敏警告（字段路径），不阻塞启动；阶段 3.2 修复运行时长期 `AbortController` 在 workerd 的跨请求 I/O 错误（改为每请求 `AbortController`）。**服务端 AI API/SSE 已实现；阶段 3.3 已实现 API Client AI 方法与独立 SSE 解析；阶段 3.4 已实现前端 AI 对话页面（内存对话、无聊天历史）；用户 Provider 密钥加密管理与聊天历史持久化尚未实现。**

阶段 3.2 已接入 `apps/api` AI API 路由（`apps/api/src/routes/ai.ts`），共享契约位于 `packages/shared/src/ai.ts`；阶段 3.3 API Client 位于 `packages/api-client`（SSE Parser 在 `src/sse.ts`）；阶段 3.4 前端 AI 对话位于 `apps/web/src`（`components/ai-chat`、`hooks/use-ai-chat.ts`、`lib/ai-chat.ts`、`lib/chat-content.ts`）；本地 mock 冒烟、单元测试与浏览器验证不调用真实 DeepSeek API。

## Tool Registry（V0.1）

`@ai-os/tools` 已实现统一工具注册与执行能力包，详见 [`packages/tools/README.md`](packages/tools/README.md)：

- **ToolRegistry**：工具定义校验、ID 规范化、scopes 过滤与冻结执行快照
- **ToolExecutor**：输入校验、权限检查、超时/取消、统一结果与底层 Promise 活动跟踪
- **ToolService / Core Module**：`createToolModule()` / `tools.service`，支持有界停止与健康检查

当前尚未接入 `apps/api`、AI Provider 或 MCP。

## API 一览（当前）

| 方法   | 路径                    | 说明                                                                                                                                           |
| ------ | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET`  | `/api/v1/system/health` | 公开白名单；真实执行 `SELECT 1` 检查数据库（Node 为 PostgreSQL，Worker 为 D1）；正常返回 `200`，数据库不可用返回 `503`（`status: "degraded"`） |
| `POST` | `/api/v1/auth/login`    | 公开白名单；提交 `{ password }`，成功设置 `__Host-ai_os_session` Cookie 并返回 `{ authenticated: true, expiresAt }`；失败 401/429/503          |
| `GET`  | `/api/v1/auth/session`  | 公开白名单（自行校验 Cookie）；有效返回 200，未认证/过期/撤销返回 401 并清除无效 Cookie                                                        |
| `POST` | `/api/v1/auth/logout`   | 撤销当前 Session 并清除 Cookie，返回 `{ authenticated: false }`                                                                                |
| `GET`  | `/api/v1/ai/providers`  | 受 Session 保护；已配置返回 `{ configured: true, providers: [{ id }] }`，未配置返回 `200 { configured: false, providers: [] }`                 |
| `GET`  | `/api/v1/ai/models`     | 受 Session 保护；返回安全投影模型列表（`providerId:modelId`），未配置返回 `200 { configured: false, models: [] }`                              |
| `POST` | `/api/v1/ai/chat`       | 受 Session 保护；JSON 请求，`stream` 默认 `false` 返回 JSON，`stream:true` 返回 SSE（`start`/`delta`/`usage`/`done`/`error`）；未配置 503      |
| 其他   | `/api/v1/*`             | 默认全部要求有效 Session；未认证返回 `401 UNAUTHORIZED` envelope；已认证未知路由返回 `404 NOT_FOUND`                                           |

详细规范见 [docs/api/README.md](docs/api/README.md)。

## 当前阶段明确未包含

- Cloudflare 线上部署、真实账号/域名绑定与 Workers Builds 自动部署配置（目前仅完成本地 Worker/Static Assets/D1/密码认证/AI API 与前端 AI 对话的本地 mock 验证）
- 一次性部署向导：阶段 B 本地执行器与阶段 C 独立静态 UI 已实现（Mock/jsdom 与本地服务验证），真实账号/线上验证未执行
- AI Provider 密钥加密管理、多 Provider 密钥存储与节点安全传递（设计见 `docs/architecture/workbench-auth.md`；当前认证仅覆盖工作台登录密码与会话）
- 增强节点管理协议、节点注册系统与可移植 Docker Compose 部署包（仅设计文档，尚未实现）
- HTML 页面工具（Page Tools）管理/存储/独立来源 iframe 沙箱/受限 Bridge/前端工具中心（仅设计文档 `docs/architecture/page-tools.md`，尚未实现；不是 Native Tools）
- Tool Registry 接入 API / AI / MCP（`@ai-os/tools` V0.1 已实现）
- Task Engine、MCP Client、R2 Storage（对应包均为占位包；R2 未接入 Worker）
- 聊天历史/数据库持久化、真实 DeepSeek/Provider 验证（服务端 `@ai-os/ai` V0.1、阶段 3.2 AI API、阶段 3.3 API Client AI/SSE 解析与阶段 3.4 前端 AI 对话页面已实现；无 Embedding Provider）
- 业务模块功能（`modules/*` 仅注册模块元数据）
- MCP V0.1 实现（仅完成经 Cloudflare 轻量核心/增强节点约束修订的设计文档，未开始阶段 1）

## 文档

- [架构设计](docs/architecture/README.md)
- [Cloudflare 轻量核心架构](docs/architecture/cloudflare-only.md)
- [HTML 页面工具架构设计（Page Tools）](docs/architecture/page-tools.md)
- [增强节点架构与管理协议](docs/architecture/enhancement-nodes.md)
- [工作台访问认证与密钥安全](docs/architecture/workbench-auth.md)
- [一次性静态部署向导](docs/architecture/deployment-wizard.md)
- [MCP V0.1 设计（Cloudflare 轻量核心 + 增强节点修订版）](docs/architecture/mcp-v0.1.md)
- [数据库与 Migration](docs/database/README.md)
- [API 规范](docs/api/README.md)
- [模块开发规范](docs/modules/README.md)
- [部署规划](docs/deployment/README.md)
