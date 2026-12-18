# 一次性静态部署向导（V0.1 已确认架构与阶段 B/C 实现）

> 状态（2026-12-18）：**部署向导架构已确认；阶段 B「本地一次性部署执行器」与阶段 C「独立静态向导 UI」已实现；阶段 D 真实环境验证进行中（已执行受控预检/部署验证，修复代理访问与 AI 配置范围调整，待用户手动复测与验收）。**
>
> 已实现代码位置：`apps/deploy-wizard/`（`@ai-os/deploy-wizard`）的 `src/`（执行器、适配器、本地服务、CLI 入口）、`src/ui/`（浏览器端 TypeScript UI）、`static/`（独立 HTML/CSS）与测试。**未修改工作台 Worker/Runtime/Core/Auth/AI/Tools/Frontend 业务实现。**
>
> 定位：独立于工作台与增强节点的**一次性本地部署执行器 + 独立静态向导页**，用于首次部署或更新现有项目；日常更新仍优先 Cloudflare Workers Builds + Git 自动部署。部署向导不是工作台运行依赖。

## 1. 已确认的安全边界

1. 纯静态页面无法隐藏高权限 Cloudflare Token，HTTPS 页面本身不等于 Token 存储安全。
2. 因此不采用“浏览器直接持有并调用 Cloudflare API”作为主方案，也不让日常工作台 Worker 代持/转发高权限 Token，不建立长期运行的部署管理后端。
3. **一次性本地执行器**由用户本机启动，仅监听 `127.0.0.1`（随机端口 + 每轮随机访问 Token + Host/Origin 校验，无 CORS、无任意代理）；Token、Account ID、工作台密码只在本地进程内存中存在，不写入 URL、localStorage/sessionStorage、IndexedDB、Cookie、D1、R2、KV、Queues、日志、仓库、构建产物或普通 Worker 配置。API Token 与工作台密码由用户在部署页手动填写；AI 服务配置不在部署页设置，部署后由用户在工作台内填写。
4. Cloudflare API 访问限定为部署所需的固定白名单操作（Token 校验、账户检查、Worker 查询、D1 列表/创建、workers.dev 子域查询）；不提供通用 URL 代理或任意 API 调用。Wrangler 复用于本地构建、远程 D1 迁移、Worker/Static Assets 部署和 Secret 配置。
5. Cloudflare 凭证通过固定请求头/子进程环境变量传递；Worker Secret 通过 stdin 传递；临时 Wrangler 配置文件只包含非敏感参数并在命令结束后删除。错误消息统一脱敏，不回显 Token、密码、Password Hash、Cookie、原始上游响应或堆栈。
6. 同名资源（Worker/D1）必须检测并要求显式确认；未经确认不复用/不更新；不自动删除任何已存在或已创建资源；任一步失败立即停止后续步骤并保留已创建资源。
7. 刷新/关闭/取消/部署结束（成功或失败）时清空内存凭据状态；提示用户撤销一次性 Token；阶段 C 页面将补充输入框清空与禁止浏览器持久化。

## 2. 权限与 Token 最小化

- 只接受 **Cloudflare API Token**，不接受 Global API Key。
- 当前 MVP 目标权限（精确权限名称与端点需在真实账号阶段 E 核对）：
  - Workers Scripts Edit（部署 Worker 与 Static Assets）
  - D1 Edit（创建数据库与执行远程 Migration）
  - Account Settings Read / Account 只读（账户与资源检查）
  - 不申请 Zone/R2/KV/Queues/成员/计费权限；自定义域后续另行评估。
- Cloudflare 权限多为 Account 级；建议专用 Account/项目资源、短有效期 Token，部署完成即撤销。Worker 运行所需 Secret（仅 `WORKBENCH_PASSWORD_HASH`）与部署 Token 分离，不作为部署记录保存；部署页不设置 DeepSeek Key 或其他 AI 配置，AI 服务配置由用户部署后进入工作台填写。

## 3. 阶段 B 已实现设计

### 3.1 包与固定端口

