# TASKS

> 最后更新：2026-12-18。每次只处理一个明确目标；未确认事项标记“待确认”。

## 当前任务

- **Windows 独立部署器阶段 2：Release 流水线与下载校验（已完成本地验证，未提交）**：新增仅 Windows 的 `.github/workflows/release.yml`（`push` 稳定 tag `vX.Y.Z`、固定仓库 `Tomori77/AI-Workbench`、仅 `GITHUB_TOKEN`、Node 24.18.1/pnpm 10.16.1），构建 Worker dry-run/Web/迁移/SEA EXE，产出 `deploy-manifest.json`、`checksums.txt`、`personal-ai-os-<version>-bundle.zip`、`deploy-wizard.exe`，以 `draft=false`、`prerelease=false` 创建正式 Release；新增 `apps/deploy-wizard/src/release/` 实现多模块 Manifest、checksums、确定性安全 ZIP 读写、Artifact 精确校验、固定仓库 GitHub Release 下载校验（HTTPS + 官方资产域逐跳重定向校验）与 builder/CLI；排除 source maps/测试/`.env`/`.dev.vars`/`local/`/`node_modules`/临时文件，拒绝敏感 var 名；记录多模块 Manifest、Secret 继承实际 Version ID（非 latest）、D1 REST 批量事务原子性未验证（阶段 3）、迁移 Expand/Contract 等设计约束；不实现 Cloudflare 直接部署/D1 migration runner/Worker Versions/Deployments API，不修改 Core/Auth/AI/Tools。
  - 状态：**阶段 2 本地实现与验证完成，未提交 Git**；部署向导 15 个测试文件/84 项通过（新增 4 个文件/27 项），typecheck/build/目标 ESLint/Prettier 通过；使用真实 Wrangler dry-run 输出/`apps/web/dist`/迁移/Stage 1 EXE 运行 `build-cli` 生成并自校验 Manifest/ZIP/checksums（1 Worker 模块、3 Web 文件、2 迁移、ZIP 296,594 字节）；未推送 tag/未触发 GitHub Actions/未发布真实 Release；**阶段 2 完成后停止，不自动进入阶段 3**。

- **Windows 独立部署器阶段 1：SEA 最小验证（已完成，未提交）**：仅 Windows x64，Node.js `v24.18.1` + esbuild + Node SEA + postject 生成单个 `deploy-wizard.exe`；内嵌 UI 与本地服务，支持 `--no-open`、随机本地端口、本地访问 Token、`/api/shutdown` 退出清理；新增 `scripts/build-sea.mjs`、`scripts/verify-sea-windows.ps1`、`sea-entry.ts`、`windows-browser.ts` 及测试；不实现 Cloudflare API/Release/migration/发布流水线。
  - 状态：**阶段 1 验证通过，未提交 Git**；部署向导 11 个测试文件/57 项通过，typecheck/build/目标 ESLint/Prettier 通过；EXE 92,774,400 字节，fuse/blob 校验通过；PowerShell 干净 PATH + 中文空格路径验证通过（127.0.0.1 随机端口、HTML/CSS/JS、Token 注入、401、shutdown 200、退出码 0、端口释放、无残留文件、两次端口不同）；人工双击自动打开浏览器与独立干净虚拟机验证待用户确认；**阶段 1 验收通过后停止，不自动进入阶段 2**。

- **部署向导阶段 D：真实环境验证（进行中）**：真实 Cloudflare API 权限/端点、Wrangler 构建/D1/远程迁移/部署/Secret、代理感知 fetch 修复、部署页移除 AI 配置（改由工作台内填写）、同名 Worker/D1 检测与更新/复用审批；不修改 Core/Auth/AI/Tools，不自动删除已创建资源。
  - 状态：**代理修复与部署页/执行器 AI 配置移除已完成；部署向导 9 个测试文件/51 项通过，build/typecheck/ESLint/Prettier 通过；真实资源已由向导创建（D1 `personal-ai-os-db`、Worker `personal-ai-os`），待用户手动复测登录/Session/登出、D1 表结构、同名更新流程与真实浏览器交互；未提交 Git。**
