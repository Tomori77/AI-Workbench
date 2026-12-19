# 工作台访问认证与密钥安全

> 状态（2026-12-19 更新）：**工作台密码登录、D1 Session、登录限流、API 默认拒绝认证中间件与前端登录/退出已实现**，并在本地 Wrangler/workerd 与真实浏览器验证；**工作台内 DeepSeek AI 配置（设置页 + D1 AES-GCM 密文 + 动态解析）已实现**（密钥由 `WORKBENCH_PASSWORD_HASH` 派生，哈希变更需重新填写；独立主密钥/轮换/多 Provider/撤销未实现）。**Cloudflare Access、独立 CSRF Token/Origin 写校验中间件、Session 空闲过期/滑动续期与过期行清理 Cron 尚未实现**；下方第 4/5 节及部分扩展项保留为后续设计基线，实际行为以第 0 节与代码为准。

## 0. 阶段 2 实现状态（2026-12-18）

- **范围**：单用户、单一工作台密码；不提供注册、多用户、角色/RBAC、refresh token、密码修改 API。Node.js + PostgreSQL 本地开发入口保留，认证使用内存存储；Worker 入口使用 D1。
- **密码哈希**：使用 Workers 原生 Web Crypto `PBKDF2-HMAC-SHA256`（不使用 Argon2id WASM）；随机 16 字节 salt、32 字节 derived key、恒定时间比较；版本化编码 `pbkdf2-sha256$v=1$i=<iterations>$<saltBase64Url>$<hashBase64Url>`，解析非法哈希返回通用 `503 AUTH_UNAVAILABLE`。默认 `10,000` 次迭代：本地 workerd 实测 100k 迭代使登录请求增加约 38ms，可能超过 Workers Free 10ms CPU 预算；10k 增加约 4–6ms（总请求约 15–20ms，含 D1 读写与 HTTP 开销），故保守选择 10k；格式携带迭代次数，后续可按运行时预算上调。无线上 Workers CPU 实测数据。
- **配置**：`WORKBENCH_PASSWORD_HASH` 通过 Cloudflare Workers Secret（本地 `.dev.vars`）或 Node `local/.env` 提供；不写仓库、不进入 D1、模块 env 映射或日志。离线生成 CLI：`pnpm auth:hash-password`（隐藏输入+确认，支持管道输入与 `--iterations`；重定向 stdout 用 `pnpm --silent auth:hash-password`）。未配置或格式非法时登录/受保护请求返回 503，不记录密码/哈希。
- **Session**：登录生成 32 字节随机 token（base64url），**D1 `auth_sessions` 只存 token 的 SHA-256 十六进制**（`token_hash` 唯一）、`id`、`created_at`、`expires_at`、`credential_version`、`revoked_at`；默认绝对过期 7 天（Worker 可通过 `SESSION_TTL_SECONDS` 覆盖）。每次请求查询 D1（无 Worker 内存缓存），校验未撤销、未过期且 `credential_version`（当前哈希的带域分隔 SHA-256）匹配；密码 Secret 变更后旧 Session 因版本不匹配失效。无 refresh token、无空闲过期/滑动续期、无 `last_seen_at` 更新；过期行清理 Cron 未实现（校验时拒绝）。本地 workerd 通过停止/重启 Worker 复用 cookie 验证了 D1 跨 isolate/重启登录态。
- **Cookie**：名称 `__Host-ai_os_session`；`HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/`、`Max-Age=<TTL>`、不设 `Domain`；登出/无效 Session 通过 `Max-Age=0` 清除；登录/会话/登出及认证错误响应带 `Cache-Control: no-store`。真实浏览器（localhost）验证 cookie 生效且 `document.cookie` 读不到 token；前端不使用 localStorage/sessionStorage/IndexedDB 保存 token。
- **登录限流**：D1 `auth_login_limits`（Node/测试用内存实现）按客户端标识（优先 `cf-connecting-ip`，否则 `"local"`）的 SHA-256 存储；默认 15 分钟窗口最多 5 次失败，第 5 次失败触发 15 分钟锁定并返回 `429 TOO_MANY_REQUESTS` + 整数 `Retry-After`；锁定期间即使密码正确也返回 429；成功登录重置计数；锁定/窗口过期后重置。写操作目前仅依赖 `SameSite=Lax` + CORS 白名单，未实现独立 Origin/CSRF 中间件。
- **API 中间件**：`apps/api/src/app.ts` 对 `/api/v1/*` 默认拒绝；仅精确白名单 `GET /api/v1/system/health`、`POST /api/v1/auth/login`、`GET /api/v1/auth/session`、`POST /api/v1/auth/logout` 与 `OPTIONS` 放行；其他接口通过 cookie 调 `AuthService.verifySession()`，失败返回统一 `401 UNAUTHORIZED` envelope。已认证未知 API 返回 JSON 404；未认证未知 API 返回 401。
- **前端**：`useAuth` 启动时、窗口 focus、`visibilitychange` 可见与 60 秒间隔检查 `/api/v1/auth/session`；登录页提交密码，进入工作台后可退出；会话过期/失效回到登录页；所有 API client 请求带 `credentials: "include"`。错误提示统一映射（401 密码错误、429 尝试过多、503 认证不可用）。
- **Node 本地开发差异**：Node 入口使用 `createMemorySessionStore()`/`createMemoryLoginLimitStore()`，重启后登录态与限流计数丢失；保留原 Node + PostgreSQL 启动/健康流程；已用冒烟验证（数据库不可达时健康 503，登录/会话/登出 200/401 正常）。Worker 使用 D1；未修改 Core/AI/Tools 公共接口。
- **验证边界**：单元/接口测试（Vitest，内存/fake D1）与本地 workerd/真实浏览器集成验证已通过；**没有线上 Cloudflare 部署/CPU 实测**。详见 `docs/project-memory/PROGRESS.md`。