- `src/types.ts`：固定部署请求、`CloudflareApiPort`、`WranglerPort`、`OnlineVerifierPort`、脱敏部署计划/结果/进度类型；无通用 Cloudflare 代理接口。
- `src/errors.ts`：安全 `DeploymentError`（固定错误码、消息不含敏感信息）。
- `src/executor.ts`：`DeploymentExecutor` 内存一次性执行器。
  - `preparePlan(request)`：输入校验 → 只读预检（Token 校验、账户访问、Worker 是否存在、D1 列表、workers.dev 来源、本地 Migration 文件）→ 检测同名 Worker/D1 → 生成不含凭据的 `DeploymentPlan`（`worker`/`database` 动作、来源、Secret 名称、审批要求、警告）并暂存内存。
  - `confirmAndExecute(approval, { onProgress? })`：校验 `planId`、`confirmed === true`、所有 `approvalRequirements` 已接受；通过后立即消费计划防重放。
  - 执行顺序：`build` → `database`（创建或复用已有 D1）→ `migrations`（远程 D1 Migration）→ `deploy`（Worker + Static Assets）→ `secrets` → `verify`。
  - `secrets` 复用 `@ai-os/auth` 的 `hashPassword` 生成本地 Password Hash，仅上传 `WORKBENCH_PASSWORD_HASH`；部署页与执行器不再处理 DeepSeek/AI 配置；所有 Secret 值不进入计划/结果/日志/临时配置。
  - `verify` 调用线上验证端口；失败停止并抛出脱敏错误。
  - `cancelPendingPlan()` 清空待确认计划；服务关闭时也会清空。
- `src/local-server.ts`：仅 `127.0.0.1` 的本地 HTTP 入口，`POST /api/plan`、`POST /api/deploy`、`POST /api/cancel`；请求头 `x-deploy-wizard-token` 为本轮随机访问 Token；校验 Host/Origin；限制请求体 64 KiB；统一 JSON 安全错误 envelope；无 CORS。阶段 C 起额外提供 `GET /`（及 `/ui/styles.css`、`/ui/main.js`、`/ui/app.js`）静态页面/资源，响应带 `Cache-Control: no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY` 与严格 CSP（`default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`）；HTML 仅在响应时注入本轮本地访问 Token 到 `<meta name="deploy-wizard-access-token">`（静态源文件只含占位符），页面脚本读取后立即从 DOM 移除，不写入 URL/日志/持久化存储。
- `src/cli.ts`：启动入口（`pnpm --filter @ai-os/deploy-wizard start`，需先 `build`），组合真实适配器并打印 `http://127.0.0.1:<port>/`；仅在标准输出打印访问地址，不打印访问 Token 或其他凭据。
- `src/wrangler-config.ts`：解析仓库 JSONC Wrangler 配置，生成含绝对路径、生产 `database_id`、`CORS_ORIGINS` 的临时配置；拒绝将 Secret 写入配置。
- `src/adapters/cloudflare-api.ts`：固定 `https://api.cloudflare.com/client/v4` 白名单端点；Bearer Token 仅在请求头；禁用重定向/凭据；安全错误映射；运行时通过 `EnvHttpProxyAgent` 读取 `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`。
- `src/adapters/wrangler-cli.ts`：复用仓库 Wrangler CLI 与构建流程；Token/Account 仅通过环境变量，Secret 仅通过 stdin，临时配置（0600 权限）用后删除；Windows 构建通过固定 `cmd.exe /d /s /c "pnpm build"` 避免 shell 注入。
- `src/adapters/online-verifier.ts`：HTTPS 线上冒烟检查（前端 HTML、健康检查、未认证 401、登录 Cookie 属性、Session、登出后失效）；支持代理环境，Cookie/密码只在调用内存中使用，结果只返回布尔检查项；部署不触发或验证 AI 配置。
- `src/adapters/proxy-fetch.ts`：代理感知运行时 fetch（无代理环境直接使用全局 fetch；GET 短暂连接错误重试一次）。
- `src/adapters/process-runner.ts`：无 shell 子进程执行器（有界输出、超时、stdin）。

### 3.2 阶段 C：独立静态向导 UI