- **部署向导阶段 C：独立静态向导 UI（前序任务）**：在 `apps/deploy-wizard` 现有阶段 B 接口/执行器之上实现独立静态向导页面（`static/index.html`+`styles.css`、`src/ui/app.ts`+`main.ts`）、本地服务同源静态资源与严格 CSP、本地访问 Token 元信息注入及 CLI 启动入口；页面支持部署信息输入、调用既有 `/api/plan` 预检并展示计划/同名资源处理情况/风险、显式确认与同名资源审批准确传递、调用既有 `/api/deploy`、进度/成功/失败/取消状态、展示工作台访问地址与撤销 Token 提醒、清空页面状态/敏感输入；不实现新部署逻辑、不重构阶段 B、不使用浏览器存储/第三方资源、不访问真实网络/Cloudflare。
  - 状态：**阶段 C 本地实现与 jsdom/fake fetch/本地静态服务测试完成，未提交 Git**；新增 `tests/ui.test.ts` 与 `tests/ui-server.test.ts` 共 2 个测试文件/9 项通过；`pnpm --filter @ai-os/deploy-wizard typecheck`、`build`、目标 ESLint/Prettier 通过；仅新增 jsdom 测试 devDependency（复用工作区已有版本）；未修改 Core/Auth/AI/Tools/已有前端业务；未重跑全仓测试、未重跑阶段 B 测试、未连接真实 Cloudflare/未执行真实部署；**等待用户验收阶段 C，审核通过后再确认阶段 D（真实账号/真实 Wrangler 受控适配验证与真实浏览器冒烟建议）。**
- **部署向导阶段 B：本地一次性部署执行器（前序任务）**：按已确认设计在 `apps/deploy-wizard` 实现仅监听 `127.0.0.1` 的一次性本地部署执行器：只读预检与脱敏部署计划、同名 Worker/D1 检测与显式审批、构建/远程 D1 Migration/Worker+Static Assets 部署/Secret 配置/线上验证固定端口与适配器、本地 HTTP `/api/plan`/`/api/deploy`/`/api/cancel` 保护、失败停止且保留已创建资源不自动删除，并复用现有 Wrangler/构建/Auth Hash/AI 配置实现；使用 Mock Cloudflare/Wrangler/线上验证适配器补充测试与文档同步。
  - 状态：**阶段 B 本地实现与 Mock/本地测试完成，未提交 Git**；`@ai-os/deploy-wizard` 阶段 B 6 个测试文件/40 项通过（本次阶段 C 未重跑）；`typecheck`、`build`、目标 ESLint/Prettier 通过；阶段 C 已接入 UI；未连接真实 Cloudflare 账号/使用 API Token、未执行真实 Wrangler 远程命令/DeepSeek/线上部署；未修改 Core/Auth/AI/Tools/前端实现或数据库配置。
- **阶段 3.4：前端 AI 对话功能（前序任务）**：按已确认设计在工作台增加可用 AI 对话页面：局部视图导航、Provider/Model 选择与刷新、`apiClient.ai.streamChat` 流式对话、停止生成、完整轮次上下文、错误/Session 失效处理、安全文本/围栏代码块展示、输入/IME/自动滚动，并补充测试、浏览器 mock 验证与文档/记忆。
  - 状态：**本地实现与验证完成（含 2026-12-18 收尾修复），未提交 Git**；Web 测试 69 项/7 文件（阶段 3.4 及收尾修复新增 61 项），全仓 410 项/43 文件通过；`pnpm build`、`pnpm typecheck`、`pnpm lint`、`pnpm format:check`、`pnpm worker:dry-run`、`git diff --check` 通过；修复流式渲染性能、Shared `maxRequestBytes` UTF-8 字节预检、移除未使用 `runId`、IME `keyCode === 229`、未配置刷新错误、退出登录立即取消请求，并补充 StrictMode/stop-done/旧请求迟到事件/卸载迟到事件/models 401/字节超限等竞态测试；本地 Node API + Vite + 临时 mock Provider 浏览器验证登录、导航切换、模型选择、流式、停止、中文 IME、切换取消、刷新默认视图、会话失效回登录页与无应用浏览器存储（无真实 Key/Provider）；未实现聊天历史/持久化、多会话、编辑/重新生成、上传、工具调用 UI、Provider Key 管理、高级参数、完整 Markdown、真实 Provider/线上部署。**等待最终审查，不自动进入下一阶段。**