## 1. 目标与安全边界

- 工作台必须经过密码认证才能使用；前端隐藏页面不是安全边界，**所有业务 API 入口**都必须验证 Session（默认拒绝，显式白名单）。
- 密码材料通过 Cloudflare **Workers Secrets** 配置，不写死在代码中、不进入仓库、前端、D1 普通业务表、日志或错误消息。
- Session 不依赖 Worker 进程内存；增强节点掉线或不可用时登录/认证仍由 Cloudflare 独立完成。
- AI 请求使用用户自己的第三方 Provider API Key，**不使用 Cloudflare AI/Workers AI**；密钥不得出现在前端、日志、调试输出、D1 明文业务表、队列消息、部署包/镜像中。
- 认证与密钥管理属于轻量核心，不依赖增强节点；Cloudflare Access 仅作为可选外层保护，不成为唯一认证或免费额度的硬依赖。

## 2. 密码哈希与 `WORKBENCH_PASSWORD_HASH`

- 推荐配置 Secret：`WORKBENCH_PASSWORD_HASH`，其内容是**算法标识 + 参数 + 随机 salt + 派生哈希**的版本化编码（PHC 风格，例如 `$argon2id$v=19$m=...,t=...,p=...$salt$hash` 或 `pbkdf2-sha256$v=1$iterations$salt$hash`）；绝不保存明文密码。
- **算法可行性（官方核对）**：Cloudflare Workers Web Crypto 支持 PBKDF2、HMAC、AES-GCM、Ed25519/X25519 等，但官方列表**不包含 Argon2id**。Argon2id 若在 Worker 内运行，需要 WASM/JS 实现并消耗 CPU/内存；Workers Free 10ms CPU、128MB 内存下是否满足登录预算**待验证**，不能直接假设可用。
- **建议策略**：保持哈希格式算法可升级。优先验证 Argon2id 的 Worker 兼容实现与 Free/Paid CPU 预算；若 Free 免费额度下不可行，则使用 **PBKDF2-HMAC-SHA-256（Web Crypto 原生支持）** + 随机盐 + 足够迭代次数（以 Free CPU 实测可承受为准，并配合登录限流/锁定），或仅在验证通过的受控 runtime 运行 Argon2id；不得为省事使用明文/低强度哈希，也不得把认证依赖到增强节点。
- 生成与更新：离线脚本或受控工具生成哈希（不记录密码）；通过 Cloudflare Dashboard、Wrangler Secret 或一次性部署向导写入 Secret。**不设计把密码哈希写入 D1 的“修改密码”接口**；密码修改 = 更新 `WORKBENCH_PASSWORD_HASH` Secret（部署/运维流程），并自动使旧 Session 失效。
- 校验在服务端完成：使用恒定时间比较（避免长度/内容泄漏）；登录失败统一返回通用错误；不泄漏“用户是否存在/算法/参数”。
- Session 记录保存派生自当前 `WORKBENCH_PASSWORD_HASH` 的 `credential_version`（如对 Secret 值做带域分隔的 SHA-256 指纹，不存 Secret 本身）；每次验证对比当前值，密码哈希变化后旧 Session 自动全部失效。哈希轮换和 Session 撤销不依赖 Worker 内存。

