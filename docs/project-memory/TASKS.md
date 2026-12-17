# TASKS

> 最后更新：2026-12-17。每次只处理一个明确目标；未确认事项标记“待确认”。

## 当前任务

- **提交 Core V0.1 与项目记忆文档**：按规则同阶段提交 `packages/core/*`、`pnpm-lock.yaml`、`AGENTS.md`、`docs/project-memory/*`。
  - 状态：已完成（提交信息：`fix(core): 改进生命周期回滚和路由挂载`）。
- **新增项目记忆与 Git 管理规则**：将规则写入 `AGENTS.md`、`DECISIONS.md`、`PROGRESS.md`、`TASKS.md`。
  - 状态：已完成（待用户验收）。
- **项目长期记忆初始化**：创建 `docs/project-memory/` 8 个文件并整理当前已知信息。
  - 状态：已完成（待用户验收）。

## 下一步（待用户确认 / 待排期）

1. **Core V0.1 验收**
   - 状态：等待用户验收。
   - 验收标准：用户确认当前 Core 实现与修复。
2. **同步现有专题文档**
   - 待办：更新 `docs/architecture/README.md`、`docs/modules/README.md` 中旧模块接口描述，使其与 Core V0.1 一致。
   - 验收标准：模块契约、生命周期、配置、路由、健康检查、权限规则与 `CORE.md` 和实际代码一致。
3. **API 组合根接入 Core 新能力（待确认）**
   - 内容：API 启动/关闭调用 `initialize/start/stop`，挂载模块路由 `mountRoutes`，健康接口聚合 `checkHealth`，并等待 `server.close()`。
   - 验收标准：生命周期顺序正确、模块路由可访问、健康响应包含模块状态、测试通过、不破坏现有 `/api/v1/system/health`。
   - 状态：待用户确认是否进入该阶段。

## 后续规划（待排期，具体顺序待确认）

| 方向 | 当前状态 | 验收标准（阶段开始时细化） |
| --- | --- | --- |
| Better Auth / `@ai-os/auth` | 占位包 | 认证、会话、敏感操作权限校验接入 |
| AI Provider / `@ai-os/ai` | 占位包 | 统一 Provider Adapter 与测试 |
| Tool Registry / `@ai-os/tools` | 占位包 | 工具注册、调用与权限边界 |
| Task Engine / `@ai-os/tasks` + Worker | 占位包/骨架 | pg-boss 任务执行、失败处理与测试 |
| MCP Client/Server / `@ai-os/mcp` | 占位包/骨架 | MCP 工具与资源接入，不破坏模块隔离 |
| Storage / `@ai-os/storage` | 占位包 | R2 适配与配置注入 |
| Bookmarks / Knowledge 等业务模块 | 未开始 | 通过 Core 契约接入，具备配置、路由、健康检查与测试 |
| 生产部署 | 仅规划 | Cloudflare Pages/Tunnel/R2 与生产 Compose 落地 |

## 待确认事项

- 测试服务器数据库与 pgvector 方案。
- 生产环境密钥管理与部署拓扑细节。
- 后续阶段优先级与范围。
