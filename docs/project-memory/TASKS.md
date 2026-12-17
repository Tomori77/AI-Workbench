# TASKS

> 最后更新：2026-12-17。每次只处理一个明确目标；未确认事项标记“待确认”。

## 当前任务

- **同步架构文档与 Core V0.2 实际接口（本次）**：更新 `docs/architecture/README.md`、`docs/modules/README.md`。
  - 状态：已完成（待用户验收）；未自动 commit/push。
- **Core V0.2 API 组合根接入**：实现健康 schema/聚合、API 生命周期、全局数据库服务、失败清理、幂等关闭、10 秒 HTTP 关闭宽限期与能力检测、`system` 保留前缀校验及测试。
  - 状态：已完成（待用户验收）；未自动 commit/push。
- **Core V0.1 与项目记忆文档提交**：提交信息 `2daf001 fix(core): 改进生命周期回滚和路由挂载`，已包含 Core V0.1、`AGENTS.md`、`docs/project-memory/*`。
  - 状态：已完成。
- **项目长期记忆与 Git 管理规则**：已建立 `docs/project-memory/` 并记录记忆/Git 规则。
  - 状态：已完成。

## 下一步（待用户确认 / 待排期）

1. **Core V0.2 验收与提交确认**
   - 状态：等待用户验收；确认后再按规则提交当前未提交变更（代码、专题文档与记忆文档同阶段）。
   - 验收标准：全仓 test/typecheck/lint/format:check/build 通过；API 生命周期、健康聚合与关闭行为符合设计。

## 后续规划（待排期，具体顺序待确认）

| 方向                                  | 当前状态    | 验收标准（阶段开始时细化）                         |
| ------------------------------------- | ----------- | -------------------------------------------------- |
| Better Auth / `@ai-os/auth`           | 占位包      | 认证、会话、敏感操作权限校验接入                   |
| AI Provider / `@ai-os/ai`             | 占位包      | 统一 Provider Adapter 与测试                       |
| Tool Registry / `@ai-os/tools`        | 占位包      | 工具注册、调用与权限边界                           |
| Task Engine / `@ai-os/tasks` + Worker | 占位包/骨架 | pg-boss 任务执行、失败处理与测试                   |
| MCP Client/Server / `@ai-os/mcp`      | 占位包/骨架 | MCP 工具与资源接入，不破坏模块隔离                 |
| Storage / `@ai-os/storage`            | 占位包      | R2 适配与配置注入                                  |
| Bookmarks / Knowledge 等业务模块      | 未开始      | 通过 Core 契约接入，具备配置、路由、健康检查与测试 |
| 生产部署                              | 仅规划      | Cloudflare Pages/Tunnel/R2 与生产 Compose 落地     |

## 待确认事项

- 测试服务器数据库与 pgvector 方案。
- 生产环境密钥管理与部署拓扑细节。
- 后续阶段优先级与范围。
