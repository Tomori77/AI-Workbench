# Personal AI OS

个人 AI 工作台（Personal AI OS）— 采用模块化单体（Modular Monolith）架构，所有业务功能基于 Core Framework 扩展。

> **当前阶段：V0.1 基础工程 + Core V0.1/V0.2 + AI Provider V0.1 + Tool Registry V0.1**。Core 模块系统与 API 生命周期已接入；AI Provider 与 Tool Registry 已在能力包实现但尚未接入 API 路由；业务模块功能尚未实现。

## 技术栈

| 层次         | 技术                                                                     |
| ------------ | ------------------------------------------------------------------------ |
| 语言         | TypeScript（strict，锁定 6.0.3 以兼容 typescript-eslint）                |
| 前端         | React 19 + Vite + Tailwind CSS v4 + shadcn/ui                            |
| 后端         | Hono + Node.js                                                           |
| 数据库       | PostgreSQL + pgvector，Drizzle ORM + `pg` 驱动                           |
| 工程化       | pnpm workspace + Turborepo、ESLint 9 flat config、Prettier、Vitest       |
| 后续阶段接入 | Better Auth、pg-boss、MCP TypeScript SDK、Cloudflare Pages / Tunnel / R2 |

## 目录结构

```text
apps/
  web/          React + Vite 前端（系统状态页）
  api/          Hono API 服务（/api/v1）
  worker/       后台任务进程骨架（任务引擎后续接入）
  mcp-server/   MCP Server（stdio 最小骨架，未注册工具）
packages/
  core/         Core Framework：错误模型、环境校验、模块系统、服务容器
  database/     Drizzle ORM 客户端、schema 入口、Migration
  shared/       共享常量、Zod schema 与类型
  api-client/   类型化 API 客户端
  logger/       pino 结构化日志（敏感字段脱敏）
  auth/         占位包（规划：Better Auth）
  ai/           AI Provider 能力包（V0.1：AiService、DeepSeek、流式、超时/取消/重试、用量、Core Module）
  tools/        Tool Registry 能力包（V0.1：Registry、Executor、ToolService、Core Module）
  mcp/          占位包（规划：MCP Client / Server 公共能力）
  tasks/        占位包（规划：Task Engine / pg-boss）
  storage/      占位包（规划：Cloudflare R2 存储适配）
modules/
  dashboard/    模块元数据骨架
  ai-chat/      模块元数据骨架
  settings/     模块元数据骨架
docs/
  architecture/ 架构设计
  database/     数据库与 Migration
  api/          API 规范
  modules/      模块开发规范
  deployment/   部署规划（尚未实现）
```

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

# 3. 启动 PostgreSQL + pgvector
pnpm docker:db:up

# 4. 执行数据库 Migration（启用 pgvector 扩展）
pnpm db:migrate

# 5. （可选）验证数据库连接与 pgvector 状态
pnpm db:check

# 6. 启动开发环境（web + api + worker + mcp-server + 包 watcher）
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

## 环境变量

统一模板见 [`.env.example`](.env.example)，本地复制为 `local/.env`（`local/` 目录已加入 `.gitignore`，用于存放本地环境变量、数据库凭据等私有信息，**禁止提交**）。环境变量加载优先级：`local/.env` > 根目录 `.env` > 应用目录 `.env`。

| 变量                                                  | 默认值                                                       | 说明                                                                 |
| ----------------------------------------------------- | ------------------------------------------------------------ | -------------------------------------------------------------------- |
| `NODE_ENV`                                            | `development`                                                | 运行环境：`development` / `test` / `production`                      |
| `LOG_LEVEL`                                           | `info`（模板中为 `debug`）                                   | pino 日志级别                                                        |
| `API_HOST`                                            | `0.0.0.0`                                                    | API 监听地址                                                         |
| `API_PORT`                                            | `3001`                                                       | API 监听端口                                                         |
| `CORS_ORIGINS`                                        | `http://localhost:5173`                                      | 允许的浏览器来源，逗号分隔                                           |
| `DATABASE_URL`                                        | `postgresql://ai_os:ai_os_dev_password@localhost:5432/ai_os` | PostgreSQL 连接串                                                    |
| `POSTGRES_USER` / `POSTGRES_PASSWORD` / `POSTGRES_DB` | `ai_os` / `ai_os_dev_password` / `ai_os`                     | Docker Compose 数据库初始化参数                                      |
| `POSTGRES_PORT`                                       | `5432`                                                       | 宿主机映射端口                                                       |
| `VITE_API_BASE_URL`                                   | 空                                                           | Web 请求 API 的基础地址；留空时使用同源 `/api`（开发态由 Vite 代理） |

