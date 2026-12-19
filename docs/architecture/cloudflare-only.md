# Cloudflare 轻量核心架构（V0.1 设计）

> 状态（2026-12-18，阶段 B 部署执行器更新）：**阶段 1 本地骨架已实现**（Worker 入口 + Static Assets + D1 最小适配器/独立迁移）；**阶段 2 工作台密码登录、D1 Session、登录限流、API 默认拒绝认证与前端登录/退出已实现**，已在本地 `wrangler dev --local`/workerd 与真实浏览器验证；**阶段 3.1 已修复 `@ai-os/ai` Workers 兼容（Web Crypto `randomUUID`、`@ai-os/core/runtime`）并在 Worker/Node 组合根按配置条件注册 AI 模块**（未配置/无效配置跳过 AI 模块且不影响启动与健康 200）；**阶段 3.2 已实现受 Session 保护的 AI `providers`/`models`/`chat`（普通与 SSE）服务端 API**；**阶段 3.3 已实现 `@ai-os/api-client` 的 AI 方法与独立 SSE Parser（离线 mock 测试）**；**阶段 3.4 已实现工作台 AI 对话前端（Provider/模型选择与刷新、流式对话、停止生成、错误/Session 失效处理、安全文本/代码块展示，仅页面内存保存）及收尾修复**（本地单元/组件测试与本地 mock Provider 浏览器验证，不调用真实 DeepSeek API）；**部署向导阶段 B 已实现 `apps/deploy-wizard` 本地一次性部署执行器（仅监听 `127.0.0.1`、固定 Cloudflare API/Wrangler/线上验证端口、显式确认与 Mock 适配器测试），阶段 C 已实现独立静态向导 UI（本地服务同源提供页面/CSS/JS、严格 CSP、无第三方资源/浏览器存储、表单/预检/审批确认/进度结果/取消与敏感输入清理，jsdom/fake 与本地服务测试）**；**未线上部署、未连接真实 Cloudflare 账号/未使用 Cloudflare API Token**。聊天历史/持久化、AI Provider API Key 加密管理、R2、节点协议与控制面、部署向导真实账号/线上验证、页面工具（Page Tools）与真实 DeepSeek/线上 Free CPU 验证仍未实现/未验证。
>
> 说明：文件路径保留 `cloudflare-only.md` 以兼容已有链接；当前总体架构不是“整个项目只能部署在 Cloudflare”，而是 **Cloudflare 轻量核心工作台 + 可选、可替换、可迁移的增强服务器节点**。轻量核心本身仍可完全在 Cloudflare 上运行，不依赖服务器。

## 1. 总体定位

```text
Browser
  │  始终访问 Cloudflare
  ▼
Cloudflare Workers Static Assets（前端工作台）
  │  同源 /api/*
  ▼
Cloudflare Workers + Hono（轻量核心 API）
  ├─► D1：轻量业务数据、配置、权限、会话、节点/任务元数据
  ├─► R2：文件与附件
  ├─► KV（可选）：可丢弃缓存
  ├─► Cron Triggers：轻量周期任务
  ├─► Queues（按需）：轻量异步任务
  ├─► MCP HTTP Client / Server（轻量能力）
  ├─► 用户自有的外部 AI Provider（用户自己的 API Key；不使用 Cloudflare AI）
  ├─► 密码认证/Session、AI 密钥密文（见 workbench-auth.md）
  ├─► 页面工具目录/权限、R2 资源与独立来源运行时 Worker（HTML 页面工具；见 page-tools.md）
  └─► 增强节点控制面（节点元数据/能力快照/任务队列；节点主动出站连接）

可选、可替换的 Enhancement Node（Node.js + Docker Compose，服务器侧）
  ├─► 复杂 Agent / 长时间任务 / 浏览器自动化 / MCP stdio / 本地系统工具
  ├─► 大规模文件解析、批处理、Embedding、高 CPU/内存工具
  ├─► 可选本地 PostgreSQL/Redis/本地存储（节点自身运行需要时才使用）
  └─► 不托管前端，不复制完整工作台，不作为轻量核心必需依赖
```