## 3. Session 与 Cookie 设计

- **Session 存储**：D1 表（如 `auth_sessions`），字段建议：`id`、`token_hash`（只存随机 token 的 SHA-256，不存明文 token）、`created_at`、`expires_at`、`last_seen_at`（节流更新）、`credential_version`、`revoked_at`、可选 `user_agent_hash`；单用户部署可无 user 表或使用固定 owner 标识。
- **Token**：登录成功由服务端用 `crypto.getRandomValues` 生成至少 256-bit 随机 token；Cookie 只承载不透明 token；每次请求服务端取 hash 查 D1，检查存在、未过期、未撤销、`credential_version` 匹配；退出登录删除/撤销 D1 行并清 Cookie。
- **Cookie 属性**：`__Host-ai_os_session`（或等效名称），`HttpOnly`、`Secure`、`SameSite=Lax`（如全部跨站请求均不需要可评估 `Strict`）、`Path=/`、不设置 `Domain`；HTTPS 下传输；避免在 URL、localStorage、sessionStorage、IndexedDB 保存 token。
- **过期策略**：绝对过期（建议默认 7 天，可配置）+ 空闲过期（建议默认 24–72 小时，可配置）；达到绝对上限必须重新登录；续期设置上限与节流（不要每请求写 D1 `last_seen_at`，避免消耗 100k 写/天免费额度）；过期 Session 通过请求时检查 + Cron 清理。
- **登录/退出/密码变更/重新登录**：登录成功先撤销/轮换旧 Session（防 Session fixation）；退出清 Cookie + 撤销当前 Session；更新 `WORKBENCH_PASSWORD_HASH` 后旧 Session 因 `credential_version` 不匹配失效，需重新登录；可选“退出全部设备”（撤销该用户全部未撤销 Session）。
- **CSRF/来源校验**：Cookie 认证的写操作校验 `Origin`/`Referer`/`Sec-Fetch-Site` 与 `CORS_ORIGINS` 白名单一致，保留 SameSite 防御；不在 CORS 使用 `*` 或反射任意 Origin；可按实现需要增加 double-submit CSRF token。
- **API 权限边界**：默认所有 `/api/v1/*` 业务 API 要求有效 Session；白名单限于 `/api/v1/auth/login`、最小化 `/api/v1/system/health`（不含敏感模块细节）等；节点协议端点使用节点签名认证而非 Session；增强节点管理端点要求 Session + 管理员权限；部署向导为独立静态页面/来源，不使用工作台 Session。页面工具运行时使用独立来源、不设置 Cookie、不读取工作台 Session；上传页面内容只通过短期只读启动令牌访问受控资源，页面工具 Bridge 由已认证父页面代理调用主 API，绝不把 Session/Cookie/API Key 放入 postMessage 或暴露给 iframe（详见 `page-tools.md`）。
- **限流与防暴力破解**：登录接口按 IP 哈希 + 账户维度做短窗口失败计数与指数锁定（D1 计数器/锁定表或验证后的平台限流机制），设全局上限防分布式尝试；限制请求体大小、超时与错误通用化；可在 Cloudflare 边缘评估 WAF/Rate Limiting/Turnstile 作为额外防线（免费额度/计划限制待验证）。不要在内存中保存登录状态或锁定状态。

## 4. Cloudflare Access 评估（可选外层保护）

