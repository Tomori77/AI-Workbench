# DECISIONS

> 记录已确认的架构决策及原因。新的架构决策完成后追加；未确认事项标记“待确认”。

## 已确认决策

| 决策                                                                                                                                                                                                                      | 原因 / 约束                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| 采用模块化单体（Modular Monolith），单一部署单元                                                                                                                                                                          | 个人项目优先简单、可维护，避免微服务的运维与分布式复杂度；模块通过 Core 契约隔离。                                        |
| Core Framework 与业务模块严格分层；模块只通过 `ModuleContext` / Service Token 交互                                                                                                                                        | 防止模块直接依赖内部实现或数据，保留未来第三方/扩展模块能力。                                                             |
| 全仓 pnpm workspace + Turborepo；TypeScript strict（锁定 6.0.3）                                                                                                                                                          | 统一构建、类型检查与测试；TS 6.0.3 满足 typescript-eslint peer 约束。                                                     |
| 后端 Hono + Node.js，Zod 校验，pino 日志                                                                                                                                                                                  | 与模块路由、类型化输入输出和结构化日志需求匹配。                                                                          |
| 数据库 PostgreSQL 17 + pgvector、Drizzle ORM + `pg`、Migration 管理                                                                                                                                                       | 支持未来向量检索；schema 与迁移可版本化；禁止修改历史 Migration。                                                         |
| V0.1 数据库只启用 pgvector，不创建业务表                                                                                                                                                                                  | 不写虚假业务实现；业务表在对应模块阶段设计。                                                                              |
| Core V0.1 生命周期：`idle → initialized → starting → started → stopping → stopped`，异常进入 `failed`；非法转换抛 `ModuleLifecycleError`                                                                                  | 明确模块启动/停止顺序，防止重复调用；初始化失败清理部分注册状态。                                                         |
| 启动失败回滚：先清理失败模块自身 `stop()`，再逆序停止已启动模块；清理失败记录日志并继续，保留原始启动异常                                                                                                                 | 防止资源泄漏；保证清理过程不被单个异常中断；状态保持一致。                                                                |
| ServiceContainer 记录每个 token 的 `ownerModuleId`；`resolve`/`has` 必须携带 `requesterId`，按自身、全局、`dependsOn` 传递闭包授权                                                                                        | 满足模块权限隔离；不能通过省略 `requesterId` 绕过；`has` 与 `resolve` 规则一致。                                          |
| 全局服务只能由组合根通过 `registerGlobalService` / `registerGlobal` 注册；`ModuleContext` 不暴露该入口                                                                                                                    | 防止模块自行提升全局权限；全局服务显式声明。                                                                              |
| 配置按模块隔离：模块配置由自身 Zod schema 解析，仅注入冻结后的结果，不暴露完整 env                                                                                                                                        | 避免跨模块配置泄漏与未校验配置；解析失败在 `initialize` 前中止。                                                          |
| 路由由模块 `createRoutes` 提供并挂载到 `/api/v1/<routePrefix>`；同一 Registry 只允许成功挂载一次，失败不标记已挂载                                                                                                        | 统一 API 版本前缀；防止重复执行 `createRoutes` 与重复挂载。                                                               |
| 模块健康检查由 Registry 聚合；未实现视为 `ok`，抛错/非法结果记为 `degraded`                                                                                                                                               | 统一模块健康观测，单个模块失败不影响整体聚合。                                                                            |
| `@ai-os/core` 增加 `hono` 依赖（版本 5.0.3，与仓库现有版本一致，未升级）                                                                                                                                                  | 路由注册需要 Hono 类型；不引入新版本依赖。                                                                                |
| API 统一 `/api/v1`、统一错误 envelope、Zod 输入校验、CORS 白名单                                                                                                                                                          | 保持前后端契约一致，避免错误格式漂移；生产环境需显式配置来源。                                                            |
| 本地私有配置放 `local/`（gitignored），环境变量优先级 `local/.env` > 根 `.env` > 应用 `.env`                                                                                                                              | 防止凭据与本地数据进入 Git；统一本地加载行为。                                                                            |
| 当前使用本地 Docker PostgreSQL；测试服务器 `ai_os_test` 暂不使用                                                                                                                                                          | 测试服务器 PostgreSQL 未安装 pgvector，迁移失败；不触碰服务器其他数据库。                                                 |
| 建立 `docs/project-memory/` 作为长期项目记忆中心                                                                                                                                                                          | 上下文压缩/切换会话后可恢复项目状态；文档与代码不一致时以代码为准并修正文档。                                             |
| 项目记忆文件纳入 Git 版本管理；`AGENTS.md` 与 `docs/project-memory/` 为正式文档，文档更新与代码修改同阶段提交                                                                                                             | 保证文档与代码版本一致、可追溯；提交前检查 `git status` 与 `git diff`；禁止敏感信息入库；未经用户确认不自动 commit/push。 |
| API 组合根使用显式生命周期状态：`idle → initializing → initialized → mountingRoutes → routesMounted → startingModules → modulesStarted → startingHttp → running`，关闭为 `stopping → stopped`；启动失败保持 `failed`      | 区分 initialize、路由挂载、模块启动、HTTP 启动与关闭阶段；各阶段失败执行对应清理，清理幂等且不覆盖原始错误状态。          |
| API 启动顺序：`initialize → createApp → mountRoutes → start → startHttp`；关闭顺序：HTTP Server → 模块 `stop` → 数据库                                                                                                    | 模块路由在启动前挂载完成；关闭先停止接收连接，再逆序停止模块，最后关闭数据库。                                            |
| API 关闭默认宽限 10 秒；超时按 Server 实际能力调用 `closeAllConnections()`，否则 `closeIdleConnections()`，均无则告警继续                                                                                                 | 不假设所有 Server 实现具备相同 API；`closeIdleConnections()` 不代表活动连接已全部关闭；记录超时及关闭结果并有界等待。     |
| `/api/v1/system` 为保留路由前缀，Core 在 `initialize` 阶段拒绝 `routePrefix: "system"`（含默认 id 与规范化边界）                                                                                                          | 避免业务模块与系统健康路由冲突；在模块注册前失败并保持状态 `idle`。                                                       |
| `register` 仅用于同步/异步注册服务、依赖和静态配置，不得分配需长期释放的运行时资源；长期资源统一在 `start` 创建、`stop` 释放                                                                                              | 明确初始化与运行期资源边界，保证启动失败清理语义清晰。                                                                    |
| 健康响应扩展可选 `checks.modules: Record<string, "ok" \| "degraded">`；数据库与模块健康聚合，全部 ok 才 200，否则 503                                                                                                     | 保持旧客户端兼容；模块 details 仅记录服务端日志，不暴露给客户端。                                                         |
| AI Provider V0.1 仅修改 `packages/ai`（含 `README.md`）与必要记忆文档，不修改 Core/API/数据库；`createAiModule()` 提供 `aiServiceToken`                                                                                   | 遵守阶段边界；保持 Core 接口不变，由 API 在后续阶段显式接入 AI 模块。                                                     |
| 缺少 `DEEPSEEK_API_KEY` 或未配置模型时降级启动：不注册可调用 Provider/模型，`listModels()` 为空，健康 `degraded`，`complete`/`stream` 立即返回 `CONFIG` 且无网络请求，不创建假 Provider                                   | 本地与测试环境可无密钥启动；避免误调用或伪造响应。                                                                        |
| 模型目录由 `DEEPSEEK_MODELS` 静态配置提供；统一 `AiError extends Error`；用量要求三项非负安全整数且总和一致，否则三字段整体估算并标记 `source: "provider" \| "estimated"`                                                 | 不内置写死模型列表；错误与用量语义统一，禁止混合真实与估算值；配置解析阶段拒绝重复模型 ID。                               |
| 流式输出仅在连接成功后发送一次 `start`，正常结束发送一次 `done`；错误/取消/停止通过 `AiError` 终止且不发送 `done`；首个 `delta` 后不再重试；超时与 `AbortSignal` 覆盖实际读取                                             | 保证事件顺序与资源释放可控；`durationMs` 为完整逻辑调用耗时，`attempts` 包含首次请求。                                    |
| `stop()` 立即拒绝新请求（`PROVIDER_UNAVAILABLE`），取消活动 `complete`/`stream`，有界等待清理并记录未完成请求，重复调用复用同一 Promise；`start()` 启动期间收到 stop 时不能覆盖停止状态，并确保延迟完成的 Provider 被停止 | 停止语义确定、幂等；避免长时间阻塞关闭并保留诊断日志；防止启动/停止竞争导致残留运行中的 Provider。                        |

## Tool Registry V0.1

- 仅修改 `packages/tools` 与必要文档，不修改 Core/API/AI/数据库。
- Registry 冻结执行快照与 metadata，Descriptor 不暴露 execute；Executor 统一校验/权限/超时/取消并跟踪底层 Promise；`createToolModule()` 通过 `tools.service` 提供并复用有界 `stopToolExecutor()`。
- 配置映射优先级固定为：直接字段 > `TOOL_*` > `TOOLS_*`，避免环境变量歧义。

## 待确认 / TODO

- 生产部署细节（Cloudflare Pages/Tunnel/R2、生产 Docker Compose、密钥管理）。
- 测试服务器数据库是否启用及 pgvector 方案。
- 后续阶段优先级：Better Auth、AI Provider 接入 API、Tool Registry 接入 API/AI/MCP、Task Engine、MCP、Bookmarks、Knowledge 等。
