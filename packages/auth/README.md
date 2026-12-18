# @ai-os/auth

个人工作台密码认证、Session 与登录限流能力包（阶段 2 已实现）。

## 已实现

- **密码哈希**：Workers 原生 Web Crypto `PBKDF2-HMAC-SHA256`；随机 16 字节 salt、32 字节派生哈希、恒定时间比较。哈希格式为版本化编码：`pbkdf2-sha256$v=1$i=<iterations>$<saltBase64Url>$<hashBase64Url>`。默认 `10,000` 次迭代（依据本地 workerd 实测：100k 迭代使登录请求增加约 38ms，可能超过 Workers Free 10ms CPU 预算；10k 增加约 4–6ms；格式带迭代次数，后续可上调）。
- **离线哈希工具**：`pnpm auth:hash-password`（隐藏输入并二次确认；支持管道输入与 `--iterations N`；需要重定向 stdout 时用 `pnpm --silent auth:hash-password`）。绝不记录明文密码。
- **AuthService**：登录校验、Session 创建/校验/撤销、密码 Secret 轮换失效（`credential_version` = 对当前 `WORKBENCH_PASSWORD_HASH` 做带域分隔的 SHA-256，不存 Secret 本身）。Session token 为 32 字节随机值（base64url），存储层只保存其 SHA-256；默认绝对 TTL 7 天（可配置）。无 refresh token、无空闲滑动续期。
- **登录限流**：默认 15 分钟窗口内最多 5 次失败，达到后锁定 15 分钟；成功登录重置；客户端标识经 SHA-256 哈希后存储；返回 `Retry-After`。
- **存储适配器**：`createD1SessionStore` / `createD1LoginLimitStore` 供 Worker 使用（D1 表 `auth_sessions`、`auth_login_limits`，迁移 `packages/database/d1/migrations/0002_auth.sql`）；`createMemorySessionStore` / `createMemoryLoginLimitStore` 供 Node.js 本地开发与测试（重启丢失）。
- **Cookie 名称**：`SESSION_COOKIE_NAME = "__Host-ai_os_session"`；路由层设置 `HttpOnly`、`Secure`、`SameSite=Lax`、`Path=/`、不设 `Domain`。

## 明确不包含

注册、多用户、角色/RBAC、refresh token、找回密码/密码修改 API、AI Provider 密钥加密管理（后续阶段）；Node 本地入口使用内存存储，仅用于开发调试。

## 验证

- 单元测试：`packages/auth/tests/`（password / auth-service / d1-store，共 18 项）通过；使用内存存储与 fake D1，不依赖网络。
- 本地 workerd 与真实浏览器验证结果见 `docs/project-memory/PROGRESS.md` 与 `docs/architecture/workbench-auth.md`；上述验证不包含线上 Cloudflare 账号/部署验证。

设计背景见 [`docs/architecture/workbench-auth.md`](../../docs/architecture/workbench-auth.md)。