- Cloudflare Access/Zero Trust 可在请求到达 Worker 前用策略（身份提供商/OTP/设备状态等）保护工作台域名；官方 Zero Trust Free 页面标注 `$0 forever`、50 用户上限，付费 $7/user/month；免费版不含 mTLS 认证与 Logpush 到 SIEM 云存储（官方页面核对，实施前再确认）。
- 推荐作为**可选防御纵深**：需要自有域名、Cloudflare 账户与 IdP/策略配置；不是所有本地开发或极简部署必需；不能替代 Worker 内的密码/Session 与 API 授权（当 Access 未启用时工作台仍需独立可用）。
- 若启用 Access，仍需验证 Session/Cookie 与 `Cf-Access-Jwt-Assertion` 等不冲突；不把 Access 配置/凭证写入业务数据库或前端。部署向导如公开托管也可单独用 Access 或限制来源保护。
- 风险：Access 是账号级控制层，若 IdP/策略配置错误会锁死工作台，应保留 Cloudflare Dashboard/备用恢复方式并记录运维流程；不把 Access 作为增强节点认证方案。

## 5. AI Provider API Key 安全保存与使用

### 5.1 两种配置路径

1. **部署级 Secrets（单用户/单密钥推荐起步）**：如 `DEEPSEEK_API_KEY` 作为 Worker Secret 注入；与现有 `packages/ai` V0.1 `DEEPSEEK_API_KEY` 配置一致，密钥不进入 D1；前端只显示“已配置”。
2. **应用内管理多 Provider/多密钥（轻量核心功能）**：密钥经加密后存 D1，密文解密仅在 Worker 内执行 AI 请求时发生；前端提供掩码展示、更新、撤销，不提供明文读取接口。

**当前实现（2026-12-19，最小首次上线版）**：工作台“设置”页支持 DeepSeek API Key/Base URL/模型；密文存 D1 `ai_provider_config`（迁移 `0003_ai_provider_config.sql`），AES-256-GCM + 随机 96-bit IV + AAD 绑定 provider，密钥由当前 `WORKBENCH_PASSWORD_HASH` 域分离 SHA-256 派生；`GET/PUT/DELETE /api/v1/settings/ai` 受 Session 保护且 `no-store`，不返回明文；组合根 `resolveAiService()` 动态构建 DeepSeek `AiService`（未改 `AiService`/`AiProvider` 接口），无 D1 配置时回退 env `DEEPSEEK_API_KEY`。限制：密码哈希轮换/重新部署重算哈希后需重新填写 AI Key（状态返回 `needsReconfiguration`）；独立主密钥/key ring/多 Provider/撤销未实现。

### 5.2 加密存储设计（应用内管理路径）

- **密钥材料隔离**：主加密密钥（如 `DATA_ENCRYPTION_KEY` / 带版本的 key ring，至少 AES-256-GCM 密钥）只放 Workers Secrets，不存 D1/R2/前端/Queue；每个环境独立生成；不同用途用独立密钥或 key 版本隔离。
- **算法**：Cloudflare Web Crypto 支持 AES-GCM；每条 Provider 密钥使用独立随机 96-bit IV，AAD 绑定记录 ID/Provider/字段/版本（防密文替换）；D1 只存 `ciphertext`、`iv`、`auth_tag`/组合格式、`algorithm`、`key_version`、provider 标识、显示名称/label、非敏感掩码提示（如最后 4 位若产品接受）、创建/更新/撤销时间。
- **读取/更新/撤销**：无 GET 明文 API；更新用新密文覆盖并更新 `key_version`/时间；撤销删除密文/标记 revoked 并阻止后续调用；解密失败只返回通用配置错误；密钥轮换时用旧 key_version 解密新 key_version 重加密（后台/请求触发的有界任务，不打印明文）。
- **日志/错误**：统一 Logger redaction，禁止打印请求 headers、Authorization、provider 响应原文和配置对象；Provider 错误消息做脱敏/截断；调试开关不得输出密文/明文/临时解密结果；审计只记录操作类型、provider、记录 ID、结果码。
- **与现有 `packages/ai` 兼容性**：现有 `createAiModule()` 在 `register` 时读取模块 config 的 `DEEPSEEK_API_KEY` 创建 Provider，`AiService`/`AiProvider` 公共接口不要求重写；2026-12-19 已在组合根实现最小动态凭据解析（`createAiSettingsService().resolveAiService()` + `createAiRuntime()`），不破坏已有接口，env 配置保留回退；主密钥独立于密码哈希、多版本轮换与 Workers 免费 CPU/AI SSE 兼容性仍待后续验证。
- **密钥使用范围**：Provider 密钥只用于 Cloudflare Worker 向用户自己的 Provider 发起请求；不使用 Cloudflare AI；请求超时/取消/重试保留现有 AI 语义；不把密钥放入聊天记录、任务、缓存或备份导出。

