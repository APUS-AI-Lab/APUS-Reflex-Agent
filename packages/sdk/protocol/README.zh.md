---
description: "面向客户端与服务端实现者的 SDK 协议格式（wire format）说明：Harness 运行时与其 SDK 客户端之间使用的按换行分帧 JSON-RPC 传输，以及具名的请求、结果与通知类型。"
kind: "package-library"
---

# @deepseek-ai/dsh-sdk-protocol

[English](README.md) | 中文

## 概述

`dsh-sdk-protocol` 让 APUS Reflex Harness 运行时与其 SDK 客户端通过按换行分帧的字节流交换 JSON-RPC 2.0 消息：一个传输类，加上协议两端共同使用的具名请求、结果与通知类型。服务端是 [`dsh-sdk-jsonrpc-server`](../server/README.zh.md) 插件；客户端是 TypeScript 的 [`dsh-sdk-client`](../client/README.zh.md) 与 [Python SDK](../../../python/README.zh.md)（后者复现这些结构但不导入它们）。当你实现或调试协议某一端时使用本包：分帧规则、方法名、载荷类型与错误语义都在这里。它是纯库——无插件、无配置、无注册。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当你构建或调试 SDK 协议端——服务插件、客户端库或使用该协议的自定义工具——时使用本包。它为你提供一个在调用方持有的字节流上承载 JSON-RPC 2.0 的传输，以及每个 SDK 方法与通知的类型化结构。

### 分帧与传输

在你拥有的字节流上，每个 `\n` 结尾的行承载一条 JSON-RPC 2.0 消息。同时带 `id` 与 `method` 的帧是请求，仅 `id` 是响应，仅 `method` 是通知；格式错误的行会被忽略。没有注册处理器的请求应答 `-32601`，处理器失败应答 `-32603`，错误响应会以 `JsonRpcResponseError` 拒绝挂起的请求，并保留协议中的 `code` 与可选 `data`。`start()` 挂接流监听器，`close()` 移除监听器并拒绝挂起请求，但不销毁流。

### SDK 方法

两个协议端共享同一套方法：七个客户端到服务端请求与四个服务端到客户端通知。

| 方向 | 方法 | 载荷类型 |
|---|---|---|
| client→server | `initialize` | `InitializeParams` → `InitializeResult` |
| client→server | `session/prompt` | `SessionPromptParams` → `SessionPromptResult`（入队回执；不确认持久化 flush） |
| client→server | `session/cancel` | `SessionCancelParams` → `SessionCancelResult`（结算确认） |
| client→server | `debug/session/replay-history` | `DebugHistoryReplayParams` → `DebugHistoryReplayResult`（仅在创建 Session 时重放记录历史；需要 `debugHistoryReplay`，可选参数 `historyReplayConcurrency` 还需要 `replay-concurrency-v1`） | 声明 `history-seed-v1` 的服务会在成功的回放结果中返回 `receiptSeq`，即持久化回执本身的序号，可用作新分支的 `sourceThroughSeq`。
| client→server | `session/release` | `SessionReleaseParams` → `SessionReleaseResult`（持久会话释放；需要 `session-release/v1`） |
| client→server | `session/dispatches` | `SessionDispatchesParams` → `SessionDispatchesResult`（已记录的派发事实；需要 `request-view/dispatch-v1`） |
| client→server | `session/request-view` | `SessionRequestViewParams` → `SessionRequestViewResult`（一次派发重建后的模型输入；需要 `request-view/dispatch-v1`） |
| client→server | `shutdown` | 无参数 → `{}` |
| server→client | `session.event` | `SessionEventNotification`（运行时内每个会话，不过滤） |
| server→client | `session.status` | `SessionStatusNotification`（整个 agent（智能体）的 `running`/`idle` 转换；`idle` 可带可选 `settlement` 结果） |
| server→client | `subagent.started` | `SubagentStartedNotification` |
| server→client | `subagent.finished` | `SubagentFinishedNotification`（仅进程内运行） |

`HarnessSdkRequestMap` 与 `HarnessSdkNotificationMap` 按方法名索引这些结构；包根与传输一起导出它们。

