---
description: "说明工具如何声明可重试次数，以及如何从会话日志核对重试记录。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-call-retry-policy

[English](README.md) | 中文

## 概述

工具可自行声明同一次调用允许尝试多少次，插件会将每次重试记入会话日志。未声明重试预算的工具只执行一次。重新执行工具也会重复其副作用，因此只有明确允许重放的工具才应启用重试。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

`dsh` 基础组合包已经挂载这个插件。手动挂载时无需指定配置：

```yaml
- name: '@deepseek-ai/dsh-tool-call-retry-policy'
```

在工具定义中声明重试预算：

```ts
import { defineTool } from '@deepseek-ai/dsh-tools'

declare function lookup(code: string, signal: AbortSignal): Promise<string>

defineTool({
  name: 'lookup',
  description: 'Look up a product by code.',
  parameters: { code: { type: 'string', required: true } },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  execute: (args, exec) => lookup(args.code, exec.signal),
  retry: { maxAttempts: 2, backoffMs: 100 },
})
```

`maxAttempts` 包含首次尝试，所以 `2` 表示最多重试一次。`backoffMs` 可省略，默认不等待。

### 何时使用

重试适用于每次执行都能重新读取输入且没有需要避免的副作用的工具，例如读取或查询操作。不要为修改状态的工具启用重试，否则同一次修改可能重复执行。移除插件后，即使工具声明了重试预算也只会执行一次。

<a id="understand-the-implementation"></a>
## 理解实现

插件在 `tools/execute` 上注册一层包装逻辑，解析调用方可见的工具定义并委托首次执行。只有以下条件同时满足时才重试：

- 本次尝试失败；
- 调用方没有取消；
- 尚有剩余尝试次数。

如果注册表返回 `ABORTED` 或 `ABORTED_BEFORE_DISPATCH`，说明调用方已取消，插件不会重试。每次重新分发前，插件向该调用所属会话追加一条不进入模型历史的 `tool/retry-started` 事件，即使进程被中断也能追踪已开始的重试。若日志拒绝追加，只记录警告，不改变返回结果。

<a id="model-experience"></a>
## 模型体验

### 工具调用重试

#### 模型看到的内容

工具定义不向模型暴露 `retry`。模型只收到一条最终的 `tool/result`，看不到轨迹中的 `tool/retry-started` 或中间错误。

#### Token 影响

重试不增加提示词 token，只有最终结果进入模型历史。

#### KV 缓存影响

插件不会修改请求前缀或缓存策略。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- `guard/retry-policy` 只记录它发起的重试。其他能力内部的重试（如 MCP 连接重试）由各自的实现记录，不产生 `tool/retry-started`。
- 重试预算不能由部署方统一设置。未声明预算的工具不会重试。若要为所有工具设置默认重试次数，须先明确评估重复副作用。
- 未经过 `tools/execute` 的嵌套调用和 PTC 子调用不受这个插件控制。

<a id="dev-note"></a>
### 开发备注

无。