核心约束：

1. **前端始终部署在 Cloudflare**；增强节点不托管前端，不是第二套独立工作台。
2. **没有服务器/没有启用增强功能时，轻量核心功能全部可用**（见第 2 节）。
3. **AI 使用用户自己的 DeepSeek/OpenAI 等兼容 Provider API Key，不使用 Cloudflare AI/Workers AI**；AI 调用在 Cloudflare Worker 通过统一 AI Provider 接口转发，费用由用户 Provider 账户承担。
4. **服务器只承载增强能力**；服务器下线、损坏、迁移、更换供应商不得影响 Cloudflare 上的前端与轻量核心。
5. **共享 Core、Tools、AI、业务模块公共契约**；增强节点通过适配器接入，不复制业务实现。
6. **不将付费 Cloudflare 服务作为默认前提**；Queues/Vectorize/Workflows/Durable Objects 等按真实需求与免费额度评估，不为了使用而引入；不承诺免费额度无限。
7. **能力/权限/节点状态必须后端校验**；不能仅靠 UI 隐藏按钮。

## 2. 轻量核心功能清单（必须独立于增强节点）

- 前端工作台与侧边栏。
- 工作台访问密码认证、Session 管理（阶段 2 已实现并在本地 workerd/真实浏览器验证：Workers Secret PBKDF2 哈希 + D1 Session/Cookie/登录限流 + API 默认拒绝 + 前端登录/退出；见 `workbench-auth.md`）。
- 个人信息及配置管理。
- 浏览器收藏夹管理、分类、标签、搜索。
- 文件上传、下载与管理（R2 文件 + D1 元数据）。
- 个人工具管理与基础工具调用（`@ai-os/tools` Native Tools）。
- HTML 页面工具（单 HTML/多文件工具包/外部 URL）：D1 元数据与权限、R2 文件、独立来源 iframe 沙箱与受限 Bridge；基本管理/运行不依赖增强节点（见 `page-tools.md`，设计未实现）。
- AI Provider 配置及调用（用户自己的 API Key；密钥加密/脱敏；见 `workbench-auth.md`）。
- 基础 AI 对话（保留 `@ai-os/ai` 公共接口；阶段 3.1–3.4 已实现 Workers 兼容、AI API/SSE、API Client 与前端对话页面，仅本地 mock 验证，未调用真实 Provider）。
- MCP HTTP Client / Server（按实际需求启用；见 `mcp-v0.1.md`）。
- 基础数据管理与轻量定时任务（Cron）。
- 轻量异步任务（仅在需要时启用 Queues；无 Queues 时核心功能仍可用）。
- 增强节点控制面的可用性：节点管理/状态可见，但节点离线不影响以上轻量功能。

以上功能不得要求增强服务器在线；不得因增强节点不可用导致 Core 模块启动失败。

## 3. 增强服务器功能清单（可选）

- 复杂 Agent 和多 Agent 协作（`agent.complex`）。
- 长时间运行任务（`tasks.long-running`）。
- 浏览器自动化（`browser.automation`）。
- MCP stdio（`mcp.stdio`）。
- 子进程和本地系统工具。
- 大规模文件解析、大批量数据处理（`data.processing`）。
- 大规模 Embedding（`embedding.batch`）。
- 高 CPU、内存或本地存储需求、需要完整 Node.js 环境的工具。

节点只按能力提供执行，不是完整工作台；节点可使用自己的 Node.js/TypeScript/Docker/PostgreSQL/Redis/浏览器环境，但不得把本地数据库或常驻进程变成轻量核心依赖。详细协议、状态、注册/心跳/任务/迁移/部署包见 [`enhancement-nodes.md`](./enhancement-nodes.md)。

## 4. 统一能力模型与隔离（摘要）

不在 Core 中加入套餐/计费逻辑；后端按以下五层分别判断：