### 5.3 与增强节点共享密钥的安全方式

- **默认不传递明文密钥**：节点需要的 AI/Embedding 调用优先生成节点/任务级短期能力令牌，调用 Cloudflare 主系统 AI 代理端点，由主系统解密或使用 Secret 后转发 Provider；密钥不进入 D1 任务消息、Queues、日志或节点磁盘。
- 如节点必须直接调用 Provider（高带宽/长流/批量 Embedding 等），推荐节点**自行配置自己的 Provider Key**（独立凭证、Docker secret/local secret，不复制工作台密钥）；或通过受认证的 TLS 通道下发极短期 scoped 凭证，仅内存使用、不可落盘/写日志，任务结束即失效。不得把明文密钥直接放入普通任务消息/队列/D1 配置。
- 节点→云端代理请求使用节点签名身份 + 短期 capability token，服务端校验任务/能力/配额与权限，限制输出/输入大小并记录脱敏审计。

## 6. 登录与密码运维流程

1. 部署前离线生成 `WORKBENCH_PASSWORD_HASH` 与（如启用）`DATA_ENCRYPTION_KEY`，通过 Cloudflare Secret 注入；不写入仓库/前端/文档。
2. 用户访问前端，未登录（或 Session 失效）时只显示登录页，不展示工作台内容；前端只提交密码到 `/api/v1/auth/login`（HTTPS）。
3. Worker 校验哈希（算法按哈希版本分派）、检查限流/锁定，成功后生成 Session token hash 存 D1，并设置 `__Host-` Cookie；失败返回统一 401，不泄漏细节。
4. 所有业务 API 中间件读取 Cookie → hash → D1 Session 校验；失败 401（或页面重定向）；无 Session 不能访问业务数据/工具/AI。
5. 退出调用登出接口清理 Session/Cookie；自动过期由请求校验实现（过期 Session/限流记录 Cron 清理待后续实现）；修改密码通过更新 `WORKBENCH_PASSWORD_HASH` Secret，失效全部旧 Session，再重新登录。
6. 登录限流失败记录定期清理；监控登录失败/锁定但日志不包含密码/token/Cookie。

## 7. 待验证与待确认

- ~~Argon2id 在 Workers Free/Paid 的 WASM/JS 兼容与 CPU/内存成本；PBKDF2 迭代参数与 Free 10ms CPU 实测~~：阶段 2 已选型 Web Crypto PBKDF2-HMAC-SHA256（无 Argon2id WASM）；本地 workerd 实测 10k 迭代最优保守值，100k 约增加 38ms；**线上 Free/Paid CPU 仍需部署后实测**，必要时通过重新生成哈希上调 `i`（旧 Session 将失效）。
- Session TTL/空闲上限默认值、Cookie SameSite 具体选择、CSRF 是否只需 Origin 校验：当前实现为 7 天绝对过期、无空闲续期、`SameSite=Lax`、CORS 白名单、无独立 CSRF Token/Origin 中间件；是否补充 CSRF/严格 Origin 校验待确认。
- 单用户还是多用户模型；密码修改是否仅通过部署 Secret 更新（当前推荐且当前实现）：当前为单用户 + Secret 更新（需重新部署/重启 isolate 使新 Secret 生效并触发 credential_version 失效）。
- Cloudflare Access 是否启用、域名/IdP 方案及免费额度当前条款。
- AI Provider 密钥默认仅用 Environment Secret 还是启用 D1 加密管理（2026-12-19 已实现最小工作台内 D1 加密 DeepSeek 配置，密钥由 `WORKBENCH_PASSWORD_HASH` 派生，env `DEEPSEEK_API_KEY` 保留回退）；独立主密钥轮换/多版本 key ring/多 Provider 仍待确认与实现。
- 节点通过 Cloudflare AI 代理 vs 本地独立 Key 的选择；短期凭证/代理端点细节待增强节点阶段验证。
- 过期 Session / 登录限流记录的 Cron 清理；登录失败/锁定监控与审计日志脱敏策略（当前未记录敏感值）。
