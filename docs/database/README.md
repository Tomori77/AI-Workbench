# 数据库与 Migration

> 状态（2026-12-18，阶段 2 数据库更新；阶段 3.1–3.4 未新增数据库迁移）：D1 已实现 **最小适配器、独立 D1 迁移与阶段 2 认证表**（`0001_init.sql` 基线 + `0002_auth.sql` 创建 `auth_sessions`、`auth_login_limits`），已在本地 Wrangler D1 上验证迁移应用、密码登录/Session/限流与跨重启 Session 持久化；**尚未定义 D1 文件/业务/节点表或 Repository**。PostgreSQL 17 + pgvector 本地/开发适配器与迁移保持不变（PostgreSQL 当前无认证表；Node 开发态认证使用内存存储）。目标轻量核心为 **D1 + R2 为主，KV 可选缓存，Vectorize 按需**；增强节点可选使用自身 PostgreSQL/Redis/本地存储。总体架构见 [`docs/architecture/cloudflare-only.md`](../architecture/cloudflare-only.md) 与 [`docs/architecture/enhancement-nodes.md`](../architecture/enhancement-nodes.md)。

## 1. 轻量核心主数据策略

| 数据                                                                                                                                           | 位置                  | 说明                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 个人配置、收藏夹/分类/标签/搜索数据、文件元数据、权限、节点/任务元数据、outbox、AI Provider 密钥密文/元数据、Session、页面工具元数据/版本/权限 | **D1**                | 轻量核心权威业务数据；SQLite 方言；不保存明文密码、明文 Provider Key、明文 Token 或页面工具文件内容                                                    |
| 文件/附件/原始内容/任务大产物、页面工具 HTML/静态资源                                                                                          | **R2**                | 二进制对象存储，强一致（无自定义域缓存时）；D1 只存 key/大小/hash/状态；页面工具按 `page-tools/<toolId>/<versionId>/...` 版本化存储，不直接公开 bucket |
| 热点可丢弃缓存                                                                                                                                 | **KV（可选）**        | 最终一致，禁止锁/计数器/权威数据/Session；不默认依赖                                                                                                   |
| 向量检索（仅启用知识检索时）                                                                                                                   | **Vectorize（按需）** | 非轻量核心默认依赖；异步写入、无 JOIN/跨库事务；启用前需 Embedding Provider                                                                            |
| 节点本地 PostgreSQL/Redis/文件                                                                                                                 | **增强节点（可选）**  | 只服务节点执行，不被 Cloudflare 轻量核心查询；不能成为轻量核心依赖                                                                                     |

**必须留在 Cloudflare 的数据**：用户认证/Session 与密码 Secret 管理、个人配置、收藏夹、文件元数据/权限、Provider Key 密文与密钥元数据、节点注册/公钥/能力/状态、任务队列/租约/权威结果、outbox。**允许节点本地保存**：执行临时文件、解析中间产物、浏览器 profile/cookies（敏感，最小权限/加密备份）、本地缓存、可选 PG/Redis 执行状态、需要恢复的长任务检查点。**可重建**：临时下载、缓存、索引/Embedding 中间产物、临时工作目录。**必须备份**：节点本地数据库/检查点/必要配置/已认证 profile（若业务需要）；节点身份密钥可由重新注册替代但备份须加密。

## 2. D1 与 PostgreSQL 差异与边界

- **D1**：SQLite 方言（非 PostgreSQL）；拒绝 `BEGIN`/`COMMIT`/`ROLLBACK` 等事务控制语句，`batch()` 把多条语句放在一个 SQLite 事务中原子提交；单库单线程串行；每 Worker 调用最多 6 D1 连接；查询/API 请求 30 秒上限；单行 2MB、100 列、100 参数；Free 单库 500MB / 总量 5GB（Paid 10GB 上限不可提高）；Worker Binding 不支持 per-query 超时/`AbortSignal`；只读副本需 Sessions API（`withSession("first-primary")` 或 bookmark）才保证会话内读己之写。Free 额度：5M 行读/天、100k 行写/天、5GB、10 库。
- **PostgreSQL**：仅在增强节点本地/可选 Node 开发环境使用（需要时可用其自身 PG/Redis）；不要求 Workers 通过 Hyperdrive 连接外部 PG；Hyperdrive 面向外部 PG/MySQL 且不托管数据库，不属于轻量核心依赖。
- **Drizzle**：本地 `drizzle-orm@0.45.4` 含 D1 导出；阶段 1 未引入 Drizzle D1 连接，D1 仅使用最小结构适配器（`prepare("SELECT 1").first()`）与独立 Wrangler D1 Migration；D1 schema/Drizzle D1 链路仍待后续实现。不修改现有 PostgreSQL Migration 历史。