- **Module**：模块是否注册/初始化。
- **Feature**：功能是否启用。
- **Runtime Capability**：当前运行环境是否支持（Cloudflare 或具体节点适配器）。
- **Permission**：当前 Session/调用者是否有权限（scopes/业务权限）。
- **Node Capability**：增强节点声明且当前健康的能力（含版本/约束；心跳成功不等于业务能力可用）。

**执行入口必须检查** `Module ∧ Feature ∧ Permission ∧ Runtime/Node Capability`，而不是只在 UI 隐藏。例如 `browser.automation` 在轻量核心不可用；仅当在线、健康且版本兼容的节点提供该能力且用户有权限时可用；节点离线时返回明确的 `TOOL_UNAVAILABLE`/`SERVICE_UNAVAILABLE` 类错误，不影响其他工具。详细定义见 `enhancement-nodes.md`。

## 5. Cloudflare 运行时与官方约束（2026-12-18 核对）

| 能力                       | 已核对事实（官方文档）                                                                                                                                                                                                                                                                                    | 轻量核心设计约束                                                                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers（API/定时/消费者） | Free：100,000 请求/天、10ms CPU/调用、128MB 内存、50 子请求、64 环境变量；HTTP 客户端保持连接时无硬性 wall-clock 上限；Paid $5/月最低（免费前提中不默认使用）。                                                                                                                                           | 所有业务按请求无状态；免费 CPU 是主要限制；不得依赖后台常驻进程/isolate 长期存活。                                                                             |
| 运行时与 Node 兼容         | 2026-08-04 起默认 `nodejs_compat`；`node:child_process` 等为非功能 stub；`request.signal` 在兼容日期 >= 2026-11-17（或 `enable_request_signal`）客户端断开时触发 abort，文档未承诺自动取消所有进行中 `fetch()`。                                                                                          | 不引入 Node-only 依赖到 Worker 入口；显式传播 `request.signal` 到 AI/Tools/MCP；`ctx.waitUntil` 仅响应/断开后最多 30 秒尽力窗口，可靠异步用 Queues（若启用）。 |
| Static Assets              | 静态请求免费且不限量；Free 20,000 文件/Paid 100,000，单文件 25MiB；`run_worker_first` 控制 API 路由；支持 SPA fallback。                                                                                                                                                                                  | 前端始终 Workers Static Assets；`/api/*` Worker-first；同源部署 `VITE_API_BASE_URL` 留空。                                                                     |
| D1                         | SQLite 方言；拒绝 `BEGIN`/`COMMIT`/`ROLLBACK` 等事务控制语句，`batch()` 单 SQLite 事务原子提交；单库单线程串行；每 Worker 调用最多 6 连接；查询/API 30 秒上限；单行 2MB、100 列、100 参数；Free 单库 500MB、总 5GB；不支持 per-query `AbortSignal`；只读副本需 Sessions API（`first-primary`/bookmark）。 | 仅存轻量元数据/配置/任务状态/outbox；事务按具体写用例用 `batch()`；不假设与 PostgreSQL 等价；跨存储一致用 outbox/幂等/对账。                                   |
| R2                         | 对象存储，无出口费用；Gateway 读取强一致（自定义域缓存可能滞后）；对象最大约 5TiB，单文件单次上传约 5GiB（分片可更大）。                                                                                                                                                                                  | 存文件/大对象；D1 存元数据与引用；节点通过短期任务级上传/下载凭证协作，不持有长期 R2 密钥。                                                                    |
| KV                         | 最终一致，其他位置可能滞后 60 秒以上；同 key 写 1 次/秒；值最大 25MiB。                                                                                                                                                                                                                                   | 仅可选可丢弃缓存；禁止做锁、计数器、Session、权限或权威数据；不默认引入。                                                                                      |
| Cron Triggers              | UTC 定时触发 `scheduled()`；Free 5 个/账户；单次最长 15 分钟；变更传播最长约 15 分钟；官方页面未明确失败自动重试语义。                                                                                                                                                                                    | 轻量周期任务（过期 Session 清理、outbox 对账）；必须幂等/防并发；不依赖精确准点或未核实的重试保证；调用计入 Worker 请求额度。                                  |
| Queues（按需）             | 免费 10k 操作/天、10k 队列、24 小时保留；至少一次投递、不保证顺序；默认重试 3 次（可配至 100）、可配 DLQ；单消息 128KB；消费者单次最长 15 分钟。                                                                                                                                                          | 仅轻量异步任务可选启用；消费者必须幂等；增强节点离线不能依赖队列兜底为无限执行；未启用时核心功能正常。                                                         |
| Vectorize（按需）          | 维度上限 1536、创建时固定度量；元数据 10KiB；topK 带元数据 50；写入异步通常数秒后可见；Free 30M 查询维/5M 存储维每月、100 索引；无本地模拟。                                                                                                                                                              | **不是轻量版默认依赖**；仅在明确知识检索功能时启用；与 D1/R2 无事务/JOIN，需 outbox；启用前需 Embedding 能力。                                                 |
| Workflows（按需）          | 持久多步流程、自动重试、sleep/waitForEvent；Free 3,000 步/天、1,024 步/实例、100 并发实例；Free 请求/CPU 与 Workers 共享限制；步骤/存储计费起始公告以官方为准。                                                                                                                                           | 不作为轻量版默认依赖；复杂多步流程按需求启用；增强节点擅长的长任务优先节点执行。                                                                               |
| Durable Objects（按需）    | 强一致单对象协调/alarms；Free 仅 SQLite 后端（100k 请求/天、13k GB-s/天、5M 行读/100k 行写/天、5GB）。                                                                                                                                                                                                    | 仅明确需要跨请求强一致协调/实时会话时引入；不作为 MCP/节点管理默认基础设施；成本/复杂度需评估。                                                                |
| Hyperdrive                 | 面向已有外部 PostgreSQL/MySQL 的连接池/加速，不托管数据库。                                                                                                                                                                                                                                               | 轻量核心不使用；增强节点本地 PostgreSQL 不需要 Hyperdrive；不引入外部数据库作为轻量核心依赖。                                                                  |