- 页面：`static/index.html` + `static/styles.css` + `src/ui/app.ts`（由 `src/ui/main.ts` 启动，构建到 `dist/ui/{main,app}.js`），无前端框架、无第三方脚本/字体/统计/远程资源；独立页面不进入工作台路由。
- 表单：Cloudflare Account ID、API Token（`type=password`、`autocomplete=off`）、工作台密码及确认；API Token/密码由用户手动输入，部署页不设置 AI 配置（AI 由用户部署后在工作台内填写）；表单前端只做必填/密码一致校验，不重新实现执行器校验。
- 预检与计划：调用既有 `POST /api/plan`，展示来源、Worker/D1 创建/更新/复用情况（含现有 D1 ID）、迁移文件、Secret 名称、警告；存在同名资源时逐项展示审批复选框并准确映射到 `acceptedRequirements`。部署页同时用于首次部署与更新现有项目；部署按钮在用户勾选计划确认与全部同名资源审批前禁用，点击后仅发送 `{ planId, confirmed: true, acceptedRequirements }`；不绕过执行器审批逻辑。
- 执行与结果：调用既有 `POST /api/deploy`；展示固定阶段列表与“部署执行中”状态，成功标记全部完成，失败按安全错误码映射失败阶段并标记后续跳过；失败只展示服务端脱敏错误消息/错误码；成功展示 `origin` 访问地址、迁移/Secret 名称/线上验证结果与撤销 Token 提醒；提供“清空页面状态”。
- 取消与清理：待确认计划可点击“取消并清空”调用 `POST /api/cancel`；`pagehide` 时若有待确认计划也调用 `/api/cancel`（`keepalive`）；成功/失败/取消/预检失败后清空敏感输入与待确认状态，预检成功即清除 DOM 中的 Token/密码（执行器已在内存持有本轮待确认数据）；`pagehide` 清空表单并丢弃访问 Token；不使用 `localStorage`/`sessionStorage`/IndexedDB/`document.cookie`/URL 参数/日志。当前 `/api/cancel` 只清除待确认计划，**不支持中断已开始的 `/api/deploy` 执行**，页面不伪装可取消执行中的部署（阶段 B 协议未改动）。

### 3.3 同名资源与失败策略

- Preflight 精确匹配 D1 名称；同名多库直接返回 `RESOURCE_CONFLICT`，不继续。
- 已存在 Worker：计划为 `update`，要求接受 `update-existing-worker`；已存在 D1：计划为 `reuse`，要求接受 `reuse-existing-database` 并展示现有 database ID；均不自动覆盖/删除。部署页复用于首次部署和后续更新；部署成功只复刻当前代码/迁移并更新 Worker Secret（`WORKBENCH_PASSWORD_HASH`），不管理 AI 配置。
- 失败时按顺序停止：已创建的 D1 保留，不调用任何删除接口；一次性计划已消费，不可重放；错误只暴露安全步骤/消息。

## 4. 阶段 B/C 验证结果与边界

- 阶段 B/C 测试（2026-12-18 调整后）：`apps/deploy-wizard` 共 9 个测试文件/51 项通过，覆盖预检只读与脱敏、同名 Worker/D1 检测与显式审批（更新/复用）、必需输入校验、创建/复用流程与调用顺序、D1 ID 传递、仅 `WORKBENCH_PASSWORD_HASH` Secret、失败停止并保留已创建资源、计划不可重放、本地服务认证/Origin/Host/限流/请求体限制、Cloudflare API 固定端点、Wrangler 临时配置/stdin、线上验证 Cookie/Session/登出与失败、代理 fetch、静态页 CSP/Token 注入、表单校验（不含 AI 配置）、计划展示/审批/进度/结果/取消/清空/无浏览器存储；`typecheck`、`build`、ESLint/Prettier 通过。
- **阶段 D 真实环境验证进展**：已使用真实 Cloudflare Account/临时最小权限 Token 完成只读 API 检查（Token 校验、账户读取、Worker 查询、D1 列表、workers.dev 子域），并通过部署向导完成真实 Wrangler 构建/D1 创建/远程迁移/Worker+Static Assets 部署/`WORKBENCH_PASSWORD_HASH` 配置；首次线上验证因 Node 内置 fetch 未读取代理环境变量导致超时（`ONLINE_VERIFICATION_FAILED`），已修复为代理感知 fetch 并验证首页/健康检查通过。真实登录/Session/登出、D1 表结构、完整更新流程与页面手工交互仍待用户复测；部署失败保留已创建资源，未自动删除。

