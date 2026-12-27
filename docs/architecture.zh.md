# APUS Reflex Harness 架构

[English](architecture.md) | 中文

修改 `packages/` 前，请先阅读这份架构说明。不熟悉 Cordis 时，可从[入门](cordis-primer.zh.md)或[教程](cordis-tutorial/index.zh.md)开始。

也可以让智能体协助追踪这些组件的实际调用关系。

## Cordis

[Cordis](cordis-primer.zh.md) 插件通过共享上下文提供服务、类型化事件和可撤销的操作。配置可替换任何组件，包括模型适配器、工具注册表、会话日志和智能体循环。

扩展 dsh 时挂载新插件即可，无须修改内核。卸载插件会撤销其注册。

## Profile 与组合包

`dsh` 在启动时按顺序叠加各层配置，组装插件树。

Harness 主目录中的 **profile** 指定组合包，保存外部插件和用户的 `cordis.patch.yml`。随附模板有 `web`、`headless`、`sdk`、`sdk-minimal`、`acp`。

**组合包**分发 Cordis 配置项及其代码。后续配置层可以改写这些配置项。

在 `package.json` 中，`dsh.profile` 列出组合包，`dsh.bundle` 指向组合包的补丁文件。

[`dsh-base`](../packages/bundle/base/README.zh.md) 是 `web`、`headless`、`sdk` 与 `acp` profile 的共享第一层：模型适配器、工具、持久化、沙箱与审批策略、设置、凭据、遥测。[`dsh-web-app`](../packages/bundle/web-app/README.zh.md) 增加浏览器应用，[`dsh-headless`](../packages/bundle/headless/README.zh.md) 增加不带服务器的一次性运行器，[`dsh-sdk-app`](../packages/bundle/sdk-app/README.zh.md) 增加 SDK JSON-RPC 服务器，[`dsh-acp-app`](../packages/bundle/acp-app/README.zh.md) 增加仅用于自动化的 ACP 服务器。[`dsh-sdk-minimal`](../packages/bundle/sdk-minimal/README.zh.md) 是刻意保留的例外：一个组合包拥有完整的显式 SDK 配置树，不应用 `dsh-base`。

从空列表开始，依次应用各组合包、profile 和主目录中的 `cordis.patch.yml`，最后应用 `--patch` 指定的覆盖文件。补丁可插入新项，或按 id 替换整项配置。

YAML 控制 HMR：base 启用仅监视配置的 `dsh-hmr`；Headless、SDK 和 ACP 禁用它；`sdk-minimal` 不包含它。Profile patch 覆盖这些默认值。HMR 协调监听和重载；启动器提供 profile 数据和就绪信号。

base 提供用于 Web 和 Agent 的[插件管理器](../packages/boot/plugin-manager/README.zh.md)。

要查看你的机器启动的配置树：

```sh
dsh --profile web --dump-config
```

它打印出的任何条目，都可以由你自己的 patch 替换。

