# TASKS

> 最后更新：2026-12-17。每次只处理一个明确目标；未确认事项标记“待确认”。

## 当前任务

- **AI Provider V0.1 文档同步与提交前检查（本次）**：更新根 `README.md`，核对记忆文档与 `packages/ai/README.md`，执行全仓检查。
  - 状态：已完成；AI Provider V0.1 尚未 Git 提交，未执行 commit/push。
- **AI Provider V0.1 审查问题修复**：修复 start/stop 生命周期竞争、usage 安全整数校验、配置阶段重复模型 ID 校验并补充测试。
  - 状态：已完成；未自动 commit/push。
- **AI Provider V0.1**：实现 `packages/ai` 统一 Provider Adapter、DeepSeek 适配器、`AiService` 运行时、`createAiModule()`、测试与 README/记忆文档更新。
  - 状态：已完成，尚未 Git 提交；审查问题已修复。
- **Core V0.2 API 组合根接入**：实现健康 schema/聚合、API 生命周期、全局数据库服务、失败清理、幂等关闭、10 秒 HTTP 关闭宽限期与能力检测、`system` 保留前缀校验及测试。
  - 状态：已完成并已提交 `a94d612`。
- **Core V0.1 与项目记忆文档提交**：提交信息 `2daf001 fix(core): 改进生命周期回滚和路由挂载`，已包含 Core V0.1、`AGENTS.md`、`docs/project-memory/*`。
  - 状态：已完成。
- **项目长期记忆与 Git 管理规则**：已建立 `docs/project-memory/` 并记录记忆/Git 规则。
  - 状态：已完成。

## 下一步（待用户确认 / 待排期）

1. **AI Provider V0.1 提交确认**
   - 状态：等待用户确认提交；确认后按规则提交 `packages/ai`、`pnpm-lock.yaml`、根 `README.md` 与记忆文档。
   - 验收标准：全仓 test/typecheck/lint/format:check/build 通过；降级、流式、停止、用量与错误语义符合设计。
2. **AI 接入 API / 持久化（待排期）**
   - 将 `createAiModule()` 接入 `apps/api` 组合根与健康聚合；补充调用记录与用量持久化。

## 后续规划（待排期，具体顺序待确认）

| 方向                                  | 当前状态    | 验收标准（阶段开始时细化）                         |
| ------------------------------------- | ----------- | -------------------------------------------------- |
| Better Auth / `@ai-os/auth`           | 占位包      | 认证、会话、敏感操作权限校验接入                   |
| AI Provider / `@ai-os/ai`             | V0.1 已完成 | 接入 API、持久化调用记录与用量                     |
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
