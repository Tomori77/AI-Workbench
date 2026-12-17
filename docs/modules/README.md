# 模块开发规范

业务功能以**模块**形式接入，位于 `modules/*`，由 Core Framework 统一管理。

## 模块契约

```ts
import { defineModule, type ModuleContext } from "@ai-os/core";

export const exampleModule = defineModule({
  id: "example", // 全局唯一 id
  name: "Example", // 展示名称
  version: "0.1.0", // 模块版本
  description: "可选说明",
  dependsOn: ["other"], // 可选：依赖的模块 id
  register(context: ModuleContext) {
    // 可选：同步或异步注册逻辑
  },
});
```

## ModuleContext

模块只能通过 `ModuleContext` 与外部交互：

| 成员                      | 说明                       |
| ------------------------- | -------------------------- |
| `logger`                  | 服务级 pino Logger         |
| `provide(token, service)` | 向服务容器注册带类型的能力 |
| `resolve(token)`          | 解析依赖模块提供的能力     |
| `has(token)`              | 判断服务是否已注册         |

服务通过 `createServiceToken<T>(id)` 定义，模块之间不得直接访问彼此的内部实现或数据。

## 注册与校验

`apps/api/src/index.ts` 创建 `ModuleRegistry` 并注册模块：

```ts
const registry = new ModuleRegistry({ logger });
await registry.register([dashboardModule, aiChatModule, settingsModule]);
```

注册时自动执行：

1. 模块 id 非空且唯一校验
2. 禁止模块依赖自身
3. 依赖模块必须存在
4. 循环依赖检测（拓扑排序）
5. 按依赖顺序调用 `register`

所有校验在调用任何 `register` 之前完成；校验失败不会留下部分注册状态。

## 当前模块（V0.1）

| 模块        | 包名                      | 状态                     |
| ----------- | ------------------------- | ------------------------ |
| `dashboard` | `@ai-os/module-dashboard` | 仅模块元数据，无业务实现 |
| `ai-chat`   | `@ai-os/module-ai-chat`   | 仅模块元数据，无业务实现 |
| `settings`  | `@ai-os/module-settings`  | 仅模块元数据，无业务实现 |

## 新增模块步骤

1. 在 `modules/<name>/` 创建 workspace 包（参考现有模块的 `package.json`、`tsconfig.json`、`tsconfig.build.json`）。
2. 依赖 `@ai-os/core`（`workspace:*`），在 `src/index.ts` 使用 `defineModule` 导出模块定义。
3. 在 `apps/api/package.json` 添加该模块依赖。
4. 在 `apps/api/src/index.ts` 将模块加入 `registry.register([...])`。
5. 若模块提供跨模块能力，定义并导出 `ServiceToken`；消费方通过 `context.resolve` 使用。
6. 为模块逻辑编写 Vitest 测试，运行 `pnpm build && pnpm typecheck && pnpm test`。
7. 更新本文件中的模块清单。

## 能力包规划

以下包在 V0.1 仅为占位骨架，后续阶段实现后供模块通过 Service Token 使用：

| 包               | 规划职责                                 |
| ---------------- | ---------------------------------------- |
| `@ai-os/auth`    | Better Auth 集成、会话、敏感操作权限校验 |
| `@ai-os/ai`      | AI Provider 统一 Adapter                 |
| `@ai-os/tools`   | 统一 Tool Registry                       |
| `@ai-os/mcp`     | MCP Client / Server 公共能力             |
| `@ai-os/tasks`   | 基于 pg-boss 的 Task Engine              |
| `@ai-os/storage` | Cloudflare R2 存储适配                   |
