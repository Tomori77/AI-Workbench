# 数据库与 Migration

## 技术选型

- **PostgreSQL 17** + **pgvector** 扩展（Docker 镜像 `pgvector/pgvector:pg17`）
- **Drizzle ORM** + `pg`（node-postgres）驱动
- **drizzle-kit** 管理 schema 与 Migration

## 目录与文件

| 路径                                            | 说明                                                                  |
| ----------------------------------------------- | --------------------------------------------------------------------- |
| `packages/database/src/schema/index.ts`         | Drizzle schema 入口。V0.1 不定义任何业务表                            |
| `packages/database/src/client.ts`               | `createDatabaseClient` 工厂：创建连接池、Drizzle 实例、连接检查与关闭 |
| `packages/database/src/index.ts`                | 包导出                                                                |
| `packages/database/drizzle.config.ts`           | drizzle-kit 配置（优先读取 `local/.env`，其次根目录 `.env`）          |
| `packages/database/drizzle/`                    | Migration SQL 与元数据（必须提交，禁止修改历史 Migration）            |
| `packages/database/scripts/check-connection.ts` | `pnpm db:check`：验证连接、输出版本与 pgvector 状态                   |
| `docker-compose.yml`（根目录）                  | 本地 PostgreSQL 服务、健康检查与持久卷                                |

## 本地数据库

```bash
pnpm docker:db:up     # 启动 postgres 容器（等待 healthy）
docker-compose ps     # 查看状态（若已安装 Compose 插件，也可用 docker compose ps）
pnpm db:migrate       # 执行 Migration
pnpm db:check         # 验证连接 + pgvector
pnpm docker:db:down   # 停止并移除容器（数据卷保留）
```

本地私有配置放在 `local/.env`（`local/` 已加入 `.gitignore`，不会提交）；环境变量加载优先级为 `local/.env` > 根目录 `.env` > 应用目录 `.env`。Docker Compose 使用 `docker-compose.yml` 中的默认值（与 `.env.example` 一致），数据持久化在命名卷 `postgres_data`。

## 连接数据库（应用代码）

```ts
import { createDatabaseClient } from "@ai-os/database";

const database = createDatabaseClient({
  connectionString: process.env.DATABASE_URL,
  onPoolError: (error) => logger.error({ err: error }, "postgres pool error"),
});

await database.checkConnection(); // SELECT 1
// database.db 为类型化的 Drizzle 实例
await database.close();
```

## Migration 工作流

1. 修改 `packages/database/src/schema/index.ts`（或同目录下拆分后被其重新导出的文件）。
2. 生成 Migration：

   ```bash
   pnpm db:generate
   ```

3. 审查 `packages/database/drizzle/` 下新生成的 SQL。
4. 执行 Migration：

   ```bash
   pnpm db:migrate
   ```

5. 提交 schema 与 Migration 文件。

需要手写 SQL（例如启用扩展、创建索引）时使用自定义 Migration：

```bash
pnpm --filter @ai-os/database db:generate --custom --name=<migration_name>
```

随后编辑生成在 `packages/database/drizzle/` 下的空 SQL 文件。

### 约束

- **禁止修改已提交的历史 Migration**；需要修正时新增一条 Migration。
- 所有数据库变更必须通过 Migration，不允许手工改库后不同步代码。
- 当前唯一 Migration `0000_init_pgvector.sql` 仅执行 `CREATE EXTENSION IF NOT EXISTS vector;`，**未创建任何业务表**。
