# 部署规划

> **状态说明**：本文件描述规划中的部署拓扑。V0.1 **仅实现本地开发环境**（Docker Compose 运行 PostgreSQL + pgvector），生产部署配置尚未实现。

## 当前已实现（本地开发）

| 组件                  | 方式                                                                                    |
| --------------------- | --------------------------------------------------------------------------------------- |
| PostgreSQL + pgvector | 根目录 `docker-compose.yml`，`pnpm docker:db:up`                                        |
| API                   | `pnpm dev:api`（开发）/ `pnpm --filter @ai-os/api build && node apps/api/dist/index.js` |
| Web                   | `pnpm dev:web`（开发）/ `pnpm --filter @ai-os/web build` 产出 `apps/web/dist`           |
| Worker                | `apps/worker` 仅启动骨架，任务引擎接入后作为常驻进程                                    |
| MCP Server            | `apps/mcp-server` stdio 最小骨架                                                        |

## 规划中的生产拓扑（尚未实现）

```text
Browser
  │
  ├─► Cloudflare Pages  ──  apps/web 静态构建产物
  │
  └─► Cloudflare Tunnel ──► API 服务（apps/api，Docker Compose 部署）
                                │
                                ├─► PostgreSQL + pgvector
                                ├─► Worker（apps/worker，后续接入 pg-boss）
                                └─► Cloudflare R2（@ai-os/storage，后续接入）
```

| 组件     | 规划方案                                                                                      |
| -------- | --------------------------------------------------------------------------------------------- |
| Web      | 构建 `apps/web` 后部署到 Cloudflare Pages                                                     |
| API 暴露 | 通过 Cloudflare Tunnel 暴露自托管 API，避免直接开放端口                                       |
| 运行时   | 服务器上使用 Docker Compose 运行 API / Worker / PostgreSQL（后续补充生产 compose 与镜像构建） |
| 数据库   | 自托管 PostgreSQL 17 + pgvector（或兼容的托管 PostgreSQL）                                    |
| 对象存储 | Cloudflare R2，经 `@ai-os/storage` 适配                                                       |
| 后台任务 | pg-boss，经 `@ai-os/tasks` 与 `apps/worker` 运行                                              |

## 环境与密钥管理

- 统一环境变量模板为根目录 `.env.example`；真实本地配置放在 `local/.env`（`local/` 已加入 `.gitignore`），不提交版本库。
- 生产环境变量通过部署平台 / 密钥管理注入，至少需要：
  - `NODE_ENV=production`
  - `DATABASE_URL`
  - `API_HOST` / `API_PORT`
  - `CORS_ORIGINS`（设置为实际 Web 域名）
  - `VITE_API_BASE_URL`（Web 构建时指向 API 公网地址）
- 后续接入认证、AI Provider、R2 时新增的密钥同样通过环境变量注入，不写入代码或日志（Logger 已对常见敏感字段脱敏）。

## 部署前检查清单（当前可用部分）

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm lint
```

数据库迁移在生产发布流程中显式执行：`pnpm db:migrate`。
