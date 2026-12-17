# DATABASE

> 详细说明见 `docs/database/README.md`；最后核对：2026-12-17。

## 技术选型

- PostgreSQL 17 + pgvector 扩展；本地 Docker 镜像 `pgvector/pgvector:pg17`。
- Drizzle ORM + `pg`（node-postgres）驱动；drizzle-kit 管理 schema 与 Migration。
- 本地容器：`personal-ai-os-postgres`（PG 17.12 / pgvector 1.0.0，已应用迁移 0000）。

## Schema 现状

- 入口：`packages/database/src/schema/index.ts`。
- **V0.1 不定义任何业务表**；当前文件仅导出空模块并保留注释。
- 未来表必须添加到该入口或其拆分后被重新导出的文件，并通过新 Migration 交付。

## 迁移现状与规范

- 目录：`packages/database/drizzle/`，必须提交；历史 Migration 禁止修改。
- 当前唯一 Migration：`0000_init_pgvector.sql`，仅执行 `CREATE EXTENSION IF NOT EXISTS vector;`。
- 规则：
  - 所有数据库结构变更必须通过 Migration，不允许手工改库后不同步代码。
  - 需要手写 SQL 时使用 `drizzle-kit generate --custom`，再编辑生成文件。
  - 新变更必须新增 Migration；不创建虚假业务表。
- 工作流：修改 schema → `pnpm db:generate` → 审查 SQL → `pnpm db:migrate` → 提交 schema 与 Migration。

## 客户端与脚本

- `packages/database/src/client.ts`：`createDatabaseClient({ connectionString, maxConnections?, onPoolError? })` 返回 `{ db, pool, checkConnection(), close() }`。
- `db` 为类型化 Drizzle 实例；`checkConnection()` 执行 `SELECT 1`；`close()` 关闭连接池。
- `packages/database/scripts/check-connection.ts`：`pnpm db:check` 验证连接、输出版本与 pgvector 状态。
- `packages/database/drizzle.config.ts`：优先加载 `local/.env`，其次根目录 `.env`；schema 指向 `./src/schema/index.ts`，输出 `./drizzle`。

## 本地与测试环境

- 当前决定（2026-12-17）：**暂用本地 Docker PostgreSQL**（`local/.env` 指向 `localhost:5432/ai_os`）。
- 测试服务器上的独立库 `ai_os_test` 已创建但暂不使用：服务器 PostgreSQL 未安装 pgvector，迁移 `0000_init_pgvector` 执行失败，仅留下空的 `drizzle.__drizzle_migrations`。
- 测试服务器操作约定：不得改动其他数据库；凭据仅保存在被忽略的 `local/`，禁止提交或写入文档。
- 生产数据库配置尚未实现，标记 TODO。

## 待办

- 后续业务模块的 schema 与 Migration（Bookmarks、Knowledge、AI Chat 等）尚未设计，待对应阶段确认。
- 若启用测试服务器数据库，需先解决 pgvector 可用性（待确认方案）。
