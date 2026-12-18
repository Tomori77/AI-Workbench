# @ai-os/ai

统一 AI Provider 能力包（V0.1）：静态模型目录、调用运行时、DeepSeek OpenAI 兼容适配器与 Core 模块接入。

## 已实现范围

- **AI Provider Adapter**：`AiProvider` 接口，统一 `complete` / `stream` / `healthCheck` / `start` / `stop` 生命周期。
- **DeepSeek Provider**：基于内置 `fetch` 实现 `/chat/completions` 与 SSE 流式输出，不引入 SDK。
- **AiService 运行时**：
  - `listProviders()` / `listModels()` / `complete()` / `stream()`
  - 请求预检与模型能力校验（`streaming` / `systemPrompt` / `temperature` / `maxOutputTokens`）
  - 指数退避重试（仅对可重试错误，且流式在任意 `delta` 后不再重试）
  - 首次响应/首包超时、流式空闲超时、`AbortSignal` 取消
  - Token 用量校验；缺失或非法时整体估算并标记 `source: "provider" | "estimated"`
  - 统一 `AiError` 错误模型（`code` / `retryable` / `metadata` / `statusCode` / `cause`）
- **Core 模块**：`createAiModule()` 提供 `aiServiceToken`，支持配置校验、`healthCheck`、`start` / `stop` 与停止时取消活动请求。
- **Workers 兼容与配置分类（阶段 3.1/3.2）**：`service.ts` 使用 Web Crypto `globalThis.crypto.randomUUID()`（不导入 `node:crypto`）；`module.ts` 使用 `@ai-os/core/runtime`（不把 `dotenv` 带入 Worker bundle）。导出 `inspectAiModuleConfig(env)`，复用 `aiModuleConfigSchema` 区分 `unconfigured`（`missing_api_key` / `missing_models` / `missing_api_key_and_models`）、`configured`、`invalid`（仅字段路径与消息，不返回配置值），供组合根安全决定是否注册 AI 模块。阶段 3.2 修复运行时长期 `AbortController` 在 workerd 的跨请求 I/O 错误：移除长期 `stopController`，改为每个请求创建 `AbortController` 并通过活动条目取消；不改变 `AiService`/Provider 公共接口或业务语义。
- **降级策略**：缺少 `DEEPSEEK_API_KEY` 或未配置模型时不注册可调用 Provider/模型，健康状态为 `degraded`，调用返回 `CONFIG` 且不发起网络请求。阶段 3.1 起 Worker/Node 组合根仅在配置完整有效时注册 AI 模块，未配置或无效配置时跳过注册，不影响工作台启动与全局健康。

## 配置（环境变量）

| 变量                        | 说明                                                                                                                           | 默认值                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| `DEEPSEEK_API_KEY`          | DeepSeek API Key；Worker Secret / `.dev.vars` / Node `local/.env`，不写入 `wrangler.jsonc` 普通 vars；缺失时组合根跳过 AI 模块 | 无                         |
| `DEEPSEEK_BASE_URL`         | API 基础地址（http/https）                                                                                                     | `https://api.deepseek.com` |
| `DEEPSEEK_MODELS`           | 模型定义 JSON 数组（`id`、`displayName`、上下文/输出上限、能力）                                                               | `[]`                       |
| `AI_REQUEST_TIMEOUT_MS`     | 单次请求/首包超时                                                                                                              | `30000`                    |
| `AI_STREAM_IDLE_TIMEOUT_MS` | 流式空闲超时                                                                                                                   | `30000`                    |
| `AI_MAX_RETRIES`            | 最大重试次数（总尝试次数为 `maxRetries + 1`）                                                                                  | `2`                        |

## 使用示例

```ts
import { createAiModule, inspectAiModuleConfig } from "@ai-os/ai";
import { ModuleRegistry } from "@ai-os/core/runtime";

const inspection = inspectAiModuleConfig(env);
const modules =
  inspection.status === "configured" ? [...baseModules, createAiModule()] : baseModules;
const registry = new ModuleRegistry({ logger, env });
await registry.initialize(modules);
await registry.start();
// 配置完整有效时：registry.resolve(aiServiceToken, AI_MODULE_ID)
```

调用方通过 `context.resolve(aiServiceToken)` 获取 `AiService`，不直接依赖具体 Provider；Worker/Node 组合根通过 `registry.resolve(aiServiceToken, AI_MODULE_ID)` 取实例并注入 `createApp` 可选 `ai` 供阶段 3.2 AI 路由使用。`inspectAiModuleConfig` 只返回分类状态与 invalid 字段路径/消息，不包含 API Key 或原始配置对象。

## 当前边界

- 仅实现对话（Completion）与流式（SSE）能力，暂不支持 Embedding、Tool Calling、多模态。
- 阶段 3.1 已完成 Workers 兼容与 Worker/Node 条件注册；阶段 3.2 已接入 `apps/api` 的 `/api/v1/ai/{providers,models,chat}`（普通与 SSE 服务端，受 Session 保护）；阶段 3.3 已实现 `@ai-os/api-client` 的 AI 方法与独立 SSE Parser（离线测试）；项目整体的 AI 对话前端已在阶段 3.4 实现（位于 `apps/web`，仅页面内存保存，不属于本包）。本包仍无聊天历史/数据库持久化。
- 真实 DeepSeek API 冒烟测试需自行配置 `DEEPSEEK_API_KEY`；自动化测试与阶段 3.2 本地冒烟全部使用 mock fetch / fake provider / 本地 mock 服务，不代表真实 Provider 验证。