## 常用脚本

| 命令                                  | 说明                                   |
| ------------------------------------- | -------------------------------------- |
| `pnpm dev`                            | 通过 Turborepo 启动全部开发任务        |
| `pnpm dev:api` / `pnpm dev:web`       | 仅启动 API / Web                       |
| `pnpm build`                          | 构建全部 workspace 包与应用            |
| `pnpm typecheck`                      | 全量 TypeScript 类型检查               |
| `pnpm test`                           | 运行全部 Vitest 测试                   |
| `pnpm lint`                           | ESLint 检查                            |
| `pnpm format` / `pnpm format:check`   | Prettier 格式化 / 检查                 |
| `pnpm db:generate`                    | 根据 schema 生成新的 Drizzle Migration |
| `pnpm db:migrate`                     | 执行 Migration                         |
| `pnpm db:check`                       | 验证数据库连接与 pgvector 扩展         |
| `pnpm docker:db:up` / `down` / `logs` | 管理本地 PostgreSQL 容器               |

## AI Provider（V0.1）

`@ai-os/ai` 已实现统一 AI Provider 能力包，详见 [`packages/ai/README.md`](packages/ai/README.md)：

- **AiService**：统一 Provider/模型目录与 `complete` / `stream` 调用入口
- **DeepSeek Provider**：基于内置 `fetch` 的普通对话与 SSE 流式请求
- **超时、取消与重试**：首包/流式空闲超时、`AbortSignal` 取消、可重试错误指数退避
- **Token Usage 统计**：Provider 用量校验；不完整或非法时整体估算并标记来源
- **Core Module 生命周期集成**：`createAiModule()` / `aiServiceToken`、配置校验、健康检查、`start` / `stop`；缺少密钥时降级且不发起网络请求

当前尚未接入 `apps/api` 路由与数据库持久化。

## Tool Registry（V0.1）

`@ai-os/tools` 已实现统一工具注册与执行能力包，详见 [`packages/tools/README.md`](packages/tools/README.md)：

- **ToolRegistry**：工具定义校验、ID 规范化、scopes 过滤与冻结执行快照
- **ToolExecutor**：输入校验、权限检查、超时/取消、统一结果与底层 Promise 活动跟踪
- **ToolService / Core Module**：`createToolModule()` / `tools.service`，支持有界停止与健康检查

当前尚未接入 `apps/api`、AI Provider 或 MCP。

## API 一览（V0.1）

| 方法  | 路径                    | 说明                                                                                                     |
| ----- | ----------------------- | -------------------------------------------------------------------------------------------------------- |
| `GET` | `/api/v1/system/health` | 健康检查：真实执行 `SELECT 1` 检查数据库；正常返回 `200`，数据库不可用返回 `503`（`status: "degraded"`） |

详细规范见 [docs/api/README.md](docs/api/README.md)。

## 当前阶段明确未包含

- 认证、会话与权限校验（`@ai-os/auth` 为占位包）
- Tool Registry 接入 API / AI / MCP（`@ai-os/tools` V0.1 已实现）
- Task Engine、MCP Client、R2 Storage（对应包均为占位包）
- AI Provider 接入 API 路由与数据库持久化（`@ai-os/ai` V0.1 已实现）
- 业务模块功能（`modules/*` 仅注册模块元数据）
- 生产部署配置（Cloudflare Pages / Tunnel / R2 等仅见部署规划文档）

## 文档

- [架构设计](docs/architecture/README.md)
- [数据库与 Migration](docs/database/README.md)
- [API 规范](docs/api/README.md)
- [模块开发规范](docs/modules/README.md)
- [部署规划](docs/deployment/README.md)