组装机制见 [app-boot](../packages/boot/app-boot/README.zh.md#profiles)；配置字段见生成的[配置目录](config-catalog.zh.md)。

## 应用启动

通过 `dsh --profile <name>` 或 `dsh <name>` 启动 Node 应用。同名管理命令占用了 `plugin`，因此启动该名称的配置要用 `--profile plugin`。TypeScript SDK 通过同版本的 `dsh` 选择 `sdk`。定制时依次应用补丁，不另建可执行文件，也不内联配置树。独立的 `sdk-minimal` 也使用相同的启动器和仓库自带的组合包。

[`verify-application-entrypoints`](../scripts/verify-application-entrypoints.ts) 对包命令、可执行源码、根目录示例、`start:web` 和 `dev:web` 分类，拒绝绕过 `dsh` 的 Node 应用启动方式。内置第三方命令、构建或测试程序、进程内挂载和私有 WebWorker 预览不属于应用启动器。

Python 运行时 wheel 将 `dsh` 打包为 `deepseek-harness-sdk-runtime-<platform>-<arch>`。客户端默认指定 Harness 主目录并执行 `dsh --profile sdk`，极简示例选用 `sdk-minimal`。Python 接受 profile 和有序补丁，不接受整棵配置树。用 `dsh plugin` 安装持久插件。直接传入配置的旧方式没有兼容程序或回退解析器。

## 桌面应用

[Electron 桌面应用](../apps/desktop/README.zh.md)将匹配的运行时打包到签名资源中。只有桌面应用可管理 `$DSH_HOME/profiles/desktop`。共用的工具初始化配置、解析组合包和依赖，不替换 pnpm 管理的包。命令行与桌面应用共享产品数据，但各自管理可执行文件、启用设置和锁文件。

Electron 通过 Node 模式运行私有宿主，使用命令行共用的启动器和完整 Web 应用。窗口立即加载打包资源，等启动信息注入后再激活插件。Web 处理 RPC 和流，桌面应用负责将页面连接到经过认证的宿主。Node 进程间通信传递启动信息、就绪状态、致命错误和关闭通知。profile 可覆盖默认端口 `19387`。桌面应用使用内置 pnpm 按常规用户和 profile 设置执行插件事务。

## 核心包

以下是向 Cordis 树贡献内容的部分核心包。

| 包 | 职责 | `ctx` 键 |
|---|---|---|
| [`core/session`](subsystems/session.zh.md) | 仅追加的 `SessionEvent` 日志和内存存储 | `ctx.sessions` |
| [`core/system-prompt`](subsystems/system-prompt.zh.md) | 提示词片段与工具 schema 的组装 | `ctx.systemPrompt` |
| [`core/tools`](subsystems/tools.zh.md) | 作用域化的工具注册表和带把关的执行流水线 | `ctx.tools` |
| [`core/agent`](subsystems/core.zh.md) | `Agent` 接口、活跃 agent 注册表和 `agent/*` 事件 | `ctx.agents` |
| [`core/agent-loop`](subsystems/core.zh.md) | 实现该接口的默认驱动器 | `ctx.agentLoop` |
| [`core/scope`](subsystems/scope.zh.md) | 按 agent 划分作用域的注册原语 | 库，无 ctx 键 |
| [`llm/llm`](subsystems/llm-streaming.zh.md) | 消息与流式词汇表，以及适配器 seam | `ctx.llm` |
| [`webhook/webhook`](subsystems/webhook.zh.md) | 已认证 delivery 的分派和 Workspace Session 创建 | `ctx.webhookRuntime` |

<a id="events"></a>

## 事件

事件就是扩展点，而选对事件域是大多数改动的第一个决定。

- **会话事件**是追加到日志并通过 `session/event` 广播的持久事实。当某个事实必须在重新加载后仍然存在时，使用它。
- **Agent 事件**（`agent/*`）携带活跃 `Agent`：inbox、步骤、状态、请求、验证、续跑。要观察或拦截进行中的工作时，使用它。
- **能力事件**无需导入循环即可向某个 seam（`fs/*`、`tools/*`、`telemetry/*`）附加策略和适配器。

AgentLoop 在启动已排队工作前等待串行 `agent/created` 初始化。初始化失败会回滚创建；[agent-loop](../packages/core/agent-loop/README.zh.md#understand-the-implementation)定义 teardown 顺序。

[事件映射](event-producer-consumer.zh.md)列出每个事件的生产方与消费方。

<a id="turn-flow"></a>

## 轮次流程

一个**步骤**是一次模型请求加上它调用的工具。一个**轮次**包含零个或多个步骤：它在领取首条输入之前打开，并在不再欠下任何工作时关闭。

```text
turn/start
  claim next-step input plus one queued message
  assemble prompt sections + tool schemas; project runtime context
  -> agent/pre-step                   reject | enter(messages, startsRequestSeries?)
     reject, or a first enter rewritten empty -> close the turn with no step
     step/start
     agent/request -> prepareCall (cancellation commits neither system nor users)
     reconcile system/message using the prepared call capability
     append entered messages as user/message; log request/header and request/context as needed
     derive and freeze model history from the log
     stream the bound prepared call -> llm/stream -> agent/assistant-stream start
       agent/assistant-stream chunk*
       assistant/message | assistant/attempt -> agent/assistant-stream end
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result*
     step/end
     tools owe another request, or next-step input arrived -> claim -> next step
  -> agent/turn-stopping
turn/end
```

`turn/*`、`step/*`、消息生产事件与 `tool/*` 是持久会话事件；其余是实时扩展点。`agent/assistant-stream` 发布进程本地 start、chunk 与 end frame。loop 会在 end frame 前把完整 stream 提交为一个 message 或仅日志 attempt。`agent/pre-step`、`agent/request`、`llm/stream` 和三个 `tools/*` 事件是 waterfall（瀑布式事件），其监听器必须调用 `next()` 才能委托下去；`agent/turn-stopping` 是 serial 事件，没有 `next()`。

在其提交点追加的仅日志记录不进入派生历史：loop 的 `turn/pre-step`、`turn/end.blockedReason`，以及 `request/header.configRewrites`/`omittedSections`、`request/context.sections`/`toolSchemaDigest`、`tool/result.pluginOwner`/`executionBackend`、`tool/catalog-resolved`、`tool/pre-execute-decision`、`tool/pipeline-error`、`tool/result-rewrite`、`turn/stopping`、`agent/inbox/cancelled`、`approval/unavailable`，还有 Continuum 的 `continuum/task-receipt`。

输入通过同一个 inbox 到达驱动器；注入的上下文等待一条唤醒消息。AgentLoop 的持久 `inbox` 投影使待处理输入在没有活跃 Agent 时仍可读取。

`agent/pre-step` 决定接纳的输入。监听器可以改写或拒绝已领取消息；首次领取被拒绝或为空时，关闭不含步骤的持久轮次。enter 决策可设置 `startsRequestSeries`：循环记录新的 `request/header`（原因为 `series`，或在封装同时变化时为携带 `startsSeries: true` 的 `change`）。包装监听器通过 `{ ...decision, messages }` 保留该声明。组装与 `step/start` 之后，`agent/request` 和 `prepareCall()` 先解析实际路由，再提交系统提示词与已接纳用户消息；在任一异步阶段取消都不会提交这两者。提示词准入依据已准备调用的能力，而非先前的 `request/context`。每次尝试同步协调同一份已渲染组装结果、仅在首次尝试追加用户消息、按需记录 header/context、派生并冻结请求，再通过绑定调用发起流式请求。重试不重复组装或 `agent/pre-step`。附接后的 surface 替换和图片省略决定开启新请求序列，包括恢复后的首次 pre-step 中发生的替换；未变化的恢复延续序列。首次接纳的步骤在用户消息之前预留系统头节点，即使提示词为空（不产生协议消息）。提示词仅通过 `system/message` 历史传递：空渲染文本清除所有生效的系统节点，模型不再看到旧提示词；具备能力的路由可在缓存前缀之后追加非空更新，包括同时发生的受支持工具更新；不具备能力的路由与新请求序列将非空提示词文本归并到首个系统节点，并为非空的后续系统节点记录空内容替换（[决策](../.agents/notes/implemented/architecture/2026-09-02-system-prompt-as-surface-node.zh.md)；[决策规则](../packages/core/agent-loop/README.zh.md#understand-the-implementation)）。

循环发送不可变请求，同时保持取消有效并复用冻结证据；[agent-loop](../packages/core/agent-loop/README.zh.md) 负责请求构建与取消原因。

详情见[时序图](agent-lifecycle.zh.md)、[工具流水线](tool-execution-pipeline.zh.md)和[取消与错误恢复](subsystems/core.zh.md#the-agent-handle)。

历史重放可以在 Agent 收到实际任务前追加历史事件。实际任务从最后一条已记录的 `turn/start` 之后开启下一轮。普通恢复会关闭中断的实际轮次；只有重放方持有 Session 写入权并验证了已持久化的历史前缀，才保留尚未写完的历史轮次。

## 会话日志

会话日志是模型所见上下文的来源。`deriveMessages()` 从中投影出模型历史。每个 `assistant/message` 都嵌入产生其组装内容的精确紧凑带时间 stream；`assistant/attempt` 保留已到达 settlement 的失败、重试、取消与 stream error attempt，且不添加模型历史。fork、恢复、transcript（文本记录）、遥测与持久化都从这些持久 settlement 派生，实时 UI 增量则来自 `agent/assistant-stream`；如果进程在 settlement 前硬中断，则不会留下持久 attempt stream（见[决策](../.agents/notes/implemented/architecture/2026-09-01-v2-embedded-assistant-streams.zh.md)）。

模型开始输出后遇到超时或传输故障，循环只把这次尝试写入日志，默认结束当前轮。运行配置可允许在提供方的常规重试预算内，最多重试当前模型请求两次；见[失败与取消](../packages/core/agent-loop/README.zh.md#failure-and-cancellation)。

AgentLoop 可通过可选的 `ctx.requestHistory` 服务为单次请求选择历史视图；未挂载时直接使用 `deriveMessages()`。`NativeRequestHistory` 是原样透传提供方。提供方保留既有事件与消息对象，可以追加仅日志的投影证据，通过 `allowsSummaryCompaction()` 告知自动压力／溢出恢复是否兼容摘要替换，并通过 `assertRequestFits()` 在 dispatch 前校验完整请求。

消费方只读取当前逻辑格式。`stat` 和 `list` 重新扫描目录，转换编号最高的规范文件头，不读事件或写文件。`open` 选择同一版本，拒绝未来版本，依次应用相邻迁移并校验事件。只读时结果保留在内存中；写入前先编码、验证，再将后继文件排他地发布到不可变的原件旁。仅当后续 `turn/start` 已封住支持迁移的历史中断时，迁移才可补入 `turn/end`。未封住的尾部由消费方修复。详见 [JSONL 分帧、压缩和文件命名](../packages/session/session-persistence-jsonl/README.zh.md)与[迁移决策](../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md)。

**模型可见的内容必须能从日志还原。** 运行时会检查请求能否重建。新增输入需要会话事件。改写消息的插件须注册[纯消息投影](subsystems/session.zh.md#plugin-owned-message-projections)，独立读取器显式传入相同定义。工具变更不取决于能力选择。[会话工具历史](../packages/core/session/README.zh.md)提供模型提供方所需的声明。

**投影 seam。** `dsh-session-projection` 提供 `ctx.sessionProjections`：已注册单元增量折叠已提交事件，host 消费方通过 `stateOf()` 读取单个类型化状态，载体通过 `snapshot()` 批量取得裁剪后的客户端视图。host 读取方要么在激活时要求该服务，要么在注册表或必需 key 缺席时明确失败。贡献方可以保留 `ctx.inject(['sessionProjections'], ...)` 注册，但不能为缺失的 host 值静默提供默认值。agent loop 为读取方注册共享的 `turnBoundary` 状态（[决策](../.agents/notes/implemented/architecture/2026-08-19-session-projection-mandatory-seam.zh.md)）。

## 能力 seam

一个 **seam** 是一项可替换能力，包含三种角色：声明接口的 **Service Definition**、实现它的 **Service Provider**，以及使用它的 **Consumer**（通常是面向模型的工具）。一个包可以合并承担多个角色，但单一角色本身不是 seam；添加一项能力意味着把三者一并设计（[能力图](capability-seams.zh.md)）。

seam 正是替换一个提供方就能改变整个产品的原因。文件系统与进程提供方共享同一个执行世界，因此把它们指向远程沙箱，也就把 Bash、PTY 和 LSP 一并搬了过去，无需提供方专用 fork。[subagent 提供方](subsystems/subagent.zh.md)在同一个接口之后同样千差万别，从新建一个子 agent，到把一个轮次委派给另一个产品。

[实验性 Agent Teams](subsystems/agent-team.zh.md) 是 `ctx.agentTeams` 上公开发布、显式启用的协作 seam，在可继续 subagent 之上提供持久 roster、任务板和 mailbox。

## 新行为的归属位置

新行为附加到已有文档记录的扩展点。改动循环本身时，本映射随之更新。

| 目标 | 机制 |
|---|---|
| 添加模型提供方 | 在 `ctx.llm` 上注册其适配器 |
| 添加面向模型的能力 | 在 `ctx.tools` 上注册；其 schema 加入提示词组装 |
| 让某个会话拥有不同的能力集合 | 组装一个 agent preset；其中的服务行需要 `isolate` realm |
| 添加 shell 执行 | 注册 `ctx.shell` 后端；本地后端通过 `ctx.subprocess` spawn 进程 |
| 添加持久化终端执行 | 注册 `ctx.terminals` 后端和 `dsh-tool-terminal` |
| 添加用户命令 | 在 `ctx.commands` 上注册；它无需模型轮次即可分派 |
| 管理后台任务 | 在 `ctx.jobs` 上注册；`job_*` 工具读取或停止任务 |
| 从外部 webhook 启动 Session | 在 `ctx.webhookRuntime` 上注册可信规则，并挂载提供方适配器 |
| 添加文件系统访问或策略 | 注册 `ctx.fs` 提供方，或监听 `fs/*` 事件 |
| 限制所启动的进程 | 使用 `ctx.sandbox` 后端；消费方在启动进程前包装 argv |
| 拦截请求、工具或轮次 | 使用相应的 `agent/*` 或 `tools/*` 事件；`agent/turn-stopping` 会停止轮次 |
| 添加模型可见上下文 | 调用 `agent.inject()`；它会落到下一次获准的请求中 |
| 添加 UI 或编辑器集成 | 驱动 `ctx.agents` 并从 `session/event` 渲染 |
| 添加 Web Client Chat 节点 | 注册 `ConversationNodeDefinition` + keyed renderer |
| 添加持久会话状态 | 扩展 `SessionEventMap`；从日志渲染和回放 |
| 生成会话标题 | 注册唯一的 `ctx.sessionTitle` 提供方 |
| 管理同会话目标 | 使用 `ctx.goals`；通过 `agent/*` 续跑 |
| 在轮次边界 fork 会话 | `ctx.agents.create({ sessionId, seed, meta: { parentSession, seedLength } })`——只有经 agent-loop 发布的会话才会持久化 |
| 在新后端存储会话 | 基于共享的句柄脚手架实现 `SessionPersistence`（`create`/`open`/`stat`/`list`/`export`） |
| 将注册项限定到单个 agent | 使用该 agent 的 `agent.ctx` |

[扩展实操手册](cookbook/extension-cookbook.zh.md)将功能映射到能力，并索引[包](cookbook/adding-a-package.zh.md)、[工具](cookbook/adding-a-tool.zh.md)、[LLM（大语言模型）适配器](cookbook/adding-an-llm-adapter.zh.md)和[设置页](cookbook/adding-a-settings-card.zh.md)的分步指南。[Conversation 子系统](subsystems/conversation.zh.md)负责 Chat node 组装。
