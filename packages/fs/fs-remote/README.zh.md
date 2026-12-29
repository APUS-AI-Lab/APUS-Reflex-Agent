---
description: "面向将 benchmark 试验接入其任务服务的维护者，说明任务文件位于另一容器中的部署所使用的文件系统提供方。"
kind: "package-reference"
---

# @deepseek-ai/dsh-fs-remote

[English](README.md) | 中文

## 概述

`dsh-fs-remote` 在 benchmark 服务拥有的环境中提供 `ctx.fs`。benchmark 试验可以把工作交给本 harness，而任务文件留在本进程从不接触的容器中，因此每项操作都在该任务容器中运行一段简短程序并返回其真实结果。

目标键同时携带 agent（智能体）和路径。一个 harness 进程同时服务多个并发用例，服务需要这一身份来选择正确的容器；消费方把该键视为不透明值。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

当任务文件不在本宿主上时，挂载本提供方而不是本地提供方。

```yaml
- id: fs-sandbox
  disabled: true          # one filesystem provider may be loaded

- id: fs-remote
  name: '@deepseek-ai/dsh-fs-remote'
  config:
    endpoint: http://terminalbench-pipeline:8080
    token: !!js 'process.env.PIPELINE_API_TOKEN?.trim()'
```

| 字段 | 含义 |
|---|---|
| `endpoint` | 拥有任务容器的服务。必填。 |
| `token` | Bearer 凭据，以 `Authorization` 发送。可选。 |
| `timeoutSec` | 单次操作的预算。 |

每项操作都是一次 `POST <endpoint>/jobs/by-session/<agentId>/exec`，其命令在任务容器中运行一个 Python 程序。程序与请求都以 base64 编码传输，因此路径与文件内容都无法改变容器执行的命令。

<a id="understand-the-implementation"></a>
## 理解实现

每项操作都是一次程序调用：读取、stat、列出、写入、编辑、字节读取或字节范围读取。程序打印一条 JSON 回答；调用方可以据以处理的失败——文件缺失、文本不匹配、版本已变化——以该回答中的错误码到达，而容器从未回应时会抛出异常。这两类事实不同，且保持可区分。

版本 token 标识设备、inode、纳秒级修改时间和字节大小。探针进程按规范目标串行化带防护的变更，然后通过临时文件和原子替换或独占创建来发布。本提供方之外的写入方不参与其锁。

`resolve` 与 `lstat` 在其选项中要求调用 agent。解析会跟随符号链接，包括尚不存在的目标的已存在父目录；`lstat` 观察最终目录项而不跟随其链接。只读变更策略拒绝写入，workspace-write 会对照工作区根检查当前规范路径和目录描述符，而 danger-full-access 不施加该工作区限制。

<a id="model-experience"></a>
## 模型体验

### 任务环境文件结果

#### 模型看到的内容

面向模型的 `read`、`read_image`、`write` 与 `edit` 消费方保留既有结果类型。字节读取会拒绝过大的文件，而不是返回截断内容；文本读取会拒绝二进制或格式错误的 UTF-8 内容，流式文本则跨有界字节窗口解码。`glob` 与 `grep` 是子进程消费方，需要单独配置的远程子进程提供方。

#### Token 影响

不增加提示词文本或模型调用；原生文件消费方保留其既有输入与结果预算。

#### KV Cache 影响

不会直接失效；请求前缀的任何变化由原生文件消费方负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **不提供监听。** `watch` 继承基类的拒绝行为；任务试验不需要变更通知。
- **流式读取使用有界往返。** 文件版本变化会中断流式读取，而不是混合不同版本。
- **取消不会撤销已提交的变更。** 预先取消的调用不发送任何内容；要停止已派发的任务容器命令，需要执行服务取消该命令。
- **服务丢失即操作失败。** 不重试任何操作：写入绝不能执行两次。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

探针程序被上传到任务容器，并通过执行服务作答；不要添加宿主侧回退，否则任务将能读写 Harness 宿主的文件。

</details>
