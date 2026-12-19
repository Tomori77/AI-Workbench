# DATABASE

> 详细说明见 `docs/database/README.md`、`docs/architecture/cloudflare-only.md`、`docs/architecture/enhancement-nodes.md`、`docs/architecture/page-tools.md`；最后核对：2026-12-19。

## 当前实现（本地/开发 Node 模式 + 阶段 1 D1 最小骨架）

- PostgreSQL 17 + pgvector 扩展；本地 Docker 镜像 `pgvector/pgvector:pg17`。
- Drizzle ORM + `pg`（node-postgres）驱动；drizzle-kit 管理 schema 与 Migration。
- 本地容器：`personal-ai-os-postgres`（PG 17.12 / pgvector 1.0.0，已应用迁移 0000）。
- 入口：`packages/database/src/schema/index.ts`，**V0.1 不定义任何业务表**，仅保留注释。
- 当前唯一 PostgreSQL Migration：`packages/database/drizzle/0000_init_pgvector.sql`，仅执行 `CREATE EXTENSION IF NOT EXISTS vector;`。
- `packages/database/src/client.ts`：`createDatabaseClient({ connectionString, maxConnections?, onPoolError? })` 返回 `{ db, pool, checkConnection(), close() }`；`db` 为 Node PG Drizzle 实例。
- 迁移规则：所有结构变更必须通过 Migration，历史 Migration 禁止修改；工作流见 `docs/database/README.md`。
- 该实现保留为本地开发/可选适配器，不是 Cloudflare 轻量核心必需依赖。
- **D1 阶段 1 骨架 + 阶段 2 认证表（已本地验证）**：`packages/database/src/d1/client.ts` 提供 `createD1Client()` 与 `checkConnection()`（`database.prepare("SELECT 1").first()`；缺少绑定/查询失败抛错）；`D1PreparedStatementLike` 支持 `bind(...values)`、`first()`、`run()`、`all()`；包根导出，同时提供 `@ai-os/database/d1` 子路径供 Worker 避免打包 PG；独立迁移目录 `packages/database/d1/migrations/`：`0001_init.sql`（占位 `SELECT 1;`）、`0002_auth.sql`（阶段 2）与 `0003_ai_provider_config.sql`（2026-12-19）：
  - `auth_sessions`：`id TEXT PRIMARY KEY`、`token_hash TEXT NOT NULL UNIQUE`（仅存 32 字节随机 token 的 SHA-256 十六进制）、`created_at INTEGER NOT NULL`、`expires_at INTEGER NOT NULL`、`credential_version TEXT NOT NULL`、`revoked_at INTEGER`、索引 `idx_auth_sessions_expires_at(expires_at)`。
  - `auth_login_limits`：`client_key TEXT PRIMARY KEY`（客户端标识哈希）、`failed_attempts INTEGER NOT NULL`、`window_started_at INTEGER NOT NULL`、`locked_until INTEGER`、`updated_at INTEGER NOT NULL`。
  - `ai_provider_config`（`0003_ai_provider_config.sql`，`CREATE TABLE IF NOT EXISTS`）：`id TEXT PRIMARY KEY`（当前固定 `deepseek`）、`provider TEXT NOT NULL`、`encrypted_api_key TEXT NOT NULL`（Worker 内 AES-256-GCM 密文 `v1:<ivHex>:<cipherHex>`，密钥由 `WORKBENCH_PASSWORD_HASH` 域分离派生，不存明文）、`base_url TEXT NOT NULL`、`models_json TEXT NOT NULL`、`updated_at INTEGER NOT NULL`；与既有认证表/数据兼容，不删除不重建。
  - `packages/auth/src/d1-store.ts` 实现 D1 Session/LoginLimit stores（缺少绑定/SQL 错误包装为 503 `AUTH_UNAVAILABLE`）；Node 本地入口使用 `packages/auth/src/memory-store.ts` 内存 stores（不写入 PostgreSQL，重启丢失）。
  - 根 `wrangler.jsonc` 绑定 `DB`/`personal-ai-os-db`；`pnpm d1:migrate:local` 已在本地应用 0001/0002；0003 已加入迁移目录，需通过部署向导远程迁移或本地迁移应用；本地 workerd 验证登录写入/查询/撤销 Session、跨 Worker 重启复用 Cookie、限流读取/锁定/重置、密码哈希轮换使旧 Session 失效；无业务/文件表，未由本任务执行远程 D1 迁移或线上部署。
  - PostgreSQL 适配器/迁移未改动；当前 PostgreSQL 无认证表，PostgreSQL 迁移仍仅 `0000_init_pgvector.sql`。

## 目标架构（2026-12-18 修订，规划未实现）