- **阶段 3.3：AI API Client 与 SSE 流式解析（前序任务）**：在 `packages/api-client` 新增 AI Provider/模型/普通对话/流式对话方法，新增独立通用 SSE Parser，复用 shared Zod 契约与现有请求/错误机制，补全取消、资源释放、错误分类与离线测试，并同步文档/记忆。
  - 状态：**本地实现与验证完成，未提交 Git**；API Client 40 项/3 文件（原 client 7 + SSE 16 + AI 17），全仓 349 项/37 文件通过；`pnpm build` 18/18、`pnpm typecheck` 28 任务、`pnpm lint`、`pnpm format:check` 通过；`pnpm worker:dry-run` 成功（991.89 KiB / gzip 168.62 KiB，bundle 无 `node:crypto`/`dotenv`/PG）；测试全部使用 mock fetch/可控 ReadableStream，不联网、不调用真实 Provider；阶段 3.3 当时未开发前端聊天 UI（阶段 3.4 已实现）、聊天历史、Provider Key 管理；未线上部署。
- **阶段 3.2：AI API 与共享契约（前序任务）**：新增 `packages/shared/src/ai.ts` 共享 Zod schema/类型，实现 `GET /api/v1/ai/providers`、`GET /api/v1/ai/models`、`POST /api/v1/ai/chat`（普通与 SSE 流式）、API 适配层错误映射、`createApp` 可选 `AiService` 集成与请求限制，并补充 shared/API 测试及文档/记忆。
  - 状态：**本地实现与验证完成，未提交 Git**；全仓 316 项测试/35 文件通过，shared 16 项（含 AI 6 项）、API 63 项/6 文件（含 AI 24 项）、AI 66 项；build 18/18、typecheck 28 任务、lint、format:check 通过；`pnpm worker:dry-run` 成功（991.89 KiB / gzip 168.62 KiB）；本地 workerd + mock Provider、Node HTTP + mock Provider 冒烟通过（非真实 DeepSeek/非线上）；发现并最小修复 `packages/ai` 运行时长期 `AbortController` 跨请求 I/O 错误（改为每请求 `AbortController`）；未实现前端 AI 对话/聊天历史、API Client SSE 解析（已在阶段 3.3 完成）或线上部署。
- **阶段 3.1：AI 模块 Workers 兼容性修复与接入（前序任务）**：修复 `packages/ai` 的 `node:crypto` 与 Core root 导入，新增 `inspectAiModuleConfig()` 配置分类，扩展 Worker env allowlist，Worker/Node 组合根条件注册 AI 模块并预留 `AiService`，补充 Logger 脱敏、配置示例、测试与文档。
  - 状态：**本地实现与验证完成，未提交 Git**；全仓 286 项测试/33 文件通过，build 18/18、typecheck 28 任务、lint、format:check 通过；`pnpm worker:dry-run` 成功（969.35 KiB / gzip 164.00 KiB），bundle 无 `node:crypto`/`dotenv`/PG；本地 workerd（真实 D1）验证未配置/有效/无效三态 AI 配置与健康 200；Node 入口三态冒烟通过；阶段 3.1 当时未开发 AI API/SSE/前端对话（后续阶段已完成），未修改 Core/Tools/Auth/DB 公共接口或 AI 业务逻辑；未线上部署、未实测 Workers Free CPU/SSE。
- **阶段 2：工作台密码登录与 Session（前序任务）**：实现 `@ai-os/auth`（Web Crypto PBKDF2-HMAC-SHA256 默认 10k 迭代、离线哈希 CLI、AuthService、D1/内存 Session 与限流 store）、D1 `0002_auth.sql`、API 默认拒绝认证中间件与 `/api/v1/auth/{login,session,logout}`（`__Host-ai_os_session` Cookie、401/429/503 envelope）、共享 schema/错误码与 API client，Web 登录页/会话检查/退出，以及单元/接口/本地 workerd/真实浏览器验证。
  - 状态：**本地实现与验证完成，未提交 Git**；全仓 276 项测试通过，build/typecheck/lint/format 通过；本地 workerd（真实 D1）与真实浏览器登录/刷新/退出/过期/限流/重启持久化/密码轮换/默认拒绝验证通过；Node 入口冒烟通过；未线上部署、未实测线上 Workers CPU、无真实 Cloudflare 账号/API Token；未修改 Core/AI/Tools 公共接口。
