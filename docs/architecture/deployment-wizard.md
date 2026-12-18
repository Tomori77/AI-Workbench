# 一次性静态部署向导（V0.1 提案）

> 状态（2026-12-18）：仅架构设计，**未新增部署页面/脚本/配置，未修改依赖，未实际执行部署**。部署向导不是长期存在的部署管理中心，不保存账号、凭证、部署历史或部署状态。
>
> 定位：**独立静态页面**，只用于首次部署或用户主动重新部署；后续日常更新优先使用 **Cloudflare Workers Builds + Git 自动部署**。部署向导不是工作台运行依赖，不可用不影响正式工作台。

## 1. 必须遵守的安全约束

1. 用户输入的 Cloudflare Account ID 与 API Token 只存在于当前页面内存，仅用于当前部署流程。
2. 不使用 `localStorage`、`sessionStorage`、IndexedDB、Cookie（含持久 Cookie）保存部署凭证/状态；不写入 URL、hash、查询参数、表单 GET、书签。
3. 不建立部署历史数据库；不把 Token、Account ID 或部署中的敏感信息写入 D1、R2、KV、Queues、日志、前端构建产物、镜像或部署包。
4. 页面刷新/关闭/部署结束（成功或失败）时清除输入字段、临时变量与页面状态；不注册 Service Worker；不使用第三方脚本、分析、广告或远程字体。
5. 日常工作台 Worker 不得获得 Cloudflare 管理 Token，也不得持有/转发部署凭证；部署页面使用**独立来源/独立部署单元**，不共享工作台 Session Cookie、D1/R2/Queues/AI 绑定或业务 Worker 代码。
6. 错误显示只保留必要、脱敏的信息，不包含 Token、Authorization Header、Secret 值、内部堆栈或敏感配置。
7. 部署向导不是工作台运行时依赖；未部署/不可用/删除时，正式工作台的认证、收藏夹、文件、AI 与轻量工具不受影响。
8. 不把“HTTPS 页面”当作 Token 存储安全；安全依赖最小权限、短期凭证、隔离执行与不持久化。

## 2. 身份认证与页面托管

- 向导不验证/不依赖工作台密码 Session：它是静态页面，没有服务端业务状态，也不读取工作台 D1；避免把部署高权限操作绑定到普通业务 Worker。
- 首次启动：通过 Cloudflare Dashboard、Wrangler 或 Git/Workers Builds 部署这个静态页面/站点；它本身不负责自举。
- 若向导公开托管，建议用 **Cloudflare Access**（可选外层保护，Zero Trust Free 页面标注 $0、50 用户上限，实施前核对）或仅允许受限来源访问；这不是工作台认证的替代品。
- 页面本身不含任何真实 Token/Account ID/密钥；即使被访问，也必须由访问者提供自己的 Cloudflare 凭证并受权限约束。

## 3. 临时执行架构（Token 不进入日常工作台）

### 3.1 首选：浏览器内直接调用 Cloudflare API

- 静态页面在用户确认后，使用浏览器 `fetch` 直接把 Token 放在 `Authorization: Bearer` 请求头发送给 `https://api.cloudflare.com`（固定官方主机，禁止任意目标 URL），Token 只在页面 JS 内存中短暂存在。
- 要求：Cloudflare API 对向导来源的 CORS 允许、缺少/无第三方脚本、严格 CSP `connect-src https://api.cloudflare.com`、`Referrer-Policy: no-referrer`、`Cache-Control: no-store`（页面/接口响应）、输入框 autocomplete off、`type=password`。**Cloudflare API 的浏览器 CORS 行为待验证**；若不支持该方案，采用下述回退，而不是让日常工作台 Worker 代持 Token。

### 3.2 回退方案（按安全优先级）

1. **一次性本地执行器/CLI**：静态页面生成不含 Token 的部署计划（资源、步骤、参数清单），用户在本机一次性运行脚本/CLI，从内存/终端输入读取 Token 并向 Cloudflare API 执行；Token 不经过任何 Web 服务器，不写入磁盘/日志；执行结果可选粘贴/本地验证。部署计划生成/执行器为后续实现。
2. **独立隔离的临时部署执行 Worker（仅在前两者不可行时评估）**：与工作台 Worker 独立脚本/来源/账户绑定；无 D1/R2/KV/Queues/AI 绑定、无工作台代码、无 Service Session、无持久日志；每请求仅内存处理 Token、只允许预定义 Cloudflare API 操作白名单；严格 CSP/CORS 与速率限制；部署完成不保留任何状态。此方案仍让 Token 经过一个 Worker 运行环境，必须单独安全评审并确认日志/追踪不会记录 Authorization/请求体，不默认采用。

