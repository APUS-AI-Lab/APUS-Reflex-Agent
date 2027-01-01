---
description: "基于任务范围远程子进程提供方的原生 Bash 执行。"
kind: "package-reference"
---

# @deepseek-ai/dsh-bash-remote

[English](README.md) | 中文

## 概述

`dsh-bash-remote` 继承原生 LocalBashExecutor，并在每个已解析请求上要求拥有者 agent（智能体）。安装在同一隔离任务上下文中的子进程提供方决定 Bash 在哪里运行。原生前台与后台执行、时限、取消、基于字节的增量输出与输出恢复仍由各自既有实现负责。

## 目录

- [使用本包](#use-this-package)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

在任务 agent 的隔离上下文中，将本执行器与 `dsh-subprocess-remote` 一同挂载。子进程提供方持有端点与认证设置；本包使用未改动的[原生 Bash 配置](../bash-local/README.zh.md)。

```yaml
- id: task-bash
  name: '@deepseek-ai/dsh-bash-remote'
  config:
    cwd: /app
    timeoutMs: 120000
    maxTimeoutMs: 600000
    maxOutputBytes: 64000
    maxSpillBytes: 67108864
    graceMs: 3000
```

面向模型的 Bash 消费方会写入 `agentId`。解析不带 agent 的命令会在任何远程操作之前失败。原生 `onExpiry: 'none'` 返回活跃的后台句柄；`kill()` 会到达 worker 拥有的进程，而不是返回合成的已结束结果。

<a id="model-experience"></a>
## 模型体验

### 任务环境 Bash 结果

#### 模型看到的内容

原生 Bash 的输入、输出、超时与失败呈现保持不变，包括远程进程提供方提供的真实任务容器输出恢复路径。面向模型的消费方写入 `agentId`；解析不带 agent 的命令会在任何远程操作之前失败。

#### Token 影响

不增加模型调用、提示词文本或工具参数；原生 Bash 消费方保留其既有输入与结果预算。

#### KV Cache 影响

不会直接失效；请求前缀的任何变化由原生 Bash 消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 本执行器需要一个可用的任务范围子进程提供方。远程执行失败时，它不会静默在 Harness 宿主上运行命令。
- PTY 与独立控制通道的支持是该提供方协议的性质，不是本 Bash 适配器伪造的能力。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本适配器继承 `LocalBashExecutor`；只有子进程提供方决定命令在哪里运行，因此把时限、取消与输出收集保留在继承实现中。

</details>