- **Cloudflare 轻量核心阶段 1：Worker + Static Assets + D1 最小骨架（前序任务）**：实现独立 Worker 入口（复用 `createApp()`/Core `ModuleRegistry`，显式 env 映射、每 isolate 初始化一次、并发共享 Promise、初始化失败 503 JSON 可重试）、最小 D1 适配器与独立 D1 迁移、Wrangler 配置（Static Assets、`/api/*` Worker-first、SPA fallback、D1 绑定、`compatibility_date = 2026-01-01`、未启用 `nodejs_compat`）、本地脚本/忽略规则、测试与文档同步。
  - 状态：**本地实现完成并已在本地 `wrangler dev --local` / workerd 验证**（启动、健康 200/缺少 D1 时 503 degraded、D1 本地迁移、首页/刷新、模块仅初始化一次、pino 日志）；**未连接真实 Cloudflare 账号、未使用 API Token、未执行线上部署；未提交 Git**。未实现登录认证、AI、R2、Page Tools、增强节点；阶段 2 已在同一工作区继续实现认证。
- **Page Tools 安全补充审查（前序任务，仅文档）**：基于当前 `page-tools.md` 与项目记忆，补充 iframe 网络隔离与 CSP、内联/严格兼容模式、浏览器能力/导航矩阵、外部 URL 策略、启动令牌传递/生命周期/逐请求校验与缓存撤销、ZIP 校验/资源限制、Workers Free A/B 方案与分层测试计划；同步项目记忆与架构索引。
  - 状态：安全设计文档已完成，**尚未 Git 提交、未实现/未实测**；未修改业务代码/Core/Tools/AI/依赖/`package.json`/DB Schema/Migration/前端，未执行安装依赖/迁移/Git 操作；等待用户确认待确认决策。
- **HTML 页面工具（Page Tools）架构设计与文档修订（上一轮，仅文档）**：核对现有 `packages/tools`/前端/API 与架构文档，设计单 HTML/多文件工具包/外部 URL 的独立来源 iframe 沙箱、受限 postMessage Bridge、D1/R2/Worker 资源服务、五层权限与撤销、增强节点边界、前端管理与工具中心 UX，并明确 Native vs Page 边界；新增 `docs/architecture/page-tools.md` 并同步必要项目文档与记忆。
  - 状态：文档设计已完成，**尚未 Git 提交**；未修改业务代码/依赖/`package.json`/DB schema/Migration/前端，未执行安装依赖/迁移/Git 操作；等待用户确认待确认决策。
- **总体架构修订：Cloudflare 轻量核心 + 可移植增强节点、访问认证与一次性部署向导（上一轮，仅文档）**：按“前端始终 Cloudflare、轻量核心不依赖服务器、AI 用用户自己的第三方 Key/不使用 Cloudflare AI、增强节点可替换可迁移、共享 Core/Tools/AI/业务契约”目标，核对官方文档与实际代码，新增增强节点/认证密钥/部署向导设计，修订 Cloudflare 轻量核心、MCP、部署/数据库/API/模块文档与项目记忆。
  - 状态：文档修订已完成，**尚未 Git 提交**；未修改业务代码、依赖、`package.json`、DB schema/Migration，未执行迁移/安装依赖/Git 操作；等待用户确认架构与待确认决策。
- **MCP V0.1 设计修订（包含在上项）**：统一 MCP 核心；HTTP 在轻量核心；stdio 通过增强节点 `mcp.stdio` 或本地 Node；无 DO/长连接 Session；输出 `docs/architecture/mcp-v0.1.md`。
  - 状态：设计已完成；未开始阶段 1，未改 `packages/mcp`/`apps/mcp-server` 代码或依赖。
- **Tool Registry V0.1 最终验收审查**：修复 scopes 规范化与非法 timeout 边界并补充回归测试；同步过期文档。
  - 状态：已完成并已提交 `ff65018`、推送至 `origin/main`；全仓 test/typecheck/lint/format:check/build 通过（Tools 7 文件/81 项；全仓 231 项）。