## 4. 权限检查与最小权限 Token

不建议要求用户创建全局 API Key；只接受 API Token（可设置过期时间，官方创建页面提供 7 天/30 天/90 天/1 年/自定义）。通过 `GET https://api.cloudflare.com/client/v4/user/tokens/verify` 校验 Token 状态（成功不代表拥有所需具体权限）。

目标部署所需权限类别（实施阶段按官方权限参考核对精确名称/端点）：

| 资源/操作                         | 最小权限类别（参考）                      | 说明                                                                   |
| --------------------------------- | ----------------------------------------- | ---------------------------------------------------------------------- |
| 校验/列出账号资源                 | Account Settings Read（或等效最小读权限） | 只读检查，避免账户管理/成员/计费权限                                   |
| Workers 脚本与 Static Assets 部署 | Workers Scripts Edit/Write                | 部署 Worker 脚本、版本/静态资源上传；不含 Workers Tail/CI 等不必要权限 |
| D1 创建与迁移                     | D1 Edit/Write                             | 创建数据库、执行 Migration                                             |
| R2 Bucket 创建/配置               | Workers R2 Storage Edit/Write             | 仅项目 Bucket                                                          |
| KV Namespace（启用时）            | Workers KV Storage Edit/Write             | 不启用则不申请                                                         |
| Queues（启用时）                  | Queues Edit/Write                         | 不启用则不申请                                                         |
| 自定义域/路由（可选）             | Zone Read + Workers Routes Edit/Write     | 仅当用户选择绑定自有域名/路由                                          |
| 不申请                            | 账户成员/计费/全局 API Key/其他无关服务   | 原则：不需要的权限一律不勾选                                           |

**范围限制风险（官方核对）**：Cloudflare API Token 权限分组中，Workers Scripts、D1、R2、KV、Queues 等属于 **Account 级作用域**；官方文档只说明 Account/Zone 级 Include/Exclude，未提供按单个 Worker、单个 D1 数据库或单个 R2 Bucket 限制权限的保证。因此高权限 Token 可能覆盖该 Account 下同类全部资源。建议：

- 使用专用 Cloudflare Account（或至少专用项目资源）承载本工作台，降低误伤；
- 只授予本次部署所需最小权限组、选择最短有效期（如 7 天或自定义短时）；
- 完成一次性部署后建议用户在 Cloudflare Dashboard **撤销该 Token**；若启用 Workers Builds/Git 自动部署，不需要在日常工作台保留高权限 Token；
- Token 只在页面内存/临时执行期间使用，不作为运行时 Secret 写入 Worker；Worker 运行所需密钥是独立的最小运行密钥（如密码哈希、数据加密主密钥、用户 AI Provider Key）。

## 5. 部署流程

1. 用户打开独立静态部署向导（首次/主动重新部署）；按托管方式通过限制来源/Cloudflare Access。
2. 选择部署方式：**推荐 Git 自动部署**（Workers Builds）或本次一次性 Token 部署；Token 部署时输入 Account ID 与 API Token（仅内存，可能显示掩码，输入框不在提交后保留）。
3. 只读授权检查：校验 Token、账号访问、读取将涉及的 Workers/D1/R2/KV/Queues/路由现状；检查所需权限/缺失权限；不执行写操作。
4. 生成并展示**部署计划**：创建/更新/跳过/需用户确认的资源清单、预计绑定与 Migration、可选的 Secret 配置项（如 `WORKBENCH_PASSWORD_HASH`、加密主密钥、Provider Key；只在内存中填写，不在日志/结果回显）及影响/风险提示。
5. 用户明确确认（显式确认部署，不接受 URL 自动触发）。
6. 按顺序执行最小步骤并逐项显示脱敏状态：创建/确认 D1 → 应用 D1 Migration → 创建 R2 Bucket（及可选 KV/Queues）→ 设置变量/Secrets → 部署 Worker API → 上传 Static Assets/前端 → 配置路由/自定义域（如选择）→ 验证健康与认证重定向。任一步失败立即停止后续破坏性操作，显示失败步骤与脱敏错误。
7. 验证结果：检查 Worker 部署状态、健康端点/登录页可达性（注意跨域检查方式）；成功只显示本次结果摘要，不保存部署记录。
8. 失败处理：支持幂等重试；只回滚本次明确创建且用户确认可删的新增资源；已存在数据不自动删除；Worker 版本回滚优先使用 Cloudflare 版本/部署能力（具体回滚操作待验证）；D1 Migration 失败按“停止+修复/从备份恢复”处理，不假设自动逆向迁移。
9. 结束流程：立即清空页面中 Token、Account ID、Secret 输入与所有临时对象；页面卸载/刷新同样清空；提示用户撤销一次性 Token（若不再使用）；后续更新改用 Git/Workers Builds，不要求再次输入高权限 Token。

