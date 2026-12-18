# TASKS

> 最后更新：2026-12-18。每次只处理一个明确目标；未确认事项标记“待确认”。

## 当前任务

- **Tool Registry V0.1 最终验收审查（本次）**：审查四阶段源码/测试/文档与根配置，修复 scopes 规范化与非法 timeout 边界并补充回归测试；同步过期的项目状态文档。
  - 状态：已完成，尚未 Git 提交；全仓 test/typecheck/lint/format:check/build 通过。
- **Tool Registry V0.1 阶段 4（本次）**：实现 `ToolServiceImpl` 与 `createToolModule()`，接入 Core Module 生命周期、`tools.service` 服务权限、配置、停止/取消/有界等待、健康检查与测试。
  - 状态：已完成，尚未 Git 提交；全仓 test/typecheck/lint/format:check/build 通过。
- **Tool Registry V0.1 阶段 3**：实现 `ToolExecutorImpl`（执行校验、超时/取消、统一结果、底层 Promise 活动跟踪、安全日志）与测试。
  - 状态：已完成，尚未 Git 提交。
- **Tool Registry V0.1 阶段 2**：实现 `ToolRegistryImpl`（注册/注销/查询/列表、scopes 过滤、定义校验、metadata/定义快照隔离）与测试。
  - 状态：已完成，尚未 Git 提交。
- **Tool Registry V0.1 阶段 1**：实现 `packages/tools` 基础包（类型、错误、ID 规范化、配置、测试与 README）。
  - 状态：已完成，尚未 Git 提交。
- **AI Provider V0.1 文档同步与提交前检查**：更新根 `README.md`，核对记忆文档与 `packages/ai/README.md`。
  - 状态：已完成并已提交 `4794675`、推送至 `origin/main`。
- **AI Provider V0.1 审查问题修复**：修复 start/stop 生命周期竞争、usage 安全整数校验、配置阶段重复模型 ID 校验并补充测试。
  - 状态：已完成并已提交 `4794675`。
- **AI Provider V0.1**：实现 `packages/ai` 统一 Provider Adapter、DeepSeek 适配器、`AiService` 运行时、`createAiModule()`、测试与 README/记忆文档更新。
  - 状态：已完成并已提交 `4794675`。
- **Core V0.2 API 组合根接入**：实现健康 schema/聚合、API 生命周期、全局数据库服务、失败清理、幂等关闭、10 秒 HTTP 关闭宽限期与能力检测、`system` 保留前缀校验及测试。
  - 状态：已完成并已提交 `a94d612`。
- **Core V0.1 与项目记忆文档提交**：提交信息 `2daf001 fix(core): 改进生命周期回滚和路由挂载`，已包含 Core V0.1、`AGENTS.md`、`docs/project-memory/*`。
  - 状态：已完成。
- **项目长期记忆与 Git 管理规则**：已建立 `docs/project-memory/` 并记录记忆/Git 规则。
  - 状态：已完成。

## 下一步（待用户确认 / 待排期）

1. **AI 接入 API / 持久化（待排期）**
   - 将 `createAiModule()` 接入 `apps/api` 组合根与健康聚合；补充调用记录与用量持久化。
2. **Tools 接入 API / AI / MCP（待排期）**
   - 将 `createToolModule()` 接入 `apps/api` 组合根，后续按需接入 AI 与 MCP 适配。

## 后续规划（待排期，具体顺序待确认）

| 方向                                  | 当前状态    | 验收标准（阶段开始时细化）                         |
| ------------------------------------- | ----------- | -------------------------------------------------- |
| Better Auth / `@ai-os/auth`           | 占位包      | 认证、会话、敏感操作权限校验接入                   |
| AI Provider / `@ai-os/ai`             | V0.1 已完成 | 接入 API、持久化调用记录与用量                     |
| Tool Registry / `@ai-os/tools`        | V0.1 已完成 | Service/Module 已接入，待 API/AI/MCP 适配          |
| Task Engine / `@ai-os/tasks` + Worker | 占位包/骨架 | pg-boss 任务执行、失败处理与测试                   |
| MCP Client/Server / `@ai-os/mcp`      | 占位包/骨架 | MCP 工具与资源接入，不破坏模块隔离                 |
| Storage / `@ai-os/storage`            | 占位包      | R2 适配与配置注入                                  |
| Bookmarks / Knowledge 等业务模块      | 未开始      | 通过 Core 契约接入，具备配置、路由、健康检查与测试 |
| 生产部署                              | 仅规划      | Cloudflare Pages/Tunnel/R2 与生产 Compose 落地     |

## 待确认事项

- 测试服务器数据库与 pgvector 方案。
- 生产环境密钥管理与部署拓扑细节。
- 后续阶段优先级与范围。
