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
- **降级策略**：缺少 `DEEPSEEK_API_KEY` 或未配置模型时不注册可调用 Provider/模型，健康状态为 `degraded`，调用返回 `CONFIG` 且不发起网络请求。

## 配置（环境变量）

| 变量                        | 说明                                                             | 默认值                     |
| --------------------------- | ---------------------------------------------------------------- | -------------------------- |
| `DEEPSEEK_API_KEY`          | DeepSeek API Key；缺失时降级启动                                 | 无                         |
| `DEEPSEEK_BASE_URL`         | API 基础地址（http/https）                                       | `https://api.deepseek.com` |
| `DEEPSEEK_MODELS`           | 模型定义 JSON 数组（`id`、`displayName`、上下文/输出上限、能力） | `[]`                       |
| `AI_REQUEST_TIMEOUT_MS`     | 单次请求/首包超时                                                | `30000`                    |
| `AI_STREAM_IDLE_TIMEOUT_MS` | 流式空闲超时                                                     | `30000`                    |
| `AI_MAX_RETRIES`            | 最大重试次数（总尝试次数为 `maxRetries + 1`）                    | `2`                        |

## 使用示例

```ts
import { createAiModule } from "@ai-os/ai";
import { ModuleRegistry } from "@ai-os/core";

const registry = new ModuleRegistry({ logger, env });
await registry.initialize([createAiModule()]);
await registry.start();
```

调用方通过 `context.resolve(aiServiceToken)` 获取 `AiService`，不直接依赖具体 Provider。

## 当前边界

- 仅实现对话（Completion）与流式（SSE）能力，暂不支持 Embedding、Tool Calling、多模态。
- 尚未接入 `apps/api` 路由与数据库持久化。
- 真实 DeepSeek API 冒烟测试需自行配置 `DEEPSEEK_API_KEY`；自动化测试全部使用 mock fetch / fake provider。