## 6. 后续更新：Workers Builds + Git 自动部署

- Cloudflare Workers Builds 可将 Worker 连接到 Git 仓库（官方支持 GitHub、GitLab、Artifacts），推送分支触发构建/部署；生产分支生成 Worker Version 并 Promote 为 Active Deployment，非生产分支生成 Preview（不是版本/活动部署）；构建/日志保留 90 天（官方页面核对）。
- 官方限制/额度（2026-12-18 核对）：Free 3,000 构建分钟/月、1 并发构建、单次构建超时 20 分钟、构建环境 2 vCPU/8GB 内存/20GB 磁盘、64 个环境变量（每个 5KB）；Paid 提高并发/分钟数，但免费核心不要求升级。
- 首次授权在 Cloudflare Dashboard/Git 集成内完成，凭证由 Cloudflare/Git 平台管理，不进入工作台前端、D1、Worker 或本向导；Wrangler 配置、构建命令与 Secrets 通过仓库/构建配置管理（真实密钥不写入仓库，通过 Cloudflare Secret/构建环境注入）。
- 版本/回滚：部署页面/Cloudflare Worker 版本历史可查看历史版本；回滚流程需按官方当前版本管理接口/操作验证（**待验证**），不把“自动回滚”写成已确定能力。
- 该路径是日常代码更新的默认方案；一次性部署向导只在首次搭建或用户主动重新部署时使用。

## 7. 与工作台/增强节点的关系

- 部署向导不是工作台模块，不出现在日常导航的业务功能中作为长期管理中心；工作台可以仅提供一个指向外部向导页面的说明链接/文档（可选）。
- 增强节点通过独立的一次性注册令牌注册到 Cloudflare 控制面，不使用部署向导的 Cloudflare API Token，也不由向导管理节点生命周期。
- 部署向导设置的运行密钥（密码哈希、数据加密主密钥、Provider Key）通过 Cloudflare Secret 注入 Worker，不经过 D1 部署记录，也不留给部署页面持久保存。

## 8. 待验证与待确认

- Cloudflare API 是否允许本向导来源直接浏览器访问（CORS）；若不允许，采用本地一次性 CLI 还是隔离临时执行 Worker。
- Workers 脚本/Static Assets 上传、D1 Migration、R2/KV/Queues/路由创建的准确 API 端点、权限名称与回滚能力。
- 部署失败时新增资源的幂等清理边界与版本回滚操作。
- 向导托管域名/Cloudflare Access 策略；是否仅在首次初始化为独立静态站点。
- 一次性 Token 最小权限组合、默认 TTL 与撤销提示；Secret 输入项是否包含 AI Provider Key 或建议后续在已认证工作台/Worker Secret 设置。
- 浏览器扩展/剪贴板/XSS 对内存 Token 的残余风险与 CSP 最终策略。

## 9. Windows 独立部署器阶段 2：Release 流水线与下载校验（2026-12-18）