- **轻量核心主数据**：D1（SQLite 方言）保存个人配置、收藏夹、文件元数据、权限、Session、节点/任务元数据、outbox、AI Provider 密文/元数据、页面工具元数据/版本/权限；R2 保存文件/附件/大产物与页面工具 HTML/静态资源（版本化 key，不直接公开 bucket，不存 D1 文件内容）；KV 仅可选可丢弃缓存；Vectorize 仅按需（非默认依赖，需 Embedding Provider）。
- **增强节点数据**：节点可按需使用自身 PostgreSQL/Redis/本地存储，但只服务节点执行，不被轻量核心查询；核心数据/权限/任务权威状态仍在 Cloudflare；节点离线不影响轻量核心。
- **数据分类**：必须留在 Cloudflare（认证/Session、配置、收藏夹、文件元数据/权限、Provider 密文、节点与任务状态/结果、outbox）；允许节点本地（临时文件、解析中间产物、浏览器 profile/cookies 敏感、缓存、检查点、可选本地 DB）；可重建（临时下载/缓存/索引中间产物）；必须备份（节点本地 DB/检查点/必要配置/敏感 profile，备份加密；节点凭证可重新注册替代但备份须加密）。
- **D1 关键约束（官方核对）**：SQLite 方言；拒绝 `BEGIN`/`COMMIT`/`ROLLBACK` 等事务控制语句，`batch()` 单 SQLite 事务原子提交；单库单线程串行；每 Worker 调用 6 连接；查询/API 请求 30 秒上限；单行 2MB、100 列、100 参数；Free 单库 500MB / 总量 5GB（Paid 10GB 上限不可提高）；Free 5M 行读/天、100k 行写/天；Binding 不支持 per-query 超时/`AbortSignal`；只读副本需 Sessions API（`withSession("first-primary")` 或 bookmark）。
- **PostgreSQL/Hyperdrive**：不在轻量核心使用；Hyperdrive 只加速外部 PG/MySQL，不托管数据库。增强节点自带 PG 时由节点管理。
- **Drizzle D1 兼容性**：本地 `drizzle-orm@0.45.4` 含 D1 导出；阶段 1 D1 未使用 Drizzle，仅最小结构适配器 + Wrangler D1 migrations；D1 schema/Drizzle D1 连接仍**待验证/实现**。

## 数据访问边界与一致性

- 业务模块只依赖 Repository/Store 接口与领域 DTO，不直接依赖 D1/Drizzle/pg 类型；不设计过度通用 SQL 抽象。
- D1 与 PostgreSQL 各自独立 schema、独立 migration、独立适配器；事务按写用例封装（D1 `batch()`，PostgreSQL 事务），不暴露假定的统一交互式事务。
- 避免 PostgreSQL 专有 SQL/类型进入共享接口；D1 侧按 SQLite 类型显式转换日期/布尔/JSON；契约测试覆盖排序/唯一约束/回滚/冲突映射。
- 跨 D1/R2/Vectorize/节点无分布式事务：D1 权威记录 + outbox（同事务提交）→ 异步处理（确定性 ID/幂等/重试/DLQ/对账）；R2 临时/最终 key 与 D1 提交对应；节点大产物写 R2 任务 key 后回报，主系统 D1 原子提交结果；遗留对象 Cron 清理。
- 未完成任务：D1 任务有租约/deadline/尝试次数；节点离线或迁移后 lease 过期重排；不依赖节点本地数据作为唯一副本。
- 页面工具跨存储（设计未实现）：R2 staging/校验 → D1 `batch()` 提交元数据/版本/权限/outbox → 独立来源运行时 Worker 受控读取 R2；禁用/删除先写 D1 状态并撤销启动令牌、销毁 iframe，再异步幂等清理 R2；不能把 CDN/R2 缓存当权限状态真相；D1 元数据/R2 资源读取计入免费额度。详见 `docs/architecture/page-tools.md`。
- 健康检查只依赖 `checkConnection()` 端口；API `createApp` 只依赖 `Pick<DatabaseClient, "checkConnection">`；阶段 1 已接入 D1 适配器并验证缺少 D1 绑定时健康接口返回 `503 degraded`。

## 本地与测试环境

- 当前决定（2026-12-17）：暂用本地 Docker PostgreSQL（`local/.env` 指向 `localhost:5432/ai_os`）；保留为开发环境。
- 测试服务器上的独立库 `ai_os_test` 已创建但暂不使用：服务器 PostgreSQL 未安装 pgvector，迁移 `0000_init_pgvector` 执行失败，仅留下空的 `drizzle.__drizzle_migrations`。
- 测试服务器操作约定：不得改动其他数据库；凭据仅保存在被忽略的 `local/`，禁止提交或写入文档。
- 阶段 1 仅修改 `packages/database`（D1 适配器/导出/测试/独立迁移与 `package.json` 子路径），未改动 PostgreSQL schema/client/Migration；阶段 2 扩展 D1 statement 接口并新增 `0002_auth.sql` 与 `packages/auth/src/d1-store.ts`（`packages/auth` 依赖 `@ai-os/database` workspace）；2026-12-19 新增 `0003_ai_provider_config.sql`（仅 D1）；未改动 PostgreSQL schema/client/Migration；未执行远程 D1/线上部署。
- 本地 D1 迁移状态位于 `.wrangler/state`（已忽略，测试后清理）；本地 `.dev.vars` 测试哈希已在验证后删除；凭据仅保存在被忽略的 `local/`，禁止提交或写入文档。

## 待办

- 轻量核心 D1 业务 schema/迁移（bookmarks、files、enhancement_nodes、jobs/leases/outbox 等）尚未设计实现；当前 D1 有最小适配器、占位基线、阶段 2 认证表与 2026-12-19 新增 `ai_provider_config` 密文配置表。
- 过期 Session / 登录限流记录 Cron 清理、D1 Repository/契约测试、Drizzle D1 链路、R2 协作、节点数据备份/恢复脚本、Embedding Provider 均待用户确认后分阶段实现。
- 若未来采用外部 PG/测试服务器，需先解决 pgvector/外部服务与 Hyperdrive 等价性等独立评估；不作为轻量核心前提。