- **Tool Registry V0.1 阶段 4**：`ToolServiceImpl` 与 `createToolModule()`、Core 生命周期、`tools.service` 权限、配置、停止/取消/有界等待、健康检查与测试。
  - 状态：已完成并包含在 `ff65018`。
- **Tool Registry V0.1 阶段 3**：`ToolExecutorImpl`（执行校验、超时/取消、统一结果、活动跟踪、安全日志）与测试。
  - 状态：已完成并包含在 `ff65018`。
- **Tool Registry V0.1 阶段 2**：`ToolRegistryImpl`（注册/注销/查询/列表、scopes 过滤、定义校验、快照隔离）与测试。
  - 状态：已完成并包含在 `ff65018`。
- **Tool Registry V0.1 阶段 1**：`packages/tools` 基础包/类型/错误/ID 规范化/配置/README/测试。
  - 状态：已完成并包含在 `ff65018`。
- **MCP 基础设施 V0.1 原始设计**：核对 SDK 文档与 Core/Tools 实际契约（未改文件）。
  - 状态：已完成；已按新架构修订落盘。
- **AI Provider V0.1 及审查修复/文档同步**：统一 Provider/DeepSeek/运行时/模块集成、生命周期竞争/usage/重复模型 ID 修复；提交 `4794675` 并推送。
  - 状态：已完成；尚未接入 API 路由与数据库持久化，无 Embedding 能力。
- **Core V0.2 API 组合根接入**：实现健康聚合、生命周期状态机、失败清理、幂等关闭、关闭宽限期与能力检测、`system` 保留前缀校验及测试。
  - 状态：已完成并已提交 `a94d612`。
- **Core V0.1 与项目记忆文档**：提交 `2daf001 fix(core): 改进生命周期回滚和路由挂载`（含 `AGENTS.md`、`docs/project-memory/*`）。
  - 状态：已完成。

## 下一步（待用户确认 / 待排期）

1. **确认本次总体架构与页面工具设计提案（待确认）**
   - 确认 Cloudflare 轻量核心 + 可移植增强节点方向；认证（Argon2id/PBKDF2、Session TTL、Cloudflare Access）；AI Key 存储（Secret vs D1 加密多 Provider、节点取用方式）；节点协议细节；部署向导 Token 权限（执行方式已确认并完成阶段 B）；免费额度策略与可选服务启用条件。
   - 确认 HTML 页面工具：独立子域名 vs 独立可注册域名、首期 Bridge 能力（storage/clipboard/downloads/openExternal）、上传限制与 ZIP 校验路径、外部 URL 限制/回退、启动令牌与缓存策略、默认权限/Feature、版本保留/删除策略、实现独立包/模块与工具中心布局；确认页面工具实现不早于核心认证/D1/R2 基础，不修改 Native Tools 公共契约且不通过增强节点托管基本页面工具。
   - 确认 Page Tools 安全补充：CSP 兼容/严格模式默认值、路径绑定启动令牌日志/历史暴露与脱敏、是否评估一次性启动交换/受控 CORS 头、推荐上传限额与 ZIP A/B 方案、资源默认 `no-store`、文件选择器风险提示、测试须区分真实 workerd/真实浏览器且未实测前不冻结设计为已验证。
2. **后续阶段（待用户确认后开始，当前未开始）**
   - 阶段 3 总体设计已审查通过并完成阶段 3.1（AI Workers 兼容与组合根接入）、阶段 3.2（AI API 与共享契约）、阶段 3.3（AI API Client 与 SSE 流式解析）、阶段 3.4（前端 AI 对话功能）、部署向导阶段 B（本地一次性执行器）与阶段 C（独立静态向导 UI）；**后续阶段等待用户确认后再开始，不自动进入**。后续候选：阶段 D 真实账号/真实 Wrangler 受控适配验证与真实浏览器冒烟、聊天历史/持久化、多会话、消息编辑/重新生成、用户 Provider Key 安全管理、真实 Provider 验证、R2 文件管理、Page Tools、MCP、增强节点；具体下一阶段范围待用户指定。
