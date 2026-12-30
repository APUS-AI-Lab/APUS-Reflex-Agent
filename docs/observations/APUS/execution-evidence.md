# APUS 执行证据覆盖账

这份账区分**成功定位源码、已证实的业务事实、仍无法恢复的程序执行**。查每条路径时先找源码中真正读写状态的主体，再判断现有事件是否足以复原；查不到证据的对象不能从验收分母移除。

## 覆盖基线与记账规则

- 对照 [批准方案](task.md#L496-L1009) 与 [Observation 字典](apus_observations.md)。旧 `symbols.json` 摘要为 `361a8484c9187741d1a7decb3379e01cc55051c74e17277b7c2b57e3c51b4e04`：18,731 个顶层符号、4,082 个属性和 6,365 个方法，共 29,178 项。现行源码的 55 个新增候选另列，不改变旧分母。[实施基线](../../../.implementation/STATE.md#L1037)记录实际版本及远端未知。
- 源码键沿用 `sym-*`；成员加 `:attribute:` 或 `:method:` 和成员名。`sym-*` 仅在上述清单摘要下稳定。提取器未为局部对象分配键时，写源码作用域与定义位置，不伪造 `sym-*`。
- **直接**指原生记录给出了该事实；**派生**指已知完整基线和确定性规则可以恢复；**关联**指已证明目标身份，但不能由关联键恢复被引用对象的全部值；**缺证**指源端没有可精确匹配的相应值或版本；**待判定**不计已覆盖或不参与。不按名称、时间接近或文件命中建立关系。

## 主循环、收件箱与模型调用

| 源码符号或作用域 | 实际读、写和调用 | 现有证据与缺口 | 新记录与展示判断 |
|---|---|---|---|
| `sym-08761:attribute:phase`、`sym-08761:method:setPhase`、`sym-08761:method:turn` | [状态交接与取消](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L174-L220)替换驱动状态、清掉或触发唤醒与取消；[轮次执行](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L429-L525)写当前轮步、后续控制器和重唤醒状态。 | `turn/start`、`step/start`、`step/end`、`turn/end` 直接提供边界及部分终态；`turn/stopping` 提供停止监听器前后队列 ID。无完整 `phase` 实例和值版本；不能由 `step/end` 推断 `step()` 正常返回。 | 四个原生边界继续用已有节点。驱动状态写入是程序证据，不为每次修改建用户行。 |
| `sym-08767`、`sym-08768:method:mutate`、`sym-08768:method:claim` | [折叠器](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L28-L55)从初始空队列按目标、起点、删除数和插入消息更新；[认领](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L104-L114)读全部 `next-step`，必要时再取一条 `next-turn`；[提交](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L198-L247)将标准化增量持久化后发通知。 | 在完整同源日志和已知检查点上，可确定性恢复**业务队列**的各版本。原始未标准化参数、无操作时未追加的调用、运行时数组实例和通知接收者未记录。存在检查点或继承前缀时不默认从空队列起算。 | 保留 `agent/inbox/spliced`，不能再上报派生队列副本。若需完整调用边，只补原调用帧与标准化边界；不把认领收件箱等同于准入。 |
| `sym-08761:method:preStep` | [准入逻辑](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L306-L369)认领消息、组装工具和提示、依据监听器返回选择进入或拒绝；被取消时才进入该异常分支的追加。 | `turn/pre-step` 的 `disposition`、`claimedMessageIds`、`enteredMessageIds`、`rejectedMessageIds` 和 `rewrite` 直接提供结果或变化；ID 须能找到同源消息。监听器各自的输入、修改、中间结果及普通异常不由此完整恢复。 | 已有准入和工具目录节点不拆。完整调用证据须记录各决策的实际调用、对象版本和最终选择，不以 `addedMessageIds` 证明某监听器执行。 |
| `sym-08792:method:project`、`sym-08793:attribute:retained`、`sym-08793:method:project` | [系统提示投影](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/runtime-context.ts#L108-L153)读会话表面，选择追加、替换或不变；[运行上下文投影](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/runtime-context.ts#L157-L223)从匹配的 `user/message` 初始化或更新 `retained`，被对应替换记录移除后置空。`project` 只提议，不提交。 | 原生 `system/message`、`user/message.source`、表面操作及 `sourceEventSeqs` 提供已提交消息和部分更换依据；可凭完整前缀派生表面，不能据此还原未提交候选、无操作调用或旧 `retained` 内存对象实例。 | 继续使用已有上下文、历史消息和原生请求视图。不新增“构造即提交”的节点；缺失的未提交调用另立执行证据。 |
| `sym-08761:attribute:requestHeaderLogged`、`sym-08761:attribute:requestSurfaceGeneration`、`sym-08761:method:buildRequest` | [请求构造](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L751-L855)根据配置、适配器默认值、工具和表面代次决定记录初次、恢复、改配或新序列；写标记和代次，再冻结请求。 | `request/header`、`request/context` 及已配对快照直接提供逻辑请求的已记录字段，不普遍提供过程对象实例、实际装配输入版本、适配器内层实参或无变化分支的调用。 | 不给同一次原生逻辑请求新增重复节点。区分逻辑请求、实际 Provider 调用和物理传输，不把原生视图承诺推到运输层。 |
| `sym-08761:attribute:assistantAttemptCounter`、`sym-08761:attribute:assistantStreamRevision`，`sym-08762` 的 `index`、`terminal`、`push`、`settle`、`abandon` | [主循环建流](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L564-L633)递增尝试号及帧版本；[实时流](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/assistant-stream.ts#L18-L123)按块输入到压缩器和文本组装器，持久成功后才发已提交终态，写入失败发放弃。 | `assistant/message`、`assistant/attempt` 直接提供已结算的紧凑流与业务数据；实时帧 `attemptId` 是 Agent 生命周期局部身份，不能替代持久身份。块处理、内存对象版本和未持久的放弃不全。`stream(...)` 同步抛错或开流前取消时走 `!started`，不写助手结算。 | 保留原生已结算粒度，不拆流、不把展示原文再写一份。开流前失败是否需要新增事实，先区分已经派发但失败、尚未派发、源写入失败；不能给这三类造正常 generation。 |
| `sym-13097`、`sym-13098`、`sym-13099`：派发记录器、视图与原生回查 | [记录器](../../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L145-L270)维护步位置、活跃派发、待刷集合和等待者；仅接入主循环请求且能找到 Session + 步位置。以微任务等源追加结束后再写结算。 | `llm/dispatch`、`llm/dispatch-settled` 与 `request_view` 复用精确配对约束。记录器以同 Session、轮步、事件序号及未结算状态选择候选，不记录 `active` 容器自身版本，手建或其他入口的辅助模型请求不由该函数记录。 | 两个原生事件继续仅关联。下一阶段先查实际 Provider 入口是否能复用具身份的已有回执，再决定是否补辅助调用或开流前失败采集，不把准备请求等同于真实派发。 |

### 主循环检查样本

1. 同一来源从空队列插入一条消息再认领，完整已持久日志应恢复两个队列版本；删掉初始状态、错换来源或越界删除，重建必须判缺或拒绝。队列内容相同不自动表示 `mutate` 未执行。
2. 首次步前拒绝时可能已有 `turn/start` 而没有 `step/start`。不能从有轮次、旧消息或到达顺序补造请求。
3. 未启动的流没有助手结算；已启动后受取消、已有可安全展示正文时可能生成带中断状态的助手消息。不得把二者误统计为同一类未运行或成功。
4. 模型重试的安排和等待完成，按同一来源、轮步、`retryId` 和重试序号核对；这只连接两条重试记录。若等待中取消，可能只有安排；若等待结束后在请求前取消，可能已有开始而没有派发。即使下一次调用使用相同正文、模型和轮步，也须查自己的原生派发与结算；没有精确引用时，不能认定该派发由这次重试决定触发。见[模型重试](apus_observations.md#event-llm-retry-started)。
5. 工具首次失败后可以有 `tool/retry-started`，但下游仍可能在进入工具体前停止派发。包装器的 `attempt=2` 只表示第一次重试的序号，不是本次工具体的 `invocationId`；须分别核对[重试记录](apus_observations.md#event-tool-retry-started)和[实际工具体](apus_observations.md#event-tool-body-execution)。

**当前范围：** 本轮完成主循环、模型和下列工具边界的静态归属；其余对象读写、调用与运行参与性还没有全量闭合。没有生成真实执行图。

## 工具调度、实际调用与结果提交

**当前原生日志可以证明某次工具提议、部分策略结论和最终提交给模型历史的内容，但一般不能证明每一次工具体真正进入、它的实参绑定、真实返回或内部副作用。** 顶层 `tool/call`、PTC `tool/ptc-dispatch-start` 及 `tool/retry-started` 都不是工具体进入记录。PTC 已有字段漏投影与内层调用缺采集，是两类问题。

基线：APUS `a2f73f42fdf80d47b5b6eabb4ce4b394911f9117`；本节所查 loop、tools、guard、todo 源码目录无工作树变更。`sym-*` 来自固定旧符号清单的重定位索引，方法或属性按其所属类的成员键表示。函数内闭包和局部量以下列作用域及声明行定位，不给未被索引的量编造旧符号编号。以下均为静态生产入口证据，未运行 Agent、构建或远端验证。

| 定义与状态所有者 | 实际读取、写入与调用 | 现有原生证据及缺口 | 相邻反例与判断 |
|---|---|---|---|
| `sym-08761:method:step`、`sym-08794`（`executeToolCalls`）、`sym-08795`（`parseArguments`） | `packages/core/agent-loop/src/agent.ts:662–689` 先提交助手消息，然后只在未达 `max-tokens` 且有工具块时调用调度，接受的额外上下文入 `next-step`；`tool-calls.ts:61–113` 把模型参数 JSON 解析，空串成 `{}`，无效 JSON 保留字符串，构造各调用的 `exec`。 | `assistant/message` 内工具块和 `tool/call` 的 `(turn, step, callId, name, arguments)` 可通过来源会话与调用标识核对模型提议。`arguments` 是原始文本，不是工具体已接收字段。没有提交/取消等边界证据时，不能由助手工具块断言工具开始；`max-tokens` 相邻路径连调度也不进入。 | 相同工具、等价 JSON 或相同结果文字都不能作为关联键；把实际参数和模型提议分别保存或按有据引用。 |
| `sym-08796`（`runGroup`）、`sym-08797`（`appendExecutionPlan`），`sym-08970:method:executionMode` | `tool-calls.ts:125–252` 建 `slots`、`callSeqs`、`inFlight`、`committed`；`startCall` 在 `prepare` 前写提议，只有 `prepared.kind=dispatch` 才调用外围 dispatch。允许并行时由 `Promise.race` 回收，但 `commitReady` 只从连续的模型序号提交；下一调用能重新分类为独占并等待屏障。 | `tool/execution-plan` 在组静止后记录 `scheduleMode/parallelGroup/exclusiveBarrier/calls[]`（`:255–295`），其中 `exactParallel` 是当时的并行分类；不是两个工具体实际同时运行，也没有 slots 的值版本、真实进入时刻、异常前部分提交。调度异常会等已启动的 dispatch 静止、抛错，而非伪造恢复结果。 | 模型先提议的慢工具可能在后提议的工具之后返回，原生 `tool/result` 仍按模型顺序；允许并行也可能无重叠。被推迟的独占调用可出现在两个计划里，不能计为两次工具体。 |
| `sym-08970:method:createExecution`、`prepareExecution`、`appendPreExecuteDecision`；`sym-08970:attribute:cancellationStates`、`deferredContexts`、`contentFinalizers`；`sym-08972`（`createExecutionToken`） | `packages/core/tools/src/index.ts:1534–1696` 解析可见工具、分配进程内 Symbol，将可无损 JSON 化的参数深冻结，登记 caller signal、`bodyInvoked=false`、回调和延迟上下文；模式折叠/坏参数可在策略前终止。准备阶段先走 `tools/pre-execute`，按需调用审批，再查 guard；通过不代表后续一定进入工具体。 | `tool/pre-execute-decision`（`:1899–1919`）只记聚合 `gate.kind`、`decidedBy`、可选 `reason/askResolution`、`attributed=false`；guard 拒绝可同时出现 `decision=allow, decidedBy=guard`。`approval/unavailable`（`:1984–1999`）可记有会话且缺服务的拒绝，不能给无 agent 的调用造会话。`tool/pipeline-error` 给阶段和抛错方类别，而非各监听器身份或完整异常。进程内 Symbol 未持久化。 | `decision=allow` 不等于获准执行；非空 `tool/call` 不排除拒绝。当前已核工具契约只允许执行 wrapper 替换 **signal**；未发现合法地改写 `exec.arguments` 的核心入口（`:354–435, :1584–1597`）。不要编造策略改参行为；工具体内自有规范化/默认值另记，不能说调度器统一绑定。 |
| `sym-08970:method:dispatchScheduledExecution`、`dispatchToolBody`、`resolveExecution`；`sym-08975`（`fuseToolSignals`） | `index.ts:1722–1813` 执行外围 `tools/execute` 瀑布；实际末端以 caller 与 wrapper 合成信号，先判取消，再按现行 scope 重新解析工具，置 `bodyInvoked=true`，调用 `tool.execute(exec.arguments, exec)`（`:1734–1744`）。接收者是本次解析的工具定义；`exec` 是第二个参数，不等于工具 JSON 参数。 | 没有工具体进入、每次真正调用身份、接收者实例或原始 `returned` 的持久记录。`tools/result`（`:2043–2062`）是进程内回调，拿到的是最终冻结结果，不能恢复原始返回、短路或中间尝试。工具体抛错通常转普通失败，不走 `tool/pipeline-error`；返回成功但渲染/校验失败则可走 `materialize`。 | `session-checkpoint-policy/src/index.ts:70–75` 的 wrapper 能在 flush 后取消而不调用 `next()`；工具找不到也不进入工具体。`ABORTED_BEFORE_DISPATCH` 也可由调度器为完全未启动项合成 call/result（`tool-calls.ts:242–247, :299–308`）。只有源码中实调位置能正向证明工具体进入。 |
| `sym-11659`（重试策略 `apply`）、`sym-11658`（`recordRetryStarted`）、`sym-11665`（超时策略 `apply`）；`sym-08970:method:cancellationResult` | `packages/guard/retry-policy/src/index.ts:127–154` 同一个 `exec/callId` 首次调 `next()`，失败且未取消时等待并再次调；`packages/guard/timeout-policy/src/index.ts:113–147` 可临时换 `exec.signal`，只在本层计时器胜出时替换结果，并恢复上游信号。`index.ts:1726–1761` 已启动函数要等到静止，取消可能覆盖返回；`bodyInvoked` 属整次 context，不是每次重试的独立身份。 | `tool/retry-started` 只覆盖第二次起、准备再次进 `next()` 的边界，包括 `attempt/maxAttempts/backoffMs/priorErrorCode`；不记第一尝试及前次完整返回。`tool/execute-deadline` 记 `callId/timeoutMs/elapsedMs/signalReplaced/abortSource/selfTimerWon/finalErrorCode`，没有实际工具体身份/开始时点或逐尝试配对。 | 同一 `callId` 可以有多个实际 body 调用，还可能重试通知后被下游短路。普通工具可返回同名错误码，不能据此判本层计时器触发；已启动取消也不证明未发生部分副作用。 |
| `sym-08970:method:createSuccessResult`、`finalizeScheduledExecution`、`postExecute`、`finishScheduledExecution`、`notifyResult`；`sym-08970:attribute:canonicalResults`；`sym-08800`（`appendToolResult`） | `index.ts:2190–2219` 将 body 返回脱离、校验、渲染并可投影展示元数据；`:1824–1887, :2139–2177` 之后可改内容、重渲染新值、以纠正反馈拦截，或最终取消。`tool-calls.ts:150–164, :318–338` 原生提交渲染内容/错误，随后接纳附加上下文与结束轮次标志。 | `tool/result` 引用原生提议 `sourceEventSeqs=[callSeq]`，包含 `message.toolCallId/content/isError`、可选结构化错误和 `meta`，不含 body 原始返回、每步前后值、队列变化归因及 `concludesTurn`。`tool/result-rewrite` 只记 `callId/rootCallId/name/stage/replacedField/attributed`；定义回调用引用差异识别，post 对 JSON 内容/值比较，不能把所有记录都解作值一定不同（`:1931–1980`）。 | 成功 body 仍可能在输出校验、post 策略或取消后产生失败结果。提交等于进入会话历史，不等于某次后续模型派发实际消费，需用精确原生请求快照另证。 |
| `sym-09026`（`createRunCodeTool` 内 `binding/start/settle/commit`）、`sym-09021`（`jsonNormalizeArgs`） | `packages/core/tools/src/ptc.ts:186–201, :538–685` 先作独立的标准化 JSON 副本，生成子调用序号与内层 ID，`start()` 先写记录然后 `scheduler.prepare`；只有 `dispatch` 进入外围 dispatch。`commit()` 依顺序形成内层结果，结构化成功值直接返回给程序，异步旁路只塑造日志副本，结束时排空旁路（`:703–724`）。`runOver()` 还可在结算后阻止程序收到结果。 | `tool/ptc-dispatch-start`、`tool/ptc-dispatch` 已有 `rootCallId/parentCallId/subCallId/arguments`、调度摘要与结果 `content/isError/error`（`tools/src/types.ts:10–36`）；该参数副本是桥接输入，不含工具内部默认值。`tool/ptc-dispatch` 的时间可晚于程序取值，正文是可改写的日志副本，不是程序 `outcome.value`。排队后被丢弃没有 start。AutoEval `observation_projection.py:551–560` 现只投影 `name/subCallId/isError`，父身份、内容和错误优先补现有投影；先核版本，勿造新源事件。 | 即使有开始和结算两条，也可能在 prepare 被拒绝，从未进入工具体；程序已拿到结构化值时日志仍可进行内容缩减。计数及两条日志时间不能证明两个 body 的重叠。 |
| `sym-15466`（`toTodoList`）、`sym-15468`（注册待办工具与 `todos` 状态折叠） | `packages/todo/tool-todo/src/index.ts:80–100, :117–132, :192–207` 工具体读取 `args.todos` 和闭包配置 `allowParallel`，规范化文本、校验重复/并发，追加 `todo/write` 后按规范化列表计算返回值。投影以该整表替换旧值，以 `turn/start` 清空。 | 有完整同源前缀时，`todo/write.data.todos` 与 `turn/start` 可确定性重建待办业务状态前后值，不需重复新增状态事件。写入没有 `callId`、实际读取的 `allowParallel` 或拒绝时的内部局部值，不能只靠与 `tool/result` 相邻决定写入归因。渲染文字只给计数，不是结构化返回；内部 `seen/active` 不在源日志。 | 两次调用可写出相同待办列表；同值写入仍是动作，不能当作没有写。重复内容会在追加前失败；失败不证明前序版本缺失。 |

**首个最小采集候选（供后续事件决策，不实施）：实际工具体调用的进出边界。** 只在 `sym-08970:method:dispatchToolBody` 的实际 `tool.execute(...)` 处生产逐次进入与返回/抛出证据；必须排在取消与重新解析定义之后，且原始返回/异常在物化、渲染和策略覆盖之前取证。由生产端为每次真实进入赋独立身份，在同一 `exec/callId` 下区分各次实际尝试；保留来源会话、逻辑根调用、PTC 外层/子调用的可持久对应与本次解析的稳定实现身份。实参只记获准且可无损捕获的值或权威引用，不能深复制会话、信号、凭据和任意返回对象；调用上下文、受保护字段、失败或超限必须明确缺证，不由重建器使用默认值或日志文本推补。不重复产生最终 `tool/result`、现有候选提议或 PTC 桥接日志。此记录优先只作关联证据；是否单独显示“实际工具执行”需按业务问题审定，不能自动按每次内部尝试建节点。

**最小反例组：** 同一次逻辑调用第一次 body 失败、第二次成功，只写一次提议和一次最终结果，但有两条独立的实际调用链；若第二次仅写重试计划而在 wrapper 被取消，则不写第二次 body 进入。另测审批/guard 拒绝、可见工具被模式折叠、工具体成功后被 post 改写，以及 PTC 先回程序再写日志的既有顺序。测试需从真实 runtime 或调度调用，不用手写事件证明生产点；不允许采集失败改变原业务返回、取消、实际调度或提交顺序。

## 执行图的六类关系

[独立重建入口](../../../src/autoeval/persistence/execution_graph.py#L723)只从**一个来源会话的连续原生前缀**生成关系。每条边保留建立该关系所依据的原生序号；节点引用使用同一来源，不能拿 trace 展示编号或其他来源的同号事件替代。一个工具尝试的进入和结算是两个顶点，归属于同一个实际调用身份；这样可以表达结算到下一次进入的顺序，不把调用内所有操作压成同一个点。

| 关系 | 方向与起证条件 | 不能据此推出 |
|---|---|---|
| `reads` 读取 | 已记录的实参快照 → 该次工具体进入；缺实参不建边，实值 `null` 按实际值处理。 | 工具体读过哪个参数成员，或哪个更早的对象产生了该值。 |
| `writes` 产生值 | 该次工具体正常结算 → 同一结算记录的返回快照。异常不是正常返回，缺值不建边。 | 工具体写过哪些文件、进程内属性或共享对象。 |
| `controls` 控制 | 唯一且在先的 `turn/pre-step` 准入结果 → 对应的 `step/start`，两者须属于同一轮、同一步，且处置明确为 `entered`。 | 拒绝或取消会进入步骤；同一轮同一步的多条候选可以任择其一。 |
| `orders` 确定顺序 | 同一工具体进入 → 按身份配对的结算；两个独占组之间，仅当已静止的原生计划、单一成员、同一步骤及前后边界全部匹配时连边。 | 相邻调用必然串行；并行候选列表证明实际同时执行。 |
| `contains` 归属 | 原生步骤 → 唯一窗口内的顶层工具尝试。PTC 子调用按 `rootCallId` 和 `parentCallId` 定位逻辑父调用。只有父提议早于子提议、父进入记录早于子进入、父结算晚于子结算，且这样的父尝试唯一时，才从该父尝试连到子尝试。子提议可能早于父进入记录。 | 归属不是数据依赖或确定顺序。只有逻辑父编号、父工具体未记录、多个父尝试同时匹配或记录窗口不够时，不绑定实际父尝试。 |
| `derives` 派生 | 旧收件箱版本 → 经同源 splice 重放出的新版本。 | 仅凭该边能知道改动队列的完整函数调用和所有实参。 |

节点引用缺失、两端类型错误、重复关系、对象版本有多个写入者或成环时，重建器拒绝出图。历史归档回放只证明上述子图可从已有证据恢复；尚无独立证据证明采集覆盖了全部对象和关系，所以图的覆盖状态仍为 `unverifiable`。

## 长期记忆：记录写入、索引应用和读取分开取证

- **记录写入。** `continuum/memory-record` 是会话接纳的版本。自动写入按 `writeId`、`attemptId` 和原生会话位置核对 `continuum/memory-write-result`。内存记录已创建而原生追加失败时保留缺证，不生成已接纳的版本；其他会话的回执不能用本地同号记录顶替。
- **更正与停用。** 更正读取旧版本，同时写入旧记录的退役版本和新标识的首版；停用读取旧版本并写入同一标识的下一修订。只有原生 `previous` 与前序记录的身份、修订、状态和来源一致时才连前后关系。历史记录缺少该依据时保留缺证。更正不改写已经记录的读取关系。
- **索引应用。** `continuum/memory-index-queued` 只表示入队。`continuum/memory-index-rebuilt.appliedRecords` 明确列出已应用的记录及修订时，重建器才把记录版本连到派生索引成员。不把重建总数、L1 标签条目或日志顺序当作某次读取使用了该版索引的证明。
- **记录读取。** 召回报告实际参与检索的记录，并在有原生依据时保留 `recordSessionId`、`recordEventSeq`。重建器核对事件类型、记录 ID 和修订；缺少位置或没有相应外部会话日志时，不生成读取边。此边证明参与检索，不等于已经选入、呈现给模型或影响了回复。图只保留引用和关系，不另存记忆正文。

## 谁把召回消息交给哪次模型请求

**记忆消费边需要同源召回结算、原生消息提交、派发结算回执和已配对的请求视图。** 视图还须实际包含该消息。面板可使用视图自带的结算序号，但执行图不能用它替代原生回执，区别见[生成输入、调用配对与计时](apus_observations.md#model-request-panels)。下表记录冻结 APUS 工作树 `5526816e61` 加未提交差异上的源码事实；它解释调用入口及值怎样流转，不表示本次已经运行这些分支。

| 源头与定位 | 读取、产出和后继 | 边界和核验 |
|---|---|---|
| [召回消费者](../../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L371-L424)与[结算](../../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L621-L652) | 消费者以当前授权和代次为条件，从可用候选中选择，再应用字节预算。`recallMessage` 用最终工作集创建消息；`recallNote` 把 `recallId` 与消息 `id` 记为 `resultMessageId`。 | `injected` 表示该消费者将消息加入返回的候选批次。失效、零候选、预算空或取消不应冒充注入；其他监听器仍可能改写批次。 |
| [主循环提交批次](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L547-L579) | 通过准入和路由准备后，第一次尝试将有效批次追加为 `user/message`；重试不重复追加。消息的 `id` 和 `source.kind=continuum-memory` 是定位依据。 | 没有精确匹配的同源提交，不能从同正文或近邻消息推断。追加成功也不表示后续请求保留了该消息。 |
| [历史选择](../../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/request-history.ts#L24-L87)与[请求冻结](../../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L835-L857) | 主循环取得 `deriveMessages`，可交给已挂载的 `RequestHistory` 选择。启用 Continuum active 时，选择器保留该视图最新的召回消息，排除其他较老召回，记录准确保留的 `retainedMessageIds`，然后主循环冻结请求消息。 | 历史写入成功不等于当前请求仍在使用。历史选择只是在此处选择逻辑请求，不改写会话。不能从保留条数按位置恢复消息。 |
| [SDK 派发记录](../../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L232-L271)和[原生视图重建](../../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L356-L403) | SDK 对已标记的主循环请求记录 `dispatchSeq`、`prefixEnd`、轮和步，按实际结算再关联。读取端用原生前缀重建消息，并在同轮同一步找到历史选择记录时用保留身份缩减。 | SDK 视图描述主循环的逻辑请求；它不是某协议实际发送字节的快照。主循环进入流、适配器接受调用及供应端实际响应应分别验证。若重建缺投影记录，不得用未裁剪的历史冒充证据。 |
| [Python SDK 附载](../../../../Harness/APUS-Reflex-Agent/python/sdk/src/deepseek_harness/service.py#L1681-L1732)、[AutoEval 接收](../../../src/autoeval/benchmarks/event_sink.py#L606-L624)及[精确配对](../../../src/autoeval/persistence/langfuse_traces.py#L1129-L1235) | 视图随来源和实际派发位置上传，接收方保留原字段；配对以同源派发和结算序号、轮步及前缀为准。 | 配对成功后才检查视图 `messages` 中的召回消息身份；同一步的重试可分别消费同一消息。现有写入器配对本身不生成执行图读取边，也不能证明某条召回影响了答案。 |

本机已用 Loader 组合测试把适配器收到的有序消息同 SDK 视图逐项对比，并用同一份原生 V5 文件与两份视图让 AutoEval 生成两条读取边。重建器只接受同源且能配对真实结算回执的派发视图；按消息 ID 及内容、来源连接同一条原生提交。某份已核对的视图不含该消息时不画边；没有可核对的视图或没有原生提交时保留缺证。受控样本、源码和验收状态见[实施记录](../../../.implementation/STATE.md)。尚未观察真实供应端网络报文。

## 旧源码对象登记：先对齐身份，再补运行证据

[旧对象登记账](legacy-object-coverage.tsv) 按冻结的 `symbols.json` 顺序逐项登记 **29,178 项**。`id` 和 `legacy_pointer` 指向唯一旧定义；类成员还带 `owner_id`，`legacy_top_line` 对成员表示其所属类的旧定义行，不是成员自己所在行。`observation_source_row` 对应[现有源码对照表](apus_observation_source_objects.md)的 **10,509 项**静态说明，空白表示该表原本不覆盖该类条目，不表示它不参与执行。

`historical_mapping` 和 `historical_candidate_lines` 保留上一轮的源码定位结果；[现行差异账](current-symbol-delta.json)记录冻结工作树重提取后的变化和待复核引用。历史比较的 2,915 份源码中，32 份内容变化，涉及 904 个旧定义；本次提取还发现 143 个现行新增候选。解析器未处理的路径不等于源码不可达。`execution_coverage` 在这份结构登记中统一为 `unverified`；参与、未执行、不可达和缺证由后续场景判定，不从静态行号推导。