## 5. 后续阶段

- **阶段 C 已完成**：独立静态向导 UI 已接入现有本地服务（含部署/更新文案、移除 AI 配置）。
- **阶段 D 进行中**：真实账号/真实 Wrangler 适配验证已覆盖 API 权限与端点、构建/D1/迁移/部署/Secret、代理修复与首页/健康检查；待完成登录/Session/登出、D1 表结构、同名更新流程和真实浏览器手动复测。可选后续：自定义域、Workers Builds/Git 自动部署、工作台内 AI 配置界面。

## 6. Windows 独立部署器阶段 1：SEA 最小验证（2026-12-18）

- 方向：仅 Windows x64；Node.js SEA + esbuild 单文件 `deploy-wizard.exe`；运行时不需要 Node/pnpm/Wrangler/项目依赖；本阶段不实现 Cloudflare API 直连部署、Release 下载、migration 或完整发布流水线。
- 构建：固定 Node.js `v24.18.1`（`C:\NodeJS24\node.exe`）；esbuild 将 `src/sea-entry.ts`、`local-server.ts`、`windows-browser.ts` 与内嵌 UI（HTML/CSS/JS）打包为 CommonJS `sea-entry.cjs`；`node --experimental-sea-config` 生成 SEA blob；`postject` 注入 `NODE_SEA_BLOB` 并设置 fuse `NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2:1`。
- 运行时：`src/sea-entry.ts` 复用 `startLocalExecutorServer` 与现有 UI；仅监听 `127.0.0.1:0`（随机端口）；支持 `--no-open`；默认通过 Windows `cmd.exe /d /s /c start "" <local-url>` 调用默认浏览器；`/api/shutdown` 需要本地访问 Token，响应后关闭服务并退出进程；阶段 1 的 `/api/plan`/`/api/deploy` 返回 `501 NOT_IMPLEMENTED`。
- UI：`local-server.ts` 支持内存 `staticAssets`（SEA 内嵌资源），保留文件系统回退；新增“关闭部署器”按钮；保留严格 CSP、`no-store`、`X-Frame-Options: DENY`、本地访问 Token 注入与 Host/Origin 校验。
- 验证：`pnpm --filter @ai-os/deploy-wizard typecheck`、`build`、`test`（11 个测试文件/57 项通过）、`build:sea`、`verify:sea`（PowerShell 干净 PATH 验证）通过；`deploy-wizard.exe` 大小 92,774,400 字节；在含中文和空格的临时路径、PATH 不含 Node/pnpm/Wrangler 的环境验证 HTML/CSS/JS 200、Token 注入、未授权 401、`/api/shutdown` 200、退出码 0、端口释放、无运行时残留文件；SEA fuse 与 blob 标记已检查。自动打开浏览器命令已通过单测；人工双击验证待用户在 Windows 桌面确认。

## 7. Windows 独立部署器阶段 2：Release 流水线与下载校验（2026-12-18）