3. **AI / Tools 接入与新功能（后续按优先级）**
   - 阶段 3.2 已实现 AI API/SSE 服务端与共享契约，阶段 3.3 已实现 API Client AI 方法/独立 SSE Parser（离线测试），阶段 3.4 已实现前端 AI 对话页面（页面内存，本地 mock 浏览器验证）；聊天历史/持久化、用户 Provider Key 管理、真实 DeepSeek 验证与 Workers 线上 CPU 实测待后续；Tools 接入 API，后续按 MCP 设计接入。
4. **增强节点与部署向导（在轻量核心/认证稳定后）**
   - 增强节点协议/控制面/Docker 部署包/备份迁移/测试；部署向导阶段 B 执行器与阶段 C 独立静态 UI 已实现并经 Mock/jsdom/fake 与本地服务测试验证，阶段 D 真实账号/真实 Wrangler 受控适配验证、真实浏览器手工冒烟与 Workers Builds + Git 自动部署待后续确认。
5. **MCP V0.1 阶段 1–6（待用户确认设计后开始）**
   - 严格按修订设计：统一核心 + 轻量核心 HTTP 适配器 + 节点/Node stdio 子路径；不依赖 isolate 生命周期；不引入 DO/长连接 Session。

## 后续规划（待排期，具体顺序待确认）

| 方向                                             | 当前状态                                                                                                                                                                     | 验收标准（阶段开始时细化）                                                                                                                                                                                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 总体架构：轻量核心 + 增强节点                    | 设计完成，未实现                                                                                                                                                             | 无服务器时轻量核心可用；节点离线不影响核心；共享契约；文档与测试齐全                                                                                                                                                                                        |
| HTML 页面工具（Page Tools）                      | 设计完成，未实现/未实测                                                                                                                                                      | 单 HTML/工具包/外部 URL 管理；CSP 网络隔离；路径令牌逐请求校验/撤销；ZIP 重校验/限额；默认拒绝/受限 Bridge；基本功能不依赖节点；安全测试计划区分真实 workerd/浏览器                                                                                         |
| 工作台密码认证/Session                           | 阶段 2 已实现并本地 workerd/真实浏览器验证（未线上部署）                                                                                                                     | 未登录不能访问业务 API；Secret Hash/Session/Cookie/限流/过期/退出通过；Workers 线上 CPU 待实测                                                                                                                                                              |
| AI Provider（阶段 3.4 前端 AI 对话）             | 阶段 3.1 条件注册 + 阶段 3.2 AI API/SSE 服务端 + 阶段 3.3 API Client AI 方法与独立 SSE Parser + 阶段 3.4 前端 AI 对话页面已实现（未提交）；聊天历史/真实 Provider 验证未开始 | 未配置/无效配置不影响启动与健康；已认证 providers/models/chat；普通与 SSE 顺序/错误映射/取消通过；API Client 请求/流式解析/取消/资源释放通过；前端 Provider/模型选择、流式、停止、上下文、错误/Session 与安全展示通过；聊天持久化与真实 Provider 验证待后续 |
| AI Provider Key 安全                             | 设计完成，未实现                                                                                                                                                             | 密钥不落明文/日志/前端；加密保存/脱敏/更新/撤销；节点不拿明文 Key                                                                                                                                                                                           |
| 一次性静态部署向导 + Workers Builds              | 架构已确认；阶段 B 执行器 + 阶段 C 独立静态 UI 已实现（Mock/jsdom/fake 与本地服务验证，未提交）；真实账号/真实 Wrangler/线上验证未实现                                       | Token 不持久化/不进工作台 Worker；部署步骤可验证；同名资源确认、失败停止且保留资源、不自动删除；持续更新走 Git 自动部署                                                                                                                                     |
| 增强节点协议与可移植部署包                       | 设计完成，未实现                                                                                                                                                             | 注册/认证/心跳/能力健康/任务租约/结果一致性/故障隔离/备份迁移/升级回滚验证                                                                                                                                                                                  |
| Cloudflare 轻量核心 Worker 入口/Static Assets    | 阶段 1 本地骨架 + 阶段 2 认证已实现（线上未部署）                                                                                                                            | 本地 Wrangler/workerd 启动、健康 200/503、D1 本地迁移、首页/刷新、认证/限流/过期/退出与测试通过；R2/线上部署未实现/未验证                                                                                                                                   |
| 功能模块（收藏夹/文件/AI 对话/配置/MCP HTTP 等） | AI 对话页面已实现（阶段 3.4，仅页面内存）；其余未开始                                                                                                                        | 通过 Core 契约/Repository/能力校验接入，不依赖节点；具备测试与降级行为                                                                                                                                                                                      |
| 数据库 D1 适配/迁移                              | 阶段 1 最小适配器/独立迁移已本地验证；业务 schema/Repository 未开始                                                                                                          | 后续 SQLite schema/Repository 适配器/契约测试；不破坏现有 PG 本地适配器                                                                                                                                                                                     |
| MCP V0.1                                         | 设计完成，未实现                                                                                                                                                             | 阶段 1–6，与 Tools 对接，HTTP 在轻量核心，stdio 走节点能力                                                                                                                                                                                                  |
| 测试服务器数据库/pgvector                        | 待确认                                                                                                                                                                       | 当前仅本地 Docker PG；不得改动其他数据库                                                                                                                                                                                                                    |