### Repository 与迁移规则（不设计过度通用 SQL 抽象）

1. 业务模块只依赖明确的 Repository/Store 接口与领域 DTO（Zod 校验），不直接导入 D1、Drizzle 或 PostgreSQL 类型。
2. D1 与 PostgreSQL 各自独立 schema、独立迁移目录、独立适配器；不试图用一份 schema/SQL 同时适配两种数据库。
3. 事务按具体写用例封装在适配器内：D1 用 `batch()` 原子提交；PostgreSQL 可用事务；不暴露假定的统一交互式事务接口。
4. 避免 PostgreSQL 专有 SQL/类型（jsonb、数组、pgvector 操作符、扩展函数等）进入共享接口；SQLite 侧用文本/整数显式表示日期、布尔、JSON，并在适配器转换。
5. 为 Repository 端口建立契约测试（排序、唯一约束、事务回滚、空结果、冲突映射），分别跑可用适配器。

## 3. 文件协作、任务结果与跨存储一致性

- **D1 + R2 无分布式事务**：D1 记录权威业务状态/outbox；R2 写入对象。上传流程：写入临时/确定 key 对象 → 校验大小/hash → D1 提交元数据/状态/outbox（`batch()`）→ 对外可见；失败/孤儿对象由 Cron/outbox 清理。删除先 D1 标记 tombstone/状态，再异步删 R2，幂等可重试。
- **增强节点执行任务**：输入与权威状态保存在 D1/R2；节点通过任务级短时上传/下载凭证（或受控 Worker 代理）访问 R2，不持有长期 R2 密钥；大文件不放入任务消息。节点完成后把产物写到 R2 临时/任务 key 并回报 key、大小、hash、摘要；主系统校验后用 D1 原子写提交任务结果/outbox，再对外可见；重复回报幂等，不重复提交。失败/超时临时对象由对账清理。
- **无无限等待/节点迁移**：任务在 D1 有租约和 deadline；节点心跳/租约失效后任务可重新领取（有最大尝试次数），不依赖节点本地数据作为唯一副本；迁移/升级时旧节点 drain，未完成任务重排/检查点恢复，旧节点禁用；Cloudflare 轻量核心数据不受影响。
- **D1/Vectorize（若启用）**：无跨库事务/JOIN；D1 为权威记录并写 outbox，异步 Embedding/Vectorize 使用确定性 ID/版本/幂等重试；Vectorize 写入异步可见，查询结果回 D1 校验权限/tombstone/版本；对账 Cron 清理过期向量。Embedding Provider 目前未实现。
- **R2 一致性**：无自定义域缓存时强一致；启用 CDN 缓存时可能滞后，不能把 R2 缓存当作权限/状态真相。
- **页面工具（设计未实现）**：页面工具元数据/版本/权限/启用状态在 D1，文件在 R2；上传采用 staging → 校验 → D1 原子提交/outbox，禁用/删除先写 D1 状态并撤销启动令牌再异步清理 R2；R2 对象通过独立来源运行时 Worker 受控读取，不直接用公共 bucket；页面工具资源请求不依赖增强节点，元数据/文件读取需计入 D1/R2 免费额度。详见 [`docs/architecture/page-tools.md`](../architecture/page-tools.md)。

## 4. 当前实现

### PostgreSQL（本地/开发 Node 模式）

- **PostgreSQL 17** + **pgvector** 扩展（Docker 镜像 `pgvector/pgvector:pg17`），Drizzle ORM + `pg` 驱动；保留作为本地开发/可选适配器，不是轻量核心必须依赖。
- 当前唯一 PostgreSQL Migration：`packages/database/drizzle/0000_init_pgvector.sql`，仅执行 `CREATE EXTENSION IF NOT EXISTS vector;`；**V0.1 不定义任何业务表**。
- `packages/database/src/client.ts`：`createDatabaseClient({ connectionString, maxConnections?, onPoolError? })` 返回 `{ db, pool, checkConnection(), close() }`；`db` 为 Node PG Drizzle 实例。
- 脚本：`pnpm db:generate`、`pnpm db:migrate`、`pnpm db:check`；本地私有配置放 gitignored `local/.env`（优先级 `local/.env` > 根 `.env` > 应用 `.env`）。
- 迁移约束：所有结构变更必须通过 Migration，历史 Migration 禁止修改；PostgreSQL 工作流仍为 schema → generate → 审查 SQL → migrate → 提交。

