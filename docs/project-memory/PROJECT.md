# PROJECT

> 最后核对：2026-12-18（以实际代码与测试为准）

## 项目目标

Personal AI OS 是一个个人 AI 工作台，采用**模块化单体（Modular Monolith）**：单一部署单元，内部由 Core Framework 与业务模块严格分层。

长期需求：

- 提供统一、可扩展的模块管理机制，支持未来接入 Bookmarks、Knowledge、AI Chat、MCP 及自定义第三方模块。
- 模块之间不直接访问内部实现或数据，只能通过 Service Token 交换能力。
- 保持工程结构清晰、可测试、可类型检查，避免过度设计，不引入微服务。
- 后续接入认证、AI Provider 接入 API、Tool Registry、后台任务、MCP、对象存储等能力。

## 当前阶段

- **V0.1 基础工程**已完成：Monorepo、Core Framework、数据库、API、Web 状态页、Worker/MCP 骨架、文档。
- **Core V0.1 模块管理系统**已实现并通过审查修复：生命周期、服务权限隔离、配置校验、路由挂载、健康检查。
- **Core V0.2 API 组合根接入**已完成：API 使用 Core 生命周期、模块路由挂载、全局数据库服务、健康聚合与带宽限期的幂等关闭。
- **AI Provider V0.1** 已在 `@ai-os/ai` 实现并提交 `4794675`：统一 Provider Adapter、DeepSeek 对话/SSE 适配器、静态模型配置、`AiService` 运行时、用量校验/估算、超时/重试/取消与 Core 模块接入；尚未接入 `apps/api`。
- **Tool Registry V0.1** 已在 `@ai-os/tools` 实现（工作区尚未 Git 提交）：类型契约与错误、ID 规范化、`ToolRegistryImpl`、`ToolExecutorImpl`、`ToolServiceImpl`、`createToolModule()` Core 接入、配置/权限/生命周期/有界停止与测试；尚未接入 `apps/api`、AI 或 MCP。
- 业务模块（dashboard / ai-chat / settings）目前仅导出模块元数据，无业务实现。
- Better Auth、Task Engine、MCP、R2 Storage 仍为占位包或规划项。

## 技术栈

| 层次      | 技术                                                                 |
| --------- | -------------------------------------------------------------------- |
| 语言      | TypeScript（strict，当前锁定 6.0.3）                                 |
| 运行时    | Node.js >= 22（已验证 24.18.1）、pnpm 10、Turborepo                  |
| 前端      | React 19 + Vite + Tailwind CSS v4 + shadcn/ui                        |
| 后端      | Hono 5 + Node.js、Zod、pino                                          |
| 数据库    | PostgreSQL 17 + pgvector、Drizzle ORM + `pg`、drizzle-kit            |
| 测试/规范 | Vitest、ESLint 9 flat config、Prettier                               |
| 后续规划  | Better Auth、pg-boss、MCP TypeScript SDK、Cloudflare Pages/Tunnel/R2 |

## 部署方式

- **当前本地开发**：Docker Compose 启动 PostgreSQL + pgvector；API、Web、Worker、MCP Server 通过 pnpm/Turborepo 本地运行。详见 `docs/deployment/README.md`。
- **规划中的生产拓扑（尚未实现）**：Web 构建产物部署到 Cloudflare Pages；API 通过 Cloudflare Tunnel 暴露；服务器使用 Docker Compose 运行 API/Worker/PostgreSQL；对象存储使用 Cloudflare R2。
- 生产部署配置、镜像构建、密钥管理均尚未落地，标记 TODO。

## 长期约束

- 不引入微服务架构；模块必须是进程内模块。
- 模块只通过 Core 提供的 `ModuleContext` 与 Service Token 交互。
- 所有外部输入使用 Zod 校验；不无理由使用 `any`。
- 所有数据库结构变更必须通过 Migration，禁止修改历史 Migration。
- 私有配置和凭据只放在被 `.gitignore` 排除的 `local/`，禁止提交到仓库或写入文档。
- 环境变量加载优先级：`local/.env` > 根目录 `.env` > 应用目录 `.env`。

## 文档索引

- 现有专题文档：`README.md`、`docs/architecture/README.md`、`docs/database/README.md`、`docs/api/README.md`、`docs/modules/README.md`、`docs/deployment/README.md`。
- 长期项目记忆：本目录下 8 个文件（PROJECT / ARCHITECTURE / CORE / DATABASE / API / DECISIONS / PROGRESS / TASKS）。