- 工作流：新增 `.github/workflows/release.yml`，仅 Windows（`windows-latest`），触发 `push.tags: ["v*"]`，限制 `github.repository == 'Tomori77/AI-Workbench'`；仅使用 `GITHUB_TOKEN`；固定 Node `24.18.1`、pnpm `10.16.1`。校验 tag 为稳定 `vX.Y.Z` 且与根 `package.json` 版本一致，构建 workspace、Wrangler dry-run Worker、SEA `deploy-wizard.exe`，生成并上传 `deploy-manifest.json`、`checksums.txt`、`personal-ai-os-<version>-bundle.zip`、`deploy-wizard.exe`；`gh release create --verify-tag --draft=false --prerelease=false` 只创建正式稳定 Release。未实际推送 tag/触发 GitHub Actions 运行。
- 代码：`apps/deploy-wizard/src/release/`（`errors/types/paths/manifest/checksums/zip/artifact/github-release/release-builder/build-cli`），`package.json` 增加 `release:build`。
- Manifest：`schemaVersion: 1`、`releaseTag`、`releaseVersion`、`commitSha`、`builtAt`、`worker`（`name`、`main_module`、`compatibility_date`、`compatibility_flags`、`modules[]`，每个模块含 `path`/`content_type`/`size`/`sha256`）、`assets`（`config` + `files[]`，每个文件含 `/path`/`content_type`/`size`/`sha256`）、`migrations[]`（`name`/`size`/`sha256`）、`runtime`（`database_binding`/`database_name`/`vars`/`secret_names`，无任何 Secret 值）。ZIP 内路径命名空间：`worker/...`、`assets/...`、`migrations/...`。
- 构建与排除：从根 `package.json`/`wrangler.jsonc` 读取版本、Worker 配置、D1 绑定、vars、静态资源策略；Worker 输出支持多模块并显式指定 `main_module`；排除 `*.map`、`README.md`、`.env*`、`.dev.vars*`、`local/`、`node_modules/`、测试源码、临时/日志/备份文件；拒绝含 Secret/Token/Password/API Key/Account ID 命名特征的 Wrangler vars；不复制 `.env`/`.dev.vars`/`local/` 或敏感值；不写入 Token/Account ID/工作台密码/密码哈希/AI API Key。
- 校验：ZIP 由内置 `zlib` 自定义确定性写入/严格读取（固定时间戳、路径排序、UTF-8）；拒绝路径穿越/绝对路径/Windows 保留名/符号链接/目录/重复路径/加密/多磁盘或 ZIP64/本地与中央目录不一致/隐藏数据/超限/校验和错误；Artifact 层要求文件集合与 Manifest 完全一致（缺失/多余均拒绝），逐文件校验 size/SHA-256；`checksums.txt` 固定包含 manifest、ZIP、EXE 三项，拒绝缺失/多余项，校验 Manifest 与 ZIP 的 SHA-256。
- 下载：固定仓库 `Tomori77/AI-Workbench`，不接收用户提供的 repo/download URL；仅接受 HTTPS、默认端口、无 URL 凭据；API 仅 `api.github.com`；资产初始 URL 仅 `https://github.com/Tomori77/AI-Workbench/releases/download/<tag>/<name>`；重定向逐跳校验，仅允许 GitHub 官方资产域（`github.com`、`objects.githubusercontent.com`、`release-assets.githubusercontent.com`、`github-releases.githubusercontent.com`）；拒绝 `draft=true`/`prerelease=true`、tag/版本/commit 不一致、缺失/多余/重复资产、超限下载、重定向过多；校验 tag 对应 commit（GitHub commits API）、Manifest 版本/tag/commit、SHA-256、ZIP 与文件哈希；可选下载并校验 EXE。
- 设计修正记录（本阶段不实现）：1) Worker manifest 支持多模块与显式 `main_module`，不假设仅 `worker.js`；2) 后续 Secret 更新继承必须使用当前正式 Deployment 的实际 Version ID，不得使用 `latest` 默认别名；3) D1 REST API 批量事务原子性未验证，不宣称成立，真实验证留待阶段 3；4) D1 迁移需遵循 Expand/Contract，保证旧 Worker 与新 schema 的兼容窗口；5) 本阶段不实现 Cloudflare 直接部署、D1 migration runner、Worker Versions/Deployments API，不修改 Core/Auth/AI/Tools。
- 验证：部署向导 15 个测试文件/84 项通过（新增 4 个测试文件/27 项覆盖 manifest/路径/checksums、ZIP 安全与 artifact、builder 多模块/排除/拒绝、GitHub 下载/重定向/篡改/限额）；typecheck/build/目标 ESLint/Prettier 通过；本地使用真实 Wrangler dry-run 输出 + `apps/web/dist` + 迁移 + Stage 1 EXE 运行 `build-cli` 生成并自校验 Manifest/ZIP/checksums（Worker 1 模块、Web 3 文件、迁移 2 个；ZIP 296,594 字节）。未实际推送 tag/触发 GitHub Actions/发布真实 GitHub Release；Stage 1 人工双击与独立干净虚拟机验证仍待用户确认。