## 6. 资源预算与免费额度优先策略

轻量版以 **Cloudflare Free 实用可用** 为首要目标（不承诺无限、不把服务器当额度补丁）：

| 服务              | Free 额度（核对值）                              | 预算策略                                                                                                                                          |
| ----------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers           | 100k 请求/天；10ms CPU/调用；128MB；50 子请求    | 减少重复请求；分页/条件请求/客户端缓存；避免轮询风暴；AI 吞吐/JSON/SSE 解析与登录哈希 CPU 成本需实测；超限时返回明确 429/503 降级，不转嫁服务器。 |
| D1                | 5M 行读/天、100k 行写/天、5GB、10 库；单库 500MB | 索引与分页；避免每请求写 `last_seen`；Session 校验读 1 行；心跳更新合并/降频；不写心跳历史表；outbox 批量处理；近写额度时暂停非关键写入并提示。   |
| KV                | 100k 读/天、1k 写/天、1GB；同 key 1 写/秒        | 仅缓存热点小对象；默认不依赖 KV；设置 TTL/降级到 D1；禁止高频写。                                                                                 |
| R2                | 10GB-月、1M Class A、10M Class B、出口免费       | 文件/大对象放 R2；分页列表；大文件分片/限流；元数据放 D1；额度接近时限制新增大文件而非影响其他轻量功能。                                          |
| Queues            | 10k 操作/天、24h 保留                            | 仅按需启用的轻量异步任务；合并/批处理；失败重试上限；未启用/耗尽时明确降级，不阻塞核心请求。                                                      |
| Cron              | 5 触发器/账户                                    | 合并定时逻辑到少量 Cron（如每分钟只做一次心跳/outbox/清理检查）；只做幂等轻量工作；不每分钟大量写 D1。                                            |
| Vectorize         | 30M 查询维/5M 存储维/月（Free）                  | 非默认功能；按需启用限额/采样/缓存；Embedding 成本另计；额度耗尽只影响检索增强功能。                                                              |
| Workflows / DO    | Free 各有独立每日/存储额度                       | 非默认；按真实业务需求评估，开启前核算额度与降级行为；不得让基础工作流依赖它们。                                                                  |
| Cloudflare Access | Zero Trust Free 页面标注 $0、50 用户（可选）     | 仅作外层保护可选；不付费不强制；应用内 Session/认证必须独立可用。                                                                                 |
| AI Provider       | 由用户自己的 Provider 账户计费                   | 与 Cloudflare 费用分离：设置模型/输出/超时/重试/请求节奏限制、用量记录（脱敏）与取消；不使用 Cloudflare AI；额度/限流耗尽只影响 AI 功能。         |

