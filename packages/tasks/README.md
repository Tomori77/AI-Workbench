# @ai-os/tasks

后台任务包（占位）。

## 规划范围

- 运行时无关的任务/队列契约、任务定义与处理器注册接口、幂等与重试/超时/租约语义。
- Cloudflare 轻量核心按需使用轻量异步任务（Queues 可选、Cron 周期任务）；不作为默认必需基础设施。
- 增强节点承载 `tasks.long-running` 等长任务：节点通过控制面注册/心跳/领取任务、租约续期与结果回传；心跳成功不等于能力可用，节点离线不无限等待。
- Node 本地开发/增强节点按需选择自身运行环境（pg-boss、PostgreSQL/Redis 等），不成为 Core/业务模块依赖，也不构造第二套工作台。

## 当前状态

V0.1 仅保留包骨架与构建/类型检查配置，**未实现任何运行时功能**。任务选型与增强节点协议见 [`docs/architecture/cloudflare-only.md`](../../docs/architecture/cloudflare-only.md) 与 [`docs/architecture/enhancement-nodes.md`](../../docs/architecture/enhancement-nodes.md)。