`DebugHistoryReplayParams` 携带进程内 `replayId`、目标 `sessionId`、有序来源消息和可选创建设置。`DebugHistoryReplayResult` 报告来源与准入计数、原文／索引持久化、历史模式，以及独立当前 query 是否可继续。运行时授权与失败关闭行为由 [SDK server](../server/README.zh.md#debug-history-replay) 定义。运行时声明 `history-reuse-v1` 时，可选 `settledReuse` 提供独立的 `sourceSessionId`、`sourceReplayId`，并选择持久化回执序号 `sourceThroughSeq` 或截至旧成功回执的连续原生 `sourceEvents`。服务端先核对消息、时间线、身份和提问前边界，再重新绑定已结算记忆证据。旧答案、工具结果、评分和索引确认不能冒充新执行事实。

只有显式传入 `historySnapshot: true` 才请求 `history-snapshot-v1`。单独提交历史时，成功回执中的 `snapshotId` 标识只读基线；分支用来源的 `sourceThroughSeq` 和两个来源编号引用该基线。客户端须在提问前核对 `snapshotId` 一致，并在 `session/prompt` 传入 `historySnapshotId`，防止重启后误建空会话。普通回放省略此选项，不创建快照。

### 载荷语义

`SessionPromptResult.messageId` 标识已排队的用户消息；它不标识后续的助手消息、轮次结束或提示词结果。`session/cancel` 停止指定会话的在途和排队工作，确认不再有活动后才返回 `SessionCancelResult { sessionId, cancelled: true }`。其他会话和运行时进程继续运行。取消到达时仍在传输的提示请求会被拒绝，之后发送的请求可在原会话中开始新工作。可选字段 `SessionStatusNotification.settlement` 为 `settled` 时，运行时会在发送 `idle` 前等派发结算记录、记忆准入队列和会话日志写入完成；为 `failed` 时，表示其中某项失败或等待超时，`idle` 只表示循环已停止。不执行这项等待的运行时会省略该字段。`SessionCancelParams.sessionId` 必须是非空字符串；运行时失败或拒绝请求时返回 JSON-RPC 错误，而非 `cancelled: false`。只有运行时声明 `session-release/v1` 时才可调用 `session/release`；若会话仍在运行或有待处理输入，运行时会拒绝释放；它会先确认完整日志可从持久化存储读取，再释放内存中的 Agent 与 Session。释放未知或已释放的会话会返回相同的成功结果。未挂载会话持久化和查询服务时，运行时不声明此能力。`SdkPromptContentBlock` 接受普通持久内容以及 `SdkEncodedImageBlock { type: "image", data, mimeType }`；服务器在入队前把编码图像转换为持久引用。`InitializeParams.reasoningEffort` 是所选提供方／模型路由可选的非空适配器自有标识符；省略时保留该模型的默认值。`InitializeParams.maxTokens` 是可选的正安全整数，用于限制 SDK 创建的 agent 及其进程内后代的每次对话模型输出；省略时应用所选适配器的确切模型默认值。服务器会在初始化期间解析确切路由，并在握手成功前拒绝 `session/prompt`，因此缺少适配器、模型不可用或推理强度不受支持时，不会回退到构造期默认值。`SubagentFinishedNotification.lastAssistantMessage` 携带子 agent 最后一条非空 assistant 消息；若不存在这类消息，则携带其累积的 assistant 文本；子 agent 两种输出均未产生时，该字段缺省。`serverInfo.name` 的协议值固定为 `deepseek-harness-sdk-runtime`。`InitializeResult.capabilities` 列出可选能力令牌；缺省表示没有可选接口，`request-view/dispatch-v1` 控制两个只读派发方法是否可用。`session/dispatches` 返回已记录的派发事实（`dispatchSeq`、`prefixEnd`、`turn`、`step`、可选 `settlementSeq`），不含任何请求内容。`session/request-view` 返回一次派发重建后的 `header`、`messages`、`tools`、`toolHistory`，以及重建所用的 `projectionTypes`；它是 loop 级请求，不是提供方映射后的线上请求体。运行时无法生成的视图以 JSON-RPC 错误到达，其 `data.code` 为 `SESSION_NOT_FOUND`、`DISPATCH_NOT_FOUND`、`PREFIX_UNAVAILABLE` 或 `UNSUPPORTED_PROJECTION`——绝不作为近似成功返回。通知载荷依赖 `SessionEvent`（`dsh-session`）、`ContentBlock`（`dsh-llm`）与 `SubagentStopReason`（`dsh-subagent`），因此会话词汇是协议格式约定的一部分。`DebugHistoryReplayParams.historyMessages` 为新会话按顺序提供 user/assistant 消息；每项 `content` 可以是完整文本，也可以是带有持久引用的现有 text/image/file 块序列；`SessionPromptParams.contentBlocks` 只承载独立的当前 user 输入。普通 `session/prompt` 会拒绝 `historyMessages` 以及已停用的 `history` 和 `messages` 字段，不会静默遗漏历史。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释协议库背后的设计；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

本包采用一种职责分离设计：两个协议端共用一个按换行分帧的传输类，并以具名类型索引协议方法。包根是唯一的导入面——源模块不支持深层导入。它是没有插件、配置或注册的纯库；服务插件与客户端负责其周围的一切行为。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/transport.ts`](src/transport.ts) | `JsonRpcLineTransport`：行分帧、请求/响应/通知分发、错误映射、挂起请求记账 |
| [`src/types.ts`](src/types.ts) | 具名请求/结果与通知载荷类型，按方法索引 |
| [`src/index.ts`](src/index.ts) | 消费方接口：传输与具名协议类型 |
| — | 不发布运行时不变式伴生入口；这是一个由传输类和类型声明组成的纯协议库，自身没有事件流或可变数据关系；两个协议端各自负责其协议行为。 |

### 帧分发

入站行逐条解析：带 `id` 与 `method` 的帧通过请求处理器应答（或应答 `-32601`），仅 `id` 的帧结算匹配的挂起请求（错误帧以 `JsonRpcResponseError` 拒绝它），仅 `method` 的帧交给通知处理器。`start()` 挂接输入监听器；`close()` 移除它们并在不销毁流的情况下失败所有挂起请求。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当协议约定不够用时阅读以下页面。它们从服务插件进入客户端与可运行应用。

- [JSON-RPC 服务插件](../server/README.zh.md) — 通过 stdio 服务该协议的运行时插件。
- [TypeScript SDK 客户端](../client/README.zh.md) — 驱动该协议的客户端。
- [Python SDK](../../../python/README.zh.md) — 复现这些结构的 Python 对应实现。
- [SDK 应用组合包](../../bundle/sdk-app/README.zh.md) — 启动服务器的 `dsh --profile sdk` 应用。

-----

<a id="model-experience"></a>
## 模型体验

无，因为这是面向客户端的协议库；模型可见行为归对外服务入口后方的运行时插件所有。

#### KV Cache 影响

无；此包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明协议未覆盖或未承诺的内容。它们是当前包约束，不是与其他协议格式的对比或任务积压。

- **无协议版本协商**——握手只携带 `serverInfo.version`（`0.0.1`，客户端不校验）；处于预发布阶段，无兼容承诺。
- **没有逐提示词结果或逐提示词取消**——`session/prompt` 只确认用户消息已进入收件箱；取消与释放都作用于整个会话。持久会话只有在空闲且日志可读回后才能释放，之后可从持久化存储恢复。
- **server→client 请求是未使用的能力**——传输层支持，但服务器从不发送；Python SDK 的应答接口为未来审批流程预留。
- **请求视图受能力门控且止于 loop 级**——未声明 `request-view/dispatch-v1` 的运行时拒绝两个派发方法；返回的视图也从不描述提供方映射后的 HTTP 请求体，提供方级输入需要另行观察。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文，明确不具权威性——已交付的行为与限制见上文各节与代码。本协议的各个结构由 Python SDK 复现（而非导入），因此在这里更改方法、载荷或协议稳定值 `serverInfo.name` 时，必须在同一次变更中更新 Python 对侧与 TypeScript 客户端。没有记录其他未解决的开放设计问题。

</details>