**额度接近上限的降级原则**：优先保障认证、收藏夹、文件查看、基础设置等核心读/轻写功能；暂停非关键后台统计/缓存刷新、拒绝新增长文件/批任务、返回清晰错误与重试时间、启用客户端退避；不得把请求偷偷转发到增强节点或要求升级付费套餐才能继续使用轻量核心。

**不默认引入**：Vectorize、Durable Objects、Workflows、Queues、Hyperdrive、Cloudflare AI、付费 Workers 套餐；仅在具体功能需求和免费额度评估通过后启用。

## 7. 数据、认证与密钥（摘要）

- **D1 + R2 为轻量版主数据**：业务元数据/配置/权限/会话/任务元数据归 D1；文件/附件归 R2；KV 仅可选缓存；增强节点本地 PostgreSQL/Redis 只服务节点自身执行，不被轻量核心查询。
- **Repository 边界**：业务模块依赖 Repository 接口与领域 DTO；D1/PostgreSQL 独立 schema/migration/适配器；不设计通用 SQL 抽象；跨 D1/R2/节点结果用 outbox/幂等/对账。详见 `docs/database/README.md`。
- **AI 配置与模块注册（阶段 3.1）**：Worker 组合根允许字符串 env 白名单扩展 `DEEPSEEK_API_KEY`、`DEEPSEEK_MODELS`、`DEEPSEEK_BASE_URL`、`AI_REQUEST_TIMEOUT_MS`、`AI_STREAM_IDLE_TIMEOUT_MS`、`AI_MAX_RETRIES`（仍排除 `WORKBENCH_PASSWORD_HASH`/`DB` 等）；`DEEPSEEK_API_KEY` 只通过 Worker Secret/本地 `.dev.vars` 或 Node `local/.env` 提供，不写入 `wrangler.jsonc` 普通 vars、前端、日志、D1。组合根用 `inspectAiModuleConfig()` 复用 AI 配置规则区分 `unconfigured`/`configured`/`invalid`：仅 `configured` 注册 AI 模块；未配置记录非敏感状态；无效配置记录仅字段路径的脱敏 warn 并跳过注册，均不影响基础工作台启动与 `/api/v1/system/health`（未注册 AI 时无 `ai` 项，不伪装为全局故障）；已注册 AI 模块保留自身健康状态，上游 Provider 故障不影响基础工作台。`AiService` 通过 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 解析并注入 `createApp` 可选 `ai`；**阶段 3.2 已实现受 Session 保护的 AI API（providers/models/chat，普通与 SSE）并完成本地 workerd mock 验证**；阶段 3.3 已实现 `@ai-os/api-client` 的 AI 方法与独立 SSE Parser；阶段 3.4 已实现工作台前端 AI 对话页面（局部视图切换、Provider/模型选择、`streamChat` 流式输出、停止生成、错误保留内容与安全文本/代码块展示；仅内存保存、无聊天历史、无新依赖，经本地 mock Provider 浏览器验证）。阶段 3.2 还修复了 AI 运行时长期 `AbortController` 在 workerd 的跨请求 I/O 错误（改为每请求 `AbortController`）。2026-12-19 新增工作台内 DeepSeek 配置（设置页 + D1 `ai_provider_config` 密文 + `/api/v1/settings/ai` + 动态 resolver，env 配置保留回退；密钥由 `WORKBENCH_PASSWORD_HASH` 派生，哈希变更需重新填写；部署页不处理 AI Key）。
- **认证与密钥**：阶段 2 已实现 `WORKBENCH_PASSWORD_HASH`（Workers Secret，**PBKDF2-HMAC-SHA256，默认 10,000 次迭代**；本地 workerd 实测 100k 迭代使登录约增加 38ms，可能超过 Free 10ms CPU 预算，10k 增加约 4–6ms）、D1 `auth_sessions`（只存 token 哈希/过期/撤销/`credential_version`）与 `auth_login_limits`、`__Host-ai_os_session` Cookie（HttpOnly/Secure/SameSite=Lax/Path=/）、登录限流、全业务 API 默认 Session 校验、密码 Secret 更新后旧 Session 失效；Node 开发态使用内存存储。工作台内 DeepSeek API Key 已支持 AES-256-GCM 加密存 D1（密钥由 `WORKBENCH_PASSWORD_HASH` 派生，不存明文/不回显；哈希变更需重新填写）；独立主密钥/多版本轮换/多 Provider/撤销与节点共享密钥仍为后续设计（见 `workbench-auth.md`）；env `DEEPSEEK_API_KEY` 注入保留回退。
- **MCP**：HTTP Client/Server 在轻量核心；stdio 在增强节点 `mcp.stdio` 能力；请求级无状态、取消通过 `request.signal`，不依赖 isolate 生命周期。见 `mcp-v0.1.md`。
- **页面工具**：D1 存元数据/权限/版本，R2 存 HTML/静态资源，独立来源 Worker 受控提供资源并设置 CSP/安全头；浏览器 `sandbox="allow-scripts"`（无 `allow-same-origin`）隔离运行；默认无桥接/无网络，受限 `postMessage` 能力需后端授权，外部 URL 不代理。页面工具不是 Native Tools，基本页面工具不需要增强节点。见 `page-tools.md`（设计未实现）。
- **部署向导**：已确认采用独立静态向导页 + 仅监听 `127.0.0.1` 的一次性本地执行器；阶段 B 本地执行器与阶段 C 独立静态 UI 已实现并经 Mock/jsdom/fake 与本地服务测试（不保存 Token/Account ID/历史，不进入工作台 Worker，固定 Cloudflare API/Wrangler 操作、显式确认与失败停止；页面严格 CSP、无第三方资源/浏览器存储）；首次上线优先复用现有 Node CLI 部署向导（`pnpm --filter @ai-os/deploy-wizard start`），SEA EXE 仍为阶段 1 占位；线上登录/设置/更新流程需用户手动验证；日常更新用 Workers Builds + Git。见 `deployment-wizard.md`。