- 工作流：新增 `.github/workflows/release.yml`，仅 Windows（`windows-latest`），触发 `push.tags: ["v*"]`，限制 `github.repository == 'Tomori77/AI-Workbench'`；仅使用 `GITHUB_TOKEN`；固定 Node `24.18.1`、pnpm `10.16.1`。校验 tag 为稳定 `vX.Y.Z` 且与根 `package.json` 版本一致，构建 workspace、Wrangler dry-run Worker、SEA `deploy-wizard.exe`，生成并上传 `deploy-manifest.json`、`checksums.txt`、`personal-ai-os-<version>-bundle.zip`、`deploy-wizard.exe`；`gh release create --verify-tag --draft=false --prerelease=false` 只创建正式稳定 Release。未实际推送 tag/触发 GitHub Actions 运行。
- 代码：`apps/deploy-wizard/src/release/`（`errors/types/paths/manifest/checksums/zip/artifact/github-release/release-builder/build-cli`），`package.json` 增加 `release:build`。
- Manifest：`schemaVersion: 1`、`releaseTag`、`releaseVersion`、`commitSha`、`builtAt`、`worker`（`name`、`main_module`、`compatibility_date`、`compatibility_flags`、`modules[]`，每个模块含 `path`/`content_type`/`size`/`sha256`）、`assets`（`config` + `files[]`，每个文件含 `/path`/`content_type`/`size`/`sha256`）、`migrations[]`（`name`/`size`/`sha256`）、`runtime`（`database_binding`/`database_name`/`vars`/`secret_names`，无任何 Secret 值）。ZIP 内路径命名空间：`worker/...`、`assets/...`、`migrations/...`。
- 构建与排除：从根 `package.json`/`wrangler.jsonc` 读取版本、Worker 配置、D1 绑定、vars、静态资源策略；Worker 输出支持多模块并显式指定 `main_module`；排除 `*.map`、`README.md`、`.env*`、`.dev.vars*`、`local/`、`node_modules/`、测试源码、临时/日志/备份文件；拒绝含 Secret/Token/Password/API Key/Account ID 命名特征的 Wrangler vars；不复制 `.env`/`.dev.vars`/`local/` 或敏感值；不写入 Token/Account ID/工作台密码/密码哈希/AI API Key。
- 校验：ZIP 由内置 `zlib` 自定义确定性写入/严格读取（固定时间戳、路径排序、UTF-8）；拒绝路径穿越/绝对路径/Windows 保留名/符号链接/目录/重复路径/加密/多磁盘或 ZIP64/本地与中央目录不一致/隐藏数据/超限/校验和错误；Artifact 层要求文件集合与 Manifest 完全一致（缺失/多余均拒绝），逐文件校验 size/SHA-256；`checksums.txt` 固定包含 manifest、ZIP、EXE 三项，拒绝缺失/多余项，校验 Manifest 与 ZIP 的 SHA-256。
- 下载：固定仓库 `Tomori77/AI-Workbench`，不接收用户提供的 repo/download URL；仅接受 HTTPS、默认端口、无 URL 凭据；API 仅 `api.github.com`；资产初始 URL 仅 `https://github.com/Tomori77/AI-Workbench/releases/download/<tag>/<name>`；重定向逐跳校验，仅允许 GitHub 官方资产域（`github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`github-releases.githubusercontent.com`）；拒绝 `draft=true`/`prerelease=true`、tag/版本/commit 不一致、缺失/多余/重复资产、超限下载、重定向过多；校验 tag 对应 commit（GitHub commits API）、Manifest 版本/tag/commit、SHA-256、ZIP 与文件哈希；可选下载并校验 EXE。
- 设计修正记录（本阶段不实现）：1) Worker manifest 支持多模块与显式 `main_module`，不假设仅 `worker.js`；2) 后续 Secret 更新继承必须使用当前正式 Deployment 的实际 Version ID，不得使用 `latest` 默认别名；3) D1 REST API 批量事务原子性未验证，不宣称成立，真实验证留待阶段 3；4) D1 迁移需遵循 Expand/Contract，保证旧 Worker 与新 schema 的兼容窗口；5) 本阶段不实现 Cloudflare 直接部署、D1 migration runner、Worker Versions/Deployments API，不修改 Core/Auth/AI/Tools。
- 验证：部署向导 15 个测试文件/84 项通过（新增 4 个测试文件/27 项覆盖 manifest/路径/checksums、ZIP 安全与 artifact、builder 多模块/排除/拒绝、GitHub 下载/重定向/篡改/限额）；typecheck/build/目标 ESLint/Prettier 通过；本地使用真实 Wrangler dry-run 输出 + `apps/web/dist` + 迁移 + Stage 1 EXE 运行 `build-cli` 生成并自校验 Manifest/ZIP/checksums（Worker 1 模块、Web 3 文件、迁移 2 个；ZIP 296,594 字节）。未实际推送 tag/触发 GitHub Actions/发布真实 GitHub Release；Stage 1 人工双击与独立干净虚拟机验证仍待用户确认。