## 待确认事项

- 总体架构方向与设计提案（见 `docs/project-memory/DECISIONS.md`）。
- 认证：阶段 2 已选型 PBKDF2-HMAC-SHA256（默认 10k 迭代，本地 workerd 实测；线上 CPU 待验证）；Session 当前为 7 天绝对过期、无空闲续期/refresh token、`SameSite=Lax` + CORS 白名单、无独立 CSRF Token/Origin 中间件、无过期清理 Cron；是否补充这些策略、是否启用 Cloudflare Access 待确认。
- AI Key：默认 Workers Secret vs D1 加密多 Provider 管理、主密钥轮换、节点调用 Provider 的代理/独立 Key 方案。
- 增强节点：Ed25519 签名/互操作、管理员审批、心跳/离线阈值、任务领取传输、能力版本策略、R2 传输、备份加密/升级回滚、错误码。
- 部署向导：执行方式已确认（独立静态 UI + 仅 `127.0.0.1` 一次性本地执行器），阶段 B 执行器与阶段 C 独立静态 UI 均已实现并经 Mock/jsdom/fake 与本地服务测试；待确认阶段 D 真实 Cloudflare API 权限名称/端点/受控测试账号验证、Wrangler 远程行为/线上验证计划、Token 权限与撤销流程、真实浏览器手工冒烟、Workers Builds 配置。
- 页面工具：独立子域名/独立注册域名、首期 Bridge 能力范围、上传大小/类型/入口/manifest 限制、ZIP 校验路径（Worker 或浏览器辅助解包 + 服务端逐文件校验）、外部 URL 限制与"新窗口打开"回退、版本保留/回滚/删除、启动令牌/缓存策略、默认权限与 Feature 开关、未来包/模块与统一工具中心布局；安全补充待确认：CSP 兼容/严格模式默认、路径令牌日志脱敏/一次性交换评估、推荐限额（ZIP≤5MiB/解压≤15MiB/单文件≤4MiB/入口≤2MiB/≤100 文件/深度≤6/压缩比≤50:1·100:1/1 入口）、A/B 方案、默认 `no-store`、文件选择器风险；隔离/CSP/postMessage/令牌/ZIP/免费额度等均待真实 workerd/真实浏览器验证，目前均未实测。
- 免费额度与可选服务（Queues/Cron/Vectorize/DO/Workflows）启用条件；浏览器自动化等节点运行资源。
- 下一步唯一最小实施任务范围（阶段 1 本地骨架、阶段 2 密码认证、阶段 3.1 AI 模块接入、阶段 3.2 AI API、阶段 3.3 API Client/SSE 解析、阶段 3.4 前端 AI 对话、部署向导阶段 B 本地执行器与阶段 C 独立静态 UI 均已完成本地/Mock/jsdom 验证；阶段 D 真实账号/真实 Wrangler/浏览器冒烟与其他后续候选等待用户确认后再开始，不自动开始）。
- 测试服务器数据库与 pgvector 方案；后续阶段优先级。