### D1（阶段 1 骨架 + 阶段 2 认证表，已本地验证）

- 适配器：`packages/database/src/d1/client.ts` 导出 `createD1Client(database)`（同时从包根导出类型/函数，Worker 使用 `@ai-os/database/d1` 子路径避免打包 PG 驱动）；`D1PreparedStatementLike` 契约支持 `bind(...values)`、`first()`、`run()`、`all()`；`checkConnection()` 执行 `database.prepare("SELECT 1").first()`，缺少绑定或查询失败时抛错，由健康检查映射为 `503 degraded`。
- 独立迁移目录：`packages/database/d1/migrations/`；`0001_init.sql` 为阶段 1 占位基线（`SELECT 1;`）；`0002_auth.sql`（阶段 2）创建认证表，与 `packages/database/drizzle/` 的 PostgreSQL 迁移完全分开：
  - `auth_sessions`：`id TEXT PRIMARY KEY`、`token_hash TEXT NOT NULL UNIQUE`（只存 32 字节随机 token 的 SHA-256 十六进制，不存明文 token）、`created_at INTEGER NOT NULL`、`expires_at INTEGER NOT NULL`、`credential_version TEXT NOT NULL`（当前 `WORKBENCH_PASSWORD_HASH` 的带域分隔 SHA-256）、`revoked_at INTEGER`；索引 `idx_auth_sessions_expires_at(expires_at)`。
  - `auth_login_limits`：`client_key TEXT PRIMARY KEY`（客户端标识哈希）、`failed_attempts INTEGER NOT NULL`、`window_started_at INTEGER NOT NULL`、`locked_until INTEGER`、`updated_at INTEGER NOT NULL`。
- 存储适配器：`packages/auth/src/d1-store.ts` 提供 `createD1SessionStore(database)` 与 `createD1LoginLimitStore(database)`；缺少 D1 绑定或 SQL 失败包装为 `AuthError("AUTH_UNAVAILABLE")`（503），不回传底层细节；Worker 组合根注入 D1 store，Node 本地入口使用 `packages/auth/src/memory-store.ts` 内存存储（重启丢失，不使用 PostgreSQL 表）。
- Wrangler 配置：根 `wrangler.jsonc` 绑定 `DB`（`database_name: "personal-ai-os-db"`，`migrations_dir: "packages/database/d1/migrations"`）；本地命令 `pnpm d1:migrate:local` 使用 `--local`，不访问远程 D1。
- 验证范围：已在本地 `wrangler dev --local` / workerd 验证 `SELECT 1` 健康检查、缺少 D1 绑定时返回 `503 degraded`、本地 D1 migration（0001/0002）应用成功、登录写入/查询/撤销 Session、跨 Worker 重启复用 Cookie 校验 D1 Session、登录限流读取/锁定/重置、密码哈希轮换导致旧 Session 失效；未执行远程 D1 迁移或线上部署。
- 清理/后续：过期 Session 与限流记录目前仅在校验/登录时拒绝或重置，尚无 Cron 清理任务；D1 业务 schema/Repository、节点/任务/outbox、AI Provider 密文等仍未设计实现；Drizzle D1 链路待验证；不修改 PostgreSQL 迁移历史。

## 5. 环境、测试与待办

- 本地容器 `personal-ai-os-postgres`（PG 17.12 / pgvector 1.0.0，已应用迁移 0000）；测试服务器 `ai_os_test` 因 PostgreSQL 未安装 pgvector 暂不使用，不得改动其他数据库；凭据仅存被忽略的 `local/`，禁止提交或写入文档。
- 待设计/实现：D1 业务 schema/Repository 适配器、文件/节点/任务/outbox 表、AI Provider 密文表、过期 Session/限流记录清理任务、Drizzle D1 链路、D1 与 PostgreSQL 契约测试、节点数据备份/恢复脚本；均待用户确认后开始。
- 测试：`packages/database/tests/client.test.ts`（PostgreSQL 客户端）与 `packages/database/tests/d1-client.test.ts`（D1 连接检查/失败传播/缺少绑定）通过；`packages/auth/tests/d1-store.test.ts` 覆盖 D1 store 行映射/缺少绑定/限流 upsert 行为（fake D1，不依赖本地 D1 文件）。本地 D1 migration 与真实本地 D1 认证集成验证已执行，远程 D1 与线上部署未验证。
