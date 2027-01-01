---
description: "面向会话范围命令消费方及其维护者的任务容器进程句柄。"
kind: "package-reference"
---

# @deepseek-ai/dsh-subprocess-remote

[English](README.md) | 中文

## 概述

`dsh-subprocess-remote` 为 Benchmark 任务进程 worker 执行的命令提供实时 `ctx.subprocess` 句柄。它发送一次带稳定调用 id 的 spawn 请求，按绝对字节偏移读取有界输出窗口，并把终止与 stdin 更新定址到同一个 id。丢失的确认绝不会导致再次 spawn。

## 目录

- [使用本包](#use-this-package)
- [进程与输出生命周期](#process-and-output-lifecycle)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

<a id="use-this-package"></a>
## 使用本包

在任务 agent（智能体）的隔离子进程上下文中挂载本提供方。把 Harness 拥有的服务保留在各自原有的本地提供方上。命令要求提供 `spec.agentId`；存在 SessionStore 时，其原生父会话链会选择根任务路由，而不改变来源身份。

```yaml
- id: task-processes
  name: '@deepseek-ai/dsh-subprocess-remote'
  config:
    endpoint: http://terminalbench-pipeline:8080
    token: !!js 'process.env.PIPELINE_API_TOKEN?.trim()'
    pollIntervalMs: 250
    requestTimeoutMs: 5000
    maxRecoveryMs: 60000
    maxReadBytes: 65536
    pipeBufferBytes: 1048576
```

| 字段 | 用途 |
|---|---|
| `endpoint` | 托管 `/jobs/by-session/<root-session>/process` 的 Benchmark 服务。 |
| `token` | 可选的 Bearer 凭据；绝不转发给重定向目标。 |
| `pollIntervalMs` | 空闲状态／输出读取之间的延迟。 |
| `requestTimeoutMs` | 单次传输请求的预算，不是命令执行的预算。 |
| `maxRecoveryMs` | 恢复暂时不可用的进程记录的上限。 |
| `maxReadBytes` | 每条流的输出窗口；协议最多允许 1 MiB。 |
| `pipeBufferBytes` | 管道消费方的流背压阈值与远程保留预算。 |

<a id="process-and-output-lifecycle"></a>
## 进程与输出生命周期

`done` 在 worker 报告子进程退出且其输出已排空后结算。`waitForExit` 单独要求 `range_empty`：子进程退出并不能证明后代已消失。`terminate`、调用方取消与提供方 dispose（资源释放）都定址到既有进程；dispose 会等待终止确认并释放所拥有的流。

`stdin: { data }` 提供批量输入，而 `stdin: 'pipe'` 返回可写流，其输入消息单调编号且可安全重试。输出管道承载原始字节。收集复用原生的有界 OutputCollector；其读取器保留字节偏移、截断信息与 worker 的真实任务容器 spill 路径。宿主侧缓存路径绝不会被宣称为任务文件。未知的 worker 状态或管道字节流中的缺口是提供方失败，而不是命令成功。

显式环境条目会传到 worker；`undefined` 被编码为 `null`，用于移除环境中的条目。父环境凭据清除由 worker 负责。调用方拥有的信号与 Bash 消费方拥有命令时限。

<a id="model-experience"></a>
## 模型体验

### 任务环境进程结果

#### 模型看到的内容

原生 `Bash` 与由 spawn 支撑的搜索消费方保留其结果类型，同时命令在选定的任务环境中执行。有界输出在可用时保留 worker 的恢复文件，而不是用没有解释的计数替代完整输出。

#### Token 影响

不增加模型调用或上下文；原生消费方保留其既有输入与结果预算。

#### KV Cache 影响

不会直接失效；请求前缀的任何变化由原生消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 进程协议公开 stdin、stdout 与 stderr，但不提供 PTY 或独立控制描述符。这类请求在命令启动前失败，而不是收到不可用的句柄。
- 传输恢复是有界的。worker 仍未知时，进程结果与清理仍未被确认；提供方报告该失败，而不是重启命令。
- 观察逃出 worker 所拥有进程范围的进程，需要执行服务提供更强的包含能力；客户端无法根据子进程退出推断宿主级的完全停稳。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

worker 在任务容器内拥有进程组、字节偏移与输出 spill 文件；提供方绝不能重新 spawn 一个结果无法确认的调用 id。

</details>