## 8. 现有代码兼容性核对（阶段 1–3.4 本地实现后状态）

| 位置                                                                     | 现状/兼容性结论                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | 需要的最小适配（后续，需确认）                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`                                                          | 模块/服务容器/路由/Hono 类型基本运行时无关；Node 接触点为 `env.ts` 顶层导入 `dotenv`、默认 `process.env`，`module.ts` 默认 `process.env`。阶段 1 新增 `@ai-os/core/runtime` 子路径排除 env/dotenv，Worker 与模块元数据包使用该子路径，公共接口未变。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Worker 组合根显式传 `{ env: stringMap }`；不调用 `loadEnvFile`。                                                                                                                                                                                                                                                                                           |
| `packages/tools`                                                         | 除 `node:crypto.randomUUID` 与带 unref 保护的 timer 外为 Web/JS 标准；活动集/stop 仅当前 isolate。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | 尚未接入 Worker；后续验证 `node:crypto.randomUUID`（Web Crypto 替换或兼容）与取消传播；不改公共接口。                                                                                                                                                                                                                                                      |
| `packages/ai`                                                            | 使用内置 `fetch`、`ReadableStream`/`TextDecoder`、`AbortController`、受保护 timer；**阶段 3.1 已将 `service.ts` 改为 Web Crypto `globalThis.crypto.randomUUID()`（移除 `node:crypto`），`module.ts` 改用 `@ai-os/core/runtime`（Worker bundle 无 `dotenv`/PG）**；导出 `inspectAiModuleConfig()` 复用现有配置校验，新增配置分类与消息类型；`createAiModule()` 仍在 `register` 读取 `DEEPSEEK_API_KEY` 创建 Provider；阶段 3.2 修复长期 `AbortController` 跨请求问题。                                                                                                                                                                                                                                                                                        | **阶段 3.1/3.2 已完成 Workers 兼容、组合根接入与 AI API/SSE 服务端**：仅配置完整有效时注册，经 `createApp` 可选 `ai` 使用；真实 Provider 网络行为与 10ms Free CPU 线上实测待后续；2026-12-19 已通过组合根动态凭据解析接入 D1 加密 DeepSeek 配置（新增导出 `createAiRuntime`，未改 `AiService`/`AiProvider` 公共接口）；独立主密钥轮换/多 Provider 待后续。 |
| `packages/logger`                                                        | pino 10.4.0 有 browser 入口；阶段 1 本地 workerd 验证 pino 可初始化并输出日志。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Node 保留 pino；Worker 继续复用现有 pino（已验证）；如后续遇到兼容/体积问题再评估同契约适配器。                                                                                                                                                                                                                                                            |
| `packages/database`                                                      | PostgreSQL + `pg` 适配器保留；阶段 1 新增 D1 最小适配器（`createD1Client().checkConnection()`）、`@ai-os/database/d1` 子路径与独立 D1 迁移目录；阶段 2 扩展 D1 statement 接口（`bind/first/run/all`）并新增 `0002_auth.sql` 认证表迁移（无文件/业务表）。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | 后续新增 D1 业务 schema/Repository 适配器与契约测试；不破坏 PG 适配器/迁移。                                                                                                                                                                                                                                                                               |
| `apps/api`                                                               | `createApp()` 已复用；Node 入口与阶段 1 Worker 独立入口 `worker.ts` 共用应用；Worker 已实现显式 env 映射、每 isolate 一次初始化、并发共享 Promise、失败 503 重试与 D1 健康检查；**阶段 2 已接入默认拒绝认证中间件、登录/会话/登出路由与 429 错误映射**；**阶段 3.1 已接入 AI 条件注册**：Worker env 白名单增加 6 个 AI 字段（仍排除密码哈希与绑定），Worker/Node 组合根按配置分类注册 AI 模块并注入 `createApp`；无效配置仅脱敏 warn；**阶段 3.2 已接入 AI providers/models/chat（普通与 SSE）路由、共享契约、错误映射与取消**；**阶段 3.3 已实现 `@ai-os/api-client` AI 方法与独立 SSE Parser（离线验证）**；2026-12-19 新增 `/api/v1/settings/ai` 与 D1 加密配置动态解析；Node 入口使用内存 Session/限流存储且不提供 D1 设置存储，保留原 PostgreSQL 流程。 | 后续接入聊天历史、节点协议端点与业务模块路由；保留 Node 本地入口与线上部署配置。                                                                                                                                                                                                                                                                           |
| `apps/web`                                                               | Vite 静态产物 `apps/web/dist` 已由本地 Static Assets 提供并验证首页/刷新；**阶段 2 新增登录页、认证状态检查与退出，API 请求带 `credentials: include`，不保存 token 到浏览器存储**；已用真实浏览器验证登录/刷新保持/退出/过期回登录页；**阶段 3.4 新增工作台内“系统状态 / AI 对话”局部视图切换与 AI 对话页面**：复用 `apiClient.ai`、Shared 请求校验、`streamChat`、`AbortController` 取消、完整轮次上下文、安全文本/代码块渲染与错误/Session 失效处理；无新依赖/路由/全局状态，对话仅存内存；本地 mock Provider 浏览器验证登录、切换、流式、停止、刷新默认视图与切页取消。                                                                                                                                                                                   | 2026-12-19 新增“设置”导航与 AI Provider 配置页（API Key 密码输入、不回显、不写浏览器存储）；无需 Worker 运行时；同源 API 时 `VITE_API_BASE_URL` 留空；聊天历史持久化留待后续。                                                                                                                                                                             |
| `apps/worker` / `apps/mcp-server`                                        | Node 常驻/stdio 骨架；`mcp-server` 使用 v1 SDK。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             | 不作为 Cloudflare 轻量核心必需进程；后续分别属于增强节点/可选 Node 工具；MCP v2 迁移待 MCP 阶段。                                                                                                                                                                                                                                                          |
| `packages/storage` / `packages/tasks` / `packages/auth` / `packages/mcp` | `packages/auth` 阶段 2 已实现（Web Crypto PBKDF2 哈希、AuthService、D1/内存 store、登录限流、离线哈希 CLI，18 项单测）；`storage`/`tasks`/`mcp` 仍为占位包。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | 后续分别实现 R2 适配器、运行时无关任务契约、MCP 核心与适配器；认证后续补充 Provider 密钥加密/管理、过期清理与可选 CSRF 校验。                                                                                                                                                                                                                              |

## 9. 参考（Cloudflare 官方文档，2026-12-18 核对）

- Workers 限制/定价：<https://developers.cloudflare.com/workers/platform/limits/>、<https://developers.cloudflare.com/workers/platform/pricing/>
- Workers Node 兼容/请求取消：<https://developers.cloudflare.com/workers/runtime-apis/nodejs/>、<https://developers.cloudflare.com/workers/runtime-apis/request/>、<https://developers.cloudflare.com/workers/runtime-apis/context/>
- Web Crypto 支持算法：<https://developers.cloudflare.com/workers/runtime-apis/web-crypto/>
- Workers Static Assets：<https://developers.cloudflare.com/workers/static-assets/>、<https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/>
- Workers Builds：<https://developers.cloudflare.com/workers/ci-cd/builds/>、<https://developers.cloudflare.com/workers/ci-cd/builds/limits-and-pricing/>
- D1 限制/定价/事务/Sessions：<https://developers.cloudflare.com/d1/platform/limits/>、<https://developers.cloudflare.com/d1/platform/pricing/>、<https://developers.cloudflare.com/d1/worker-api/d1-database/>、<https://developers.cloudflare.com/d1/best-practices/read-replication/>
- R2：<https://developers.cloudflare.com/r2/how-r2-works/>、<https://developers.cloudflare.com/r2/platform/limits/>、<https://developers.cloudflare.com/r2/pricing/>
- KV：<https://developers.cloudflare.com/kv/concepts/how-kv-works/>、<https://developers.cloudflare.com/kv/platform/limits/>、<https://developers.cloudflare.com/kv/platform/pricing/>
- Queues：<https://developers.cloudflare.com/queues/platform/limits/>、<https://developers.cloudflare.com/queues/platform/pricing/>、<https://developers.cloudflare.com/queues/reference/how-queues-works/>、<https://developers.cloudflare.com/queues/configuration/batching-retries/>
- Cron Triggers：<https://developers.cloudflare.com/workers/configuration/cron-triggers/>
- Vectorize：<https://developers.cloudflare.com/vectorize/get-started/intro/>、<https://developers.cloudflare.com/vectorize/platform/limits/>、<https://developers.cloudflare.com/vectorize/platform/pricing/>
- Workflows：<https://developers.cloudflare.com/workflows/reference/limits/>、<https://developers.cloudflare.com/workflows/reference/pricing/>
- Durable Objects：<https://developers.cloudflare.com/durable-objects/platform/pricing/>
- API Token/权限与 Access：<https://developers.cloudflare.com/fundamentals/api/get-started/create-token/>、<https://developers.cloudflare.com/fundamentals/api/reference/permissions/>、<https://www.cloudflare.com/plans/zero-trust-services/>
