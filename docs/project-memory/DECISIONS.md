# DECISIONS

> 记录已确认的架构决策及原因。新的架构决策完成后追加；未确认事项标记“待确认”。

## 已确认决策

| 决策 | 原因 / 约束 |
| --- | --- |
| 采用模块化单体（Modular Monolith），单一部署单元 | 个人项目优先简单、可维护，避免微服务的运维与分布式复杂度；模块通过 Core 契约隔离。 |
| Core Framework 与业务模块严格分层；模块只通过 `ModuleContext` / Service Token 交互 | 防止模块直接依赖内部实现或数据，保留未来第三方/扩展模块能力。 |
| 全仓 pnpm workspace + Turborepo；TypeScript strict（锁定 6.0.3） | 统一构建、类型检查与测试；TS 6.0.3 满足 typescript-eslint peer 约束。 |
| 后端 Hono + Node.js，Zod 校验，pino 日志 | 与模块路由、类型化输入输出和结构化日志需求匹配。 |
| 数据库 PostgreSQL 17 + pgvector、Drizzle ORM + `pg`、Migration 管理 | 支持未来向量检索；schema 与迁移可版本化；禁止修改历史 Migration。 |
| V0.1 数据库只启用 pgvector，不创建业务表 | 不写虚假业务实现；业务表在对应模块阶段设计。 |
| Core V0.1 生命周期：`idle → initialized → starting → started → stopping → stopped`，异常进入 `failed`；非法转换抛 `ModuleLifecycleError` | 明确模块启动/停止顺序，防止重复调用；初始化失败清理部分注册状态。 |
| 启动失败回滚：先清理失败模块自身 `stop()`，再逆序停止已启动模块；清理失败记录日志并继续，保留原始启动异常 | 防止资源泄漏；保证清理过程不被单个异常中断；状态保持一致。 |
| ServiceContainer 记录每个 token 的 `ownerModuleId`；`resolve`/`has` 必须携带 `requesterId`，按自身、全局、`dependsOn` 传递闭包授权 | 满足模块权限隔离；不能通过省略 `requesterId` 绕过；`has` 与 `resolve` 规则一致。 |
| 全局服务只能由组合根通过 `registerGlobalService` / `registerGlobal` 注册；`ModuleContext` 不暴露该入口 | 防止模块自行提升全局权限；全局服务显式声明。 |
| 配置按模块隔离：模块配置由自身 Zod schema 解析，仅注入冻结后的结果，不暴露完整 env | 避免跨模块配置泄漏与未校验配置；解析失败在 `initialize` 前中止。 |
| 路由由模块 `createRoutes` 提供并挂载到 `/api/v1/<routePrefix>`；同一 Registry 只允许成功挂载一次，失败不标记已挂载 | 统一 API 版本前缀；防止重复执行 `createRoutes` 与重复挂载。 |
| 模块健康检查由 Registry 聚合；未实现视为 `ok`，抛错/非法结果记为 `degraded` | 统一模块健康观测，单个模块失败不影响整体聚合。 |
| `@ai-os/core` 增加 `hono` 依赖（版本 5.0.3，与仓库现有版本一致，未升级） | 路由注册需要 Hono 类型；不引入新版本依赖。 |
| API 统一 `/api/v1`、统一错误 envelope、Zod 输入校验、CORS 白名单 | 保持前后端契约一致，避免错误格式漂移；生产环境需显式配置来源。 |
| 本地私有配置放 `local/`（gitignored），环境变量优先级 `local/.env` > 根 `.env` > 应用 `.env` | 防止凭据与本地数据进入 Git；统一本地加载行为。 |
| 当前使用本地 Docker PostgreSQL；测试服务器 `ai_os_test` 暂不使用 | 测试服务器 PostgreSQL 未安装 pgvector，迁移失败；不触碰服务器其他数据库。 |
| 建立 `docs/project-memory/` 作为长期项目记忆中心 | 上下文压缩/切换会话后可恢复项目状态；文档与代码不一致时以代码为准并修正文档。 |
| 项目记忆文件纳入 Git 版本管理；`AGENTS.md` 与 `docs/project-memory/` 为正式文档，文档更新与代码修改同阶段提交 | 保证文档与代码版本一致、可追溯；提交前检查 `git status` 与 `git diff`；禁止敏感信息入库；未经用户确认不自动 commit/push。 |

## 待确认 / TODO

- 是否以及何时将 Core 新生命周期、模块路由、健康检查接入 `apps/api` 组合根。
- 生产部署细节（Cloudflare Pages/Tunnel/R2、生产 Docker Compose、密钥管理）。
- 测试服务器数据库是否启用及 pgvector 方案。
- 后续阶段优先级：Better Auth、AI Provider、Tool Registry、Task Engine、MCP、Bookmarks、Knowledge 等。
- 现有 `docs/architecture/README.md` 与 `docs/modules/README.md` 需与 Core V0.1 新接口同步。
