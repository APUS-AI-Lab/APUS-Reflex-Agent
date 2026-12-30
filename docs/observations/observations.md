# APUS 轨迹 Observation 字段字典

这份字典把 APUS 执行时留下的证据与 AutoEval 实际写入的轨迹逐项对照。**145 个入口（129 个 APUS 原生键、4 个新版 DSH 独有键、12 个非注册表入口）已逐项作静态判定，但现有实现未全部达到字段设计，不能据此还原完整的程序执行图。** 先看[验收汇总](#static-observation-audit)，再按业务入口查触发条件、字段用途和实际差距。

## 查阅入口

- [验收汇总](#static-observation-audit)与[原生字段索引](#source-field-inventory)：按入口找判定、来源可选性和分支例外。
- [共同规则](#common-observation-metadata)：如何读 Input、Output、Metadata、顺序和父节点；如何区分实录、派生和缺证。
- [运行根与收尾](#trace-root)：这次为什么启动、回答了什么；运行收尾不等于最后一条助手消息，也不等于评分。
- [轮次、消息与模型请求](#domain-model)：消息如何进入请求、请求如何配对、重试和压缩何时改变后续输入。
- [工具、审批与外部能力](#domain-tools)：工具请求、实际执行、异常、取消、外部后端与结果如何区分。
- [无限记忆](#domain-memory)：从[回放与来源时间](#event-debug-history-replay-intent)、[记忆写入](#observation-memory-create)和[多路召回](#memory-hybrid)追到[请求实际保留的材料](#event-continuum-history-projection)。
- [即时决策](#decision-map)：按[工作判断和预算](#work-decisions)、[分类与选证](#event-continuum-memory-decision)、[过程监督](#event-system3-process-notice)区分 Jev 建议、宿主采用和模型收到的结果。
- [子代理、协作与系统监督](#domain-delegation)：谁受命、跨哪个会话、是建议还是已执行、结果如何回到主轨迹。
- [会话状态与外围操作](#domain-session)：受理、用户交互、工作状态、持久化与后台结算。
- [源码对象、执行依赖与验收](#execution-coverage)：如何反查符号、确认因果，哪些证据仍不足；[用面板证据生成执行图](#execution-reconstruction-contract)给出对象版本、调用与依赖字段的目标契约及现有字段的可复用边界。

### 事件范围和处置口径

[APUS 注册表](../../packages/core/session/src/known-event-types.ts#L22-L152)与[持久化定义](../persistence-schema.json)的 `event:` 根逐键一致，共 **129 个原生事件键**。原有 126 键均保留，另有三项仅用于关联：[运行意图](#event-monitor-run-intent)确定归属，[重放意图](#event-debug-history-replay-intent)固定输入，[重放进度](#event-debug-history-replay-progress)确定恢复位置。注册表说明读者认识哪些事件，不保证每条路径都会写；例如 `schedule/change` 仍按历史材料解释。

按入口而非可见节点统计：**129 个 APUS 原生键 + 4 个新版 DSH 独有键（`action-cards/decision`、`environment/change`、`team/mode`、`workspace-root/change`）+ 12 个非注册表入口 = 145 个对照入口**。非注册表入口是运行根、服务受理与收尾、通用回退、MCP 探针、四个兼容键（`ptc/settled-overlap`、`tool/catalog-exposed`、`tool/result-attribution`、`working-directory/change`）、两个记忆容器和 `session_source`。同一键的条件拆分、专用消息分支、独立存储的诊断和待补字段均在所属入口下查阅，不增加原生键数。

**复用优先，等效不新增。** 参考实现的五类通用阶段已能用 APUS 事件解释，豆包专有的 `TASK` 不移植，见[逐类对照](#event-scope-new-observations)。本文增补的是能回答不同业务问题的面板与关联设计，不要求改写 Session 日志。`tool/body-execution`、派发、历史投影和重放记录仍只作证据；需要说明工作判断时，使用请求下的证据区，不为同一次派发再造调用。

<a id="static-observation-audit"></a>
### 逐分支、逐字段静态验收

**结论：145 个入口均有判定，现有实现不能整体验收通过。** 其中 134 个入口在分支、字段或取证上有差距（含四个新版 DSH 独有键仅有未建模回退），2 个入口在本次静态范围内逐项相符，8 个只需关联且未发现本项偏差，1 个仅有非 APUS 的工作目录兼容路径。后两种不能算作已上线的可见节点。完整执行图所需的逐次调用、对象版本和读写依赖仍缺证。

**读法。** 点开下表的业务组，先看每个标题下的“入口核对”（名称、位置、说明及分支），再看原字段表末列（当前写入结果）。两层分别判定：入口或所辖规则行有任一“偏差”“部分”或“缺采集”就计入“有差距”；非当前生产路径也检查兼容分支。只在已知条件下相符，不表示每次运行都应出现。外部证据区和拆分分支并入所属入口，不额外制造原生事件。授权并入写入容器，冲突证据并入写入结果，工作选择与额度并入历史投影，Jev 共用字段并入选择判断，主动补查并入召回决定。两个生成分支共用的请求规则只在生成组计一次。

| 业务组 | 入口 | 有差距 | 规则行 | 符合 | 部分 | 偏差 | 缺采集 | 关联 | 不适用 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| [根与服务](#trace-root) | 5 | 4 | 20 | 1 | 8 | 4 | 0 | 7 | 0 |
| [消息与模型](#event-agent-inbox-spliced) | 28 | 25 | 138 | 51 | 51 | 34 | 0 | 0 | 2 |
| [工具与外部](#event-tool-catalog-resolved) | 27 | 26 | 127 | 54 | 17 | 50 | 1 | 5 | 0 |
| [记忆与回放](#observation-memory-create) | 23 | 18 | 155 | 31 | 60 | 31 | 14 | 19 | 0 |
| [委派与协作](#event-subagent-catalog) | 18 | 18 | 85 | 31 | 12 | 42 | 0 | 0 | 0 |
| [System3](#event-system3-entry-start) | 17 | 17 | 111 | 18 | 4 | 88 | 0 | 1 | 0 |
| [会话与外围](#event-agent-preset-selected) | 27 | 26 | 82 | 27 | 11 | 43 | 1 | 0 | 0 |
| **合计** | 145 | 134 | 718 | 213 | 163 | 292 | 16 | 32 | 2 |

**怎样复算入口结果。** 单看名称、挂载和说明等入口判断：2 项相符，97 项部分符合，34 项存在偏差，10 项只关联，2 项非当前生产路径。再合并该入口下的规则行：运行意图的来源字段、运行受理的部署字段和历史日程的兼容读取各有差距，另外 131 项在入口层已有差距。因此 134 项不能整体放行，不是 134 个独立故障。

- **本次逐项相符的两项**：[轮次停止判断](#event-turn-stopping)、[执行记忆写入判断](#event-continuum-memory-write-decision)。只指字典规定的可见事实，不代表本次有完整程序调用证据。
- **按关联职责核对的八项**：[服务结束](#event-run-end)、[派发](#event-llm-dispatch)、[结算关联](#event-llm-dispatch-settled)、[工具体](#event-tool-body-execution)、[重放意图](#event-debug-history-replay-intent)、[进度](#event-debug-history-replay-progress)、[回执](#event-debug-history-replay)、[独立任务操作](#event-continuum-task-operation)。剩下的[工作目录变更](#event-working-directory-change)仅是兼容处理。这里的八项与下文代码中排除的八个原生键不是同一个集合。

**判定单位是原字典的一条规则，不是独立字段名或运行实例。** 718 行包括单字段、组合对象、消息来源、配对及预算分支。组内不一致就在同一行点出子字段。重复来源说明按原行核对，不当成新的消息种类。六个原本没有独立字段表的入口（服务结束、通用回退、派发和结算、任务操作、工作目录兼容）在各自段落里逐项核对。另核[十项共用元数据](#common-metadata-audit)和[十三行执行图要求](#execution-coverage)，不按节点重复计数。全量索引见[按来源反查](#source-field-inventory)。

- **符合**：在该行适用条件下，取值、所属面板与含义相符。**部分**：仅部分成员、条件或表达相符。**偏差**：能定位放错面板、未读取、错误解释、错误关联或重复展示等问题，不等于本次业务失败。
- **缺采集**：目标所需的运行事实没被完整保存，不能单改面板补出。**关联**：只用来定位、恢复或核证，不要求独立展示。**不适用**：当前 APUS 没有该类生产路径，兼容读取另作判断。确认缺证不是确认未发生。

**离线建图受会话格式阻断。** APUS 的[当前日志版本](../../packages/core/session/src/types.ts#L90-L100)为 6，[文件写入端](../../packages/session/session-persistence-jsonl/src/format.ts#L135-L155)将此值写入头部。AutoEval [只读适配器](../../../../AutoEval/src/autoeval/targets/_session_log.py#L30)只接受 4 和 5，读到 6 时[返回 `unknown` 及不支持版本的原因](../../../../AutoEval/src/autoeval/targets/_session_log.py#L160-L172)。[执行图入口](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L724-L733)首先调用[日志校验](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L50-L67)，因此不能直接用该路径验收当前 v6 原件。在线事件由[接收信封](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L163-L289)处理，不经过这个文件读取步骤；不能把离线不兼容误报为在线零采集。这是共性阻塞，不再向 145 项逐条重复扣分。

**最影响排查的差距**

| 读者的问题 | 现有材料能确认什么 | 不能据此认定什么 |
|---|---|---|
| 为什么这次没想起某条材料？ | [混合检索](#memory-hybrid)的路线与排除明细在独立存储；[召回回执](#event-continuum-memory-recall-decision)可能还有选中版本、区间和消息 ID。 | 没有 `memory_scored` 不能判无命中，候选已渲染也不证明该消息已派发。 |
| Jev 决定了什么，最后采用了吗？ | [记忆判断](#event-continuum-memory-decision)的 `evaluation` 可保留嵌套批次，方向和分类仍用精排名。顶层 `mode/outcome` 未进最终面板；[规则判断](#event-system3-judgement)没有 `applied`。 | 看见选中名单、`judged` 或 `outcome` 不能断言采用。还要核实实际规则返回、工作集、匹配的主模型输入。 |
| 监督在何时改变了执行？ | [委派进度](#event-system3-delegation-progress)、[告警](#event-system3-delegation-alert)、[输出折叠](#event-system3-output-fold)、[过程提示](#event-system3-process-notice)、[监督证据](#event-system3-reflex-evidence)与[监督动作](#event-system3-reflex-supervision)均有原生字段。 | 这六类经当前通用分支建了节点却没有有效业务输入输出；不能把说明文字当作实际动作。 |
| 工具是真超时还是普通失败？ | [计时器](#event-tool-execute-deadline)有中止来源与本层计时器胜出标记；[工具结果](#event-tool-result)还可能来自补记或历史替换。 | 当前按错误码是否为空推断 `expired`，不能证明本层真的到期；程序子调用的相邻顺序也不能证明父子关系。 |
| 这次任务最后交付了什么？ | [运行根](#trace-root)区分普通运行、评测和 Web 会话。结束载荷只带状态时，接收器仍可从助手消息派生回答。 | 非空 `final_response` 不一定来自正式结束报告，`finish_reason` 也可能是运行状态。不得把这两项当作官方评分或完整落库凭据。 |

相对原字典的 126 键基线，新增 3 个原生键，另有 **14 个既有键的持久化定义发生变化**。下面按变动的对象定位字段。每个键只计一次；某一联合类型允许某字段，不等于所有写入者都会填写。

| 变动对象 | 受影响的既有键 | 从哪里核对 |
|---|---|---|
| 消息提交入口（4） | `agent/inbox/spliced`、`user/message`、`developer/message`、`session/title-llm-request` | [原始来源](#event-user-message)只在真人消息分支区分 Web 与 SDK；辅助模型合成的消息不继承提交入口。 |
| 回放与历史选择（2） | `debug/history-replay`、`continuum/history-projection` | [快照与附件](#event-debug-history-replay)、[工作判断与保留列表](#event-continuum-history-projection)。 |
| 写入与分类（4） | `continuum/memory-record`、`continuum/memory-index`、`continuum/memory-admission`、`continuum/memory-write-result` | [版本与来源](#event-continuum-memory-record)、[标签与区间](#event-continuum-memory-index)、[判断批次](#event-continuum-memory-admission)、[分阶段结算](#event-continuum-memory-write-result)。 |
| 检索与取舍（4） | `continuum/memory-retrieval`、`continuum/memory-decision`、`continuum/memory-budgeted`、`continuum/memory-recall-decision` | [查询尾段](#event-continuum-memory-retrieval)、[多阶段判断](#event-continuum-memory-decision)、[被排除项](#event-continuum-memory-budgeted)、[实际选择](#event-continuum-memory-recall-decision)。 |

**记录位置决定能查到什么。** 原生日志记业务事实；上报信封可以另带请求视图；混合检索和冲突关系还要查获准的独立存储。仅在内存中存在的判断不能当作日志字段。表中 `?` 表示可缺，省略与显式的空值、零或 `false` 不等价。

**对照范围。** 采用下方[版本表](#observation-sources)的 APUS 与 AutoEval 本地工作树。按字典和 AutoEval 规范取预期，从实际生产点核到接收、分支、面板筛选及写入；只做静态分析。不同版本的旧抽查结论由本次逐行结果替代。旧符号定位保留为历史依据，不证明当前部署。

**有记录不等于有投影。** 129 个 APUS 原生键中，8 个由[仅关联清单](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135-L144)排除，`continuum/task-operation` 在独立账本，`exec/endpoint`、`model/automatic-selection`、`model/selection-reset` 没有专门位置，送入写入器会走[通用回退](#unmapped-event-fallback-observation)。其余 117 个有专门处置路径，含上传汇总和只读旧格式；这不是 117 个可见节点，更不是通过数。四个新版 DSH 独有键均没有 `placement_for()` 分支，全部只走通用回退（见[新版 DSH 增补](#dsh-native-changes)）。

**怎样复核。** 对照[输入提取](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4554-L4624)、[结果构造](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L365)、[主节点](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3470-L3596)与[同源拆分](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3856-L3918)。`_CONSUMED_FIELDS` 有 49 键，`_OUTCOME_FIELDS` 有 75 键，分别无重复声明；专用分支可在查表前返回，阶段白名单又可移除已生成的字段。只有检查最后一个消费者才能区分完整值、改名、派生、重复和漏写。

**规范与旧说明的差别。** 本版有 119 处 `Placement` 构造，其中 108 处直接写名称、103 个不同的字面量名称均符合小写下划线格式。其余 11 处是变量、表达式或条件命名，不计成 11 种新操作。17 个 System3 结尾都已有映射，`task_frame` 也有中文说明。共享消息类型有 37 种来源值，按未触发模板的分支看，21 种可用固定映射，另 16 种会回退拼名；这不证明所有角色都能以 `user/message` 写入。已知的 `continuum-work` 即可触发动态名。两个真实风险是把同一操作的不同阶段交给重复计数区分，以及说明里宣称展示了实际没有写出的值。

<a id="source-field-inventory"></a>
### 按来源反查字段和联合分支

[持久化定义](../persistence-schema.json)中 129 个 APUS 事件按“事件键 + `data` 顶层键”去重得 **754 项**，另列 4 个新版 DSH 键的 **8 个** `data` 顶层字段，合计 **133 个键、762 项**。这是从生产端反查的索引，与上面的 718 行不是同一粒度。标 `?` 表示可选或仅部分联合分支提供；同名键在不同事件分别计数。嵌套对象按下文实际读取的成员核对，任意参数、正文、第三方返回和动态字典按整体契约判定，不把每条数据里的动态键算成固定字段。

- **入、出、两侧**表示该字段或其部分成员在至少一个适用分支进入 Input、Output 或两者。**派生**表示改写、筛取、计数或查引后的表现；该列不是合规判定，完整性、空值和错放情况以对应字段的末列为准。默认按本节点核对；子会话描述按正式接收容器，模型与摘要另查信封中的请求视图。
- **核对**表示须用于定位、配对、授权、恢复、版本或仅日志核证，不承诺写入器实际验证了它。**未列**表示没有以该原生字段的业务含义直接呈现在本节点的常规两面板；可能是有意排除的实现细节，也可能是漏取。计时、临时身份与纯配置不因列出就应上屏。`turn/step` 作为位置、`version` 作为协议判别，不独立建节点。

<details>
<summary>展开 129 个 APUS 原生键加 4 个 DSH 键的 762 项字段去向，点击事件名跳到逐行验收</summary>

**运行根与服务边界**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`monitor/run-intent`](#event-monitor-run-intent) | — | 核对：`benchmark?`、`caseId?`、`datasetSha256?`、`datasetVersion?`、`evaluationId?`、`harness?`、`previousRunId?`、`requestId?`、`rootSessionId`、`runId`、`runUser?`、`traceScope?`、`traceUserId`、`traceUserIdSource?`、`triggerKind`、`version` |

**消息、模型与压缩**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`agent/inbox/spliced`](#event-agent-inbox-spliced) | 入：`target`；派生：`inserted`、`outcome?`、`removedCount?` | 未列：`start` |
| [`turn/start`](#event-turn-start) | — | 核对：`turn` |
| [`turn/pre-step`](#event-turn-pre-step) | 出：`blockedReason?`、`disposition`；派生：`claimedMessageIds`、`enteredMessageIds?`、`rewrite?` | 核对：`step`、`turn`；未列：`rejectedMessageIds?` |
| [`step/start`](#event-step-start) | — | 核对：`step`、`turn` |
| [`step/end`](#event-step-end) | — | 核对：`step`、`turn` |
| [`turn/stopping`](#event-turn-stopping) | 入：`nextStepBefore`；出：`nextStepAfter`、`outcome` | 核对：`turn` |
| [`turn/end`](#event-turn-end) | 出：`reason` | 核对：`turn`；未列：`blockedReason?` |
| [`system/message`](#event-system-message) | 派生：`message` | 核对：`step`、`turn` |
| [`developer/message`](#event-developer-message) | 派生：`message` | 核对：`step`、`turn`；未列：`headerSeq?` |
| [`user/message`](#event-user-message) | 出：`id`、`source`；派生：`content` | 核对：`role` |
| [`request/header`](#event-request-header) | 入：`omittedSections?`；出：`header`、`reason` | 未列：`configRewrites?`、`startsSeries?` |
| [`request/context`](#event-request-context) | 出：`contextWindow?`、`model`、`provider`、`toolSchemaDigest?`；派生：`sections?` | 未列：`systemPromptUpdate?` |
| [`llm/dispatch`](#event-llm-dispatch) | — | 核对：`prefixEnd`、`sessionId`、`step`、`turn` |
| [`llm/dispatch-settled`](#event-llm-dispatch-settled) | — | 核对：`dispatchSeq`、`sessionId`、`settlementSeq` |
| [`assistant/message`](#event-assistant-message) | 出：`usage?`；派生：`message`、`stream` | 核对：`prefixEnd?`、`step`、`turn`；未列：`interrupted?` |
| [`assistant/attempt`](#event-assistant-attempt) | 派生：`stream` | 核对：`prefixEnd?`、`step`、`turn` |
| [`llm/retry`](#event-llm-retry) | 出：`maxRetries?`、`retry`；派生：`failure` | 核对：`policyKey`、`provider`、`retryId`、`step`、`turn`；未列：`delayMs`、`mode` |
| [`llm/retry-started`](#event-llm-retry-started) | 出：`retry` | 核对：`retryId`、`step`、`turn` |
| [`model/selection`](#event-model-selection) | 入：`model`、`provider`；两侧：`reasoningEffort?` | — |
| [`model/selection-reset`](#event-model-selection-reset) | 入：`baseline` | — |
| [`model/automatic-selection`](#event-model-automatic-selection) | 入：`baseline`、`requestId`、`selection` | — |
| [`compaction/start`](#event-compaction-start) | 出：`compactionId`；两侧：`autoCaller?`、`trigger?` | 核对：`turn`；未列：`sourceCommandId?` |
| [`compaction/summary`](#event-compaction-summary) | 出：`model`、`provider`、`shadowedRange`、`shadowedTokenCount`；两侧：`compactionId`；派生：`summary` | 核对：`llmStreamCall?`、`shadowedSeqs`；未列：`maxTokens?`、`rawOutput?`、`sourceCommandId?`、`usage?` |
| [`compaction/prune`](#event-compaction-prune) | 出：`shadowedRange`、`shadowedTokenCount` | 核对：`shadowedSeqs` |
| [`compaction/end`](#event-compaction-end) | 出：`error?`；两侧：`compactionId` | 核对：`generationAdvanced?`、`turn`；未列：`recovered?`、`retryDecision?`、`sourceCommandId?` |
| [`image/offload`](#event-image-offload) | 派生：`targets` | — |
| [`reflex/context-cache-anchor`](#event-reflex-context-cache-anchor) | 出：`snapshot?`、`throughSeq` | 核对：`version` |
| [`reflex/context-projection`](#event-reflex-context-projection) | 出：`action` | 核对：`version`；未列：`revision`、`targets` |

**工具、审批及外部能力**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`tool/catalog-resolved`](#event-tool-catalog-resolved) | 派生：`admitted`、`skipped` | 核对：`step`、`turn` |
| [`tool/call`](#event-tool-call) | 出：`arguments`、`callId`、`name` | 核对：`step`、`turn` |
| [`tool/pre-execute-decision`](#event-tool-pre-execute-decision) | 入：`name`；出：`decision`、`reason?` | 核对：`callId`；未列：`askResolution?`、`attributed`、`decidedBy` |
| [`approval/asked`](#event-approval-asked) | 入：`callId?`、`id`、`reason?`、`toolName` | — |
| [`approval/decided`](#event-approval-decided) | 出：`decisionPath?`、`outcome`、`responder?` | 核对：`id` |
| [`approval/unavailable`](#event-approval-unavailable) | — | 核对：`callId`；未列：`askReason?`、`degradeCause`、`denyReason`、`finalDecision`、`toolName` |
| [`approval/policy`](#event-approval-policy) | 入：`policy`、`source?` | — |
| [`tool/execution-plan`](#event-tool-execution-plan) | 出：`scheduleMode` | 核对：`calls`、`step`、`turn`；未列：`exclusiveBarrier?`、`parallelGroup?` |
| [`tool/ptc-dispatch-start`](#event-tool-ptc-dispatch-start) | 出：`name`、`subCallId` | 核对：`submissionIndex?`；未列：`arguments`、`concurrentSubCallsAtStart?`、`maxParallelSubCalls?`、`parentCallId`、`rootCallId` |
| [`tool/ptc-dispatch`](#event-tool-ptc-dispatch) | 出：`isError`、`name`、`parentCallId`、`rootCallId`、`subCallId`；派生：`content`、`error?` | 核对：`submissionIndex?`；未列：`arguments`、`concurrentSubCallsAtSettle?`、`concurrentSubCallsAtStart?`、`maxParallelSubCalls?` |
| [`tool/body-execution`](#event-tool-body-execution) | — | 核对：`arguments?`、`callId`、`invocationId`、`outcome?`、`parentCallId?`、`phase`、`proposalSeq`、`receiverId?`、`rootCallId?`、`sessionReadSeqs?`、`sessionWriteSeqs?`、`symbolRef?`、`symbolStatus?` |
| [`tool/execute-deadline`](#event-tool-execute-deadline) | 出：`finalErrorCode`；派生：`elapsedMs` | 核对：`callId`；未列：`abortSource`、`selfTimerWon`、`signalReplaced`、`timeoutMs` |
| [`tool/retry-started`](#event-tool-retry-started) | 出：`attempt`、`maxAttempts`、`priorErrorCode` | 核对：`callId`；未列：`backoffMs`、`toolName` |
| [`tool/pipeline-error`](#event-tool-pipeline-error) | 出：`error`、`stage` | 核对：`callId`；未列：`name`、`normalizedToIsError`、`rootCallId`、`thrower` |
| [`tool/result-rewrite`](#event-tool-result-rewrite) | 出：`name`、`replacedField`、`stage` | 核对：`callId`；未列：`attributed`、`rootCallId` |
| [`tool/result`](#event-tool-result) | 派生：`error?`、`message` | 核对：`step`、`turn`；未列：`meta?` |
| [`spill/spilled`](#event-spill-spilled) | 出：`label`、`locator`、`omittedBytes`、`toolName` | 核对：`callId`；未列：`budgetTokens`、`omittedImages`、`retainedBytes`、`retainedImages`、`retainedTokens`、`spilledBytes`、`threshold` |
| [`deliverables/presented`](#event-deliverables-presented) | 派生：`files` | 核对：`callId`、`turn` |
| [`workspace/changes`](#event-workspace-changes) | — | 核对：`turn` |
| [`exec/endpoint`](#event-exec-endpoint) | 入：`endpoint`、`requestId` | — |
| [`tool/provider-selected`](#event-tool-provider-selected) | 入：`callId?`、`capability`、`selectionMode`；出：`languageId?`、`providerId`；派生：`fallbackChain?`、`outcome` | 未列：`latencyMs`、`operation?`、`selectionMs?` |
| [`web/deepseek-search-llm-request`](#event-web-deepseek-search-llm-request) | 入：`body` | 核对：`callId?`；未列：`apiVersion`、`endpoint` |
| [`web/search-route`](#event-web-search-route) | 入：`callId?`、`selectionMode?`；出：`failure?`、`providerId?`、`queryCount`、`sourceCount`；派生：`outcome?`、`truncated` | 未列：`capability`、`elapsedMs` |

**无限记忆与回放**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`continuum/history-projection`](#event-continuum-history-projection) | — | 核对：`capacityStatus?`、`historyRetainTokens`、`omittedCount`、`retainedCount`、`retainedMessageIds`、`step`、`turn`、`version`、`work?` |
| [`debug/history-replay-intent`](#event-debug-history-replay-intent) | — | 核对：`fingerprint`、`historyTimeline?`、`messageCount`、`monitorRunId?`、`replayId`、`version` |
| [`debug/history-replay-progress`](#event-debug-history-replay-progress) | — | 核对：`closedTurn`、`compactionId?`、`compactionThroughSeq?`、`nextMessageIndex`、`pressureAfterTokens?`、`pressureEvidence?`、`pressureFailure?`、`pressureOutcome?`、`pressureTokens?`、`replayId`、`thresholdTokens?`、`throughSeq`、`version` |
| [`debug/history-replay`](#event-debug-history-replay) | — | 核对：`fingerprint`、`indexFailures?`、`receipt`、`replayId`、`version` |
| [`continuum/memory-write-candidates`](#event-continuum-memory-write-candidates) | 入：`origin`、`reason?`、`status`、`triggerRef?`、`window?`、`writeId`；出：`coverage`、`exclusions`、`unexaminedSourceRefs?`；派生：`candidates` | 核对：`version` |
| [`continuum/memory-admission`](#event-continuum-memory-admission) | 入：`batchIndex?`、`batchSize?`、`batchTotal?`、`candidateIds`、`mode`、`request`；出：`admittedIds`、`admittedTags`、`failure?`、`outcome?`、`phase`、`reason?`、`response?`；派生：`requestStatus?` | 核对：`version`、`writeId?`；未列：`batches?`、`facetDecision?`、`facets?`、`failureStage?`、`httpStatus?`、`origin?`、`preparedSeq?`、`taxonomy?`、`userMessage?` |
| [`continuum/memory-record`](#event-continuum-memory-record) | 出：`operation`；派生：`previous?`、`record` | 核对：`attemptId?`、`origin?`、`writeId?`；未列：`invalidatesReads?` |
| [`continuum/memory-index`](#event-continuum-memory-index) | 入：`admission?`；出：`operation`；派生：`entry` | 核对：`attemptId?`、`origin?`、`writeId?` |
| [`continuum/memory-index-queued`](#event-continuum-memory-index-queued) | 入：`recordId`；出：`pendingRecords` | 核对：`revision?`、`writeId?` |
| [`continuum/memory-index-rebuilt`](#event-continuum-memory-index-rebuilt) | 入：`scope`；出：`appliedRecords?`、`consumed?`、`indexedRecords`、`pendingRecords` | 未列：`endedAt?`、`startedAt?` |
| [`continuum/memory-write-decision`](#event-continuum-memory-write-decision) | 出：`outcome`、`reason`、`writtenRecords?` | 核对：`step`、`turn`；未列：`candidateRecords` |
| [`continuum/memory-write-result`](#event-continuum-memory-write-result) | 入：`origin`、`triggerRef?`、`writeId`；出：`attemptResults`、`candidateResults`、`indexEventRefs`、`missingEvidence`、`nativeWriteDecisionRef?`、`partialFailures`、`recordEventRefs`、`reportedCounts?` | 核对：`version` |
| [`continuum/memory-retrieval`](#event-continuum-memory-retrieval) | 入：`queryFacts?`；出：`limits`、`query`、`scopes?`；两侧：`filterFacts?`、`retrievalFacts?` | 核对：`recallId?`；未列：`activeRecords`、`candidatePool`、`candidateRecords`、`matchedRecords`、`queryChars`、`queryOrigin?`、`querySource`、`queryTruncated`、`selectorMounted`、`terms` |
| [`continuum/memory-scored`](#event-continuum-memory-scored) | 出：`matchedRecords`、`recallId?`；派生：`candidates` | — |
| [`continuum/memory-budgeted`](#event-continuum-memory-budgeted) | 出：`droppedRecords`、`recallId?`；派生：`dropped` | 未列：`bytes`、`stage` |
| [`continuum/memory-decision`](#event-continuum-memory-decision) | 出：`baselineIds`、`failure?`、`selectedIds`；两侧：`evaluation?` | 核对：`recallId?`、`version`；未列：`confidence?`、`mode`、`outcome` |
| [`continuum/memory-injected`](#event-continuum-memory-injected) | 出：`bytes`、`injectedRecords`；派生：`injectedIds`、`recallId?`、`selection?` | — |
| [`continuum/memory-recall-decision`](#event-continuum-memory-recall-decision) | 入：`queryFacts?`、`queryOrigin?`、`querySource?`；出：`activeRecords?`、`alreadyPresentRecords?`、`candidateRecords?`、`injectedRecords?`、`outcome`、`resultMessageId?`；两侧：`selectionFacts?`；派生：`reason` | 核对：`recallId?`、`step`、`turn`；未列：`failureCode?`、`queryChars?` |
| [`continuum/task-binding`](#event-continuum-task-binding) | 出：`journalRevision?`、`retirementDigest`、`taskId`、`workspace` | 核对：`domainId`、`principalId`；未列：`retirementBasis?` |
| [`continuum/task-operation`](#event-continuum-task-operation) | — | 核对：`identity?`、`kind`、`version`、`digest?`、`receipt?`、`request?` |
| [`continuum/task-receipt`](#event-continuum-task-receipt) | 出：`requestId`、`revision`、`taskId` | 核对：`version`、`workspace`；未列：`journalId` |

**委派、团队及工作流**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`subagent/catalog`](#event-subagent-catalog) | — | 核对：`version`；未列：`childCreatedAt`、`childId`、`label?`、`mode` |
| [`subagent/descriptor`](#event-subagent-descriptor) | 出：`agentModel?`、`agentProvider?`、`agentReasoningEffort?`、`label?`、`mode`、`persona?`、`provider`、`toolFilter?`、`version` | — |
| [`subagent/model-selection-policy`](#event-subagent-model-selection-policy) | 入：`allowedModels` | — |
| [`subagent/model-selection-observation`](#event-subagent-model-selection-observation) | — | 未列：`forwarded?`、`policyConstrained`、`requested?`、`subagentId` |
| [`subagent/run-end`](#event-subagent-run-end) | 出：`stopReason` | 核对：`id`、`runId`；未列：`local`、`provider` |
| [`subagent/steer`](#event-subagent-steer) | 出：`text` | 核对：`runId`、`version`；未列：`provider` |
| [`subagent/supervision-steer`](#event-subagent-supervision-steer) | 出：`text` | 核对：`runId`、`version`；未列：`provider`、`source` |
| [`subagent/supervision-recovery`](#event-subagent-supervision-recovery) | 出：`state` | 核对：`id`、`runId`、`version`；未列：`observation`、`provider`、`source`、`text`、`turnId?` |
| [`team/member`](#event-team-member) | 派生：`member` | 核对：`version`；未列：`teamId` |
| [`team/message/queued`](#event-team-message-queued) | 派生：`message` | 核对：`version`；未列：`teamId` |
| [`team/message/delivered`](#event-team-message-delivered) | 入：`messageId`、`teamId` | 核对：`version`；未列：`targetId` |
| [`team/task`](#event-team-task) | 派生：`task` | 核对：`version`；未列：`teamId` |
| [`team/mode`](#event-team-mode) | 出：`enabled` | — |
| [`tool-workflow/run-start`](#event-tool-workflow-run-start) | 出：`name` | 核对：`runId` |
| [`tool-workflow/agent-start`](#event-tool-workflow-agent-start) | 出：`childId`、`label`、`phase?`、`seq` | 核对：`runId` |
| [`tool-workflow/agent-end`](#event-tool-workflow-agent-end) | 出：`outcome`、`seq` | 核对：`runId` |
| [`tool-workflow/run-end`](#event-tool-workflow-run-end) | 出：`stopReason` | 核对：`runId` |

**System3 即时决策**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`system3/entry-start`](#event-system3-entry-start) | 出：`requestId` | — |
| [`system3/entry-decision`](#event-system3-entry-decision) | 出：`avoided?`、`candidate?`、`candidateIds`、`outcome`、`requestId`、`retained?`、`selected?` | 核对：`version`；未列：`baseline`、`dataClasses`、`elapsedMs`、`executionDomain`、`explicit?`、`request`、`response?`、`routeId` |
| [`system3/goal-entry`](#event-system3-goal-entry) | 出：`reason` | 核对：`version`；未列：`candidateId`、`childSessionId`、`goalId`、`goalRevision`、`input`、`output`、`provider`、`round`、`state` |
| [`system3/handoff-pack`](#event-system3-handoff-pack) | 出：`outcome`、`requestId` | 核对：`version`；未列：`constraints`、`elapsedMs`、`request`、`response?` |
| [`system3/interjection`](#event-system3-interjection) | 出：`decision` | 核对：`version`；未列：`delivered`、`forwardedTo?`、`messageId` |
| [`system3/task-frame`](#event-system3-task-frame) | 出：`goal` | 核对：`version`；未列：`items` |
| [`system3/completion-review`](#event-system3-completion-review) | 出：`decision` | 核对：`version`；未列：`goalId`、`goalUnmet`、`refused`、`unmet` |
| [`system3/decision`](#event-system3-decision) | 出：`outcome` | 核对：`step?`、`turn?`、`version`；未列：`advice`、`baseline`、`comparison`、`dataClasses`、`effort?`、`elapsedMs`、`evidenceRefs`、`executionDomain`、`goalRevision`、`id`、`mode`、`providerId?`、`request`、`requestedModel?`、`routeId`、`stateDigest` |
| [`system3/judgement`](#event-system3-judgement) | 出：`decision`、`outcome`、`reason` | 核对：`version`；未列：`applied`、`decisionVersion`、`elapsedMs`、`mode`、`request`、`response?` |
| [`system3/skill-decision`](#event-system3-skill-decision) | 入：`candidateNames`、`request`；出：`injectionMessageId?`、`intent?`、`outcome`、`response?`、`selected?`；派生：`requestId` | 核对：`step`、`turn`、`version`；未列：`elapsedMs` |
| [`system3/delegation-progress`](#event-system3-delegation-progress) | — | 核对：`version`；未列：`completed`、`current`、`elapsedMs`、`lastStepAt?`、`note?`、`provider`、`runId`、`startedAt`、`state`、`steerable?` |
| [`system3/delegation-alert`](#event-system3-delegation-alert) | — | 核对：`version`；未列：`elapsedMs`、`kind`、`lastStepAt`、`provider`、`runId` |
| [`system3/output-fold`](#event-system3-output-fold) | — | 核对：`version`；未列：`applied`、`foldedLines`、`savedChars`、`tool` |
| [`system3/process-notice`](#event-system3-process-notice) | — | 核对：`version`；未列：`advised`、`count`、`rule`、`subject?` |
| [`system3/reflex-evidence`](#event-system3-reflex-evidence) | — | 核对：`version`；未列：`evidence`、`goalId`、`goalRevision`、`observedAt` |
| [`system3/reflex-recovery`](#event-system3-reflex-recovery) | 出：`reason` | 核对：`version`；未列：`goalId`、`goalRevision`、`humanRevision`、`id`、`observation`、`runId`、`state` |
| [`system3/reflex-supervision`](#event-system3-reflex-supervision) | — | 核对：`version`；未列：`action`、`evidenceCount`、`goalId`、`goalRevision`、`id`、`runId`、`state` |

**会话与外围操作**

| 原生事件 | 面板使用的源字段（含派生） | 只供核对或未列入本节点 |
|---|---|---|
| [`agent-preset/selected`](#event-agent-preset-selected) | 入：`agentPreset` | — |
| [`command/run`](#event-command-run) | 入：`args?`、`name`、`source` | 未列：`commandId` |
| [`command/done`](#event-command-done) | 出：`text?`；派生：`kind` | 未列：`commandId`、`sourceEventSeq?` |
| [`feedback/message-delete`](#event-feedback-message-delete) | 入：`messageId` | 核对：`sessionId` |
| [`feedback/message-put`](#event-feedback-message-put) | 派生：`item` | 核对：`sessionId` |
| [`feedback/record`](#event-feedback-record) | 出：`category?`、`text?` | — |
| [`goal/change`](#event-goal-change) | 出：`operation`；派生：`cleared?`、`goal?` | 核对：`kind`、`version`；未列：`clearedAt?`、`createdAt?`、`roundsStarted?`、`updatedAt?` |
| [`hook/invoked`](#event-hook-invoked) | 入：`dialect` | 核对：`turn`；未列：`handlerId`、`matcher?`、`point` |
| [`hook/result`](#event-hook-result) | 出：`decision` | 核对：`turn`；未列：`durationMs`、`exitCode?`、`handlerId`、`point`、`stderrSummary?` |
| [`job/settled`](#event-job-settled) | 出：`detail?`、`jobId`、`kind`、`label`、`owner`、`status` | 未列：`cause`、`finishedAt`、`producerReported` |
| [`permission/preset`](#event-permission-preset) | 入：`preset` | — |
| [`plan/mode`](#event-plan-mode) | 入：`active` | — |
| [`sandbox/mode`](#event-sandbox-mode) | 入：`mode`、`source?` | — |
| [`schedule/change`](#event-schedule-change) | 入：`operation` | 核对：`version`；未列：`acceptedAt?`、`id?`、`schedule?` |
| [`session-log-deepseek/delivery-accepted`](#event-session-log-deepseek-delivery-accepted) | 派生：`throughSeq` | 核对：`sessionFormatVersion?`、`sessionId` |
| [`session/end-seed`](#event-session-end-seed) | 入：`inherited?` | — |
| [`session/flushed`](#event-session-flushed) | 出：`throughSeq` | 核对：`sessionId` |
| [`session/title`](#event-session-title) | 入：`messageSeqs`；出：`source`、`title` | — |
| [`session/title-llm-request`](#event-session-title-llm-request) | — | 未列：`maxTokens`、`messageSeqs`、`messages`、`route`、`system`、`titleProvider` |
| [`skill/loaded`](#event-skill-loaded) | 入：`provider`、`source`；出：`name` | 未列：`cached`、`loadedAt` |
| [`todo/write`](#event-todo-write) | 入：`todos` | — |
| [`user-question/answered`](#event-user-question-answered) | 出：`answeredBy` | 核对：`callId?` |
| [`job/registered`](#event-job-registered) | 出：`jobId`、`kind`、`label`、`owner` | — |
| [`action-cards/decision`](#event-action-cards-decision) | 出：`phase`；派生：`cardId`、`action`、`data?` | — |
| [`environment/change`](#event-environment-change) | 出：`id` | — |
| [`workspace-root/change`](#event-workspace-root-change) | 出：`cwd`、`host?` | — |

</details>

**顶层联合类型要按条件读，不能把不同分支的字段并成一条必填清单。**

| 键 | 生效条件与反例 |
|---|---|
| `compaction/summary` | 真实流分支 `llmStreamCall=true` 并带 `rawOutput`，非流分支不强求；没有独立视图不能用主模型输入补。 |
| `continuum/task-operation` | `init` 只核域身份，`commit` 才有请求、摘要和回执；另按四种命令区分条目与前驱。 |
| `goal/change` | `clear` 看 `cleared/clearedAt`；其余六种变更看 `goal/roundsStarted/createdAt/updatedAt`。这些是业务时间，当前没有专门的时间输出。 |
| `llm/retry` | `normal` 有 `maxRetries`，`always` 不补零上限。`provider/policyKey` 区分同一步的不同计数链；不得用重试序号单独连接。 |
| `schedule/change` | 旧 `create` 带日程，`delete` 带 ID；两类 `dispatch` 均有 ID，周期投递要有 `acceptedAt`，单次投递不带。 |
| `subagent/catalog` | 版本 0 和 1 均有 `continuable`（必须有标签）和 `one-shot`（标签可选）；版本 1 还允许 `unknown`。一行是一项登记，不是候选列表。 |
| `subagent/descriptor` | `continuable` 要求标签，可带角色、路由与工具限制；`one-shot` 只按原生版本、模式、提供方与可选标签读取。 |

**其余容易误判的原生字段。**

| 范围 | 未单列字段的处置及对验收的影响 |
|---|---|
| 消息、压缩与工具 | `assistant/message.prefixEnd` 是派发前缀末端；`sourceCommandId` 可从手动压缩延续到摘要和结束，不能从邻接命令反推。`signalReplaced` 是信号替换而非计时器获胜。`symbolStatus=unavailable` 是工具体类型允许的状态，不是本版对所有尝试的实测结论。 |
| 子调用和转存 | [程序化子调用](../../packages/core/tools/src/ptc.ts#L586-L629)的 `maxParallelSubCalls` 是上限，`concurrentSubCallsAtStart` 与 `concurrentSubCallsAtSettle` 是各自取样点的在途数，不能推出具体哪对调用重叠。[转存](../../packages/spill/spill-policy/src/index.ts#L132-L148)的 `threshold/budgetTokens` 是阈值与实际预算，`retainedTokens/retainedBytes/retainedImages` 是保留内容的不同计量，不是转存量。 |
| 检索与索引 | `memory-index.origin` 区分写入入口；`queryChars` 是查询的 UTF-16 长度。检索的 `activeRecords/candidateRecords/matchedRecords` 分别计活跃、候选和命中，不能代替清单。`terms` 是查询词，`selectorMounted` 表示挂载而非实际判定，`limits` 含候选、单摘录、总字节及可选池上限。`candidatePool` 与 `scopes` 区分取材方式和授权域，`recallId` 用于归组。写入决策的 `candidateRecords` 不等于已写条数。 |
| 任务、作业和操作主体 | `principalId` 用于任务授权，不复制到业务面板。回执 `workspace` 可复核实际工作区。反馈 `sessionId` 不应与另一个同号消息混用。作业 `owner` 已进入结算输出，`producerReported` 只是终态来源标志。监督恢复的 `source=reflex-supervision` 区别于人工引导。 |
| 选路、判别与耗时 | [影子判断](../../packages/experimental/system3/src/decisions.ts#L201-L212)的 `stateDigest` 只用于比对，`providerId/requestedModel/effort` 是判别请求的路由信息，非主模型实际采用值。入口 `explicit` 虽为可选真值，[该结算点](../../packages/experimental/system3/src/entry-routing.ts#L376-L385)不填，不能由缺键推为否。`selectionMs` 是选路时间，`latencyMs` 是操作时长，`elapsedMs` 只按对应业务解释；`capability=search` 不证明网页搜索成功。 |

<a id="common-observation-metadata"></a>
## 共同规则：先区分生产事实、现有面板与设计目标

**生产事实**以 APUS 本次工作树的实际写入点为准。原字段表前三列保留目标值及其来源，末列给出当前接收、投影和写入的静态判定。**目标设计、投影建议不能当成上线事实**；独立存储可查但未接入与源端根本没有记录分开判定。缺值不使用后来状态、默认值或相邻消息补齐。

生产者与投影者分工明确：APUS 记录执行事实；AutoEval 按事件、严格关联和可重放规则组织观察点；DeepSeek Harness 的网页视图仅作展示与读法参考。一个持久事件可以不产生节点，也可以产生多个有独立业务含义的节点。不能因为源码里的事件叫 `log-only` 就一律丢弃：这通常表示该事实不进模型历史；是否建观察点另看本字典的处置。`llm/dispatch` 与 `llm/dispatch-settled` 明确只做配对。

<a id="observation-sources"></a>
### 来源版本与核验范围分开记录

| 材料 | 固定版本及限制 |
|---|---|
| APUS 生产端 | 2026-12-29 本地工作树（提交前缀 `c5c7427b6d`，含未提交修改；持久化定义 SHA-256 前 12 位 `281043dc9fd2`），[会话版本](../../packages/core/session/src/types.ts#L90)为 6。工作选择、三路额度和证据引用采用工作树中的 [Continuum](../../packages/context/continuum/src/context.ts#L893-L1108)、[请求历史](../../packages/context/continuum/src/request-history.ts#L1324-L1382)、[证据提示](../../packages/context/continuum/src/evidence-use.ts#L179-L302)及 [Jev 选择器](../../packages/experimental/continuum-jev/src/index.ts#L993-L1255)，包含本地未提交变更。`context.ts`、`request-history.ts`、`evidence-use.ts` 的 SHA-256 前 12 位分别为 `339a94d7f94c`、`7a191c835c85`、`1d072503957d`；部署版本须另核。旧符号编号、历史抽查行号只作定位线索。 |
| AutoEval 接收与投影 | 2026-12-29 工作树（提交前缀 `542ce1e3a0`，含本地修改）。[接收器](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py)、[投影规则](../../../../AutoEval/src/autoeval/persistence/observation_projection.py)、[写入器](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py) 的 SHA-256 前 12 位分别为 `065881dedaf7`、`3d5beadee67a`、`e00b85e03739`。链接指向同级 AutoEval 仓库。对照[命名与元数据](../../../../AutoEval/AGENTS.md#L284-L329)、[面板取值](../../../../AutoEval/AGENTS.md#L406-L459)；不是部署或读回证明。 |
| DeepSeek Harness 目标工作树（本次增补） | 2026-12-29 工作树 `a27af8b272`，含未提交迁移改动；[事件注册表](../../../Deepseek-Harness/packages/core/session/src/known-event-types.ts)（66 键，SHA-256 前 12 位 `0d6b7dc98b56`）、[持久化定义](../../../Deepseek-Harness/docs/persistence-schema.json)（`1bbacf644a41`）、已迁入的 [Continuum 载荷](../../../Deepseek-Harness/packages/context/continuum/src/persistence.ts)（`f42f9c8bc0f8`）、[证据使用](../../../Deepseek-Harness/packages/context/continuum/src/evidence-use.ts)（`de33dfe04334`）、[工作判断](../../../Deepseek-Harness/packages/context/continuum/src/work-context.ts)（`604509be5a21`）、[规范化排序](../../../Deepseek-Harness/packages/context/continuum-normalization/src/index.ts)（`ae5b2e4bdd83`）、[遥测采集](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts)（`9489519d8c50`）、[请求派发](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-dispatch.ts)（`52bb53b206e4`）、[请求视图](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-view.ts)（`f10d5a223795`）、[请求历史服务](../../../Deepseek-Harness/packages/core/agent/src/request-history.ts)（`008a5abccb8e`）为对照依据。本行只用于本次增补，不表示这些能力已在 APUS 或 DSH 装配、运行或验收。[版本文件](../../../Deepseek-Harness/packages/core/session/src/known-event-types.ts)为源文件，未复制到 APUS。 |
| APUS 源对象对照 | [对象清单与反查表](APUS/apus_observation_source_objects.md) SHA-256 `f93d2c7c308a03384acead3f16d1ec0472c4abd237259d54894cc68b48dd2d78`。该文档覆盖常量、变量和类属性，不是所有函数实参、回参或运行因果的清单。它记录的是当时核对的源码版本，不能把旧对应行自动视为本轮源码或实际运行证据。 |
| DeepSeek Harness 参考视图 | 2026-12-09 从用户指定地址取回中文 README，与本地 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 文件内容相同，SHA-256 `5bec5e38650691f678c4c92f8867a71b8545571599f3f9f1c1dd87e207e28c14`。以[同内容的固定版本](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-trajectory/README.zh.md)说明界面。 |
| 源码符号清单 | [symbols.json](../../../../../Report/APUS-Reflex-Agent/Project-Investigation/resources/symbol-extraction/symbols.json) SHA-256 `361a8484c9187741d1a7decb3379e01cc55051c74e17277b7c2b57e3c51b4e04`。无可核的原始生成提交；按这份清单固定覆盖分母，源码坐标以重定位后为准。 |
| DSH 源对象对照 | [逐事件字段对照](DSH/dsh_observation_source_objects.md#L1696-L1786)，SHA-256 `86791f207ac8897e843bd4cd35ab091a7986777072f5fb9d8a00b0381e330be4`。对象主索引取 `da0d984253`，事件表混有 `1cd6264e` 与较新树的分支；逐行以其版本注记为准。89 个事件条目中 82 个与本地 APUS 注册表同键。这个数字仅表示可以从同名条目开始核对，不表示字段、时点或实际效果相同。 |
| 参考采集实现（对照，不进入 APUS 字段口径） | `alibaba/loongsuite-pilot` `main@5bc8bfa697e2f87a276d81f91e59006b14f331ea`（实际锁定 `@loongsuite/otel-util-genai@0.1.0-beta.13`）；`loongsuite/dsh-plugin` `main@05db545bcc1c5250da6b4804a4a57503f31cedee`（锁定 `0.1.1`）。两者只用于核对“阶段 Observation 能做到什么、做不到什么”，不构成 APUS 采集证据，也不把它们的字段名当作本字典必填项。 |

<details>
<summary>按事件逐项对照 DSH 字段（82 个同名键）</summary>

先打开 DSH 字段行，再按右列回看 APUS 的三面板定义。链接只说明名称对应，不对齐分支、字段语义或生效时点；APUS 的字段仍以本字典各节的实际来源与状态为准。

| DSH 字段行 | APUS 节点定义或关联处置 |
|---|---|
| [`agent-preset/selected`](DSH/dsh_observation_source_objects.md#L1699) | [APUS 字段或关联定义](#event-agent-preset-selected) |
| [`agent/inbox/spliced`](DSH/dsh_observation_source_objects.md#L1700) | [APUS 字段或关联定义](#event-agent-inbox-spliced) |
| [`approval/asked`](DSH/dsh_observation_source_objects.md#L1701) | [APUS 字段或关联定义](#event-approval-asked) |
| [`approval/decided`](DSH/dsh_observation_source_objects.md#L1702) | [APUS 字段或关联定义](#event-approval-decided) |
| [`approval/policy`](DSH/dsh_observation_source_objects.md#L1703) | [APUS 字段或关联定义](#event-approval-policy) |
| [`approval/unavailable`](DSH/dsh_observation_source_objects.md#L1704) | [APUS 字段或关联定义](#event-approval-unavailable) |
| [`assistant/attempt`](DSH/dsh_observation_source_objects.md#L1705) | [APUS 字段或关联定义](#event-assistant-attempt) |
| [`assistant/message`](DSH/dsh_observation_source_objects.md#L1706) | [APUS 字段或关联定义](#event-assistant-message) |
| [`command/done`](DSH/dsh_observation_source_objects.md#L1707) | [APUS 字段或关联定义](#event-command-done) |
| [`command/run`](DSH/dsh_observation_source_objects.md#L1708) | [APUS 字段或关联定义](#event-command-run) |
| [`compaction/end`](DSH/dsh_observation_source_objects.md#L1709) | [APUS 字段或关联定义](#event-compaction-end) |
| [`compaction/prune`](DSH/dsh_observation_source_objects.md#L1710) | [APUS 字段或关联定义](#event-compaction-prune) |
| [`compaction/start`](DSH/dsh_observation_source_objects.md#L1711) | [APUS 字段或关联定义](#event-compaction-start) |
| [`compaction/summary`](DSH/dsh_observation_source_objects.md#L1712) | [APUS 字段或关联定义](#event-compaction-summary) |
| [`deliverables/presented`](DSH/dsh_observation_source_objects.md#L1713) | [APUS 字段或关联定义](#event-deliverables-presented) |
| [`developer/message`](DSH/dsh_observation_source_objects.md#L1714) | [APUS 字段或关联定义](#event-developer-message) |
| [`exec/endpoint`](DSH/dsh_observation_source_objects.md#L1715) | [APUS 字段或关联定义](#event-exec-endpoint) |
| [`feedback/message-delete`](DSH/dsh_observation_source_objects.md#L1716) | [APUS 字段或关联定义](#event-feedback-message-delete) |
| [`feedback/message-put`](DSH/dsh_observation_source_objects.md#L1717) | [APUS 字段或关联定义](#event-feedback-message-put) |
| [`feedback/record`](DSH/dsh_observation_source_objects.md#L1718) | [APUS 字段或关联定义](#event-feedback-record) |
| [`goal/change`](DSH/dsh_observation_source_objects.md#L1719) | [APUS 字段或关联定义](#event-goal-change) |
| [`hook/invoked`](DSH/dsh_observation_source_objects.md#L1720) | [APUS 字段或关联定义](#event-hook-invoked) |
| [`hook/result`](DSH/dsh_observation_source_objects.md#L1721) | [APUS 字段或关联定义](#event-hook-result) |
| [`image/offload`](DSH/dsh_observation_source_objects.md#L1722) | [APUS 字段或关联定义](#event-image-offload) |
| [`job/registered`](DSH/dsh_observation_source_objects.md#L1723) | [APUS 字段或关联定义](#event-job-registered) |
| [`job/settled`](DSH/dsh_observation_source_objects.md#L1724) | [APUS 字段或关联定义](#event-job-settled) |
| [`llm/dispatch`](DSH/dsh_observation_source_objects.md#L1725) | [APUS 字段或关联定义](#event-llm-dispatch) |
| [`llm/dispatch-settled`](DSH/dsh_observation_source_objects.md#L1726) | [APUS 字段或关联定义](#event-llm-dispatch-settled) |
| [`llm/retry`](DSH/dsh_observation_source_objects.md#L1727) | [APUS 字段或关联定义](#event-llm-retry) |
| [`llm/retry-started`](DSH/dsh_observation_source_objects.md#L1728) | [APUS 字段或关联定义](#event-llm-retry-started) |
| [`model/selection`](DSH/dsh_observation_source_objects.md#L1729) | [APUS 字段或关联定义](#event-model-selection) |
| [`permission/preset`](DSH/dsh_observation_source_objects.md#L1730) | [APUS 字段或关联定义](#event-permission-preset) |
| [`plan/mode`](DSH/dsh_observation_source_objects.md#L1731) | [APUS 字段或关联定义](#event-plan-mode) |
| [`request/context`](DSH/dsh_observation_source_objects.md#L1733) | [APUS 字段或关联定义](#event-request-context) |
| [`request/header`](DSH/dsh_observation_source_objects.md#L1734) | [APUS 字段或关联定义](#event-request-header) |
| [`sandbox/mode`](DSH/dsh_observation_source_objects.md#L1735) | [APUS 字段或关联定义](#event-sandbox-mode) |
| [`schedule/change`](DSH/dsh_observation_source_objects.md#L1736) | [APUS 字段或关联定义](#event-schedule-change) |
| [`session-log-deepseek/delivery-accepted`](DSH/dsh_observation_source_objects.md#L1737) | [APUS 字段或关联定义](#event-session-log-deepseek-delivery-accepted) |
| [`session/end-seed`](DSH/dsh_observation_source_objects.md#L1738) | [APUS 字段或关联定义](#event-session-end-seed) |
| [`session/title`](DSH/dsh_observation_source_objects.md#L1739) | [APUS 字段或关联定义](#event-session-title) |
| [`session/title-llm-request`](DSH/dsh_observation_source_objects.md#L1740) | [APUS 字段或关联定义](#event-session-title-llm-request) |
| [`skill/loaded`](DSH/dsh_observation_source_objects.md#L1741) | [APUS 字段或关联定义](#event-skill-loaded) |
| [`spill/spilled`](DSH/dsh_observation_source_objects.md#L1742) | [APUS 字段或关联定义](#event-spill-spilled) |
| [`step/end`](DSH/dsh_observation_source_objects.md#L1743) | [APUS 字段或关联定义](#event-step-end) |
| [`step/start`](DSH/dsh_observation_source_objects.md#L1744) | [APUS 字段或关联定义](#event-step-start) |
| [`subagent/catalog`](DSH/dsh_observation_source_objects.md#L1745) | [APUS 字段或关联定义](#event-subagent-catalog) |
| [`subagent/descriptor`](DSH/dsh_observation_source_objects.md#L1746) | [APUS 字段或关联定义](#event-subagent-descriptor) |
| [`subagent/model-selection-observation`](DSH/dsh_observation_source_objects.md#L1747) | [APUS 字段或关联定义](#event-subagent-model-selection-observation) |
| [`subagent/model-selection-policy`](DSH/dsh_observation_source_objects.md#L1748) | [APUS 字段或关联定义](#event-subagent-model-selection-policy) |
| [`subagent/run-end`](DSH/dsh_observation_source_objects.md#L1749) | [APUS 字段或关联定义](#event-subagent-run-end) |
| [`subagent/steer`](DSH/dsh_observation_source_objects.md#L1750) | [APUS 字段或关联定义](#event-subagent-steer) |
| [`system/message`](DSH/dsh_observation_source_objects.md#L1751) | [APUS 字段或关联定义](#event-system-message) |
| [`team/member`](DSH/dsh_observation_source_objects.md#L1752) | [APUS 字段或关联定义](#event-team-member) |
| [`team/message/delivered`](DSH/dsh_observation_source_objects.md#L1753) | [APUS 字段或关联定义](#event-team-message-delivered) |
| [`team/message/queued`](DSH/dsh_observation_source_objects.md#L1754) | [APUS 字段或关联定义](#event-team-message-queued) |
| [`team/task`](DSH/dsh_observation_source_objects.md#L1756) | [APUS 字段或关联定义](#event-team-task) |
| [`todo/write`](DSH/dsh_observation_source_objects.md#L1757) | [APUS 字段或关联定义](#event-todo-write) |
| [`tool-workflow/agent-end`](DSH/dsh_observation_source_objects.md#L1758) | [APUS 字段或关联定义](#event-tool-workflow-agent-end) |
| [`tool-workflow/agent-start`](DSH/dsh_observation_source_objects.md#L1759) | [APUS 字段或关联定义](#event-tool-workflow-agent-start) |
| [`tool-workflow/run-end`](DSH/dsh_observation_source_objects.md#L1760) | [APUS 字段或关联定义](#event-tool-workflow-run-end) |
| [`tool-workflow/run-start`](DSH/dsh_observation_source_objects.md#L1761) | [APUS 字段或关联定义](#event-tool-workflow-run-start) |
| [`tool/call`](DSH/dsh_observation_source_objects.md#L1762) | [APUS 字段或关联定义](#event-tool-call) |
| [`tool/catalog-resolved`](DSH/dsh_observation_source_objects.md#L1764) | [APUS 字段或关联定义](#event-tool-catalog-resolved) |
| [`tool/execute-deadline`](DSH/dsh_observation_source_objects.md#L1765) | [APUS 字段或关联定义](#event-tool-execute-deadline) |
| [`tool/execution-plan`](DSH/dsh_observation_source_objects.md#L1766) | [APUS 字段或关联定义](#event-tool-execution-plan) |
| [`tool/pipeline-error`](DSH/dsh_observation_source_objects.md#L1767) | [APUS 字段或关联定义](#event-tool-pipeline-error) |
| [`tool/pre-execute-decision`](DSH/dsh_observation_source_objects.md#L1768) | [APUS 字段或关联定义](#event-tool-pre-execute-decision) |
| [`tool/provider-selected`](DSH/dsh_observation_source_objects.md#L1769) | [APUS 字段或关联定义](#event-tool-provider-selected) |
| [`tool/ptc-dispatch`](DSH/dsh_observation_source_objects.md#L1770) | [APUS 字段或关联定义](#event-tool-ptc-dispatch) |
| [`tool/ptc-dispatch-start`](DSH/dsh_observation_source_objects.md#L1771) | [APUS 字段或关联定义](#event-tool-ptc-dispatch-start) |
| [`tool/result`](DSH/dsh_observation_source_objects.md#L1772) | [APUS 字段或关联定义](#event-tool-result) |
| [`tool/result-rewrite`](DSH/dsh_observation_source_objects.md#L1774) | [APUS 字段或关联定义](#event-tool-result-rewrite) |
| [`tool/retry-started`](DSH/dsh_observation_source_objects.md#L1775) | [APUS 字段或关联定义](#event-tool-retry-started) |
| [`turn/end`](DSH/dsh_observation_source_objects.md#L1776) | [APUS 字段或关联定义](#event-turn-end) |
| [`turn/pre-step`](DSH/dsh_observation_source_objects.md#L1777) | [APUS 字段或关联定义](#event-turn-pre-step) |
| [`turn/start`](DSH/dsh_observation_source_objects.md#L1778) | [APUS 字段或关联定义](#event-turn-start) |
| [`turn/stopping`](DSH/dsh_observation_source_objects.md#L1779) | [APUS 字段或关联定义](#event-turn-stopping) |
| [`user-question/answered`](DSH/dsh_observation_source_objects.md#L1780) | [APUS 字段或关联定义](#event-user-question-answered) |
| [`user/message`](DSH/dsh_observation_source_objects.md#L1781) | [APUS 字段或关联定义](#event-user-message) |
| [`web/deepseek-search-llm-request`](DSH/dsh_observation_source_objects.md#L1782) | [APUS 字段或关联定义](#event-web-deepseek-search-llm-request) |
| [`web/search-route`](DSH/dsh_observation_source_objects.md#L1783) | [APUS 字段或关联定义](#event-web-search-route) |
| [`workspace/changes`](DSH/dsh_observation_source_objects.md#L1786) | [APUS 字段或关联定义](#event-workspace-changes) |

</details>

<a id="dsh-native-changes"></a>
### 新版 DSH 的采集、请求前缀及无限记忆/即时决策字段增补

本节列出 2026-12-29 的 DSH 目标工作树实际声明或保存、而旧字典尚未单列的字段。**未进入 Session 事件的结构标为缺采集，不写成 APUS 当前面板已有输出。** 四个新原生键的逐字段设计见后文独立入口，系统级缺口的处置另见[验收结论](#acceptance-conclusion)。

**原生遥测采集与请求证据。**

| 字段或机制（类型） | 来源、采集时点与记录口径 | desc：读法与含义 | 当前实现与判定 |
|---|---|---|---|
| `SessionTelemetryRecord`：`sourceEvent?`、`channel`、`time`、`severity`、`attributes`、`body`；包装层 `ledgerEnvelope?` | [原生协调器](../../../Deepseek-Harness/packages/session/session-telemetry/src/coordinator.ts#L167-L223)为每条 ledger 事件复制无 `data` 信封、毫秒时间、严重度和属性，`body` 为事件 `data` 的深拷贝；`channel` 区分 `ledger` 与 `ops`；`severity` 默认 `info`，只有 `tool/result` 的 `isError` 与 `turn/end` 的 `error` 才为 `error`（[采集适配](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts#L115-L124)）。[APUS 包装](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts#L106-L113)另将 `ignorable`、`surfaceOp`、`sourceEventSeqs` 收入 `ledgerEnvelope`，不混进业务载荷。 | 把采集层身份与事件业务载荷分开；`channel=ops` 没有 `sourceEvent` 和事件序号，不能冒充 Session 记录；`body` 才是原事件 `data`。 | **部分**：ledger 四字段可复现；`capture.ts` 的 `identityOf` 覆盖原生属性时未保留协调器的 `model_name`、`thinking_effort`、`session.agent_preset`，`ledgerEnvelope` 只在包装层存在。 |
| 采集属性：`session.id`、`session.format_version`、`event.type`、`event.seq`、`session.cwd?`、`session.parent_id?`、`session.seed_length?` | [身份生成](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts#L123-L144)取会话头、封套与精确继承长度；`session.seed_length` 取 `session.inheritedEventCount`；[原生协调器](../../../Deepseek-Harness/packages/session/session-telemetry/src/coordinator.ts#L183-L208)另写 `model_name`、`thinking_effort`、`session.agent_preset`。 | 用于来源会话、父会话、种子长度和归一化版本核对；`seed_length` 是继承事件数，不是当前事件序号；模型名与预设是采集时最近值，不替代每次请求实际路由。 | **偏差**：APUS 迁移包装只保留前面七项，原生协调器已有的三个属性被覆盖；缺失值不得由事件正文补猜。 |
| 运行归属属性：`monitor` 属性族中的 `run_id`、`trigger_kind`、`root_session_id`、`source_phase`、`evidence_kind` | [身份生成](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts#L123-L144)在运行身份存在时写前三项，历史回放写 `source_phase=history_replay`；[摘要请求视图](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/index.ts#L853-L870)仅对匹配 `compactionId`、`llmStreamCall=true` 与 `settlementSeq` 的请求副本写 `monitor.evidence_kind=compaction-request`，并再次通过脱敏 waterfall 核对属性和正文。 | 把 ledger 记录归到具体运行、触发方式和根会话；回放阶段与当前执行分开；摘要请求视图是派生副本，不是第二条 Session 事件。 | **部分**：APUS 接收端按属性名读取并保存到根和来源字段；`monitor` 的 `evidence_kind` 只用于请求视图提案，尚未成为独立轨迹字段。 |
| 脱敏 waterfall 与 ops 记录：`session-telemetry/record`、`telemetry.op=agent-error`、`telemetry.op=shutdown` | [协调器](../../../Deepseek-Harness/packages/session/session-telemetry/src/coordinator.ts#L209-L270)交付前同步执行 waterfall；监听器抛错时该条记录缺席（fail-closed），原生日志不改写。`agent/error` 转为 `agent-error`，属性含 `session.id`、`agent.id`、`turn`、`step`、`error.name`，`body` 为错误详情；会话销毁或应用 teardown 写 `shutdown`（`telemetry.op=shutdown`、`session.id`）。 | 导出副本可被裁剪或替换；ops 是另一采集通道，缺 `event.seq`，用于告警或收口，不建 Session 业务节点。 | **缺采集**：APUS 当前接收与节点模型只消费 ledger 事件；`agent-error` 的 `turn/step/error.name` 没有节点字段，`shutdown` 不进入节点树。 |
| `llm/dispatch` 与 `llm/dispatch-settled` 的精确前缀和追加时点 | [agent-loop](../../../Deepseek-Harness/packages/core/agent-loop/src/agent.ts#L475-L478)在 `buildRequest` 后把 `session.seq - 1` 记入请求对象；[记录器](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-dispatch.ts#L165-L205)在 `llm/stream` waterfall 只对 `isAgentLoopRequest`、已知轮步且被订阅者接受的会话追加 `llm/dispatch`，`prefixEnd` 取请求记录值、缺失时回退 `session.seq - 1`；流结束且 `assistant/message` 或 `assistant/attempt` 结算后，在微任务追加 `llm/dispatch-settled`（`sessionId`、`dispatchSeq`、`settlementSeq`），写入失败只告警。 | `prefixEnd` 是组装请求实际使用的最后已提交序号，不是派发序号；结算记录必须晚于助手结算；`whenSettled(sessionId)` 只等待该会话排空的结算记录。 | **符合**：字段与旧字典一致；追加语义和“记录失败不改模型调用”的约束明确，缺派发或缺结算仍按原关联规则判缺证。 |
| `buildRequestView` 重建与历史投影过滤 | [请求视图](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-view.ts#L140-L260)从持久前缀按 `dispatchSeq` 重建 `sessionId/dispatchSeq/prefixEnd/turn/step/header/messages/tools?/toolHistory/settlementSeq?/projectionTypes`；缺会话、缺派发、`prefixEnd >= dispatchSeq` 或缺前缀分别抛 `SESSION_NOT_FOUND`、`DISPATCH_NOT_FOUND`、`PREFIX_UNAVAILABLE` 或 `RequestViewUnsupportedError`。同一轮步存在 `continuum/history-projection` 时，再按 `retainedMessageIds` 过滤消息；ID 非字符串、缺失或投影不支持均抛错。 | 视图是精确前缀的确定性重建，不是最近似转录；过滤后的消息才是该视图交付的成员；正文和工具参数仍按原生投影读取。 | **部分**：字段集合与字典目标一致；`retainedMessageIds` 过滤和错误码尚未写入轨迹面板，拒绝分支只以失败事件或 `request_view_status=unverified` 表现。 |
| `RequestHistory` 服务与 `restoredFromLog` | [服务定义](../../../Deepseek-Harness/packages/core/agent/src/request-history.ts)提供 `project(session, messages, position)`、`allowsSummaryCompaction(session)`、`assertRequestFits(request, contextWindow)`；agent-loop 冻结边界消息前调用 `project`，返回请求前调用 `assertRequestFits`；`NativeRequestHistory` 原样返回消息并允许摘要，`ContinuumRequestHistory` 用 `continuum/history-projection` 选择消息。[会话接口](../../../Deepseek-Harness/packages/core/session/src/session.ts#L68-L73)与 [session-store](../../../Deepseek-Harness/packages/core/session-store/src/index.ts#L260-L266)新增 `restoredFromLog`（`mode === 'restore'`）；[采集适配](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts#L29-L42)仅在新建子代理且父会话存活时继承运行上下文。 | 区分原始历史、摘要替换与请求适配判断；`restoredFromLog` 区分恢复与新建/分叉，并决定子会话是否继承运行归属；服务方法的结果不一定进入 Session 事件。 | **缺采集**：`allowsSummaryCompaction`、`assertRequestFits`、`restoredFromLog` 是进程内状态，事件只留下 `continuum/history-projection` 的结果；需由目标字段补记或明确为不可还原。 |

**无限记忆与即时决策的新增结构。**

| 字段或结构（类型） | 来源、采集时点与记录口径 | desc：读法与含义 | 当前实现与判定 |
|---|---|---|---|
| `continuum-normalization` 配置：`python`、`maxFrameBytes`、`maxGrams`、`timeoutMs`、`startupTimeoutMs?`、`requestTimeoutMs?`、`queueTimeoutMs?`、`workerCount?`、`reservedQueryWorkers?`、`maxPendingRequests?`、`maxPendingBytes?`、`untaggedLimit` | [提供方配置](../../../Deepseek-Harness/packages/context/continuum-normalization/src/index.ts#L19-L62)由本地 `subprocess` 启动 Python worker；`workerCount` 个槽位各自可取消，`reservedQueryWorkers` 只供 ranking/fusion；排队请求按到达顺序交替优先查询；索引分页最多 8 页，单页累计不超过 `maxFrameBytes`；索引错误和快照冲突 `-32041` 直传；存储读执行超限可在剩余总预算内重试一次；`untaggedLimit` 限制无标签补偿候选。 | 解释 L1 路线为何可用、排队/启动/执行/分页耗时和失败类型；worker 不记录语料正文；静态配置值不是一次实际请求参数的回执。 | **缺采集**：槽位、分页、重试只在进程、stderr 和错误对象；当前 Session 事件没有逐次 worker 字段，面板只能用并发与 `memory_scored` 计数近似。 |
| `indexFailure`（错误对象字段） | [索引失败路径](../../../Deepseek-Harness/packages/context/continuum-normalization/src/index.ts#L325-L345)写 `{phase, kind, inputBytes, outputBytes?, elapsedMs}`：`phase` 取 `admission`、`decode`、`request-rejected`、`execution`、`startup`、`queue` 等，`kind` 取 `failed/cancelled/disposed/busy/budget/invalid/transport/timeout`；`outputBytes` 仅在 worker 已有输出时存在；不写正文。 | 区分准入、协议解码、传输、预算或超时；失败字样不证明未发生部分写入，具体版本由写入候选和索引事件承担。 | **缺采集**：`indexFailure` 仅挂在抛出的错误对象，未被 `memory-index-queued`、`memory-index-rebuilt` 或索引应用事件选取；现有 `indexFailures` 仅属于 `debug/history-replay`。 |
| `DSH_HISTORY_DIAG_RANKER`（环境诊断） | [诊断写入](../../../Deepseek-Harness/packages/context/continuum-normalization/src/index.ts#L536-L553)写 stderr：`method`、`phase`、`outcome`、`bytes`、`attempt`、`queueMs`、`startupMs`、`workerMs`、`pythonMs`、`returnMs`、`decodeMs`、`timerLagMs`、`rpcMs`、`totalMs`、`restarts`、`queued`、`pendingBytes`；`returnMs`、`timerLagMs` 需 Linux 支持计时的 worker，缺失不补零。 | 分开排队、启动、执行、RPC、解码与迟到回调；`timerLagMs` 是 Node 超时回调延迟，`returnMs` 是 worker 完成后的返回延迟，二者不能相加成单次耗时。 | **缺采集**：仅 stderr 诊断，不进入 Session 事件或 Langfuse 面板；`DSH_HISTORY_DIAGNOSTICS` 未开启时无记录。 |
| 证据批次 `EvidenceBatch`：`rows[]`、`links[]`、`targets[]`、`collections?`、`conditions?`、`corrections[]`、`related[]` | [证据结构](../../../Deepseek-Harness/packages/context/continuum/src/evidence-use.ts#L20-L39)与 [evidenceJudgement](../../../Deepseek-Harness/packages/context/continuum/src/context.ts#L2485-L2502)只在 `history` 的 `collectsEvidence`（`evidenceUse=true` 且 `evidencePlan.mode=active`）、选择为 `active/jev/settled` 且有同页渲染候选时构造：`corrections` 每项为 `{from, to, kind}`，版本为 `{id, revision, scope, sourceRefs}`，`kind` 取 `correction/update/unresolved`；`related` 每项为 `{row, receipt}`，`receipt` 为 `message:<id>`、`call:<callId>` 或 `recall:<messageId>`；`conditions` 项含 `target/name/state(supported/negative/unknown/incomplete)/ids/supplied/bases?`；`evidenceJudgement` 过滤非组链接并补完整证集的 `joint`。 | 给出本轮采纳片段的条件、被修正或取代的版本及同页相关材料回执；`related` 的 `receipt` 是页面内来源定位，不是新授权；`joint` 只来自已确认完整证集。 | **缺采集**：这些字段只在内存 grant、通知文本和续页对象中；`continuum/memory-recall-decision`、`memory-injected` 与 `history-projection` 未保存逐项结构，丢失后不能从渲染文本反推。 |
| 证据通知与收集开关：`collectsEvidence`、`evidenceNotice`、`evidenceRounds`、`qualifications`、`intervalTerms`、`requestWindow` | [evidenceNotice](../../../Deepseek-Harness/packages/context/continuum/src/evidence-use.ts#L486-L525)只从最终视图中的原生 `continuum-memory` 消息与仍有效的 recall/lookup grant 生成引用；`evidenceRounds` 从轮次边界剔除历史提示；`qualifications/intervalTerms/requestWindow` 只标本地语言线索与日期窗口，不证明事件日期或事实。`collectsEvidence` 为内存开关，不是事件字段。 | 说明证据提示为何出现、引用了哪些当前仍可读片段；提示未进入最终视图时不成立，空条件不解释为否定。 | **缺采集**：通知文本与 grant 仅在进程内；`evidenceNotice/evidenceRounds/collectsEvidence` 在 APUS 现版与 DSH 目标工作树的对应文件中都有，但 APUS 现版 `evidence-use.ts` 另有 `qualifications/intervalTerms/requestWindow/answeredByResult` 等日期窗口与条件判断，DSH 目标工作树尚无同名实现（APUS 当前版本较新），两边不能互填缺失字段。 |
| 工作判断新增结构：`WorkSettings.longTaskEvidence?`、`historyRetainRange?`、`recallBudgetRanges?`；`WorkPlan.longTaskEvidence?/evidence?/historyVotes?/notice?/dates?/shadow?/budgetChoice?`；`WorkGroup.priority/related?/recurring?/repeatedRead?/currentAttempt?/failed?/repeatedLookup?/resultCandidate?/replayRound?/jointEvidence?/readEvidence?/taskEvidence?/taskRole?/uncertain?/target?/retainEvidence?/requires?`；`WorkJudgement.strengths?` | [工作设置与投影](../../../Deepseek-Harness/packages/context/continuum/src/work-context.ts#L13-L42)在 `mode=active && longTaskEvidence` 时把工作投影 stateVersion 升为 3，保留 `refs/chain/advised` 并按阶段、标签和版本限定组与任务链；`WorkPlan` 与 `WorkGroup` 是 `prepareWork` 的运行对象；`WorkJudgement` 的 `strengths` 字段 是实时成对强度表，仅在授权派发前附带。 | 说明长任务证据、同组操作连续性、重复读取、结果候选、失败/不确定分组和预算方向；`priority` 是内部排序，不是因果顺序；`strengths` 只在对应 ballot 有效。 | **缺采集**：`continuum/history-projection.work` 只保存 `phase/ruleVersion/requestDigest/groups/labels/preparedSeq`（[载荷](../../../Deepseek-Harness/packages/context/continuum/src/persistence.ts#L667-L698)）；`longTaskEvidence`、分组标记、`strengths`、`budgetChoice`、`dates`、`shadow` 等没有事件字段。 |
| DSH 独有新增键与即时决策边界 | 本次增补 [action-cards/decision](#event-action-cards-decision)、[environment/change](#event-environment-change)、[team/mode](#event-team-mode)、[workspace-root/change](#event-workspace-root-change) 四个入口和字段表；DSH 目标工作树尚未包含 System3、continuum-jev 或 reflex 包（只有 `.implementation/baselines/A` 中的旧 APUS 对照副本），所以 [System3 各入口](#event-system3-entry-start)和 `memory_decision` 的字段仍以 APUS 源码为准，不在本轮冒充 DSH 已迁移。 | 四个新键为会话环境、团队模式、工作根目录和卡片决定提供独立 Observation；当前 AutoEval 对四键均无 `placement_for` 分支，走 `_write_unmodelled` 回退。 | **偏差**：四个新键目前仅回退复制整份 `data`；System3/Jev 的 DSH 实现与装配在本轮源码范围缺失，计为待迁移而非不存在。 |

参考实现对本字典的适用边界如下，结论均可在对应版本的源码中复核：

| 参考实现事实 | 对本字典的用途 | 不能据此推出 |
|---|---|---|
| 两者都生成 ENTRY/AGENT/STEP/LLM/TOOL 五类 Span；Pilot 另有豆包工作的 `TASK` | 说明“阶段与产出”型 Observation 的一般形态，可借其父子层级和字段命名对照本字典的位置说明 | APUS 已具备同等的阶段完整性；APUS 的工具提议、实际执行、结算和提交模型历史是不同事件，不能压成一个 TOOL 节点 |
| 内容开关默认关闭，超长正文整值替换为 `{truncated, original_characters, limit_characters}`（dsh-plugin `mapping.ts`），或整段省略（Pilot 超过 2,048 条输入消息即清空并永久省略） | 支持本字典“生产端已裁剪时标明原文不可恢复”的口径 | 本字典可以有损截断；APUS 字段仍要求保留完整原文，裁剪只能标缺证 |
| 孤儿配对被丢弃：Pilot 按 step 丢弃无响应的 `event.name=llm.request` 记录、按 call id 丢弃无结果的 `event.name=tool.call` 记录；dsh-plugin 在 step 结束时把未闭合 Span 标为 error | 反例对照：二者都把“没配上”当展示取舍或错误状态 | 丢弃或标错等于“证明未执行”。APUS 只有同源拒绝、取消、未获准或 `ABORTED_BEFORE_DISPATCH` 等证据才能记 `proven_not_dispatched`，否则只能标缺证 |
| Pilot 的豆包 `TASK` 显式写 `tool_observations_count` 与 `tool_observations_not_in_span` | 可迁移的写法：把“已观测 / 未观测”作为独立事实写入 Output，而不是留白 | 未观测数量为零就代表轨迹完整；只代表本次已知范围内没有更多可配对的工具记录 |
| 两者都只记录 `{message, type}` 形式的错误与 span 状态，不保存异常对象、接收者或调用栈 | 支持本字典“错误类别与业务结果分开”的写法 | 这些字段足以支撑精准执行图；对象版本、调用实例、实参绑定、返回值和读写边都不在参考实现的记录范围内 |

因此，参考实现能佐证的是**阶段 Observation 的表达方式与缺证纪律**；精准执行图所需的“对象版本、调用身份、完整参数、读写与控制边”仍须按本文件[源码对象、执行依赖与覆盖验收](#execution-coverage)一节由 APUS 自身事件提供，不能因参考实现存在同名 Span 就视为已覆盖。

<a id="event-scope-new-observations"></a>
### 现有事件之外是否需要新增 Observation：复用优先，等效不新增

按两个参考实现的实际调用清点，它们产生且被消费的 Observation 只有 ENTRY、AGENT、STEP、LLM、TOOL 五类，Pilot 另有豆包工作专用的 `TASK`（`run_task`）。依赖包 `@loongsuite/otel-util-genai` 还提供 memory、retrieval、rerank、embedding 等构造器，但两个项目都没有调用，不构成“实际记录的 Observation”。这份清点只用来排除候选，不是建节点的判据。

**判定顺序：复用优先，等效不新增。** 建节点的判据仍是模型看到或做了一件可独立追问的事，见 AutoEval 根目录的 [AGENTS.md](../../../../AutoEval/AGENTS.md) 的“轨迹 observation 规范”第一节。因此新增前依次回答三个问题：

1. **现有节点能否回答同一个问题？** 能，就复用。以 APUS 已有的业务事实为准，参考实现的拆分方式和名称不成为另建等效节点的理由。
2. **能否由现有事件确定性派生？** 能，就加投影，不新增原生事件。
3. **源端是否真的不产生这个事实？** 只有第三问成立才提出新增原生事件，并按 [AGENTS.md](../../../../AutoEval/AGENTS.md) 的“缺失先归因”给出源码文件与行号证据；不能凭一次运行没看到就下结论。

| 参考实现类型 | APUS 现有对应 | 处置 |
|---|---|---|
| ENTRY | 根节点与 [turn_start](#event-turn-start) | 复用；APUS 的根已区分普通运行与评测题目，比固定 ENTRY 更具体 |
| AGENT | [turn_start](#event-turn-start)、[invoke_agent_delegate](#event-subagent-descriptor) | 复用，不新增 |
| STEP | [step_start](#event-step-start) 与 [step_end](#event-step-end) | 复用；APUS 另有 `pre_step`、`turn_stopping` 等入口与停止事实，不因参考实现只有一个 STEP 就合并 |
| LLM | [assistant_attempt](#event-assistant-attempt)、[assistant_response](#event-assistant-message) | 复用；APUS 把“尝试”和“提交给模型历史的结果”分开，粒度更细，不压成一个 LLM 节点 |
| TOOL | [tool_call](#event-tool-call)、[tool_result](#event-tool-result)、[tool/body-execution](#event-tool-body-execution)、[tool/execution-plan](#event-tool-execution-plan) | 复用；APUS 已把提议、实际进入、结算和结果提交分开，不压成一个 TOOL 节点 |
| `TASK`（豆包本地执行） | 无对应 | 不新增：它是豆包工作客户端侧的专有观测，APUS 运行链路没有同等的本地执行契约，补一个空壳节点只会制造无来源事实 |

**本轮不引入参考实现的等效节点或无来源节点。** 五类通用 Span 复用 APUS 现有节点，豆包 `TASK` 不移植。另将 [DSH 字段表](DSH/dsh_observation_source_objects.md#L1696-L1786)与 APUS 注册表逐键对照；以下八个参考键不在本地 APUS 注册表或同版持久化事件定义中。前四项为 2026-12-29 DSH 目标工作树新增且已在本字典补有独立入口与字段设计；`working-directory/change` 保留兼容分支，其后三项为旧兼容分支。登记缺席不证明某种内部行为不存在，只决定不能按这个 DSH 键定义 APUS 原生输入。

| DSH 对照键 | APUS 的字段设计处置 |
|---|---|
| `action-cards/decision` | 已补[独立入口](#event-action-cards-decision)：卡片决定不是工具审批；保留 [审批询问](#event-approval-asked)和[决定](#event-approval-decided)各自的来源、对象及终态。 |
| `environment/change` | 已补[独立入口](#event-environment-change)：只记录环境 ID；目录、写授权和模型上下文目录另查注册表与运行期证据。 |
| `team/mode` | 已补[独立入口](#event-team-mode)：团队模式开关不是成员快照或任务板状态；成员与任务节点不填推定的 `enabled`。 |
| `workspace-root/change` | 已补[独立入口](#event-workspace-root-change)：本地目录与可选执行主机分别记录；[执行端点](#event-exec-endpoint)不是工作目录。 |
| `working-directory/change` | 旧键已废弃且无新写入者；保留[非 APUS 兼容分支](#event-working-directory-change)，会话头初始目录也不是一次动态切换。 |
| `tool/catalog-exposed` | 保留[兼容分支](#event-tool-catalog-exposed)。APUS 以准入记录解释候选，再用严格配对的原生请求工具定义核对实际暴露；缺后者不推定公开名单。 |
| `tool/result-attribution` | 保留[兼容分支](#event-tool-result-attribution)。APUS 按结果的源序号和 PTC 归属键定位工具，不能由此反推出执行器身份或私有实现。 |
| `ptc/settled-overlap` | 保留[兼容分支](#event-ptc-settled-overlap)。APUS 的提交次序和池计数可解释调度，不能反推具体两次工具体的真实重叠。 |

需要另行补采集的是[精准执行图的证据](#精准重建需要对象版本调用和因果三类证据)，不是上述参考节点。在对应 APUS 采集点查证前，不新增事件、不用同名节点冒充完整覆盖。

### 轨迹视图位置说明它回答什么，而不证明因果

[DeepSeek Harness 中文轨迹说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/client/ui-trajectory/README.zh.md)定义了事件表、时间概览和单条记录的检查器。本字典借它解释位置，不承诺 APUS 的 Langfuse 投影与网页组件逐行一致。

| 参考视图的位置 | 在本字典怎么读 |
|---|---|
| 轮次分组和 Step 分组 | 问题进入哪一轮、在哪一步组成请求和接收工具结果。轮次之间的独立压缩不强行挂到下一轮；属于已编号轮次的压缩仍回到该轮。 |
| 请求分隔行之前的上下文 | 定位本步实际认领的消息、系统指令及工具变更。初始系统提示在其请求所在轮次前部；历史缺页时只展示已知事实。 |
| 请求、助手回复及重试 | 看本次请求的 Input 和实际结算；尚未返回、中断、重试成功是不同状态。回复完成不表示工具、步骤、轮次或整个 run 已完成。 |
| 工具行和展开的子调用 | 顶层工具和嵌套调用各有请求、结果、错误；原始参数与渲染结果分开。DeepSeek Harness 活跃会话能看到的实时结构化工具返回值，不等于 APUS 历史事件持久保存了该值。 |
| 记忆、监督、审批、接入及持久化 | 挂在所属业务阶段，帮助解释上下文、决策和可靠性；参考视图未承诺对应的独立行，不借用模型、工具或评分标签伪装等价。 |
| 时间概览和检查器 | 源时间帮助找记录；开始可见但结算未知时不虚构耗时。并行分组不证明真实时间重叠，展示顺延不代表源端耗时。 |

### 节点名称、父子和来源关系各有独立用途

- **基础名称**只标识操作，用全小写下划线，不放工具名、对象值、计数、标识符和结果状态。准备与结算用各自固定名称。同一仍有效的父节点内，第一次为 `tool_call`，重复为 `tool_call (2)`；跨增量批次继续计数，换父节点重新计数。容器写作 `tool_call (2) (container)`；没有子事件时不留空容器，若有独立业务事实则作为叶子，否则不建。序号和后缀由写入器加，`operation_name` 不带它们。
- **树位置**描述一轮、一步或一次操作的可展开范围。写入器按层级选择父节点；目标要求已经关闭的父不再接收新节点。先写出的 `turn/pre-step` 或 `tool/catalog-resolved` 可回挂其确属的步骤；没有对应 `step/start` 不补造步骤。`pre_step` 与同次 `memory_recall` 并列，不能作为它的子节点。
- **异步归属**依赖来源与因果标识，不靠邻接。记忆写入与召回按来源会话加 `writeId` 或 `recallId`；结果消息缺 `recallId` 时，使用决策的 `resultMessageId` 与消息 `id` 精确关联。晚于原生步骤或轮次结束的 execution 写入按同来源 `triggerRef`、实际执行窗口、`writeId`、`nativeWriteDecisionRef` 核定归属；在这些成员后展示 `step_end`、`turn_end`。归属冲突、缺结算或来源还没关闭时不猜、不补成功、不提前封口。
- **节点顺序**按最终确定的展示位置分配，在同一 trace 内唯一，根为 0；原生事件 `seq`、源时间、不同来源间的接收顺序都不冒充该编号。写入器可以将撞在同一毫秒的展示时间顺延，但源时间仍原样保留。**当前源码：**正式接收器的各来源树、原生子会话描述和缺证锚点共享当前 trace 的编号分配器；子会话的原生 `seq` 另存。跨来源编号反映投影顺序，不证明执行先后。[来源建树与描述节点](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1097-L1195)

<a id="common-metadata-audit"></a>
### 普通节点共用这些元数据；有例外时由节点本节声明

| 字段（类型） | 取值与记录口径 | desc：看什么、不能据此推出什么 | 当前源码判定 |
|---|---|---|---|
| `operation_name`（字符串） | 取稳定基础名称；派生节点取派生操作的名称，不含显示序号或容器后缀。 | 原生事件可能有多个业务分支，同一动作也可能由多种事件提供证据。用它筛选同类操作，不据此识别某一次调用。 | 符合：普通与拆分节点取基础名；重复编号和容器后缀只进显示名。动态名称与回退例外见各入口。 |
| `event_key`（字符串） | 取原生 `type`；有真实来源的同源拆分节点共用。无原生单条来源的合成容器不填写。 | 回查生产端类型及其载荷；与来源会话及原生序号一起定位记录。不是业务操作名称。 | 符合：有确切来源时传原键；合成记忆容器不借首条事件的键。 |
| `session_seq`（非负整数） | 节点的 trace 级展示顺序，根为 0。拆分节点各分一个；跨增量不重编号。 | 用于逐节点审计和界面排序；同一来源事件生成多个节点时也必须区分。不表示程序内部赋值顺序。 | 符合：根固定 0；[写入 2450](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2450)、[写入 3473](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3473)、[写入 3858](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3858) 各取新号，子来源共用，Web 由 [接收 1024](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1024) 续号。 |
| `source_session_seq`（非负整数） | 取原生事件 `seq`，仅在可以定位一条原生记录时填写。汇总不随意取首条或末条的序号当作自身。 | 同一会话内用于原日志定位；相同序号的同源拆分不是多个原生动作，不同来源会话也可有相同原生序号。 | 部分：普通和拆分成员复用同一原生号，汇总不伪造；非原生探针可留下空值键。 |
| `source_session_id`（字符串） | 取经接收信封确认的来源会话；无值则不从节点名称、路径或时间猜。新增设计要求普通节点可从所属来源锚点无歧义解析；当前并非每个节点都显式写入。 | 将同号事件、跨会话模型请求及父子执行分开。只表示来源，不代表某一运行时对象实例，也不替代 `session_seq`。 | 部分：[接收 1136](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1136) 给子来源锚点身份；普通节点未逐行填。只在可回溯到唯一来源时可由锚点解析。 |
| `source_time_ms`（整数，毫秒） | 有原生 `time` 才保留原值；不从展示 `startTime` 倒推。 | 时间概览上的源时刻。工具提交顺序可能晚于执行；模型生成的真实起止应另外读流计时。 | 符合：普通和拆分节点仅在 `time` 是整数时原样保留。汇总时间另见远端回执。 |
| `description`（中文字符串） | 采用各节点定义的一至两句正文，说明位置、目的、适用分支和字段读法。无凭据、完整请求体、动态计数或标识符转储。 | 不打开源码也能理解这一行该读成输入、决策、结算还是只读诊断，单凭说明不改变 Agent 行为。 | 部分：[写入 3491](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3491)、[写入 3868](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3868) 仅写非空说明。通用回退无说明；部分说明与实际展示字段不符。 |
| `gen_ai.operation.name`（受限字符串） | 仅按 [AGENTS.md 对照](../../../../AutoEval/AGENTS.md#三元数据撰写规范) 使用，各节明确写出适用节点；其他省略。 | 分类，不是轨迹或调用标识。不能用最相似的标准操作名冒充 APUS 的状态、审批和专有决策。 | 部分：网页检索请求与结果、记忆取代与停用存在分类偏差。仅规划入口按分支赋 `plan`。 |
| `record_phase`（可选字符串） | 仅取实际投影附带的阶段标记，例如历史种子阶段；没有则省略。若同源拆分需要保留阶段，按来源传播，不从名称猜。 | 区分历史前缀与当次执行；不能让旧回复混入本次调用或成本。 | 部分：[写入 3485](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3485) 给主节点，[写入 3380](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3380) 给记忆容器，[写入 3859](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3859) 的同源拆分未传播。 |
| `owner_status`（可选枚举） | 已出现归属证据但不能核实时标 `unverifiable`，不要用当前栈替代所有者。 | 表示所在原步或归组无法确定，不等于业务失败。 | 部分：[写入 3487](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3487) 只给被识别为失去归属的主节点。其他基于邻接的归组并不因此可信。 |

未经严格核对的 `retry_of` 关系、`result_consumed` 关系 **只可供浏览，不可作为因果边**。当前代码按相邻最近尝试或待处理结果列表建立这些关联，并不逐项验证原生请求包含相应结果。要求复原执行依赖时，应按来源会话、调用身份和原生请求输入回查。[关系写入](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4179-L4225)

### 命名验收样本覆盖分支，不只检查字符串格式

| 输入条件 | 预期名称与判断 |
|---|---|
| 同一父节点同一批或跨批连续两次工具操作；下一步骤又执行一次 | 前两次是 `tool_call`、`tool_call (2)`，有子过程时在末尾加 ` (container)`；下一步骤从 `tool_call` 重新开始。基础名始终不带编号。 |
| 同一次记忆召回的精排准备、结算，及可选历史阶段缺证 | 正常为 `memory_rerank_prepare`、`memory_rerank_result`；旧记录无可识别阶段用 `memory_rerank`，不把 `(2)` 用作结算名。准入同理。 |
| 同源词法索引 `scope=full`、`scope=bounded` 或旧载荷不明 | 分别为 `memory_index_initial_snapshot`、`memory_index_apply_updates`、兼容 `memory_index_rebuilt`；每支说明计数的原义及可重建性。 |
| 同源召回有 `queryFacts`、可选 `retrievalFacts` 和 `filterFacts`，随后决策另有可选 `selectionFacts` | 有对应事实才写查询、检索、过滤、决定和选择；同一事件拆节点时复用源编号，不复用节点编号。 |
| 系统未选中 Skill；首次收到未知注入来源 | 保留固定 `select_skill` 与空结果；未知来源不能拼进基础名称。 |
| 日志上传汇总或两个同父缺描述来源 | 都用同父计数；`operation_name` 分别固定 `log_flush` 或 `session_source`。两种记录都不伪造单条原生事件编号。 |

[现有命名检查](../../../../AutoEval/tests/persistence/test_observation_projection.py#L1707-L1734)逐个检查样本的主投影，允许点与连字符；另一条检查从 `key ==` 与 `key in {...}` 提取事件键。它们不能替代动态来源、派生分支、汇总及同父显示名称的核对。

### Input、Output 与缺失不是对称的

- **Input**写本动作消费的条件、输入和已明确引用的上游结果。**Output**写本动作产生的状态、选项、结果与可追索的业务身份。需要前后对照时，保留前后不同的事实，或由一处记完整变化、另一处保留必要引用。删一侧后另一侧已能回答所有问题，就去掉重复的一侧。`tool_call` 的模型提议是该节点的产出，按项目规范只在 Output 保留完整参数。角色消息等允许只有一侧有值。
- **文本保留全量**，含正文和已记录的工具参数原文；若生产端已裁剪，明确标明原文不可恢复，不用后来的文件补回。非文本消息块目标统一走 [`_readable_blocks()`](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2609-L2649)，设计仅保留 `type` 与可用标识 `name`、`mediaType`、`url`、`path`、`id`。当前附件分支还取 `attachmentId`、`bytes`，与白名单不完全一致；`toolName` 映为 `name`。模型 `messages` 是可读转录，不是工具参数的完整原生载体；经严格配对的 `request_view` 原样保留为 Input 的特例。二进制附件本体、凭据和密钥不因要求精确而写到观察点；不能合法读回完整值时按缺证处理。
- **默认省略普通空值**（空串、空对象、空列表及 `null`），保留有意义的 `0`、`false`。必须区分“已检查而没有”“源端未记录”“不适用”：业务上的空事实，只按 `_EMPTY_IS_A_FACT` 或显式协议例外保留，例如未选技能的 `selected: null`、已检查的空候选、参数 `properties: {}`。不确定不能填 `null` 冒充已查明。
- **对照字段读得懂且可回查。** 例如 `turn/pre-step` 根据同一来源、精确消息 ID 解出 `{role, content}`，不只显示一组 UUID；未匹配项不得跨会话套用同名消息。关联键、引用目标、可选性在相应节点另外说明。位置、总数和耗时不应盖过正文、判断依据或业务结果。

### 判定依据与例外

对每个条目，先按实际生产条件枚举可见分支、兼容分支和只关联分支，再从本轮基线的生产者与写入器分别核对字段。条目有表格、事件键有锚点、命名样本通过，只能确认各自检查的结构，不代替以下判定：

| 核对对象 | 通过条件 | 不能通过时怎样记录 |
|---|---|---|
| 名称与位置 | 分支有固定基础名和所属父节点；重复编号只由写入器分配。说明读者在参考视图中应该看轮次、步骤、请求、工具行还是展开区；APUS 专有补充直接注明无同名行。 | 原生键存在但走回退时，保留目标名称和改投影的入口，不能把回退当作合规节点。只关联的记录列出原生定位，不分配展示号。 |
| 命名与分类边界 | 基础名称只写操作，不写对象、状态或分支；与参考实现同名的 ENTRY/AGENT/STEP/LLM/TOOL 只作位置对照，不改变本字典的专有名称与拆分方式。 | 参考实现有同名 Span 不表示本节点可合并；APUS 把提议、执行、结算和提交分开的事实，不能压成一个 `tool_call`。 |
| Input 和 Output | 用源字段或权威引用复核类型、取值时点和实际含义；同一事实不两边重复。写清哪些值经配对才有效、哪个字段改变后续判断，以及真实空值、缺值与不适用的区别。 | 有源无投影，写待接线；无源，写采集所有者和所缺证据；有损摘要仅用于可读展示，不当作完整参数或返回。参考实现的整值截断与孤儿丢弃只作反例，不作为本字典允许的裁剪口径。 |
| Metadata | 描述在一至两句内说明位置、作用、条件和关键字段读法。事件源序号与 trace 内展示序号分别验证；无标准 GenAI 操作名不填。 | 派生字段没有明确来源时省略，不用相邻事件、展示时间或标题补写；视图位置或所属父节点不确定时不得宣称精确归属。 |
| 执行重建 | 从审查条目反查对象与调用的权威记录，分别判定直接取值、唯一派生、精确关联或缺证；用于运行验收的每条精确关系还需有同次观察证据。 | 只知道源码可能读取、缺对象旧版本、缺实际调用身份或缺顺序证明时，不画因果边；没有边也不表示两者独立。 |

最低反例包括：同一步两次不同派发、不同会话出现同一原生序号、相同正文但身份不同、未派发的工具结果、部分写入后失败、裁剪后名单和总数不等。参照[逐条处置](APUS/event-decisions.md)与[重建反例](#用相邻反例检查是否误画执行关系)。

<a id="trace-root"></a>
## 运行根与收尾

先按根会话和真实运行身份确认轨迹的归属，再看受理、执行终态与传输回执。三个阶段不能用最后一条助手消息相互替代。

### 根节点：区分普通运行与评测题目

**入口核对 · 部分符合。** [接收 2772](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2772)、[写入 534](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L534)、[写入 660](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L660)：评测根按基准命名，空基准回退 `Trajectory`，Web 按会话续接。普通非 Web 运行仍套用评测与评分说明；根的合成消息重复题干和回答。

**出现位置：** AutoEval 的外层根节点，收起或展开同次运行的轮次与从属会话。DeepSeek Harness 参考视图从会话内的轮次开始；这个根是 AutoEval 的归集单位，不是一个原生会话操作。评测按 `evaluation_id` 和 `case_id` 归集，普通运行保留真实 `run_id`，不合成评测身份。原生 Web 可另声明按根会话续接多个运行，见[运行登记](#event-monitor-run-intent)；不能按会话把不同评测题合并。只有评测有独立官方评分，评分写在对应 trace 的 Score，不写进观察点面板。

**Metadata.description：** 这一根节点说明本次运行从什么任务开始、Harness 最终交付了什么。展开子树查看模型和工具的实际结算；若为评测，官方判分另看同一 trace 的 Score。

| 面板与字段（类型） | 来源、采集时点与记录口径 | 设计：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `question_id`（评测才有，字符串） | 取信封 `case_id`；没有评测坐标的普通运行不填。 | 关联评测样本与官方评分，不替代运行、会话或 trace 的身份。 | **部分**：评测取题号；普通运行也写空字符串，未按设计省略。[接收 2823](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2823)、[写入 598](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L598)。 |
| Input · `question`（字符串） | 设计取受理时信封中的任务原文；评测是原题，普通运行是本次指令。Web 合并展示保留初始问题。没有原题时应明示派生依据，不从任意回放消息回填。 | 解释本次执行从什么请求开始；后续哪段文本实际进入模型，另查当次请求。 | **部分**：信封优先；缺题干时取根来源首条非空真人文本，不排除历史前缀。Web 续接保留首个非空问题。[接收 1328](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1328)、[接收 1066](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1066)。 |
| Output · `final_response`（字符串，可缺） | 收尾时取有效 `run/end.data.final_response` 原文；未记录不以空答、最后一条助手回复或 Score 补足。 | Harness 明确交付的最终回答，可与题干比较；不能单凭它证明成功或得分。 | **偏差**：空答或缺答回退为根来源最后一条非空助手文本，未要求它是正式交付；Web 取最近运行结果。[接收 1338](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1338)、[接收 2826](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2826)。 |
| Output · `finish_reason`（字符串，可缺） | 取 `run/end.data.finish_reason`；现行接收用 `status` 回退，设计按原义区分，无明确结束原因则省略。 | 只解释该 run 为什么停止，不把技术状态当模型结束理由。 | **部分**：显式结束原因优先，空缺会取运行状态；不再是纯模型结束原因。[接收 2820](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2820)。 |
| Output · `run_status`（字符串，可缺） | 投影建议：取 `run/end.data.status`，与 `finish_reason` 分列；接收中断不合成终态。 | 区分执行结果与缺结算；成功不证明官方评分或轨迹已被确认写入。 | **偏差**：有 `status`，未单列 `run_status`；可能进入 `finish_reason`。[写入 558](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L558)。 |
| Output · `error`（字符串，可缺） | 投影建议：取 `run/end.data.error` 中允许持久展示的服务错误文本；源为 `null` 时按普通空值规则省略。 | 当执行失败时说明本 run 实际上报的原因；不是模型尝试的结构化错误，也不能用缺失错误判断成功。 | **偏差**：Python 结束记录可带 `error`，根输出未取；原生仅状态分支无该文本。[接收 2817](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2817)、[写入 563](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L563)。 |
| Metadata · `session_seq`（整数） | 设计固定为 0；刷新其他字段不换根身份。 | 区分根与所有真实、派生子节点。 | **符合**：一次写入显式置 0，增量刷新沿用 0；Web 续接另留子节点起号。[写入 317](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L317)、[写入 623](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L623)、[接收 1024](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1024)。 |
| Metadata · `session_id`、`benchmark`、`harness`、`model`（字符串，可缺） | 取确认的根来源及评测信封；`model` 是该记录可得的评测模型标识，不代替每次请求的实际路由。 | 用于会话回查和筛选对比；不表示所有工具、委派及子调用都走该模型。 | **部分**：取根会话；基准、宿主、模型可退到接收配置，Web 基准置空，不足以证明当次路由。[接收 2832](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2832)、[接收 2845](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2845)。 |
| Metadata · `dataset_sha256`、`question_type`（字符串，可缺） | 取评测输入身份与题型；只在源端提供时填写。 | 确认可比较的数据版本和题型，不影响 Agent 内部控制。 | **部分**：摘要缺失可为 `None`，题型缺失默认 `unknown`，仍构造元数据键。[接收 269](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L269)、[写入 508](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L508)。 |
| Metadata · `channel_receipts`（对象，可缺） | 接收器从信封保留 `trace_kind`、`trigger_kind`、`run_id`、`request_id`、数据版本及各来源的 `source_session_id`、`seq`、`delivery_seq`、可用的 `parent_session_id`。 | 区分普通运行和评测，说明触发方式、来源与传输顺序。各类身份不可互代；接收回执不证明生产端证据齐全。 | **部分**：普通根保留运行、请求、触发、版本和来源位置；缺传输号时位置退用源序号。Web 汇总换成类型、范围、触发和运行数。[接收 863](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L863)、[接收 1091](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1091)、[接收 2834](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2834)。 |
| Metadata · `delivery`（目标关联，非 Session 字段） | 从[原生发送队列](../../packages/session/session-telemetry-autoeval/src/outbox.ts#L46-L78)读 `phase`、`acceptedThrough`、`storedThrough?`、`finalEnqueued`、`traceId?`。`queued/delivering/accepted/stored/closed/degraded` 区分队列、发送、受理、保存、关闭和降级。 | 受理要求 `accepted`、`durable=true` 和批量条数相符。[远端确认](../../packages/session/session-telemetry-autoeval/src/outbox.ts#L690-L706)按运行、轨迹和 `through` 校验；只有尾记录已入队、无待发且覆盖全部已受理位置才接受关闭，不能据此宣布页面或评分验收通过。 | **偏差**：发送队列有本地进度，根没有读取 `acceptedThrough/storedThrough/finalEnqueued` 等整组字段，不能用 `flush` 替代。[写入 507](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L507)、[接收 1371](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1371)。 |

[根面板写入](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L495-L603)还合成同义 `messages`，逐字重复 `question` 或 `final_response`，并保留覆盖审计、诊断、Judge 等 trace 级查询信息。设计只在 `messages` 有题干或回答以外的独立消息事实且来源可靠时展示相应条目；不能把合成的单条 `messages` 称为原始消息序列。覆盖统计和 Judge 身份属于评测接收与评分审计，不作为 APUS 调用状态、运行结果或源码对象的证据。

<a id="event-monitor-run-intent"></a>
### `monitor/run-intent` → 运行根的归属证据，不新增业务节点

**入口核对 · 仅作关联。** [投影 135](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)、[接收 235](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L235)：本地先持久登记再启动交付。原生正常上报从意图之后开始；即使收到意图也不建业务行。Web 续接另核上一次交付。

**Metadata.description（根的登记区）：** 这条记录确定谁发起了本次运行、它属于哪个根会话，以及 Web 是否接续先前的交付。它不代表任务已执行或轨迹已送达。

[原生监控登记](../../packages/session/session-telemetry-autoeval/src/intent.ts#L37-L118)先核对持久前缀，再追加意图、刷新并逐值读回。重复 `runId` 不能二次登记，恢复要求唯一、同根且版本匹配的原意图。正常[根会话采集](../../packages/session/session-telemetry-autoeval/src/index.ts#L283-L306)从意图的下一序号开始，不把这条本地锚点当作漏报的业务行。

| 关联面板与字段（类型） | 来源、采集时点与记录口径 | 设计：轨迹中的作用 | 当前实现与判定 |
|---|---|---|---|
| Input · `runId`、`rootSessionId`、`requestId?`（字符串），`triggerKind`（枚举） | 取登记时已有身份；触发类型为 `manual`、`sdk`、`schedule`、`condition`、`evaluation`、`debug-replay`。 | 定位一次运行、根会话与可选请求，子会话仍用自己的来源和序号。不能由触发方式猜某条消息是 Web 还是 SDK 提交。 | **关联**：原生身份可核；运行、根、请求与触发分别进入信封。缺触发时接收默认值不能回证原生入口。[接收 188](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L188)。 |
| Input · `traceUserId`、`runUser?`、`harness?`、`benchmark?`、`datasetVersion?`、`datasetSha256?`、`evaluationId?`、`caseId?`（字符串） | [生产者身份](../../packages/session/session-telemetry-autoeval/src/index.ts#L21-L35)随登记冻结；评测身份成对使用，用户标识按展示权限处理，不复制账户凭据。 | 区分轨迹分组身份、执行用户、数据版本和题目；不据此判得分或授权访问记忆。 | **关联**：用户、宿主及数据身份按信封分别传入；评测须同时有评测号与题号，普通运行禁止携带评测身份。[接收 175](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L175)、[接收 208](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L208)。 |
| Output 关联 · `previousRunId?`（字符串或 `null`） | 仅 `traceScope=session` 时反查本根非继承前缀中最近有交付依据的 Web 运行；显式 `null` 表示链首。 | 按真实前序衔接运行；字段缺失不等于链首，先后关系不是业务依赖。 | **关联**：仅手动会话范围接受前序；空值是链首，缺键兼容旧协议，引用本次或另一轨迹拒绝，前序未关闭则等待。[接收 245](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L245)、[接收 957](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L957)、[接收 1011](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1011)。 |
| Metadata · `version=1`、`traceScope?=session`、`traceUserIdSource?` | 后者是 `explicit`、`account-hour` 或 `hour-only`；[信封](../../packages/session/session-telemetry-autoeval/src/index.ts#L1408-L1431)使用 `trace_scope`、`trace_user_id_source`、`previous_run_id` 等下划线键，`protocol_version=2.0` 是传输版本。 | 根保留来源引用，意图不分配展示号；没有授权读本地意图时只列信封已有值，不倒推本地读回。 | **部分**：本地版本与身份来源可核，接收器识别 `trace_scope`，但未单列 `trace_user_id_source`，不能从用户名反推。[接收 127](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L127)、[接收 260](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L260)。 |

<a id="event-run-start"></a>
### `run/start` → 运行受理关联，不新增业务节点

**入口核对 · 仅作关联。** [接收 884](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L884)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)：开始只登记根。Web 第一交付必须是有时间的开始事件；Python 与原生起始载荷不同，均不分配独立节点号。

**位置与用途：** 运行根的受理证据。按上报所有者读取 [Python 服务](../../python/sdk/src/deepseek_harness/service.py#L2797-L2834)或[原生监控](../../packages/session/session-telemetry-autoeval/src/index.ts#L283-L296)，两路不是两次运行。服务来源为根会话加 `:service`，开始序号为 0，`final=false`。下表 `historyReplay`、`acceptedAt` 属于 Python 分支，不能要求原生分支补造。

| 关联职责与字段（类型） | 来源、采集时点与记录口径 | 设计：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input 关联 · `historyReplay`（布尔） | Python SDK 接收 run 后，取本次实际请求的历史导入设置；历史是否持久化、是否允许继续提问以 `debug/history-replay` 回执为准。 | 说明是否走历史处理分支，不能把请求采用这个模式解释成已经成功恢复。 | **关联**：Python 所有者记录是否导入历史；原生监控不用这个布尔量，重放放行另查回执。 |
| Output 关联 · `acceptedAt`（时间） | SDK 取 `_report_run_start` 生成的受理时刻；只有配置事件回调及事件地址才写，不从首次助手输出倒推。 | 说明何时受理并形成该条上报记录；不表示首步、首 token 或工具体已开始。 | **关联**：仅 Python 分支给受理时刻；根起始计时另取事件 `time`，两者都不是首次模型派发。[接收 2799](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2799)。 |
| Metadata 关联 · `traceKind`、`triggerKind`、服务来源与序号 | 取服务事件及上报信封；根追溯沿用 `trace_kind`、`trigger_kind` 等已校验身份。原生会话序号不用于定位服务事件。 | 区分普通运行与评测以及触发方式；运行、请求、会话、评测题和轨迹各有身份。 | **关联**：类型、触发和服务源坐标可由信封解析；Web 运行另核手动触发和传输号。[接收 235](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L235)、[接收 863](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L863)。 |
| Input 关联 · `data.deployment` 的 `historyMode`、`runtimeConfiguration?` | 取原生 `data.deployment`。`historyMode` 为 `native` 或 `continuum-active`；配置存在时 `version=1`，`memory` 含 `enabled`（布尔）、`mode`、`admission`、`executionAdmission`（枚举）、`historyRetainTokens`（整数或 `null`）。 | 解释启动时的记忆开关、接纳方式与历史预算；`null` 不是零。不能从这五项推出候选池、跨会话授权、Jev 状态或每步实际额度。 | **关联**：原生 `data.deployment` 保留历史模式和可选记忆配置；作为原始记录可查，[接收 2834](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2834) 未将它并入根回执。 |
| Metadata 关联 · `deployment.instanceId?`、`sourceCommit`、`artifactDigest`、`worktreeState`、`initializedRoute?` | [登记时读运行事实](../../packages/session/session-telemetry-autoeval/src/index.ts#L1380-L1406)及[配置摘要](../../packages/context/continuum/src/service.ts#L1391-L1404)。身份与摘要为字符串，未证实保留 `unverified`；工作树为 `clean/dirty/unknown`。路由含 `provider/model` 和可选 `outputBudget`（token）。 | 区分实际启动实例与本地源码。初始化路由不替代每次模型派发的路由；无运行事实不能声称部署同版。 | **部分**：原生记录有启动制品与初始路由，字段可缺或未证；根元数据 [写入 508](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L508) 未单列这些部署字段。 |
| Metadata 关联 · 原生 `SessionTelemetryRecord` 属性（`session.id/format_version/event.type/event.seq`、`session.cwd?/parent_id?/seed_length?`、`monitor.run_id/trigger_kind/root_session_id/source_phase/evidence_kind`） | [DSH 采集适配](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/capture.ts#L68-L144)从会话、原生协调器和运行上下文生成属性；[摘要请求视图](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/index.ts#L853-L870)另写 `monitor.evidence_kind=compaction-request`。`ledgerEnvelope?` 保留 `ignorable`、`surfaceOp`、`sourceEventSeqs`。 | 区分来源会话、父会话、种子长度、历史回放阶段、运行身份与摘要请求证据；这些都是采集层属性，不是事件 `data`，缺失时不能从正文反推。 | **部分**：采集包装可构造这些属性，但 `identityOf` 覆盖原生协调器属性时未保留 `model_name`、`thinking_effort`、`session.agent_preset`；`monitor` 的 `evidence_kind` 未进入正式根元数据。 |

<a id="event-run-end"></a>
### `run/end` → 收尾关联，不新建业务节点

**入口核对 · 仅作关联。** [接收 885](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L885)、[接收 945](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L945)：仅 `final=true` 且类型为 `run/end` 才按服务收尾。Python 可带回答、原因与错误，原生仅给状态。未闭合的普通输入不据此补成功；Web 校验末位置。

**触发与源码：** 服务来源的 `seq=1`、`final=true` 关闭一次运行。[Python 分支](../../python/sdk/src/deepseek_harness/service.py#L3310-L3350)要求 `monitor_owner=python`、回调和地址有效且未关闭，报告 `status`、`finish_reason`、`final_response` 与 `error`；[原生分支](../../packages/session/session-telemetry-autoeval/src/index.ts#L1022-L1041)及[恢复结尾](../../packages/session/session-telemetry-autoeval/src/index.ts#L607-L638)的结束载荷只给 `status`。后者只映射[根 Output](#trace-root) 的 `run_status`，不能补造回答、结束原因或成功评分。执行结果回调、轨迹受理、远端落库与官方评分分别核实。

<a id="unmapped-event-fallback-observation"></a>
### 未建模事件与会话头 → 保留来源，不转储面板

**入口核对 · 存在偏差。** [投影 1593](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1593)、[写入 3231](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3231)、[写入 4304](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4304)：真实会话头不等于普通事件。未建模事件仍以原始键命名、把整个 `data` 放 Input，可能附 Output，未写说明；裸 `session` 若进此路径也不会因 Output 为空而消失。

**核查范围：** 正常会话头不是业务事件。若扩展来料直接把 `type=session` 或未知键交给可见树，实际回退仍可能复制整个 `data`。这条路径不满足“仅保留来源”的要求；没有授权的字段不能借通用回退进入可见面板。

`session` 头提供会话、派生与历史来源种类等身份，不生成独立业务节点。未有字段契约的事件先保留在原日志或接收记录，回查其生产和投影归属；不把整个 `data`、事件键或运行结果状态直接拼成节点名。当前通用回退确可能这样展示，属于实现差距，不作为新字典的默认规则。

<a id="domain-model"></a>
## 轮次、请求与上下文

先看队列里等待什么，再核对步骤准入让哪些消息进入，最后从原生请求视图和助手结算核对模型实际收到和返回的内容。轮次和步骤提供查阅位置；它们的父子关系不等于源码调用关系，也不能证明请求已发出。

<a id="event-agent-inbox-spliced"></a>
### `agent/inbox/spliced` → `message_added`、`message_claimed`、`message_withdrawn`（目标名称）；现行撤回仍为 `message_claimed`

**入口核对 · 部分符合。** 新增与替换为根下 `message_added`；认领随步骤，撤回虽在根下且说明已区分，仍名 `message_claimed`。无变化不写，替换可同时标撤回。[投影 3048](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3048)，[写入 1831](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1831)、[写入 3451](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3451)，[inbox.ts 218](../../packages/core/agent-loop/src/inbox.ts#L218)。

**出现位置：** 到达、替换或撤回在会话记录区；认领放在消费它的步骤入口，有据可关联时与 `pre_step` 对照。**触发与源码：** [ReactLoopInbox.mutate](../../packages/core/agent-loop/src/inbox.ts#L198-L244) 提交归一化后的队列修改。无实际变化不写；有插入时展示 `message_added`，包括替换；仅移除且源码标记撤回时改用 `message_withdrawn`（当前仍称 `message_claimed`）；仅移除且非撤回是 `message_claimed`。不为一次替换伪造两条源事件。

**Metadata.description：** `message_added`：消息进入下一轮或下一步的待处理队列；同一次操作也有移除时，读移除位置与数量来识别替换。`message_claimed`：Agent 从指定队列取走待处理消息，是否通过本步准入另看 `pre_step`。`message_withdrawn`：指定队列中的消息在进入模型前被撤回，这次不是模型或步入口认领。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `target`（`next-turn` / `next-step`） | 提交时取 `data.target`。删除 Output 中对队列名的机械复述。 | 队列归属决定何时轮到这批消息；下一轮队列可开启新轮，下一步队列可延续当前轮。 | **部分**：Input 取 `target`；发生移除时 Output 的 `removed` 又复述队列名。 |
| Input · `start`（非负整数） | 投影建议：取归一化后的 `data.start`，从零开始。 | 在该队列的哪个位置修改，而不是步骤序号；和之前的队列版本一起确定实际移除或插入在哪里。 | **偏差**：源已将 `start` 限在队列范围内，Input 只选 `target`，看不出修改位置。 |
| Output · `messages`（有序对象列表） | `data.inserted[]` 按源顺序投影 `{messageId, role, content}`，另保留真人来源实际携带的 `source.entrypoint?`（`web/sdk`）；正文按可读内容块规则。无插入时不写空面板。 | 新增的待处理消息。之后能否进入请求仍由认领和准入决定；相同正文不足以判定为同一消息。 | **部分**：按 `inserted` 原序写 `messageId`、`role` 和正文，无插入省略；漏 `source.entrypoint`，附件多写白名单外的 `attachmentId`、`bytes`。[投影 2639](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2639)。 |
| Output · `removedCount`（非负整数） | 投影建议：取 `data.removedCount`，未提供只在已核实的原生归一化规则下按零用于重放；不在面板补造零。替换当前 `removed` 和固定 `note`。 | 与位置和上个队列版本合起来确定移走哪些消息；这不是一次模型调用的消息数。 | **部分**：正数转成 `removed` 句子并附固定 `note`；未保留数值键 `removedCount`，零或缺项均不写。 |
| Output · `canceled`（布尔） | 仅 `data.outcome=canceled` 时为 `true`；删除同义 `reason`。 | 原操作丢弃了队列中的消息，而非将它们交给下一步处理；替换旧项并插入新项时也可能成立。 | **部分**：只有 `outcome=canceled` 才写 `canceled=true`，另用 `reason` 复述撤回，替换亦如此。 |

**执行依据与缺口：** `sym-08768:method:mutate` 提供业务队列修改的可重放结果；须有同来源会话初态和连续前缀才能恢复前后队列。归一化位置不是原始实参，原生记录也不证明每次实时监听的调用、返回与副作用。

<a id="event-turn-start"></a>
### `turn/start` → `turn_start`

**入口核对 · 部分符合。** `turn_start` 是轮容器，标 `invoke_agent`；历史照建，拒绝或首批为空可无步骤。说明把预览当任务原文，未区分缺证和未调用。[投影 2969](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2969)，[写入 3570](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3570)，[agent.ts 440](../../packages/core/agent-loop/src/agent.ts#L440)。

**出现位置：** 会话记录表中的一轮；有步骤或其他子节点才展开。**触发与源码：** [ReactLoopAgent.turn](../../packages/core/agent-loop/src/agent.ts#L428-L464) 先写轮次再准备首步；合成历史可含同样的轮界，但未发起新调用。保留。

**Metadata.description：** Agent 开始处理一轮排队工作，可能还未创建任何步骤；有据时显示该轮首批准入中能回查的第一条消息，其余看子节点。`gen_ai.operation.name=invoke_agent`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `entering_message`（角色和可读内容对象） | 展示时使用同来源轮次内首个可核准入的 `enteredMessageIds`，按序取首个能回查的 `{role, content}`；缺证不按相邻消息填。 | 本轮待处理任务的入口预览；可能不是人直接发的，也不构成全请求。拒绝、取消或无可进入消息时，可以只有轮界而没有模型调用。 | **部分**：同来源按轮取首个能解析的准入项；索引按整批同 ID 后值覆盖，未验消息版本，跨批晚到不会回填已写轮首。 |

**执行依据与缺口：** `sym-08761:method:turn` 的轮次边界可见；`sym-08761:attribute:phase` 的全部更替、拒绝前的局部状态和相同轮次的并发调度不由轮界证明。

<a id="event-turn-pre-step"></a>
### `turn/pre-step` → `pre_step`

**入口核对 · 部分符合。** `pre_step` 与召回并列，无步骤时归轮；说明把获准当已发送。进入、拒绝、取消均有分支，写日志失败不改决定。[投影 3101](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3101)，[写入 3423](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3423)、[写入 3498](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3498)，[agent.ts 308](../../packages/core/agent-loop/src/agent.ts#L308)。

**出现位置：** 请求之前的步骤入口，与记忆召回容器同属步骤而不进召回容器；只有提议而未打开步骤时留在所属轮。**触发与源码：** [ReactLoopAgent.preStep](../../packages/core/agent-loop/src/agent.ts#L306-L368) 由 Agent 认领消息，再合并运行时上下文和监听决定；记录进入、拒绝或取消。这条日志写入失败不改变实际决定。保留。

**Metadata.description：** 本步先取到 Input 中的待处理消息，再按 Output 的准入结果决定哪些消息可用于组装请求；拒绝和取消不等于模型已调用，也不能把候选消息当作已发送输入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `claimed`（有序消息列表） | `_index_messages()` 按来源会话与 `claimedMessageIds` 解析；投影建议为每项保留 `messageId`、`role`、`content`，找不到原文保留同位置的显式缺证引用。源端确认空批须与未记录区分。 | 监听器看到的待处理队列批次，解释该步为何被唤起；候选可能被删除或被其他来源的消息补充。 | **部分**：按 `claimedMessageIds` 读消息索引，仅写角色和正文，不查收件箱插入项；缺项被跳过，原生空批与缺字段都省略，全部未解反写空列表。 |
| Output · `disposition`（`entered` / `rejected` / `cancelled`） | 取准入结算原生枚举，不从是否有模型结算反推。 | `entered` 允许按准入批组装；`rejected` 阻断；`cancelled` 停止准备。`entered` 仍可能因空批或随后的取消不派发。 | **符合**：直接保留 `disposition` 的 `entered`、`rejected` 或 `cancelled`，不按后续步骤推断。 |
| Output · `blocked_reason`（字符串） | 原生 `blockedReason` 真实存在时填，保留原文。 | 为什么本轮被阻断；不能把未给原因解释为任务不合法。 | **符合**：有 `blockedReason` 且非 `null` 时改名 `blocked_reason`，不由拒绝结果补造；若为空串也照写。 |
| Output · `enters`（有序可读消息或引用列表） | 按原生 `enteredMessageIds` 字面顺序取；未改正文按 `messageId` 引用 Input，新增消息解析全文，未解析只标缺证。当前把原列表下标写为 `claimedRef`，而 Input 会压缩缺证项，可能错位；投影建议改用稳定 ID 或保留槽位。 | 给出真正获准进入本步的消息顺序。并不包括所有历史输入，也不证明准入后成功派发。 | **部分**：按 `enteredMessageIds` 顺序写；新增项给正文，未解只给 ID。若首项未解，第二项仍引 `input.claimed[1]`，可越界；空批省略。 |
| Output · `changed_by_listener`（对象） | 取原生 `data.rewrite.addedMessageIds` 与 `removedMessageIds`，分别引用本节点已有消息；若未在面板出现，读回 ID 对应正文或标缺证。删除已有正文的副本。 | 给出默认批次被如何改写，帮助解释实际准入与最初认领为什么不同；不由净变化推断哪个监听器添加或移除。 | **部分**：`rewrite` 的增删转成 `added`、`removed`，重复正文；部分可解时丢未解项，整组无解才回退原 ID 列表。 |
| Output · `rejected_messages`（投影建议，有序引用列表） | 按原生 `rejectedMessageIds` 精确引用 `claimed`；只在源字段存在时写，不从全部已认领消息猜出。 | 能定位拒绝涉及哪些原始输入；不是某次模型判断的输入。 | **偏差**：拒绝时原生写 `rejectedMessageIds`，写入器未选取；仅见 `disposition` 和可能的原因。 |

**对照 DSH 与 APUS：** [DSH 的旧版对照](DSH/dsh_observation_source_objects.md#L1777-L1779)记录了不同的准入枚举和停止证据，不能直接复制到 APUS。[APUS 准入分支](../../packages/core/agent-loop/src/agent.ts#L306-L368)直接记录 `disposition`，`rejected` 的原因取 `blockedReason`，`entered` 才可读 `enteredMessageIds`。缺 `enteredMessageIds` 的拒绝或取消记录没有进入批次，不以 `[]` 伪装成已成功准入的空批。`turn_stopping` 的队列比较也必须取当次两份原生快照，不从同轮零散消息补造。

**对账反例：** 原生认领顺序是 `[m1, m2]`，只有 `m2` 有可回查正文。当前 `_pre_step_claimed()` 会省掉 `m1`，而 `_pre_step_outcome()` 仍可能按原数组生成 `input.claimed[1]`；该下标已无法定位可见列表。目标设计保留 `m1` 的缺证引用，并以同源 `messageId` 关联 `m2`，不会把 `m2` 当作第一条原生认领消息。此修订不改变现行写入器。

**执行依据与缺口：** `sym-08761:method:preStep` 关联队列批次与准入；有完整 ID 和正文时可重建本步候选到准入的有序变化。监听器各自的调用、返回、临时状态和确切副作用仍不可观测。

<a id="event-step-start"></a>
### `step/start` → `step_start`

**入口核对 · 部分符合。** `step_start` 在轮内开启步骤，标 `invoke_agent`；拒绝或首批为空不开步，合成历史也有步。说明将一步说成一次请求，未涵盖多尝试或未派发。[投影 3016](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3016)，[写入 3562](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3562)，[agent.ts 466](../../packages/core/agent-loop/src/agent.ts#L466)。

**出现位置：** 轮次内的步骤分组，包含输入组装、模型尝试与工具执行。**触发与源码：** [ReactLoopAgent.turn](../../packages/core/agent-loop/src/agent.ts#L447-L475) 通过准备且未提前结束才写开始；历史输入另有重放路径。保留，不从步骤开始推断请求已派发。

**Metadata.description：** 一次模型请求准备与可能的工具执行开始；首条准入消息有据时显示，没有新消息时查前步工具及本步请求，不据此判断上下文为空。`gen_ai.operation.name=invoke_agent`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `entering_message`（角色和可读内容对象） | 同来源和轮步精确匹配的准入 ID 中取首个可还原项，按原文投影；不使用较晚的同名消息补缺。 | 快速辨认继续执行的前提；后续步骤可能仅因前步提议或结果延续，空面板并不表示模型没收到历史。 | **部分**：按 `(turn, step)` 找首个可解的准入 ID，无则省略；`_index_messages` 同批后值覆盖前值，未限定该步适用版本。[写入 820](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L820)、[写入 859](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L859)。 |

**执行依据与缺口：** `sym-08761:method:step` 的外部进入点可见，但 `PreparedStep` 全值、后续有效配置及取消信号的即时状态不由边界可知。

<a id="event-step-end"></a>
### `step/end` → `step_end`

**入口核对 · 部分符合。** `step_end` 在步骤内标示展示结尾，未立即关闭同层容器。说明区分顺延和真实结束，但把合成回复也算入真实请求数。[投影 3031](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3031)，[写入 3204](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3204)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[写入 3585](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3585)，[repair.ts 159](../../packages/core/session/src/repair.ts#L159)。

**出现位置：** 本步骤的展示结尾；有精确归属的后置结算展示在它之前。**触发与源码：** [ReactLoopAgent.turn](../../packages/core/agent-loop/src/agent.ts#L464-L475) 在执行段 `finally` 写原生结尾；恢复也可补边界。保留。

**Metadata.description：** 本步执行段走到收尾，不保证成功；展示可等待已核对归属的异步结算，原生结束时点见 `source_time_ms`，不能拿展示顺延计算耗时。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `model_calls`（非负整数） | 写入器累加该步遍历到的 `assistant/message` 与 `assistant/attempt` 结算计数；设计不以聚合替代各结算，建议排除导入和补写并显式限为可观察结算。 | 便于判断本步出现几次可举证的模型结算；请求流启动前失败可能不产出助手结算，零不保证没有尝试。 | **部分**：从步首清零，两个助手事件均加一；未排除 `history_replay` 的合成回复，也不按派发核实。[history.ts 242](../../packages/sdk/server/src/history.ts#L242)。 |
| Output · `tool_calls`（非负整数） | 数本步骤顶层 `tool/call` 提议；不把 PTC 子调用也当作顶层调用。 | 表示模型提议过的工具数量；包含取消前未派发而补写的事件，不等于工具已执行。 | **符合**：仅按 `tool/call` 计提议，未累加 PTC 子派发；未派发的提议仍计入。 |
| Output · `failed_tools`（非负整数） | 现行写入器累加步内 `message.isError=true` 的 `tool/result`，计数分支不区分历史裁剪替换。目标只统计本步的实际结算，不把同一结果的替换重计，也不把缺结果当成功或失败。 | 是已观察到的失败或取消结算数，不是失败的工具体尝试数；要判断是否执行或重试，仍要查结果、调度和工具体证据。 | **部分**：`tool/result.message.isError=true` 即加一，不区分原结算、裁剪替换及恢复补写；无结果不计。 |
| Metadata · `display_order`（可选枚举） | 设计仅在本步有已核归属的异步结算被前移时标 `post_step_settlement_before_end`。 | 解释界面为什么这样排列；不改变原生 `step/end` 发生时间，也不表示异步任务已在原生结束前完成。 | **部分**：`causal_order` 比较整批重排前后序列；批内任一步发生后置重排，其他 `step_end` 也会带该标记。[写入 3060](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3060)、[写入 3587](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3587)。 |

**执行依据与缺口：** 此节点提供收尾顺序和可复核计数，不给 `step()` 返回值或未结算异步任务的对象版本。源序、展示顺序与因果关联需分别使用。

<a id="event-turn-stopping"></a>
### `turn/stopping` → `turn_stopping`

**入口核对 · 静态相符。** `turn_stopping` 在步后、轮末前说明队列净变化及继续或停止；可多次出现，监听后若已取消则不写。[投影 2996](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2996)、[投影 564](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L564)，[agent.ts 479](../../packages/core/agent-loop/src/agent.ts#L479)。

**出现位置：** 轮次内考虑停止的步骤之后、`turn_end` 之前；可重复。**触发与源码：** [ReactLoopAgent.turn](../../packages/core/agent-loop/src/agent.ts#L476-L489) 在已有结束候选且下一步队列空时串行调用监听器；监听期间取消可不写。保留。

**Metadata.description：** 比较停止监听器调用前和调用后的下一步队列；两份有序快照相异，说明监听器改变了下一步，`outcome` 给出这次是停止还是继续。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `nextStepBefore`（有序消息引用列表或空状态） | 取串行派发前的 `data.nextStepBefore`；源端确认空时可用 `{status: "none", count: 0}`，缺证不显示空。 | 停止判断的前提；按消息 ID 引用本来源队列。正常分支从空队列开始。 | **符合**：派发前列表按序保留，空列表转 `status=none`、`count=0`；缺列表不补空。[投影 242](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L242)。 |
| Output · `nextStepAfter`（有序消息引用列表或空状态） | 取监听完成后的 `data.nextStepAfter`；空与缺失同 Input。 | 实际剩下的下一步工作，决定当轮是否继续；ID 顺序变化也可构成差异。 | **符合**：派发后列表保留原序，确认空才写 `status=none`、`count=0`，缺列表省略。 |
| Output · `outcome`（`continue` / `stop`） | 取原生结算，`continue` 对应派发后队列非空。 | 说明 Agent 是否准备继续一步，而不是整轮成功、已刷盘或后台工作已完成。 | **符合**：沿用源 `outcome`，监听后队列非空为 `continue`，空为 `stop`。 |
| Output · `changed`（布尔） | 仅两份有效列表都存在时逐项按序比较，保留 `false`。 | 快速说明监听期间的净效果；不把相同快照解释为从未修改过，也不能据此定位具体监听器。 | **符合**：两端都是列表才按序比较，含相等时的 `false`；反映净差异，不证明中间未改。 |

**执行依据与缺口：** 队列快照可证明净变化、给出控制依赖；队列在两次读之间的全部版本及各监听器参数、返回值仍无记录。

<a id="event-turn-end"></a>
### `turn/end` → `turn_end`

**入口核对 · 部分符合。** `turn_end` 在轮内收尾，说明区分原生时点与后置结算。正常、阻断、出错、取消和补写都保留 `reason`，阻断详情漏写。[投影 2984](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2984)、[投影 477](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L477)，[写入 3053](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3053)，[agent.ts 512](../../packages/core/agent-loop/src/agent.ts#L512)。

**出现位置：** 轮次及精确归属该轮的后置结算之后，是轮次展示结尾。**触发与源码：** [ReactLoopAgent.turn](../../packages/core/agent-loop/src/agent.ts#L469-L518) 在离开循环时写结束原因；历史修复和分支补边界不能当作本次停止。保留。

**Metadata.description：** 本轮到此收尾，按 `reason` 区分正常、达到输出上限、阻断、取消和失败；真实结束时间看原生事件，缺了后置结算不能假称已完成。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `reason`（带 `kind` 的对象） | 取源端结构化原因，保留 `aborted` 的取消来源或 `error` 的错误结构；缺字段不编成功。 | 说明循环为何退出。出现输出上限后普通步骤完成不会将其覆盖；具体拒绝、取消和失败仍按真实出口解释。 | **符合**：原样保留 `reason`，包括取消来源、失败结构、`max-tokens` 和修复的 `interrupted`、`forked`；缺值不推成功。 |
| Output · `blocked_reason`（字符串） | 投影建议：仅原生 `reason.kind=blocked` 且 `blockedReason` 存在时取原文。 | 解释哪个准入条件阻断本轮，不等于模型拒绝回答。 | **偏差**：`reason.kind=blocked` 时另存的 `blockedReason` 未投影，不能用其他节点的原因替代。 |

**执行依据与缺口：** 可核对该轮离开条件；不证明新的轮次是否随后因待办出现，也不提供内部 `this.phase.abort`、`wakeRequested` 重置和调用返回值的完整轨迹。

<a id="event-system-message"></a>
### `system/message` → `system_prompt`

**入口核对 · 存在偏差。** `system_prompt` 随当前步骤显示，首版未移到轮首。说明仅讲指令用途；追加、替换、清除未区分，历史占位和清除均可无正文。[投影 3150](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3150)、[投影 942](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L942)，[写入 4365](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4365)，[runtime-context.ts 131](../../packages/core/agent-loop/src/runtime-context.ts#L131)。

**出现位置：** 首次生效提示位于所属请求的轮首，其余更新在请求步骤内；附加提示历史未加载时只显示已知文本。**触发与源码：** [ReactLoopAgent.step](../../packages/core/agent-loop/src/agent.ts#L545-L559) 把系统提示投影提交到消息表面；新系列或不支持历史更新时可替换，支持时可追加更新。保留节点，按规范迁移当前 Output 到 Input。

**Metadata.description：** 运行时为这次请求准备的系统指令；追加、替换和清除须按该事件的表面操作判断，只有配对请求视图能确认该次实际发送的有效提示。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `content`（可读内容块列表） | 投影建议：原读取 `data.message.content` 的规则不变，从 Output 迁入 Input；正文全量，非文本按统一白名单。 | 运行时送入消息表面的身份说明、行为要求与限制，可能影响模型后续决策；不是用户问题，也不是提供方调用的原始请求。 | **偏差**：非空 `message.content` 经可读块转换放在 Output，Input 未选正文；空数组不产出正文。 |
| Input · `surface_op`（原生表面操作） | 投影建议：存在时从信封 `surfaceOp` 选取其判别值与要求的真实来源引用，不转储整条信封。显式清除与空占位须由原生证据区分。 | 说明此提示是累计更新还是替换生效内容，影响重建下一请求的提示版本；不能用后来快照补当时的版本。 | **偏差**：信封有 `surfaceOp` 和替换时的 `sourceEventSeqs`，Input 均未取，无法分清清除、追加和替换。 |

**执行依据与缺口：** 可以检查记录中系统正文版本及有效引用；`SystemPromptProjection.project()` 执行时用到的程序状态、未提交分支和真实发送尚需其他证据。本节点不另写独立 Output。

<a id="event-developer-message"></a>
### `developer/message` → `developer_message`

**入口核对 · 部分符合。** `developer_message` 位于请求头之后、助手之前；说明泛称补充指令，未解释工具增删。仅差集非空写消息，只有新增才带头引用。[投影 3161](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3161)、[投影 946](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L946)，[agent.ts 812](../../packages/core/agent-loop/src/agent.ts#L812)。

**出现位置：** 步骤内的请求分隔与助手结果之前；与同时发生的系统提示更新相邻，不把两条源事件混为一条。**触发与源码：** [ReactLoopAgent.buildRequest](../../packages/core/agent-loop/src/agent.ts#L795-L825) 比较生效请求头及工具集合，在目录增删符合更新条件时追加该消息。保留。

**Metadata.description：** 模型请求组装时补充的开发者层指令或工具增删；新增定义按这条消息引用的请求头核对，不从当前目录补旧定义。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `content`（可读内容块列表） | 原生 `data.message.content`，按顺序投影；全量文本，工具增删块在面板仅保留允许的标识字段。 | 指令或目录增量可以改变后续有效工具与约束；工具新增并不表示已调用它。 | **符合**：按序转换 `message.content`，文本保留全文，增删块保留类型并将 `toolName` 写作 `name`。[投影 2646](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2646)。 |
| Output · `headerSeq`（整数引用） | 投影建议：只在 `data.headerSeq` 存在且指向同来源 `request/header` 时用作当时定义引用，无法核实不改指邻近快照。 | 从这个请求头找新增工具的实际定义。关联不可验证时不能证明当次工具参数或目录已经按所见生效。 | **偏差**：新增工具时存在 `data.headerSeq`，未展示或核验其指向；仅移除时源本就不带此项。 |
| Output · `source.kind`、`source.entrypoint?`（条件字段） | 从 `data.message.source` 读取。[主循环的目录变更](../../packages/core/agent-loop/src/agent.ts#L812-L825)实际为 `tool-registry`，不填 `entrypoint`。 | 共享消息类型允许 `user` 来源，但不能把同一轮真人的提交渠道标在开发者指令上。 | **偏差**：未读 `message.source`；目录变更实际为 `tool-registry`，不应有 `entrypoint`。共享类型允许的其他来源也未投影。 |

**执行依据与缺口：** 记录的是提交到消息历史的增量，不包含工具目录比较函数的所有中间值和调用入参。是否发给模型必须核对已配对请求。

<a id="event-user-message"></a>
### `user/message` → 消息提交或上下文注入节点

**入口核对 · 部分符合。** `user_question` 等随轮步展示，历史、召回和检查点另分支；先按文本拆分可误判真人来源。37 个共享来源值中 21 个有固定名，16 个动态命名，不代表均实发。[投影 4499](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4499)、[投影 2747](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2747)，[写入 3856](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3856)，[agent.ts 557](../../packages/core/agent-loop/src/agent.ts#L557)。

**出现位置：** 轮次与请求步骤内，排在请求分隔和助手输出前；导入显示在自己的历史轮次，只有证据明确的召回正文进入同一次 `memory_recall`。**触发与源码：** [ReactLoopAgent.step](../../packages/core/agent-loop/src/agent.ts#L545-L559) 在首个尝试将准入消息提交；[commitCompactionBody](../../packages/compaction/compaction-basic/src/region.ts#L576-L603) 也可追加替换检查点。

**Metadata.description：** 历史导入不是重新投递真人输入。保留各已知来源节点；未登记的非用户来源，目标设计用固定 `injected_message`，现行却拼成 `injected_message_<来源>`，把动态来源值写进基础名称，违反[命名规范](../../../../AutoEval/AGENTS.md#二命名规范)，也拆散了按节点聚合。来源完全缺失时现行仍归 `user_question`，会把来源不明的注入读成真人提问；目标设计改用 `message_context` 并标缺证。**现行兼容拆分**在来源判断前匹配 `Question:` 等模板标记，因此一份含该标记的运行时注入会被拆成 `history` 和 `user_question`；设计上只在有模板证据时拆，不能仅因引用正文里含标记就把运行时注入变成真人问题。

| 来源或分支 | 节点 | Metadata.description | 当前实现与判定 |
|---|---|---|---|
| `source.kind=user`，非已标记历史重放 | `user_question` | 这是按用户来源提交的本轮材料，可能由委派入口构造，不能只按角色判定是人亲自输入的原文；是否被实际发送仍查对应模型请求。 | **部分**：未命中模板时为 `user_question`。说明断言真人发出，但子代理初始任务也用 `kind=user`。[subagent-in-process-driver 181](../../packages/subagent/subagent-in-process-driver/src/index.ts#L181)。 |
| `source.kind=user`，`history_replay` | `history_user_message` | 这是重放的既有用户消息，归历史轮步；不计作本次输入或新的准入。 | **部分**：正常为 `history_user_message`，说明排除再次准入；标记文本先被拆分，绕开 `history_replay`。[投影 4505](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4505)、[投影 4567](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4567)。 |
| 有据的历史和当前问题模板 | `history` | 这部分是随请求附带的历史材料，不是本轮新增的提问；保留其在原消息中的顺序。 | **部分**：`history` 主节点仍输出整条消息，未用分出的历史片段；仅凭双换行后的 `Current Date:` 或 `Question:` 即拆，不核模板和来源。 |
| 同一模板的当前问题片段 | `user_question` | 这是同一条模板消息中单列的当前问题，和历史片段共享源消息，不是新追加了一条消息。 | **偏差**：附加 `user_question` 只写去空白和答案后缀的字符串，空时用节点名占位；共享源序号和时间，但无 `messageId`、来源或重放标记。[写入 3856](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3856)、[写入 3904](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3904)。 |
| `agent-instructions` | `agent_instructions` | 工作区指令在请求前加入，说明该项目希望模型遵守的要求；它不来自用户本轮输入。 | **部分**：`agent_instructions` 说明工作区来源；Input 另列 `instruction_files`，与 Output 的 `source.changes` 路径重复。[写入 4580](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4580)。 |
| `skill-catalog` | `skill_catalog` | 请求上下文收到可用技能目录，供模型决定是否使用；列入目录不等于装载正文。 | **符合**：未触发模板时 `skill_catalog` 说明可用目录而非正文，`source` 保留条目及更新标记。[tool-skill 278](../../packages/skill/tool-skill/src/index.ts#L278)、[tool-skill 311](../../packages/skill/tool-skill/src/index.ts#L311)。 |
| `skill-invocation` | `skill_invocation` | 已载入的技能正文作为请求上下文加入；正文用于约束后续操作，不是新的用户问题。 | **部分**：`skill_invocation` 指明已加载正文；`source.name` 和 Input 的 `skill` 重复，提交不证明已送达。[写入 4577](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4577)。 |
| `runtime-context` | `runtime_context` | 请求准备时加入环境快照，说明工作区和当时适用的操作条件；不证明模型已经按其中规则执行。 | **部分**：`runtime_context` 可表示新快照或清除，说明只谈快照；有段落差异时 `replaced_snapshot` 又复制 `source.change`。[runtime-context.ts 207](../../packages/core/agent-loop/src/runtime-context.ts#L207)，[写入 4593](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4593)。 |
| `source.kind=continuum-memory` | `memory_result` | 本次召回生成的正文进入待用上下文；按决策所引用的消息身份归组，是否实际发送另查请求视图。 | **部分**：`memory_result` 用决策的 `resultMessageId` 找 `recallId`；同 ID 映射后值覆盖，缺映射仍可沿用开放召回组或新建无身份组。[写入 2818](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2818)、[写入 3312](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3312)、[写入 3349](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3349)。 |
| `source.kind=continuum-work`、`form=notice` | `work_notice`（目标名称） | 这是记忆模块补入的查证或收尾提示。用 `source.summary` 识别用途，按消息 ID 核对入选请求；它不是用户提问、检索结果或新的判定调用。 | **偏差**：七类工作提示均无专名，通常显示 `injected_message_continuum-work`；说明误指 Input，`summary` 实在 Output。准备提示不证明已获准入选。[投影 4623](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4623)，[lookup-budget.ts 290](../../packages/context/continuum/src/lookup-budget.ts#L290)、[lookup-budget.ts 353](../../packages/context/continuum/src/lookup-budget.ts#L353)。 |
| `system3-supervision` | `supervision_advice` | 监督规则发现某类行为达到阈值后注入的提醒；它不是用户输入，也不证明提醒已经改变后续行为。 | **部分**：`supervision_advice` 保留 `source.rule`；说明仅谈行为达阈值，`missing-evidence` 还可由未验证的修改或剩余时间触发。[process-supervision.ts 329](../../packages/experimental/system3/src/process-supervision.ts#L329)、[process-supervision.ts 350](../../packages/experimental/system3/src/process-supervision.ts#L350)。 |
| `model-selection` | `model_selection_context` | 模型选择结果作为上下文注入，说明本轮由哪个模型执行；选路结果另见 `model_selection`，两处不互相替代。 | **部分**：`model_selection_context` 是切换通知，`summary` 给前后路由；说明称已由该模型执行，超出通知证据。[model-selection.ts 47](../../packages/core/agent/src/model-selection.ts#L47)。 |
| `ptc-mode` | `ptc_mode_context` | 程序化工具可把子调用的图片或替代提示加入上下文；实际执行身份仍须核对子调用的原生记录。 | **偏差**：名为 `ptc_mode_context`，说明却称模式介绍；实际可转交子调用图片或外存后的替代内容。[ptc.ts 649](../../packages/core/tools/src/ptc.ts#L649)，[spill-policy 171](../../packages/spill/spill-policy/src/index.ts#L171)。 |
| `tool-registry` | `tool_registry_context` | 兼容来料中的工具注册表说明被注入；它是登记事实，不是某次调用或准入结论。 | **不适用**：兼容消息映为 `tool_registry_context`；当前目录增删写 `developer/message`，不能从共享来源枚举认定还发了用户消息。[agent.ts 820](../../packages/core/agent-loop/src/agent.ts#L820)。 |
| `compact-checkpoint` | `compaction_checkpoint` | 压缩后留下的断点摘要代替被裁掉的历史；它不还原被省略的原文。 | **符合**：`compaction_checkpoint` 说明以摘要替代历史，`source.compactionId` 可查事务；匹配模板时另走拆分。[region.ts 593](../../packages/compaction/compaction-basic/src/region.ts#L593)。 |
| `reflex-memory` | `reflex_memory_message` | 监督或恢复路径补入先前材料，帮助模型恢复上下文；它不是用户重说了一次。 | **符合**：`reflex_memory_message` 标识恢复提示，不当作真人新问题。[reflex-context.ts 310](../../packages/experimental/system3/src/reflex-context.ts#L310)、[reflex-context.ts 380](../../packages/experimental/system3/src/reflex-context.ts#L380)。 |
| `time-context` | `time_context` | 当前日期或时间被补入请求，为按日期解释任务提供共同基准；不视为用户指令。 | **符合**：`time_context` 标识时间快照，保留 `source.sections`，不当作真人指令。[time-context 219](../../packages/context/time-context/src/index.ts#L219)。 |
| `tmux-context` | `tmux_context` | 已记录的终端会话状态被加入请求，为后续终端操作提供背景；不是新启动命令。 | **符合**：`tmux_context` 标识终端位置快照，不当作新命令。[tmux-context 267](../../packages/context/tmux-context/src/index.ts#L267)。 |
| `session-reference` | `session_reference` | 请求引用另一段会话的材料；本条是引用内容，不代表重跑该会话。 | **符合**：`session_reference` 说明跨会话引用，`source.references` 保留被引对象，不表示重跑。[session-reference 341](../../packages/context/session-reference/src/index.ts#L341)。 |
| `schedule` | `scheduled_message` | 先前排定的任务到点后成为本轮消息；不应归给此刻的用户操作，也不证明宿主会新写 `schedule/change`。 | **符合**：`scheduled_message` 说明此前排定任务到时触发，不据此生成日程变更。[runtime.ts 134](../../packages/schedule/schedule/src/runtime.ts#L134)。 |
| `webhook` | `webhook_message` | 外部通知进入待处理上下文；消息到达不代表业务已经处理。 | **符合**：`webhook_message` 区分外部通知和用户输入，`source` 带投递、规则及提供方信息。[session.ts 163](../../packages/webhook/webhook/src/session.ts#L163)。 |
| `team-message` | `team_message_received` | 其他成员发送的消息已提交到当前 Agent 的可用历史；与队列送达、接收确认和实际派发分别核对。 | **部分**：`team_message_received` 名称匹配；说明称发件人和正文见 Input，实际在 Output 的 `source` 和 `content`。[mailbox.ts 241](../../packages/experimental/agent-team/src/mailbox.ts#L241)，[投影 2796](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2796)。 |
| `system3-delegation` | `delegation_instruction` | 本轮接手委派时加入执行说明，指出应处理的任务；加入说明不是委派完成。 | **符合**：`delegation_instruction` 说明接手任务，`source` 保留请求、候选与工具，不指代完成。[delegation.ts 64](../../packages/experimental/system3/src/delegation.ts#L64)。 |
| `system3-goal-delegation` | `goal_delegation_instruction` | 目标委派的执行说明成为当前上下文；它约束目标范围，但不是任务验收。 | **符合**：`goal_delegation_instruction` 区分目标委派指令与验收结果，两处构造走同一映射。[goal-entry-routing.ts 87](../../packages/experimental/system3/src/goal-entry-routing.ts#L87)、[goal-entry-routing.ts 138](../../packages/experimental/system3/src/goal-entry-routing.ts#L138)。 |
| `system3-prefetch` | `prefetch_context` | 预取材料进入待用上下文，以便模型参考；不能据此称已读过所有候选材料。 | **符合**：`prefetch_context` 标明预取材料来源，`source.items` 随正文保留，不据此判定采纳。[prefetch.ts 324](../../packages/experimental/system3/src/prefetch.ts#L324)。 |
| `system3-supervision` | `supervision_advice` | 监督路径补入建议，指出可改用的执行方式；是否采纳需看后续请求和执行。 | **部分**：`supervision_advice` 只说明阈值，未区分限时提醒、缺验证和行为建议；不能认定已采纳。 |
| `model-selection` | `model_selection_context` | 用户角色的上下文说明当时的模型选择；模型实际采用的路由须看派发和结算。 | **部分**：同一 `model_selection_context` 映射。切换通知不能证明实际派发所用模型。 |
| `ptc-mode` | `ptc_mode_context` | 同一来源也可承载转存后的提示；原图是否可得须查对应附件或存储回执。 | **偏差**：同一 `ptc_mode_context` 映射。子调用图片和外存提示不等于模式说明。 |
| `tool-registry` | `tool_registry_context` | 兼容来料可含工具注册说明；模型可用的实际工具还须看本次请求工具定义。 | **不适用**：兼容来源可投影；本版目录增删写开发者消息，不能由用户角色推断可用工具。 |
| `compact-checkpoint` | `compaction_checkpoint` | 压缩生成的检查点以摘要替换旧表面；它不是新增用户输入，不删除底层原生历史。 | **符合**：同一 `compaction_checkpoint` 映射；替换改变表面，不删除历史，未单列替换动作。 |
| 有 `source.kind` 但未登记 | `injected_message` | 来源未得到专用说明，以 Output 的原生来源为准；不把它当真人发言。 | **偏差**：动态拼接 `injected_message_` 与来源。除工作提示，还覆盖 `agent-message`、`subagent-settled`、`goal`、`tool-goal`、`tool-jobs`、`plan-mode`、`repeat-tool-reminder`、`user-approval`、`hooks-claude-code`、`hooks-codex`、`cordis-host-runner`；另有标题请求的 `dsh-session-title-llm` 及其他角色的 `model`、`system-prompt`、`tool`，后三者不据枚举推定用户提交。[投影 4623](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4623)。 |
| 没有可核实的来源 | `message_context` | 当前只能核对已记录的消息内容，无法判断是用户亲自输入还是框架补入。 | **偏差**：原生要求 `source`；兼容缺来源且未触发拆分时仍称 `user_question` 并断言真人输入，未标缺证。[投影 4637](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4637)。 |

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `content`（有序可读内容块） | 消息提交时的 `data.content` 及其原始块顺序。分段节点仅写自己的原始片段；模板标题、日期和提示后缀不能凭字符串猜测，也不把视图解析结果当请求原文。 | 在请求前可核对真人消息、历史或注入的实际正文。正文可能影响模型回答，却不证明已发送、注意到或采纳。 | **部分**：通常保留全文和块序，但附件额外写 `attachmentId`、`bytes`；拆分后主节点仍含问题，附加节点只写加工过的文字。[投影 926](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L926)、[投影 2639](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2639)。 |
| Output · `messageId`（字符串） | 原生 `data.id`；历史兼容若嵌在 `data.message.id`，只能在真实存在时取。模板两片段共享同一消息 ID、源序号和事件时间，节点序号不同。 | 与收件箱、准入和其他业务事实相连。ID 表示消息实体，不是对该消息的每一次读取。 | **部分**：普通节点优先取兼容 `message.id`，再取 `data.id`；拆分附加节点没有 `messageId`。[投影 936](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L936)，[写入 3904](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3904)。 |
| Output · `source`（带种类的对象） | 现行投影直接取 `data.source`；设计保留 `kind` 及该类型有证据的业务成员，如工作区指令变更、技能身份、团队消息来源或会话引用。投影建议：筛除与业务无关的内部字段，敏感绑定不复制。 | 区分消息由谁补入、为何补入；不同来源可使模型走不同分支。缺失不填 `user`；不能把来源写入基础名称。 | **部分**：主节点直接复制顶层 `source`，未按来源筛选业务成员；缺失时不补对象，名称却可能误判真人。[投影 939](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L939)。 |
| Output · `source.entrypoint?`（`web` 或 `sdk`） | 只在 `kind=user` 且原文携带时展示；来源为 [Web 提交](../../packages/api/session-controller/src/commands.ts#L379)或 [SDK 提交](../../packages/sdk/server/src/server.ts#L2082)。同一字段出现在收件箱、开发者消息或标题请求的嵌套来源时，只描述那条被引用消息。 | 同一会话可以从两个入口继续。缺值、导入或其他 `kind` 不借运行名推断；不能把 SDK 入口等同于评测。 | **部分**：Web、SDK 提交的 `entrypoint` 随原 `source` 保留，未推断缺值，也未按 `kind` 筛选；分段附加节点丢来源。[commands.ts 379](../../packages/api/session-controller/src/commands.ts#L379)，[server.ts 2082](../../packages/sdk/server/src/server.ts#L2082)。 |
| Output · `source.form`、`source.summary`、`source.version`、`source.recordIds`（按来源互斥） | [召回消息](../../packages/context/continuum/src/context.ts#L3583-L3588)是 `recall`、版本 1、实际记录 ID 列表；[工作提示](../../packages/context/continuum/src/context.ts#L66-L83)是 `notice` 和摘要字符串。`content` 保留可展示的实际正文。 | 记录 ID 不替代摘录位置，也不是 `recallId`。提示按下文解读，不因同一材料被多次引用而计作多份独立证据。 | **符合**：主节点按 `source` 区分 `recall` 的版本 1 和 `recordIds`、`notice` 的 `summary`，不另造召回 ID。[context.ts 3579](../../packages/context/continuum/src/context.ts#L3585)，[evidence-use.ts 265](../../packages/context/continuum/src/evidence-use.ts#L298)。 |

**工作提示的读法。** [任务检查](../../packages/context/continuum/src/work-context.ts#L501-L530)和[工作判断](../../packages/context/continuum/src/work-context.ts#L560-L618)可产生 `Task progress check` 或 `Work evidence to check`；[行动前复核](../../packages/context/continuum/src/context.ts#L1120-L1175)可产生 `Check before acting`。[来源日期](../../packages/context/continuum/src/context.ts#L2648-L2700)与[证据引用](../../packages/context/continuum/src/evidence-use.ts#L179-L302)分别标为 `Source dates`、`Evidence references`，后者绑定有效原文和工具调用，重复引用不是新的佐证。`Incomplete history` 与 `Missing visible answer` 见[主动补查](#memory-lookup)。提示写入与派发是两件事；权限失效、依赖不齐或放不下时，不能把预备提示算入实际输入。

**执行依据与缺口：** 用户消息版本可按 `(来源会话, messageId, 源序号及原生替换关系)` 精确追溯；召回按 `resultMessageId` 及已证明的 `recallId` 归组，不能按邻接。消息提交、配对请求和后续模型行为是三项不同证据；本记录不包含注入创建者的完整实参或内部变化。

<a id="event-request-header"></a>
### `request/header` → `llm_config`

**入口核对 · 部分符合。** 步骤内 `llm_config` 说明冻结配置、不发起推理；初建、恢复、变化和新系列可写，稳定时不写。说明误从 `config.tools` 数工具，实际为 `header.tools`。[投影 3171](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3171)、[投影 1612](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1612)，[agent.ts 778](../../packages/core/agent-loop/src/agent.ts#L778)。

**出现位置：** 步骤的模型请求组装区；读取配对调用的实际输入时可核对生效配置，不从最新快照回填早期调用。**触发与源码：** [ReactLoopAgent.buildRequest](../../packages/core/agent-loop/src/agent.ts#L761-L814) 按初始、恢复、配置变化或新系列分支写请求头；稳定重复的配置不要求重写。保留。

**Metadata.description：** 请求派发前冻结当时的路由配置、适配默认值和工具定义，并标明为何写入这份快照；看到快照不等于请求已发出。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `omittedSections`（对象列表） | 取源 `[{name, reason: "empty"}]`，仅实际存在非空记录时写。 | 组装阶段因内容为空而未渲染的段落，解释为什么这份请求中没有该段；不表示原始段落未声明。 | **符合**：从 `omittedSections` 取非空原列表，保留段名和 `reason=empty`；无省略项不写。[写入 4382](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4382)、[写入 4619](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4619)。 |
| Output · `header`（请求头对象） | 取 `data.header` 生效快照：`config`（提供方、模型、输出上限、温度、停止条件、推理配置等以在场字段为准）、`adapterDefaults`、`tools`。保留语义空工具参数，按协议未指定不补默认；无关凭据不写。 | 规定后续请求使用什么模型选项与工具架构；适配器默认值不是请求监听器刚作出的修改，也不能用它填入原生请求未记的值。 | **符合**：Output 取 `header`，含配置及在场的适配默认值、工具定义；不会把 `properties={}` 改成无参数提示。[投影 1612](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1612)，[写入 3596](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3596)。 |
| Output · `reason`（枚举） | 取 `initial`、`resume`、`change` 或 `series`，不靠快照时间推定。 | 显示写头是初建、恢复、配置有变或新系列；解释后续准备依据哪个配置版本。 | **符合**：直接取 `reason`；首写按是否有旧头分 `initial` 和 `resume`，配置变化为 `change`，仅开系列为 `series`。 |
| Output · `startsSeries`（布尔） | 投影建议：仅原生明确为 `true` 时记录。 | 是否开启新的请求系列，与写头原因是不同判断；新系列可改变已有提示的延续方式。 | **偏差**：初建、恢复或变化可带 `startsSeries=true`，未展示；仅 `reason=series` 时原生不再重复该标志。 |
| Output · `configRewrites`（有序对象列表） | 投影建议：取源 `field`、`before`、`after`，只保留原生记录且允许呈现的配置值；值缺失与显式 `null` 分开。 | 比较请求监听器改写前后的有效字段，说明为何派发所用路由、上限或其他选项可能不同于初始配置；不能由净差异定位单个监听器。 | **偏差**：原生按固定字段序记录净改写，省略未定义的 `before` 或 `after`；`configRewrites` 未入面板。[agent.ts 87](../../packages/core/agent-loop/src/agent.ts#L87)、[agent.ts 788](../../packages/core/agent-loop/src/agent.ts#L788)。 |

**执行依据与缺口：** `sym-08761:method:buildRequest` 能提供请求头的已提交版本和可核净改写，不能给出监听程序的全过程或提供方实际接收的完整参数。

<a id="event-request-context"></a>
### `request/context` → `prompt_assembly`

**入口核对 · 部分符合。** `prompt_assembly` 在步骤内组装时写；路由、窗口、更新方式变化才增记，单改段落或工具不触发。说明把组装路由与目录说成已发送。[投影 3197](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3197)、[投影 1092](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1092)，[agent.ts 842](../../packages/core/agent-loop/src/agent.ts#L842)。

**出现位置：** 步骤中请求分隔行之前，与系统提示和工具上下文一起解释装配。**触发与源码：** [ReactLoopAgent.buildRequest](../../packages/core/agent-loop/src/agent.ts#L815-L848) 在生效路由、窗口或系统提示更新方式变化时记组装上下文，不是一请求一条。保留；合并现行重复的 `tool_instructions`、`other_sections` 与 `composition` 展示。

**Metadata.description：** 显示组装时的路由、窗口与实际纳入的提示词段落；段落名和工具目录摘要用于核对配置，不代表已派发或含完整请求正文。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `provider`、`model`（各字符串） | 组装时各取同名原生字段。 | `provider` 指选择的提供方入口，`model` 指所选模型；二者共同决定可用接口能力和适配方式。派发成功不是它们的证据内容。 | **符合**：从本次组装分别取 `provider`、`model`，不从后续回复补填。 |
| Output · `context_window`（正整数 token） | 取 `contextWindow`，没有原值就不估算上限。 | 组装采用的输入输出合计窗口；空间不足时解释为什么后来可能压缩或调整输入，而非已消耗的 token。 | **符合**：`contextWindow` 有值才改名 `context_window`，不估算缺值。 |
| Output · `composition`（按用途分组的段落名） | 从 `sections[].name` 派生：`harness` 为身份、`deployment` 为部署角色、`tool` 为工具说明、`mcp-resource-servers` 为资源说明，其余保留来源；同组保持源序。投影建议：增加原序 `sections` 仅在需按顺序核对时，以不重复全量名称的引用式组织。 | 可辨认提示从哪些部分组装；组内或组间重排可能改变呈现顺序，但分组不能当作提示词原文或原始总序。 | **部分**：按冒号前缀分为 `identity`、`persona`、`tool_instructions`、`mcp` 或原前缀；组内有序，但工具及其他组又平铺一份，空段落写空对象。 |
| Output · `systemPromptUpdate`（`in-history`） | 投影建议：源存在才按原值写，缺失不反推确切适配器策略。 | 指该路由支持将更新写进历史；影响系统提示使用追加更新还是重建版本。 | **偏差**：源可录 `systemPromptUpdate=in-history`，比较时也使用，Output 未取。 |
| Output · `toolSchemaDigest`（字符串） | 取组装时源摘要；可按对应版本的工具集合校验，不拼后来目录。 | 标识工具定义集合的版本，帮助发现同名工具参数变了；摘要不可逆，完整定义必须查原生请求或已核的头。 | **符合**：按原键保留 `toolSchemaDigest`；源为当次工具集合的摘要，未用后续目录重算。 |

**执行依据与缺口：** 可证明部分组装结果、触发上下文，不证明每次请求都经过同一阶段或全部组装函数的输入输出。源码段名不是提示文本。

<a id="event-llm-dispatch"></a>
### `llm/dispatch` → 仅请求关联，不建节点

**入口核对 · 仅作关联。** 仅建派发索引，不建节点或独立说明。只录受监控主循环流，追加失败仍继续。按来源、派发号、轮步及前缀核对，不证网络送达。[投影 135](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135)，[写入 2976](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2976)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)，[request-dispatch.ts 174](../../packages/session-query/session-query/src/request-dispatch.ts#L174)。

**出现位置：** 原生会话日志中，在请求前缀与助手结算之间；使用生成记录检查器查看对应输入。**触发与源码：** [installRequestDispatchRecorder](../../packages/session-query/session-query/src/request-dispatch.ts#L174-L198) 启用后，在可识别的主循环流式请求进入时写入；其他直接模型请求和记录失败不因此产生这条事件。**处置：** 保留日志、不生成 Input、Output 或独立元数据；不可为每次内置模型调用伪造派发。

**关联字段：** 信封 `seq` 为本次 `dispatchSeq`；`data.sessionId` 须等于上报来源，`data.turn`、`data.step`、`data.prefixEnd` 与配对材料一致；`prefixEnd` 是请求使用的已提交前缀末端，不是派发自己的序号。按[生成输入和配对](#model-request-panels)精确匹配后，在生成节点写 `dispatch_seq` 与 `dispatch_prefix_end`。

**执行依据与缺口：** `sym-13097` 是流边界记录器，`sym-13098` 是按有效前缀复建请求的函数；派发记录不保证网络已送达，也不承载 `LlmRuntime.stream` 或适配器的全部入参、网络重试或返回值。

**DSH 新版记录与视图。** [DSH 记录器](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-dispatch.ts#L165-L205)在 `llm/stream` 边界仅对 `isAgentLoopRequest`、已知轮步且有订阅者的会话写 `llm/dispatch`；`prefixEnd` 优先取 [agent-loop 在 `buildRequest` 记入的值](../../../Deepseek-Harness/packages/core/agent-loop/src/agent.ts#L475-L478)（`session.seq - 1`），缺失时回退 `session.seq - 1`；记录失败只告警，不改变模型调用。`llm/dispatch-settled` 由[结算分支](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-dispatch.ts#L100-L155)在流结束且 `assistant/message` 或 `assistant/attempt` 已提交后以微任务追加，`whenSettled(sessionId)` 等待该会话待重建的结算记录；[buildRequestView](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-view.ts#L140-L260)从持久前缀重建，遇缺会话、缺派发、`prefixEnd >= dispatchSeq`、缺前缀或投影缺失分别抛 `SESSION_NOT_FOUND`、`DISPATCH_NOT_FOUND`、`PREFIX_UNAVAILABLE`、`RequestViewUnsupportedError`；若同轮步存在 `continuum/history-projection`，再按 `retainedMessageIds` 过滤消息。字段与适配边界详见[新版 DSH 增补](#dsh-native-changes)。

<a id="event-llm-dispatch-settled"></a>
### `llm/dispatch-settled` → 仅结算关联，不建节点

**入口核对 · 仅作关联。** 流结束和助手结算齐备才追加，不建节点。视图可自带结算号；同派发重复回执后值覆盖。上报重建失败标 `unverified`。[写入 1283](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1283)、[写入 2987](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2987)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)，[request-dispatch.ts 136](../../packages/session-query/session-query/src/request-dispatch.ts#L136)。

**出现位置：** 原生会话日志中，引用生成记录检查器所对应的结算；回执通常晚于助手结算。**触发与源码：** [installRequestDispatchRecorder 的结算分支](../../packages/session-query/session-query/src/request-dispatch.ts#L100-L119) 要求流结束且已经看到原生 `assistant/message` 或 `assistant/attempt`，才安排追加。**处置：** 保留日志，不建独立面板；没有回执不证明没有调用。

**关联字段：** `data.sessionId`、`data.dispatchSeq`、`data.settlementSeq` 是精确关联值，其中 `settlementSeq` 引用实际助手结算的信封 `seq`，绝不能取本回执自己的 `seq`。视图未携带 `settlementSeq` 时才用本关联补值；两处均有时要求一致。字段最终以相同来源和已存在的源事件校验，见[生成输入和配对](#model-request-panels)。

**执行依据与缺口：** 关联可识别结算属于哪个主循环派发；回执并不替代结算，也不产生返回正文、异常或额外的模型调用次数。

**上报信封与面板不是同一字段。** [原生发送端](../../packages/session/session-telemetry-autoeval/src/index.ts#L1356-L1377)在 `llm/dispatch-settled` 上按本会话与 `dispatchSeq` 复原请求；结算序号一致才附 `request_view`。身份、序号或重建失败时保留来源事件，标 `request_view_status=unverified`。下游面板的 `native/unverifiable` 是另一次核对，不直接复制这个枚举。

<a id="event-assistant-message"></a>
### `assistant/message` → `assistant_response`、`history_assistant_message`

**入口核对 · 部分符合。** 步骤内提交及取消保留的前缀均为 `assistant_response`，标 `chat`，说明漏中断。重放为 `history_assistant_message`，不建生成节点但计入步汇总。[投影 3246](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3246)、[投影 393](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L393)，[写入 3213](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3213)，[agent.ts 598](../../packages/core/agent-loop/src/agent.ts#L598)。

**出现位置：** 步骤内模型请求分隔之后的助手输出行；导入仅进入历史轮步。**触发与源码：** [ReactLoopAgent.step](../../packages/core/agent-loop/src/agent.ts#L588-L686) 写入正常提交的助手消息，也可提交取消时已保留的非空前缀；历史构造另有合成记录。[当前投影分支](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3228-L3264) 按 `history_replay` 区分。保留两个名称，不用 `interrupted` 改名。

**Metadata.description：** `assistant_response`：本次模型提交的内容及结束情况，部分输出仍可核对；模型返回不表示工具或本轮已结束。`gen_ai.operation.name=chat`。`history_assistant_message`：历史中已经写过的助手消息，仅按原轮步显示，不计入本次模型调用、用量或首 token 延迟；无标准操作名。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `messages`、`tools`、`request_view` 及降级标记 | 仅本次 `assistant_response`，按[生成输入和配对](#model-request-panels)；历史节点不重建新请求。 | 对照本次回复与模型收到的历史、指令及可用工具；降级转录仅供查阅。 | **部分**：仅实时配对，投影失配仍可附部分消息；生成属性 `model` 另取最近的顶层模型名，可能沿用摘要模型，未按视图核定。[写入 2995](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2995)、[写入 3673](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3673)、[写入 3710](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3710)、[写入 3773](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3773)。 |
| Output · `content`（可读内容块列表） | 取结算时 `data.message.content`，保留完整文本及块序；非文本只留允许的类型、来源和标识。历史节点只显示已存正文。 | 助手实际提交的正文或可识别的工具提议。工具块要按 `id` 查对应调用，不把块标识当完整参数或执行结果。 | **部分**：按 `message.content` 原序显示全文和工具标识，附件还多写 `attachmentId`、`bytes`。取消只提交非空白文本或推理前缀，达到上限时源先剔除工具。[投影 2639](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2639)，[assembler.ts 137](../../packages/llm/llm/src/assembler.ts#L137)、[assembler.ts 169](../../packages/llm/llm/src/assembler.ts#L169)。 |
| Output · `usage`（计量对象） | 实时结算优先取 `data.usage`（输入、输出、可得的缓存和推理 token），缺时取该次 `stream` 用量；历史不计本次用量。 | 核对本次调用的已报告消耗；数值不是是否达到配额、成功或进入下一步的独立裁决。 | **部分**：优先 `data.usage`，否则读末次流用量；历史若带值也显示。实时仅顶层正整数桶进生成属性，Metadata 重复计量且输入总量漏缓存写入。[写入 3675](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3675)、[写入 4646](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4646)，[types.ts 170](../../packages/llm/llm/src/types.ts#L170)。 |
| Output · `finish_reason`（原生结构或兼容字符串） | 实时结算依次检查历史兼容 `finishReason`、兼容对象流终值、原生流 `finish` 帧的 `reason`；保留原失败码与消息，不填虚拟默认成功。 | 区分正常、工具提议、达到输出上限、失败或取消等结束情况，帮助解释后续调用、恢复或停止。 | **部分**：依次读兼容字符串 `finishReason`、对象流同名值或原生 `finish` 帧的 `reason`；无帧不补运行时默认 `stop`，历史有值仍显示。[assembler.ts 187](../../packages/llm/llm/src/assembler.ts#L187)。 |
| Output · `interrupted`（布尔） | 投影建议：仅原生 `data.interrupted=true` 时写，缺记录不伪造中断或成功。 | 前缀被保存并不等于回复完整；它仍可能成为后续历史的一部分，取消原因可由轮次结算补证。 | **偏差**：取消后保存非空前缀时源有 `interrupted=true`，Output 未选取，正文看不出是否中断。 |
| Output · `messageId`（字符串） | 投影建议：取 `data.message.id`，不复用实时流的尝试 ID。 | 用于确认是哪条助手消息进入历史；不等于一次模型调用身份。 | **偏差**：已提交 `message.id` 不在 Output；写入器消息索引能读到该值，不等于已展示。[写入 882](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L882)。 |

**执行依据与缺口：** `sym-08761:method:step` 结算及 `sym-08762` 的助手流对象可定位。正文和结束原因与请求一一配对之后，可证明这次主循环调用的业务输入和结算；流中全部局部变量、适配器内部参数及工具原生副作用仍未记录。

<a id="event-assistant-attempt"></a>
### `assistant/attempt` → `assistant_attempt`

**入口核对 · 部分符合。** 流启动后未提交消息的结算在步内记 `assistant_attempt`，标 `chat`；启动前抛错可无记录，部分输出后超时或传输失败还受双上限约束。说明未区分空流与缺证。[投影 3228](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3228)、[投影 419](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L419)，[agent.ts 593](../../packages/core/agent-loop/src/agent.ts#L593)、[agent.ts 649](../../packages/core/agent-loop/src/agent.ts#L649)。

**出现位置：** 本步请求后的失败或未提交助手消息记录；同一步的每次尝试单独查阅。**触发与源码：** [ReactLoopAgent.step](../../packages/core/agent-loop/src/agent.ts#L577-L650) 在流已开始但未提交助手消息的结算路径保存已收到的流；流开始前就抛出的错误可能没有此事件。保留。

**Metadata.description：** 这次模型尝试结束但未提交助手消息，可查看已收到的片段、结束原因和用量；它不保证已有重试，重试安排和实际开始另有记录。`gen_ai.operation.name=chat`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `messages`、`tools`、`request_view` 及降级标记 | 同[生成输入和配对](#model-request-panels)，不得借下一尝试的配置或请求视图。 | 说明这次尝试用了什么输入；缺证不能把失败原因归到猜测的配置。 | **部分**：按本次助手结算独立配对，不借下一派发；投影失配仍可附转录，无证旧路径可能沿用旧工具。空 `messages` 在尝试节点移除。[写入 3719](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3719)、[写入 3811](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3811)。 |
| Output · `stream`（有序流片段列表或空状态） | `_stream_facts` 按记录顺序解出原生流帧及压包，文本、推理片段保留全文和原序，工具块保留类型与标识。投影建议：仅确认原生空列表时用 `empty`；缺字段或无法解码不叫空。 | 能区分无输出和已收到部分可读内容。未提交的工具片段不构成执行证据；没有对应节点时，参数不能由名称补全。 | **部分**：单帧和压包按序取文本、推理和工具标识；仅有用量或终值时省略片段。空列表、缺流及无可解事实均给 `stream=empty`。[投影 2505](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2505)、[投影 426](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L426)。 |
| Output · `usage`（计量对象） | 取该次流里实际记录的用量帧，不累计其他尝试；缺失不记零。 | 已有计量但没有正文，仍可能消耗资源；不能靠是否显示正文推断。 | **符合**：保留本次流里最后一份对象型 `usage`，无帧不补零；这不是生成用量属性。[投影 2564](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2564)、[投影 1732](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1732)。 |
| Output · `finish_reason`（结构化结算） | 取原生流结束帧 `reason`，含实际失败的 `failure` 的 `code`、`message` 等；无帧不编失败原因。 | 为后续重试或停止提供原因。没有助手结算并不证明流根本没启动。 | **符合**：原生 `finish` 帧的 `reason` 对象连同错误结构原样保留，后值优先；无终帧不补原因。[投影 2569](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2569)。 |

**执行依据与缺口：** 本条不提交一条可用的助手历史消息；运行时流 `attemptId` 不是原生结算身份。无原生派发或结算时不得由最近失败强建调用边；启动前错误需从错误或重试边界另找证据。

**有部分输出时的重试。** [主循环](../../packages/core/agent-loop/src/agent.ts#L639-L676)先记本次尝试。出现 `TIMEOUT` 或 `TRANSPORT` 且已有生成内容时，还要求错误结算、普通重试策略、错误码允许且未用完 `partialStreamRetries` 与 `maxRetries` 中较小的上限；只有错误处理返回 `retry` 才进入下一尝试。上限和内部计数不是 `assistant/attempt` 的原生字段。每次重试单独核对前缀，不能把失败片段当成已执行工具或已完成的近期推理轮。

<a id="model-request-panels"></a>
#### 生成输入、调用配对与计时

[生产侧请求视图](../../packages/session-query/session-query/src/request-view.ts#L154-L199)是在指定派发的已提交原生前缀上重建的 Harness 逻辑请求。它可用于核对请求所含消息和工具定义，不是提供方实际收到的 HTTP 请求体。读数先区分**面板配对**、**离线验收**和**执行图中的消费关系**，三者的通过条件不同。

[DSH 轨迹 README](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-trajectory/README.zh.md#L40-L48)的步骤级首 token 延迟从步骤开始计，可能包含更早尝试中的输出；本字典的 `ttft_seconds` 是单次生成节点的读数，必须连同 `ttft_basis` 一起解释。同一步的失败尝试先产出 token、下一次尝试才提交答案时，两种读数不应相等。尚无助手输出的请求仍留在请求位置，不生成成功结果链接。

**现行面板配对。** [写入器](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1214-L1354)只在来源、派发和结算均能核对时写入 `request_view`：

1. 视图的 `sessionId`、上报来源和 `llm/dispatch.data.sessionId` 必须一致；`dispatchSeq` 必须确指该来源真实存在的 `llm/dispatch.seq`，不能借根会话或其他子会话的同号记录。
2. `settlementSeq` 优先取视图中的整数；没有该整数时，从这一派发的 `llm/dispatch-settled.data.settlementSeq` 补取。若找到回执，输入的回执须属于同一会话；视图和回执都带整数时必须一致。最终序号必须精确等于本条 `assistant/message` 或 `assistant/attempt` 的原生 `seq`，不是回执自己的序号。**视图自带可核整数时，面板可在没有独立回执的情况下配对；这不等于离线审计也接受缺回执。**
3. 视图、派发和本次助手结算的 `(turn, step)`、`prefixEnd` 必须一致。任何一端缺所需的前缀证据时不使用视图。同一调用有多份匹配视图、多个候选无法用结算区分，或同一个已用视图被再次认领时，写入器报冲突，不挑最近一份替代。

| 当前材料 | 当前生成面板 | 能否作为实际输入证据 | 当前实现与判定 |
|---|---|---|---|
| 原生视图精确配对 | 附 `request_view`，标 `request_view_status=native`，并从该视图生成可读消息和工具定义。 | 可核该次 Harness 逻辑请求；不据标签判模型调用成功或网络送达。 | **符合**：同源真实派发、结算号、轮步和前缀匹配才采纳；多份命中、无解的多个候选或重复认领报错。面板允许自带结算号，不替代离线回执。[接收 69](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L69)，[写入 1214](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1214)、[写入 3749](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3749)。 |
| 调用自身前缀内有所属轮步的历史投影，且视图匹配 | 取 `prefixEnd` 内最后一条适用投影；校验 `version=1`、有效且唯一的保留 ID、`retainedCount` 及视图消息 ID 的完整顺序。校验通过才附原生视图，另写 `history_projection_status=matched` 和 `history_projection_seq`。 | 确认视图和历史选择报告同一顺序；仅匹配 ID 不证明原始请求送达或正文独立校验通过。 | **符合**：取本次前缀内同轮步最后一项；核版本 1、保留 ID 非空且唯一、数量与视图顺序一致，再写 `matched` 和投影序号。[写入 1323](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1323)、[写入 3735](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3735)。 |
| 有上述历史投影，但视图缺失、无法配对或与投影不符 | 不附 `tools` 或 `request_view`；若保留 ID 能在累计转录中解析，可按保留顺序附部分 `messages`。Input 标明 `transcript_kind=projected_request_unverified`。Metadata 写 `request_view_status=unverifiable`、`history_projection_seq`，并用 `history_projection_status=view_missing` 或 `mismatch` 区分原因。 | 不拿未经选择的累计历史替代实际请求；原生投影序号只是定位，不能补出丢失内容。 | **部分**：按 `retainedMessageIds` 从全批累计转录选可解项，可能附 `messages`，无工具或视图；仍区分 `view_missing` 与 `mismatch`。[写入 3773](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3773)、[写入 4518](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4518)。 |
| 无上述历史投影；同一步有原生派发或来源组有视图声称属于该步，但本次配不上 | 不附 `request_view`，保留累计转录，标 `transcript_kind=writer_transcript_legacy` 和 `request_view_status=unverifiable`。 | 只能供阅读；同一步出现证据并不意味着它属于本次尝试。 | **符合**：无适用投影、同一步有派发或同来源组有声称属于该步的视图，非冲突失配时保留近似转录并双标降级。[写入 3799](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3799)。 |
| 无上述历史投影；同一步也无上述派发或视图 | 仍按已有消息和工具目录形成旧式转录，现行不写上述两个标记。 | **没有标记不等于 `native`。** 目标设计应明示缺少原生证据，不改变旧日志的事实。 | **部分**：旧日志无两类证据时确实省略两个标记，仍用累计转录；未落实目标要求的显式缺证提示。[写入 3795](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3795)。 |

**离线审计与执行图。** [离线审计](../../../../AutoEval/src/autoeval/persistence/trace_reconciliation.py#L3114-L3357)按真实派发核对唯一结算回执、助手事件、视图和导出节点；只有视图、缺回执的材料不能以面板 `native` 标记放行。G4 还要求[同版适配器、profile 与提供方语义证据](../../../../AutoEval/src/autoeval/persistence/trace_reconciliation.py#L3619-L3655)。[记忆消费重建](../../../../AutoEval/src/autoeval/persistence/memory_request_evidence.py#L26-L147)只接受 `outcome=injected` 且含非空 `resultMessageId` 的决策，以及同源 `role=user`、`source.kind=continuum-memory` 的提交。再以同源回执定位助手结算，核对该消息位于派发前缀内，且配对视图中的 ID、来源和正文与原生提交相符。配对缺失或视图不含该消息时不补消费边；召回晚于最后可用的原生前缀时保留 `missing_native_request` 缺证，不据缺证判为未消费。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `messages`（有序消息列表） | 配对时从视图取可读转录，各消息保持角色和顺序，经 `_readable_blocks()` 做文本与非文本投影；无配对时可读转录不冒充请求。 | 说明模型在这一请求可参考的消息与历史；工具调用只显示允许的身份，完整参数查视图或实际工具提议。 | **部分**：配对时保留角色和块序，但附件多写 `attachmentId`、`bytes`；降级按累计转录的角色范围取值，并非完整对话，投影失配时可返回子集。[写入 1187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1187)、[写入 3016](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3016)、[写入 4484](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4484)，[投影 2639](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2639)。 |
| Input · `tools`（工具定义列表） | 配对时取 `request_view` 的 `tools` 原样，保留工具描述、参数结构及有意义的空参数；无可用工具时不制造一份目录。降级目录只能作为写入器所知近似。 | 当时提供了哪些工具和参数约束；不会证明模型选择或执行了其中的工具。 | **部分**：精确配对用非空 `request_view` 的 `tools` 原样保留语义空参数。旧路径只在头含列表时更新；从有工具变成省略 `tools` 时会沿用旧目录。[写入 3003](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3003)、[写入 3759](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3759)。 |
| Input · `request_view`（原生对象） | 配对成功才从 Envelope 顶层按驼峰字段原样保留。包括 `sessionId`、`dispatchSeq`、`prefixEnd`、`turn`、`step`、`header`、`messages`、`tools`（可选）、`toolHistory`、`settlementSeq`（可选）、`projectionTypes`；正文和工具参数不摘要。 | 为核对这次逻辑请求提供精确证据；按当时原生快照还原配置、内容与工具，不拿可读面板互相反推。提供方的字节请求、鉴权和网络连接不是它的组成。 | **符合**：信封顶层视图先验字段及类型，再按来源与派发配对，保留驼峰键、历史、正文及工具参数，不经过空值改写。[接收 63](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L63)、[接收 286](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L286)，[写入 3765](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3765)。 |
| Input · `transcript_kind`（枚举或省略） | 有当次历史投影但无法核对视图时写 `projected_request_unverified`，可附按保留 ID 解析出的部分转录；无历史投影且同一步有派发或视图却无法配对时写 `writer_transcript_legacy`，可附降级转录；两种证据都没有的旧材料现行省略。 | 区分“只显示保留 ID 可以解析的转录”和“仅有写入器累计的可读转录”；都不是本次原生请求。 | **部分**：两种降级标记和无证旧材料的省略条件一致；`projected_request_unverified` 不保证无转录，仍可能有部分消息。[写入 3781](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3781)。 |
| Metadata · `request_view_status`（枚举或省略） | 配对成功且通过适用的历史投影校验时为 `native`；上述两个降级分支为 `unverifiable`；旧材料没有相关证据时现行省略。 | 说明 Input 的证据等级。省略不能当作已核实；`native` 也不代表调用成功或通过 G4。 | **符合**：精确配对且通过适用投影核验为 `native`，两类降级为 `unverifiable`；无证旧分支省略，不复制上报端的 `unverified`。 |
| Metadata · `history_projection_seq`、`history_projection_status`（源序号、枚举） | 只在当次前缀内找到所属轮步的历史投影时写；状态为 `matched`、`mismatch` 或 `view_missing`，含义见上表。 | 用于回查实际应用的历史选择及其与视图的一致性；不替代生成节点自己的序号，也不是模型结算状态。 | **符合**：仅有适用投影才写 `history_projection_seq` 与 `matched`、`mismatch` 或 `view_missing`；无调用前缀则无法选取。[写入 1331](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1331)、[写入 3735](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3735)。 |
| Metadata · `dispatch_seq`、`settlement_seq`、`dispatch_prefix_end`（原生序号） | 三列仅在精确匹配后写，分别取源派发、源结算和派发时前缀。 | 必须分别定位派发、结算和所使用的历史末端；三者不等于 Observation `session_seq`，不能互换。 | **符合**：精确匹配且投影未否决后，分别写派发序号、助手结算序号及派发前缀末端；不用回执自己的序号。[写入 3767](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3767)。 |
| Metadata · `real_request_start_time_ms`、`real_call_start_time_ms`、`real_stream_start_time_ms`、`real_stream_end_time_ms`、`real_first_token_time_ms`（时间，ms） | 写入器从可核请求或流帧取原时点；流或首 token 未记录留缺，原生时间不加展示偏移。 | 时间概览分别显示请求等待与产生输出的区间；源证据不足不声称真实耗时。纯投影不驱动执行。 | **部分**：有首 token 且派发时间可用才写请求起点；流边界仅取 `time`、`time0`，漏压包 `dt`，首 token 忽略工具增量；原时点不加显示偏移。[写入 3604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3604)、[写入 4659](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4659)，[assistant-stream.ts 312](../../packages/llm/llm/src/assistant-stream.ts#L312)。 |
| Metadata · `ttft_basis`、`ttft_seconds`（起点种类及秒数） | 首 token 与流起点都有记录时计算；`first_token_seconds` 是同值旧别名。计时不依赖视图是否配对：一条同源回执唯一指向本次助手结算、派发在结算前、轮步和前缀相符且派发时点不晚于首 token 时，取派发时点，标 `dispatch`。没有与本次结算关联的派发回执、同一步也没有原生派发，且有可用的装配时间时，才可用旧近似起点，标 `request_timing_status=legacy_approximate`；其余以已记录的流起点计，标 `stream_open`。 | 先看起点再比较首 token 等待。`dispatch` 计时成立不等于原生请求视图已匹配；`stream_open` 只衡量流开始到首 token，不把步骤起点或同一步其他调用的等待算进来。 | **部分**：起点为 `dispatch`、旧装配近似 `request` 或 `stream_open`，旧别名同值。回执按覆盖后索引判唯一；压包首个非空片段在包中时仍取包首。[写入 3068](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3068)、[写入 3613](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3613)、[写入 4698](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4698)。 |
| Metadata · `total_generation_seconds`、`total_call_seconds`、`latency_basis`、`display_time_offset_ms`（计时与显示字段） | 证据齐全时用真实流结束减流开始，或减已确认的本次调用起点；基准和排序偏移按 [写入器计时](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3604-L3669) 明示。没有精确派发时，只解释为流内计时或显式标注的旧近似口径。 | 生成时长、调用等待和展示顺延是不同量；展示偏移不是真实延时，不证明外部重试或步骤并发。 | **部分**：两个时长均额外依赖首 token；只有流起止时也不写。`latency_basis` 仅采用派发或近似装配时写，`display_time_offset_ms` 单列。[写入 3642](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3642)、[写入 3658](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3658)。 |

现行写入器还把 `usage_details` 的 token 拆分写入 Metadata。目标不在那里重复计量。当前生成节点的用量属性只从 `assistant/message.data.usage` 取受支持的正整数桶；Output 还可能读流中的用量帧。`assistant_attempt` 可以在 Output 显示流用量，但不据此已有 Langfuse 用量属性，也不保证计入轨迹的用量汇总。

<a id="event-llm-retry"></a>
### `llm/retry` → `retry_scheduled`

**入口核对 · 部分符合。** 步内 `retry_scheduled` 说明错误和序号。取消可无开始，无界策略采纳下游重试可不记计划。链 ID 未展示，`retry_of` 只追最近尝试。[投影 3265](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3265)、[投影 547](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L547)，[写入 4200](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4200)，[llm-retry 188](../../packages/llm/llm-retry/src/index.ts#L188)。

**出现位置：** 同一请求步骤的尝试记录之间，在实际重试开始前。**触发与源码：** [重试回退的 `backoff`](../../packages/llm/llm-retry/src/index.ts#L149-L191) 在允许重试且信号未取消时先写计划，再等待；延迟中取消可能没有后继开始。保留。

**Metadata.description：** 失败之后安排一次重试，Output 给出触发的错误和重试身份；安排并不表示等待已完成、请求已送达或后续成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `code`、`message`、`status`（错误码、全文、可选 HTTP 状态码） | 分别取安排当时 `data.failure.code`、`.message`、`.status`，缺状态不填默认。 | `code` 是分类与判断重试资格的依据，`message` 解释可读失败，`status` 为提供方 HTTP 状态证据；选了重试不表示错误已被修复。 | **符合**：从 `failure` 分别复制 `code`、全文 `message` 及在场的 `status`，不补 HTTP 状态。 |
| Output · `attempt`、`of`（正整数、可选上限） | `attempt` 取原生 `retry`；它按当前步骤内的提供方和重试策略分开累计。`of` 仅在原生带 `maxRetries` 时写；不把无上限模式填成零。 | 表示该重试链第几次安排重试及其有界上限，不含首次请求，也不是本步骤已经派发的请求数。 | **符合**：`retry` 改名 `attempt`，仅有界的 `maxRetries` 改名 `of`；源按提供方和策略分开累计，步首及轮末清空。[llm-retry 131](../../packages/llm/llm-retry/src/index.ts#L131)、[llm-retry 219](../../packages/llm/llm-retry/src/index.ts#L219)。 |
| Output · `retryId`（字符串） | 投影建议：取原生 `retryId`；它识别整条重试链。与实际开始配对用 `(来源会话, turn, step, retryId, retry)`，缺一项或同键冲突则不可核。 | 准确连接某一次计划与实际开始，不用同一步最近的失败猜一条因果边；它不是派发序号。 | **偏差**：源为每条重试链创建并复用 `retryId`，计划面板未写；同一步不同策略可有同序号。[llm-retry 225](../../packages/llm/llm-retry/src/index.ts#L225)。 |

**执行依据与缺口：** 本事件证明这个插件安排了重试并开始等待，不证明后续请求已经构造或派发。重试计数来自[原生计划事件折叠](../../packages/llm/llm-retry/src/index.ts#L123-L136)，遇 `step/start` 或 `turn/end` 清空。同一步若改变提供方或策略，不把两条计数链合并；原生 `delayMs` 是计划等待，不是实测时长。无界策略也可能直接采纳[下游恢复者返回的重试决定](../../packages/llm/llm-retry/src/index.ts#L194-L216)而不走本插件的等待和记录，不从两条事件的有无推断是否重试。

<a id="event-llm-retry-started"></a>
### `llm/retry-started` → `retry_started`

**入口核对 · 部分符合。** 步内 `retry_started` 在等待完成时写，途中取消不写。说明称序号对应计划，却未核链身份；主循环还会查取消与决定。[投影 3279](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3279)、[投影 561](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L561)，[agent.ts 669](../../packages/core/agent-loop/src/agent.ts#L669)。

**出现位置：** 当前步骤的重试入口，先于下一次可见的请求或结算。**触发与源码：** [重试回退的 `backoff`](../../packages/llm/llm-retry/src/index.ts#L188-L191) 只有取消感知的等待成功走完才写该条；取消不会用计划冒充实际开始。保留。

**Metadata.description：** 已安排的重试等待完成，恢复分支允许下一次请求执行；请求仍可能随后取消，不能把这条记录当作提供方已收到请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `attempt`（正整数） | 原生 `data.retry`；计划序号与后续尝试不可共享一个未经验证的身份。 | 这是实际进入重试分支的序号，而非首次失败或成功结算。 | **符合**：只取 `data.retry` 改名 `attempt`，不把首次请求计入。 |
| Output · `retryId`（字符串） | 投影建议：取该事件值；与安排事件的精确键为 `(来源会话, turn, step, retryId, retry)`，缺失或冲突不猜配。 | 把真正开始与此前某一次计划对齐；同一链有多次重试，不证明本次请求已派发。 | **偏差**：源有 `retryId`，Output 只有序号；`retry_of` 不连计划与开始，且记住的前次失败未在换步时清除。[写入 3204](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3204)、[写入 4200](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4200)、[写入 4217](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4217)。 |

**执行依据与缺口：** `backoff` 等待完成后写下 `retry_started`，然后返回重试决定。主循环[再核取消及该决定](../../packages/core/agent-loop/src/agent.ts#L635-L660)，才会回到循环准备下一次请求。要证明某次尝试已进入 Harness 模型请求边界，另查该次原生派发和结算；即使查到同一步的下一条派发，如果没有明确引用将其归到这次重试决定，也不能因相邻就画因果边。现行 `retry_of` 关系只给助手尝试节点引用最近记录的失败节点，不核对 `retryId`、重试序号与派发身份，只供浏览。

<a id="event-model-selection"></a>
### `model/selection` → `model_selection`

**入口核对 · 部分符合。** `model_selection` 依当前开放层级挂载，说明把手动选择说成后续已用模型；选型在 Input 和 Output 重复。[投影 4255](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4255)、[投影 724](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L724)，[写入 4444](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4444)，[agent.ts 340](../../packages/api/session-controller/src/agent.ts#L340)。

**出现位置：** 会话选择记录或请求之前的设置区。**触发与源码：** [ApiSessionAgentController.selectForNextRequest](../../packages/api/session-controller/src/agent.ts#L320-L346) 处理手动选择并写入会话；保留节点。当前把输入字段再次组成结论文字，改为只记录一次结构化结果。

**Metadata.description：** 为后续请求选定模型路由及可选推理强度，说明当时的手动覆盖；本次实际使用须查冻结的请求和派发。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `provider`、`model`（各字符串） | 投影建议：把 `data.provider`、`data.model` 从 Input 移到 Output，删除 `result` 的同义复述。 | 提供方选择路由入口，模型名选择请求目标；安装覆盖可改变后面的模型或能力，但不说明请求已发出。 | **偏差**：`provider`、`model` 分列在 Input，Output 只有合成的 `result` 句子，不是结构化选型结果。 |
| Output · `reasoningEffort`（字符串，选填） | 投影建议：按原生字段名输出已选推理强度，替换 Input 和 `reasoning_effort` 两处同值；缺失不补默认。 | 可能改变受支持模型的推理预算和适配参数；并非已报告消耗或实际响应速度。 | **偏差**：有值同时写 Input 的 `reasoningEffort` 和 Output 的 `reasoning_effort`；缺值不补默认。 |

**执行依据与缺口：** `sym-03844:method:selectForNextRequest` 的选定路由可见；是否被后来的重置、自动选择或请求监听改写，应各查自己的原生证据。

<a id="event-model-selection-reset"></a>
### `model/selection-reset` → `model_selection_reset`

**入口核对 · 存在偏差。** 仅存在手动覆盖时写；现用原名 `model/selection-reset` 挂当前开放节点或根，无专门说明，不能解读为恢复部署默认值。[投影 4485](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4485)，[写入 3232](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3232)、[写入 4323](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4323)，[agent.ts 351](../../packages/api/session-controller/src/agent.ts#L351)。

**出现位置：** 会话设置或请求准备之前的路由变更记录。**触发与源码：** [ApiSessionAgentController.resetModelSelection](../../packages/api/session-controller/src/agent.ts#L348-L365) 仅存在手动覆盖才解除并写入。**处置：** 将当前原始事件回退改为专门节点和稳定基础名称。

**Metadata.description：** 会话解除手动模型覆盖，并将解除时已安装的模型保留为自动选择基线；这不是回到部署默认模型。后续请求还可能重新选型或被请求准备流程改写。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `baseline`（路由对象） | 投影建议：取 `data.baseline.{provider,model,reasoningEffort?}`，不从后来调用回填。 | 解除覆盖后回到的模型与可选推理强度；能够改变后续路由判定，但此记录不代表已运行该模型。 | **偏差**：保留解除时已安装的路由，却随整份 `data` 放进 Input，没有 `baseline` 输出。 |

**执行依据与缺口：** `sym-03844:method:resetModelSelection` 的恢复结果可见；旧覆盖值需与可信的上个路由版本关联，当前载荷不提供旧对象完整快照或内部恢复返回值。

<a id="event-model-automatic-selection"></a>
### `model/automatic-selection` → `automatic_model_selection`

**入口核对 · 存在偏差。** 文本输入获准后绑定自动路由；竞争或手动覆盖可跳过，超时可选基线。原名 `model/automatic-selection` 挂开放节点或根，无专门说明。[写入 3232](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3232)、[写入 4323](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4323)，[prompt-router.ts 126](../../packages/api/session-controller/src/prompt-router.ts#L126)、[prompt-router.ts 145](../../packages/api/session-controller/src/prompt-router.ts#L145)。

**出现位置：** 会话的输入获准阶段，先于实际请求；按关联输入解释当轮模型为何改变。**触发与源码：** [ApiSessionAgentController.installAutomaticSelection](../../packages/api/session-controller/src/agent.ts#L367-L401) 为获准输入绑定自动路由；手动覆盖和竞争输入可使自动改选让路。**处置：** 将原始回退改为专门节点，不转储事件。

**Metadata.description：** 一次已获准的输入被绑定到自动选择的模型路由，保留原基线供对照；是否采用以该轮真正的冻结请求和派发为准。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `requestId`（字符串） | 投影建议：取原生获准输入请求身份，按实际来源查，不当作 `dispatchSeq`。 | 将选型理由的作用范围限定到指定业务输入；不是模型提供方请求编号。 | **符合**：通用 Input 包含实际业务输入的 `requestId`，没有将其改为派发号。 |
| Input · `baseline`（路由对象） | 投影建议：保留原 `provider`、`model`、可选 `reasoningEffort`。 | 自动判定前用于对照的基线模型；读者可借此理解路由是否被改选。 | **符合**：通用 Input 原样保留 `baseline` 路由及在场的推理强度，未从后续请求倒推。 |
| Output · `selection`（路由对象） | 投影建议：取原生选择的 `provider`、`model`、可选 `reasoningEffort`，不从后续输出反造。 | 当轮获准使用的自动路由，可改变本轮模型与参数；不代表下一轮也使用同一路由。 | **偏差**：`selection` 随整份 `data` 放进 Input，缺独立 Output；实际自动路由可与基线相同。 |

**执行依据与缺口：** `sym-03844:method:installAutomaticSelection` 的选型边界有可核前后路由及请求身份；动态选型器的评分、候选和内部调用返回在本事件中不可观测。

<a id="event-compaction-start"></a>
### `compaction/start` → `compaction_start`

**入口核对 · 部分符合。** `compaction_start` 说明四类触发，但误引 `compaction_prune`。校验不通过不写。按开放层级挂载，`turn=null` 在轮末后仍可能落入上一轮。[投影 4359](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4359)、[投影 732](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L732)，[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)，[region.ts 243](../../packages/compaction/compaction-basic/src/region.ts#L243)。

**执行依据与缺口：** 手动压缩经 `/compact` → `compactNow` → `compactSurfaceRegion`，写 `trigger=manual`、`owner=null`、`autoCaller=null` 并带 `sourceCommandId`；自动压缩在 `agent/pre-step` 写 `trigger=pressure`、`autoCaller=agent/pre-step`，在 `agent/request-error` 写 `trigger=context-overflow`、`autoCaller=agent/request-error`。三条路径的触发值已核；跨轮压缩与并发压缩同时运行时的排队、锁等待与相互取消仍无直接记录。

**出现位置：** 编号轮次的压缩记录区；原生 `turn:null` 的独立压缩列在两轮之间，不借最近轮次归属。**触发与源码：** [compactSurfaceRegion](../../packages/compaction/compaction-basic/src/region.ts#L233-L286) 验证选区及无未结算压缩后，写开启标记再开始摘要。保留；同一触发事实不同时出现在两个面板。

**Metadata.description：** 上下文压缩通过前置检查并取得开启标记；触发原因和自动调用方说明为什么进入这条路径，不保证已生成摘要或替换历史。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `trigger`（枚举） | 取源 `pressure`、`context-overflow`、`explicit-region` 或 `manual`。当前 Output `triggerKind` 为同值分类或缺失提示；设计不再重复归类。 | 区分容量压力、错误恢复、指定范围和手动入口，说明执行为何进入压缩；是否归属当前轮次由源 `turn` 决定。 | **部分**：Input 保留 `trigger`，Output 再写 `triggerKind`；压力和溢出加自动分类，手动和指定范围原样重复，缺失与未知另标。 |
| Input · `autoCaller`（字符串，可选） | 来源 `agent/pre-step` 或 `agent/request-error`；词面按协议，不以 `null` 补缺。显式 `null` 的非自动事实由存在的原生字段核实。 | 区分请求前规划和请求错误恢复；缺失没有证据，不能从时间位置猜是哪一个钩子。 | **部分**：钩子名 `agent/pre-step` 或 `agent/request-error` 在两面板重复；显式 `null` 和缺字段都省略，不能据此区分直接调用与缺证。[写入 4454](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4454)、[写入 4619](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4619)。 |
| Input · `sourceCommandId`（字符串） | 投影建议：仅实际由命令关联且原生提供时取；同来源对照命令事件。 | 指明独立压缩由哪个命令发起，不代表命令已结算。 | **偏差**：手动命令可沿生命周期携带 `sourceCommandId`，Input 未取。[compaction-basic 489](../../packages/compaction/compaction-basic/src/index.ts#L489)，[region.ts 268](../../packages/compaction/compaction-basic/src/region.ts#L268)。 |
| Output · `compactionId`（字符串） | 使用开启事件生成的原生 ID；按同来源配对摘要与结束，冲突不猜。 | 确认开始的是哪一次压缩；它是生命周期身份，不是实际模型调用身份。 | **符合**：已将本次 `compactionId` 原值写入 Output，并非待加字段；下游查首个同号开启，未验证同号唯一性。[投影 743](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L743)、[投影 1793](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1793)。 |

**执行依据与缺口：** `sym-08372` 的开启条件和归属可核；验证前被拒、并行占用状态、选区原始请求实参和中间稳定性测试并不全在这条日志里。

<a id="event-compaction-summary"></a>
### `compaction/summary` → `compaction_summary`

**入口核对 · 部分符合。** `compaction_summary` 与开启同层，位置靠栈；有无模型流都建生成节点。说明未区分摘要提议与实际替换；独立视图失败标 `unverified`。[投影 3491](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3491)、[投影 895](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L895)，[写入 3691](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3691)，[region.ts 576](../../packages/compaction/compaction-basic/src/region.ts#L576)。

**配对例外：** [接收校验](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L101-L125)接受的 `summary_request_view` 由[写入器](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3691-L3709)写成 Input 的 `request_view`。记录缺失或未通过时用 `unverified`，不是主循环降级所用的 `unverifiable`。只有同时看到正确替换记录，才能解释摘要如何改变后续输入。

**出现位置：** 本次压缩的摘要记录，按 `compactionId` 归所属轮次或轮次间独立区。**触发与源码：** [commitCompactionBody](../../packages/compaction/compaction-basic/src/region.ts#L555-L605) 在摘要生成与提交前检查后记录正文和选区，再写替换消息；后续步骤仍可能失败。保留，摘要与主循环请求不借用同一配对。

**Metadata.description：** 本次压缩提出用下列摘要替换选中的历史；后续的检查点和压缩结尾分别说明替换和收尾，不能由摘要正文推断模型已看到新历史。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `provider`、`model`（各字符串） | 当前投影在 Output；投影建议改放摘要调用的有效路由输入。 | `provider` 决定用哪条生成路径，`model` 决定摘要的模型，不应误读为主循环回复的提供方或模型。 | **偏差**：`provider`、`model` 始终在 Output；通过审核的视图才另带输入路由，已有视图时仍重复。[投影 905](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L905)，[写入 3699](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3699)。 |
| Input · `summary_request_view`（可选信封对象） | [摘要调用](../../packages/compaction/compaction-basic/src/summarizer.ts#L168-L196)在适配器派发处捕获 `provider/model/messages` 和可选 `tools/system/maxTokens`；[成功提交](../../packages/compaction/compaction-basic/src/region.ts#L570-L598)时按同一运行、会话和压缩 ID 绑定，附 `version=1`、`sessionId`、`compactionId`、`settlementSeq`（本条摘要源序号）。有视图时路由不再重复。 | 说明生成这份摘要实际使用的逻辑输入，不是替换后的下一次主模型输入。只在 `llmStreamCall=true` 且身份和审核均成立时接受；无视图不重造摘要请求。 | **部分**：`summary_request_view` 核版本、同源、压缩 ID、结算号及流标志后，改放 `request_view` 并列消息与工具。未启用、超限或审核失败不补造。[接收 101](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L101)，[写入 3691](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3691)，[outbox.ts 456](../../packages/session/session-telemetry-autoeval/src/outbox.ts#L456)。 |
| Output · `summary`（有序可读内容块） | 源 `data.summary`，保留文本与块序，非文本按白名单。 | 生成的实际摘要可作为替换历史的输入；是否启动了替换或被后续请求消费需要独立证据。 | **符合**：`summary` 直接按可读块投影，保留文本和顺序；默认摘要器拒绝无文本、图像或截断结果。[summarizer.ts 180](../../packages/compaction/compaction-basic/src/summarizer.ts#L180)。 |
| Output · `replacedRange`（源序号区间对象） | 取 `shadowedRange.{start,end}`，端点都包含；不是展示序号。 | 圈定摘要覆盖的会话表面区间，不能据此断言区间内每条原始事件都被替换。 | **符合**：将原生 `shadowedRange` 两个含端点序号原样转到 `replacedRange`，不展开为逐条替换证据。 |
| Output · `shadowedSeqs`（有序源引用列表） | 投影建议：取源端实际选中的表面节点序号，按同来源追索。 | 精确指向摘要覆盖的离散节点，避免把夹在中间的仅日志事件算作被覆盖。 | **偏差**：`shadowedSeqs` 在源摘要及替换引用中可查，Output 只给区间；离散目标无法从区间唯一还原。[region.ts 584](../../packages/compaction/compaction-basic/src/region.ts#L584)、[region.ts 597](../../packages/compaction/compaction-basic/src/region.ts#L597)。 |
| Output · `shadowedTokenCount`（非负整数，估算 token） | 取源计量事实；不替代调用用量。 | 提示哪些旧内容因被替换而释放预估预算；不是模型收费或实际扣除量。 | **符合**：保留 `shadowedTokenCount`，含零；源为所选旧节点的估算之和，与模型用量分开。[region.ts 452](../../packages/compaction/compaction-basic/src/region.ts#L452)。 |
| Output · `compactionId`（字符串） | 投影建议：取源码记录的压缩身份，与开始、结束做同来源精确关联。 | 让读者确认摘要属于哪次压缩；同轮相邻不等于属于同一次。 | **部分**：Output 已有 `compactionId`；找到同号开启时 Input 也写该值，另可带轮号、已核重放 ID，未拒绝同号多开。[投影 908](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L908)、[投影 1829](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1829)。 |
| Output · `rawOutput`（有序可读内容块） | 投影建议：原生实际提供且与 `summary` 不同时保留，正文不截断；完全相同只保留摘要，未记录不补造。 | 若保留，可核对模型原始结果与最终采用的摘要为何不同；它不是替换后的消息。 | **偏差**：模型流路径源有 `rawOutput`，其他路径可选；即使与采纳的 `summary` 不同，Output 也未展示。[region.ts 573](../../packages/compaction/compaction-basic/src/region.ts#L573)。 |
| Output · `usage`（计量对象） | 投影建议：取本次原生输入、输出及可用缓存、推理用量；缺值不记零。 | 为独立摘要生成的真实消耗提供证据，不能同估算的覆盖 token 或主模型用量合并。 | **偏差**：源按可用性写 `usage`，摘要 Output 未选；生成用量属性也只处理 `assistant/message`。[投影 895](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L895)、[投影 1732](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1732)。 |

**执行依据与缺口：** `sym-08382` 记录选区与摘要成果；须查同源替换 `user/message` 的表面操作来证明状态版本变动。原生 `llmStreamCall=true` 只说明生成路径，主循环 `llm/dispatch` 不保证覆盖摘要；[采集未启用、超限或审核未通过](../../packages/session/session-telemetry-autoeval/src/index.ts#L802-L854)以及[队列容量不足](../../packages/session/session-telemetry-autoeval/src/outbox.ts#L456-L462)均可能只留下摘要，不能拼主流程的 `request_view`。对照 [DSH 摘要字段](DSH/dsh_observation_source_objects.md#L1709-L1712)时，保留“摘要提议、实际替换、事务结束”三步。APUS 同次 `compactionId` 只用于核对事务，实际写入边还要求[替换操作及其来源](../../packages/compaction/compaction-basic/src/region.ts#L576-L600)匹配；即使同轮两份摘要正文相同，也不能交换它们的写入关系。

<a id="event-compaction-prune"></a>
### `compaction/prune` → `compaction`

**入口核对 · 部分符合。** `compaction` 单独记裁剪，标准操作名相同。说明未交代针对旧工具结果先计量后替换；无候选不写，替换失败仍可留计量。[投影 3483](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3483)、[投影 911](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L911)，[compaction-tool-result-pruner 149](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L149)。

**出现位置：** 上下文处理中的快速裁剪记录；不要把它自动挂进一次语言模型摘要。**触发与源码：** [ToolResultPruner.pruneSession](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L136-L178) 找到可裁剪的旧工具结果时，先写计量事件，再以原生 `replace` 写较短的工具结果；无候选不写。保留。

**Metadata.description：** 框架尝试缩短较早的工具结果以腾出上下文，不调用摘要模型；本条先记裁剪目标，是否完成替换查随后的同来源结果引用。`gen_ai.operation.name=compaction`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `shadowedRange`（源序号区间） | 取 `start`、`end` 的含端点区间。当前裁剪分支逐条处理结果，两个端点相同。 | 告知准备缩短的是哪条历史工具结果；不等于删除原始日志。 | **符合**：按原键给 `shadowedRange`；实际逐条写，`start=end` 即被裁工具结果的源序号。 |
| Output · `shadowedSeqs`（源引用列表） | 投影建议：用其作为精确关联列表；当已知它与单点区间完全同义时只呈一次，不重复写两个键。 | 为后续替换的来源精确定位；需要核对结果事件的 `sourceEventSeqs` 和 `surfaceOp`，不能仅用相邻事件相认。 | **符合**：当前生产者固定 `shadowedSeqs=[seq]`，与单点区间同义，面板只写区间即可定位；不代表已验证后续替换。 |
| Output · `shadowedTokenCount`（非负整数，估算 token） | 取原结果估算量；不是新结果与旧结果的净差，也不等于收费。 | 说明先前工具内容所占估算预算，实际缩短是否改变后续请求还须查看其新版本。 | **符合**：原样取 `shadowedTokenCount`，计旧结果估算量，不是净节省量。[compaction-tool-result-pruner 163](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L163)。 |

**执行依据与缺口：** `sym-08410:method:pruneSession` 的业务变更要由旧结果、计量事件、引用该旧结果的替换事件共同确认；没有替换时，计量事件不能证明修改成功。裁剪函数的内部遍历、字符比较和具体参数未单独采集。

<a id="event-compaction-end"></a>
### `compaction/end` → `compaction_end`

**入口核对 · 部分符合。** `compaction_end` 随当前父节点收尾。没有 `status` 不一定报完成；匹配时先判 `error`，失配报 `unmatched`，压力重放证据异常报 `unverified`。[投影 754](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L754)、[投影 4371](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4371)，[写入 3925](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3925)。

**出现位置：** 同次压缩的结尾；有轮号归该轮，`turn:null` 仍在轮次间。**触发与源码：** [compactSurfaceRegion](../../packages/compaction/compaction-basic/src/region.ts#L286-L329) 正常收尾或尝试记录失败终态；关闭报错可留下未匹配的开启记录。原生没有 `status`。当前写入先检查开启记录与轮号；匹配时优先处理 `error`，再检查适用的压力回放证据，最后才按兼容状态或缺状态显示完成。

**Metadata.description：** 这是同次压缩的收尾，原生错误存在时显示失败；上下文是否推进、是否允许重试和是否完成持久化是三件不同的事。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `compactionId`（字符串） | 投影建议：取结尾真实 ID，按同来源关联开启；结束未出现时保留未结算，不伪造输出。 | 区分哪次压缩已出现终止记录；不是摘要调用 ID。 | **部分**：Output 已保留 `compactionId`；匹配开启后 Input 也重复，首个同号记录用于比轮号，未校验开启唯一性。[投影 758](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L758)、[投影 1781](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1781)、[投影 1812](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1812)。 |
| Output · `error`（字符串） | 投影建议：保留源 `error` 全文；没有该字段不将其写成空错误。 | 解释失败的提交或摘要路径；即使出现错误，先前已经成功提交的局部修改可能仍有效。 | **部分**：正常配对时写失败及 `error` 全文；缺开启或轮号冲突先走 `unmatched` 分支，可能遮住原错误。兼容 `reason` 另保留。[投影 762](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L762)。 |
| Output · `generationAdvanced`（布尔） | 投影建议：原字段存在才取，保留 `false`。表示关闭时的表面替换代次是否高于恢复基线。 | 新历史是否已经推进，是溢出恢复时能否安全重试的条件之一，并不证明摘要或整次业务成功。 | **偏差**：原生成功和失败收尾都记录 `generationAdvanced`，Output 未取；重放校验使用 `false` 拒绝匹配，不等于展示。[region.ts 205](../../packages/compaction/compaction-basic/src/region.ts#L205)，[投影 1865](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1865)。 |
| Output · `retryDecision`（枚举） | 投影建议：原生 `not-applicable`、`preserve-error`、`retry`。已证实当前 `recovered` 由同一 `retryAuthorized` 派生，不另重复输出；旧记录若仅有 `recovered` 保留其真实值并标口径。 | 溢出且代次推进、未取消时才允许重试，否则保留原错误；这里不是重试已开始或网络已送达。 | **偏差**：未展示 `retryDecision` 或旧 `recovered`；溢出且替换代次推进、未取消才授权重试，先裁剪再摘要失败也可能获准。其他触发为 `not-applicable`。[region.ts 206](../../packages/compaction/compaction-basic/src/region.ts#L206)。 |

**执行依据与缺口：** 同一压缩身份提供开启到收尾的业务顺序；`closingObservation` 只报告净条件，源日志中的结尾不能替代其后另行发生的 `flush` 或提供方重试结算。

<a id="event-image-offload"></a>
### `image/offload` → `image_offload`

**入口核对 · 部分符合。** `image_offload` 固定挂根，说明误限压缩并断言已重试；主循环和摘要都能触发，无可省略图不记，记录只支持后续文字替代。[投影 3498](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3498)、[投影 1079](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1079)，[写入 3451](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3451)，[compaction-image-offload 27](../../packages/compaction/compaction-image-offload/src/index.ts#L27)。

**出现位置：** 请求或压缩重试之前的上下文处理记录；不能从归组推定具体失败调用。**触发与源码：** [offloadOldestImages](../../packages/compaction/compaction-image-offload/src/image-offload.ts#L16-L46) 选择最早的可省略图片后追加目标记录；主循环和摘要均可调用，同一载荷里没有入口名或失败请求 ID。保留。

**Metadata.description：** 指定消息中的旧图片被标记为省略；后续适配时以文字提示替代其字节，原消息和附件不删除，也不保证重试已经发生。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `targets`（目标列表） | 投影建议：取 `targets[].seq` 和 `imageIndexes[]`。在原消息的图片子序中从零计，不数非图片块，既有已省略图仍占原索引；重复附件引用按实际出现位置。 | 精确核对本次改变了哪些消息版本中的图片呈现，后续模型请求只见省略提示，不因此得到当前图片的字节。 | **偏差**：原生逐消息给 `seq` 和从零计的 `imageIndexes`，已省略图仍占位；投影只计数量，丢失具体位置。[image-offload.ts 23](../../packages/compaction/compaction-image-offload/src/image-offload.ts#L23)。 |
| Output · `messages`、`images`（非负整数） | 现行仅显示条数与图片数，分别取目标对象数量和各列表长度之和。设计上有 `targets` 即可计算，不另列纯计数行；兼容只见计数时不声称对象级覆盖。 | 表示这次省略的规模，不代表覆盖全部历史图片、释放多少真实预算，亦不能恢复具体哪个图片被省略。 | **部分**：`messages` 取目标数，`images` 合计索引数；源有明细时仍仅显示这两个计数，缺 `targets` 则无输出。 |

**执行依据与缺口：** `sym-08395` 提供可用原生目标差量；没有一一对应的失败请求身份、尝试调用参数或省略前后提供方输入字节。后续有效请求须独立配对。

<a id="event-reflex-context-cache-anchor"></a>
### `reflex/context-cache-anchor` → `context_cache_anchor`

**入口核对 · 部分符合。** 已有步骤级 `context_cache_anchor`，新建、前移或旧历史补写都用它。说明把保护锚误称已复用的压缩快照。[投影 3516](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3516)、[投影 1709](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1709)，[写入 1831](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1831)，[reflex-context.ts 208](../../packages/experimental/system3/src/reflex-context.ts#L208)、[reflex-context.ts 233](../../packages/experimental/system3/src/reflex-context.ts#L233)。

**出现位置：** 已知请求前的上下文保护记录；历史恢复补锚归准备步骤，不强挂某个派发。**触发与源码：** [installReflexContext](../../packages/experimental/system3/src/reflex-context.ts#L207-L236) 在主循环请求进入包装器时更新首个或前移锚点，也可为有旧请求痕迹但无锚点的历史补写。**处置：** 当前已有专门节点。锚点是历史保护边界，不可按说明推定缓存命中。

**Metadata.description：** 运行时保留即将用于请求的历史保护锚点，避免后续替换越过已冻结范围；该锚点既不是缓存命中，也不是模型实际收到的字节边界。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `throughSeq`（源序号） | 取该次锚点的原生历史终点（包含该序号），以同来源定位；不改成派发的 `prefixEnd`。 | 尝试保护的历史范围末端，重放时可连同旧保护值取较大者；本条不证明原有效保护值恰好等于这次数值。 | **符合**：Output 已取原生 `throughSeq`；重放取旧保护值与该序号的较大者，不代用派发前缀。[reflex-context-state.ts 48](../../packages/experimental/system3/src/reflex-context-state.ts#L48)。 |
| Output · `snapshot`（对象，选填） | 投影建议：仅需要比较冻结所依据的任务范围时取原生 `revision` 及可授权查阅的 `topic`、有序 `constraints`；原位置能精确引用时优先引用，不复制到元数据。 | 说明记录锚时上下文已知的任务表述和限制；它是已有状态的截面，不是此操作修改了目标或承诺向模型发送。 | **部分**：只要有 `snapshot` 就整份输出 `revision`、`topic`、`constraints`，不筛查用途，空串与空列表也可保留；旧记录不补。[投影 1709](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1709)。 |

**执行依据与缺口：** `sym-10385` 安装的两条路径都可以产生锚；源端没有入口判别或调用 ID 时不能从锚点正好相邻的记录判断是哪条路径。`version=1` 用于解释原生载荷，不需作为业务面板。

<a id="event-reflex-context-projection"></a>
### `reflex/context-projection` → `context_projection`

**入口核对 · 部分符合。** `context_projection` 随开放节点显示，说明称重排，实际按块省略或恢复。步前、压缩准备及工具均可触发；修订过期或无有效目标不写，冻结处另补消息。[投影 3507](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3507)、[投影 1708](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1708)，[reflex-context.ts 165](../../packages/experimental/system3/src/reflex-context.ts#L165)、[reflex-context.ts 309](../../packages/experimental/system3/src/reflex-context.ts#L309)、[reflex-context.ts 329](../../packages/experimental/system3/src/reflex-context.ts#L329)、[reflex-context.ts 367](../../packages/experimental/system3/src/reflex-context.ts#L367)。

**出现位置：** 请求前的上下文处理或恢复记录，跟随有确切归属的业务步骤。**触发与源码：** [apply](../../packages/experimental/system3/src/reflex-context.ts#L164-L182) 在修订仍匹配且有可用目标时记录应用的最终范围；省略动作不提交无法降低估算的目标，恢复无此限制。保留，不补造选段模型或工具身份。

**Metadata.description：** 运行时按原消息块省略或恢复指定文本范围，保留消息身份与调用关系；没有派发证据时，不能把表面修改当作已送给模型。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `revision`（非负整数） | 投影建议：取应用前核对的原生上下文修订；事件版本号不写入本字段。 | 防止在过期上下文上应用原选段，解释为何比较时必须找到覆盖前的正确消息版本。 | **偏差**：写入前已校验并记录 `revision`，Input 未取；不能用载荷版本 1 替代。 |
| Output · `action`（`remove` / `restore`） | 取源端实际动作，不从计量符号猜。 | 表示后续派发时该范围会减少可见内容还是恢复内容；不修改原始日志，也不表示其他缺失片段已恢复。 | **符合**：Output 直接按原键取 `action`，可区分 `remove` 和 `restore`，不从估算量推断。 |
| Output · `targets`（目标列表） | 投影建议：取同来源 `seq`、从零计 `block`、应用后的完整 `hidden` 区间和估算 `tokenDelta`。每段 `start` 含、`end` 不含，按 UTF-16 码元，`firstLine`、`lastLine` 从 1 起且含端点。`hidden=[]` 确认整个目标块恢复，按有意义空值登记，不以缺失代替。`original` 是校验参考，引用原生对应块验证，不转储一份重复正文。 | 精确定位哪些块、哪些字符后来对模型可见；依赖已核目标版本，`tokenDelta` 仅为新旧估算差，不是调用费用。 | **偏差**：未展示 `targets` 的源序号、块序、UTF-16 区间、行号和 `tokenDelta`；全恢复的 `hidden=[]` 也不可见。[reflex-context.ts 129](../../packages/experimental/system3/src/reflex-context.ts#L129)、[reflex-context.ts 317](../../packages/experimental/system3/src/reflex-context.ts#L317)、[reflex-context.ts 367](../../packages/experimental/system3/src/reflex-context.ts#L367)。 |

**执行依据与缺口：** 可从原生目标引用、原文校验和应用前后可见范围恢复业务上的文本投影变化；策略选择完整请求、各目标未入选原因以及函数内部调用实参仍不可观测，不能从本事件推断恢复前后的真实请求。

<a id="domain-tools"></a>
## 工具执行、审批与外部能力

先看工具准备和模型提出的调用，再按调用身份查排程、审批和结果。程序内部发起的子调用有自己的开始与结算；网页检索的后端请求、检索汇总和返回给模型的内容也是不同事实。

<a id="event-tool-catalog-resolved"></a>
### `tool/catalog-resolved` → `tool_definitions`

**入口核对 · 部分符合。** `tool_definitions` 随步骤准备项重排，步骤未开即终止时仍保留；说明把准备清单说成已发送，未区分作用域限制和程序入口合并。追加失败仅告警。[投影 3133](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3133)、[投影 529](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L529)、[写入 1831](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1831)、[agent.ts 384](../../packages/core/agent-loop/src/agent.ts#L384)。

**出现位置：** 步骤内的请求准备区，和生效工具目录相邻。**触发与源码：** [`ReactLoopAgent.appendCatalogResolved`](../../packages/core/agent-loop/src/agent.ts#L382-L400) 在提示词组装后写准入与排除项；可早于 `step/start`，展示归到对应步骤，源序号与时间不改。**处置：** 保留；修订“已发送”措辞，准备阶段的目录不是派发凭证。

**Metadata.description：** 看框架在这一步准备让模型直接选用哪些工具，以及哪些工具因作用域或程序化工具模式没有单独列出。实际派发的完整定义看严格配对的 `request_view`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `admitted`（对象数组） | 投影建议：按 `data.admitted[]` 原顺序保留 `{name, schemaDigest}`；当前只显示名称。只有登记空目录例外后才显式保留 `[]`。 | `name` 是准备提供给模型的工具；`schemaDigest` 是当时参数定义的摘要，可对照定义版本，不能还原参数结构。同名摘要不同表示定义有差异；目录决定模型可直接选用哪些工具。 | **部分**：按顺序仅取 `name`，丢 `schemaDigest`；空目录仍输出 `[]`，未登记空值例外（[写入 982](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L982)、[写入 3596](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3596)）。 |
| Output · `withheld`（对象数组） | 取 `data.skipped[]` 的真实 `{name, reason}`，只在有排除项时显示。 | `restricted` 表示作用域不允许直接列出；`ptc-collapse` 表示合并到程序化工具入口，不等于关闭该能力。用它区分“模型没被提供”与“模型有但没选”。 | **符合**：非空 `skipped` 映射为 `withheld`，逐项保留 `name` 和 `reason`；空列表不写。 |

**执行依据与缺口：** 目录是 `PromptAssembly` 接口的 `tools` 属性及工具注册表遗漏解释的投影，与组装顺序相关；不含完整 `ToolLayer` 的 `tools` 和 `restrictions` 两个属性 的对象版本，也不证明派发发生。

<a id="event-tool-call"></a>
### `tool/call` → `tool_call`

**入口核对 · 部分符合。** `tool_call` 在步骤或排程组内标 `execute_tool`，无子项仍标容器。说明误称已执行：取消也补提议和未派发结果，调度异常可能只留提议。[投影 3289](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3289)、[写入 3471](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3471)、[tool-calls.ts 172](../../packages/core/agent-loop/src/tool-calls.ts#L172)、[tool-calls.ts 300](../../packages/core/agent-loop/src/tool-calls.ts#L300)。

**出现位置：** 步骤 → 该次工具调用行；同一交互中的审批和结果可展开查看。**触发与源码：** [`appendToolCall`](../../packages/core/agent-loop/src/tool-calls.ts#L298-L315) 在准备调用前追加；取消后未派发的调用也会成对补写 `tool/call` 与错误结果。**处置：** 保留；有子事实时才作容器，无子事实退为叶子。

**Metadata.description：** 工具阶段显示模型请求执行的工具与参数。这个节点也可能是取消后补记的提议，须结合配对结果或排程判断是否进入工具体。`gen_ai.operation.name` 为 `execute_tool`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `name`（字符串） | 取落盘时 `data.name`；不拼入 Observation 基础名称。 | 模型指定的注册名，用于工具查找；不存在或当前不可用时，提议可能直接失败。 | **符合**：`name` 原样进入 Output，不拼进基础名称（[投影 469](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L469)）。 |
| Output · `arguments`（字符串） | 取 `data.arguments` 的完整原始文本，不重新序列化；不重复到 Input。 | 模型提交的参数文本决定候选调用如何解析。空文本在源码中解析成 `{}`、不合法 JSON 保留为字符串，但界面不把解析结果当作模型原文，也不把原文当作校验、守卫或包装后实际执行参数。 | **部分**：仅 Output 保留参数原文，非法 JSON 不改写；空串也照写，未登记空值例外。执行侧才把空文本解析为 `{}`（[tool-calls.ts 108](../../packages/core/agent-loop/src/tool-calls.ts#L108)）。 |
| Output · `callId`（字符串） | 取 `data.callId`；与来源会话及该事件原生序号一起保存。 | 关联请求中的工具提议、执行阶段与最终结果；不能拿调用编号去匹配另一会话，也不能把它当成尝试号。 | **符合**：Output 保留 `callId`，源序号另记；不是尝试编号。树的归组精度另见排程。 |

**执行依据与缺口：** [`executeToolCalls`](../../packages/core/agent-loop/src/tool-calls.ts#L61-L113)（`sym-08794`）从工具块生成候选，再按当时注册视图准备。记录没有完整的 `ToolRunContext`、实际尝试内的实参版本或副作用，不能恢复 `ToolRuntime` 内部调用边。

<a id="event-tool-pre-execute-decision"></a>
### `tool/pre-execute-decision` → `tool_pre_execute_decision`

**入口核对 · 部分符合。** `tool_pre_execute_decision` 按当前工具层级挂载。说明只提允许和拒绝；有询问时先拿到结论，符合条件再查守卫，之后才写；取消也可记录。无所属会话不写。[投影 3323](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3323)、[写入 4409](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4409)、[tools 1725](../../packages/core/tools/src/index.ts#L1725)、[tools 2041](../../packages/core/tools/src/index.ts#L2041)。

**出现位置：** 工具调用的展开区，审批和工具体派发之前的决定。**触发与源码：** [`ToolRuntime.appendPreExecuteDecision`](../../packages/core/tools/src/index.ts#L2033-L2053) 在执行前监听或守卫给出判定时追加；无归属 Agent 不写。**处置：** 保留，补齐来源已给出的调用身份、判定阶段和询问结论。

**Metadata.description：** 工具派发前在这里检查策略、审批和适用的守卫。`decision=allow` 是执行前监听链的决定；同条记录若有 `decidedBy=guard` 和拒绝原因，应读成守卫拦下了派发，而不是已放行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `name`（字符串） | 取 `data.name`；不复制工具参数。 | 当前要判定的工具；不同工具可能经过不同守卫，不是成功执行的工具清单。 | **符合**：Input 只选 `name`，不带参数。 |
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，只在同来源会话与已知调用身份下关联。 | 将此判断归到正确的工具或子调用，避免并行同名工具串线；不决定权限本身。 | **偏差**：`callId` 可供排程重排，未进 Input，不能直接核对子调用。 |
| Output · `decision`（枚举） | 取原生 `allow`、`deny`、`ask` 或 `cancel`；它记录执行前监听链的 `gate` 的 `kind`，不是工具体终态。 | `ask` 后仍需核审批结果，`allow` 后仍可能被守卫拦下，`deny` 或 `cancel` 须结合后续结果读作未派发而非工具执行失败。 | **符合**：Output 原样取 `decision` 的四种监听结论；不按后续审批改写（[投影 1718](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1718)）。 |
| Output · `reason`（可选字符串） | `data.reason` 有实际内容才保留全文，不推测未记录理由。 | 执行前策略给出的判断理由；帮助解释工具为什么没继续，不能从同名工具的理由反推。 | **部分**：原样输出 `reason`，缺键省略，空串未过滤；来源是最终拒绝理由，也可能来自守卫或审批，不一定是最初的询问理由。 |
| Output · `decidedBy`（`pre-execute` 或 `guard`） | 投影建议：取 `data.decidedBy`，不把 `attributed:false` 解释为具体监听器身份。 | 指派发前的哪一层形成决定；改变的是判定位置，不说明是哪位应答者或哪个插件。 | **偏差**：未输出 `decidedBy`。仅初判 `allow` 且有拒绝理由时记 `guard`；初判 `ask` 获批后又被拦截仍记 `pre-execute`。 |
| Output · `askResolution`（可选枚举） | 投影建议：原样取 `data.askResolution`；只有原生记录获准一次、取消、拒绝、不可用或无服务时保留。 | 说明执行前的询问怎样结束；只有获准一次能通过这项审批要求，结果仍由后续派发与结算确认。 | **偏差**：未输出 `askResolution`；获准一次、拒绝、取消、通道不可用及无服务均丢失，无 Agent 本就无记录。 |

**执行依据与缺口：** `decision` 和 `askResolution` 提供控制分支；不含执行前监听链各次调用的完整参数、返回值或现场工具注册表版本。

<a id="event-approval-asked"></a>
### `approval/asked` → `approval_requested`

**入口核对 · 部分符合。** `approval_requested` 在轮内按调用号参与分组，无号时仍可随邻项挂载。只写 Input；说明误称必等人工，实际策略可直接拒绝，轮外请求先抛错。[投影 3439](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3439)、[写入 4408](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4408)、[写入 2152](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2152)、[user-approval 226](../../packages/interaction/user-approval/src/index.ts#L226)。

**出现位置：** 轮次中的审批检查项；能核对调用身份时挂到对应工具下。**触发与源码：** [`ApprovalService.request`](../../packages/interaction/user-approval/src/index.ts#L226-L249) 先确认轮次开启，再分配编号并追加询问，然后才作判定。**处置：** 询问条件只写 Input，不重复写 Output；审批结论由同一编号的 `approval_decided` 单独承载。

**Metadata.description：** 这次操作进入审批服务，Input 给出所问的工具、调用和理由；策略可直接拒绝，不能据此断定已弹窗或有人等待。最终结论按同一审批编号查找。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `id`（字符串） | 取追加时生成的 `data.id`；旧记录缺失则不补造。配对键为来源会话与这次审批编号。 | 区分同一工具内或多次尝试发起的询问；只作关联，不是许可。 | **符合**：Input 取新分配的 `id`，旧载荷缺号不补。 |
| Input · `toolName`（字符串） | 取 `data.toolName`。 | 审批请求指向的工具；名字相同不代表所问动作相同，参数看原调用。 | **符合**：Input 取请求方给出的 `toolName`，不复制参数。 |
| Input · `callId`（可选字符串） | 请求者实际给出时取 `data.callId`。 | 指向具体工具请求；缺失时仍可凭审批编号配对结论，不能用邻近工具补。 | **符合**：Input 仅留实有的非空 `callId`，不按相邻调用补字段。 |
| Input · `reason`（可选字符串） | 取请求者给出的 `data.reason` 全文。 | 说明为什么请求批准；不是应答者的意见或权限来源。 | **符合**：Input 保留非空 `reason` 全文，未用应答意见替代。 |

**执行依据与缺口：** 询问是编号的创建点；`ApprovalService.request` 的 Agent、取消信号及应答链状态没有在本事件保存为可回放参数。

<a id="event-approval-decided"></a>
### `approval/decided` → `approval_decided`

**入口核对 · 部分符合。** `approval_decided` 按询问编号归组，但同号重复时面板取首条、批内归组取最后一条有调用号的记录。说明把策略拒绝说成人工拒绝，且误称策略直接放行；取消、回退及应答异常另有路径。[投影 3451](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3451)、[投影 1945](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1945)、[写入 1989](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1989)、[user-approval 286](../../packages/interaction/user-approval/src/index.ts#L286)。

**出现位置：** 对应 `approval_requested` 的结算；应用到工具链是一次授权决定，不是工具最终结果。**触发与源码：** [`ApprovalService.request`／`decide`](../../packages/interaction/user-approval/src/index.ts#L235-L249) 在获得规范结论后追加；[`decide` 的策略、应答和竞态分支](../../packages/interaction/user-approval/src/index.ts#L284-L337) 决定结论路径。**处置：** 保留；适配层从询问回查的工具身份放 Input，保留原生结论，删除同义 `approvalStatus`。

**Metadata.description：** 审批结果区分允许一次、拒绝、取消和通道不可用；拒绝可由会话策略直接作出，不一定有人答复。结合 `decisionPath` 看判定是怎样产生的。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `id`（字符串） | 投影建议：从 `data.id` 取值；同来源会话且唯一匹配同号 `approval/asked` 后才解析调用。 | 指明被结算的询问；原询问缺证时保留编号，不造工具或人工答复。 | **偏差**：`id` 只作回查条件，未进 Input；缺询问时也不展示该编号。 |
| Input · `toolName`（可选字符串） | 投影建议：从匹配询问取 `toolName`，目前在 Output。 | 让读者无需翻找即可知道决定作用于哪个工具；并发同名调用仍按各自编号区分。 | **偏差**：同源索引中按序取首个同号询问的 `toolName`，放在 Output，不校验唯一性（[投影 874](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L874)）。 |
| Input · `callId`（可选字符串） | 投影建议：匹配询问确有 `callId` 才回填，当前在 Output。 | 连到该次工具动作，不改变允许结果，也不匹配另一来源的同号调用。 | **偏差**：从同号询问回填 `callId` 到 Output；未验证唯一性，无匹配时省略。 |
| Output · `outcome`（枚举） | 原样保存 `data.outcome`。 | `allowed-once` 只准这次；`rejected` 拒绝；`cancelled` 没有继续审批；`unavailable` 是不能得到可用批准。后三者均不继续受保护的操作，但原因不同。 | **符合**：四种 `outcome` 原值均保留；另生成重复的 `approvalStatus`，其中 `allowed-once` 简化为 `allowed`。 |
| Output · `decisionPath`（可选枚举） | `data.decisionPath` 原样保留。 | `session-policy` 是策略直接定案；`answerer`、`answerer-error`、`answerer-normalized` 分别表示应答返回、抛错或返回值不合法；`delegated-default` 是链末默认；`signal-aborted` 与 `abort-race` 区分开始时已取消和等待中取消。 | **符合**：实有的 `decisionPath` 原样输出，可区分策略、应答、异常、非法返回、默认及两种取消路径。 |
| Output · `responder`（可选枚举） | 只在原生带 `unattributed` 时写。 | 表示应答链没有提供身份，不能把它译成“真人批准”。本字段用于解释归因，不驱动派发。 | **符合**：仅有值时输出 `responder`；原生应答、异常或非法返回记 `unattributed`，策略和取消不补人名。 |

**执行依据与缺口：** `id` 对齐请求和结算，`outcome` 给出审批控制边；应答者实例及底层回调的实参与返回值没有采集。

<a id="event-approval-unavailable"></a>
### `approval/unavailable` → `approval_unavailable`

**入口核对 · 存在偏差。** `approval_unavailable` 作为工具明细说明通道不可用，却未区分无服务与服务返回不可用。原生无服务分支两面板均无事实；兼容 `reason` 只在 Output，不是 Input。无 Agent 不写。[投影 3465](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3465)、[投影 1633](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1633)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)、[tools 2126](../../packages/core/tools/src/index.ts#L2126)。

**出现位置：** 对应工具的执行前判定区域，独立于正常审批请求／结算。**触发与源码：** [`ToolRuntime.appendApprovalUnavailable`](../../packages/core/tools/src/index.ts#L2126-L2141) 在工具要求询问但没有审批服务的降级拒绝路径写入。**处置：** 保留名称，补显式面板；当前回退字段 `reason` 不对应原生 `askReason` 或 `denyReason`。

**Metadata.description：** 工具需要批准，但当前没有审批服务，因此该工具请求被拒，不会出现同编号的人工审批结论。这与审批服务到场但返回 `unavailable` 是两条路径。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，按来源会话关联工具。 | 指明被拦下的那次工具请求，不能拿它当审批编号。 | **偏差**：原生 `callId` 可参与分组，Input 未取。 |
| Input · `toolName`（字符串） | 投影建议：取 `data.toolName`，不复制参数全文。 | 说明哪个工具触发了询问要求。 | **偏差**：原生 `toolName` 未进 Input。 |
| Input · `askReason`（可选字符串） | 投影建议：原样保留 `data.askReason`。 | 进入询问分支的业务理由；不是没有服务的原因。 | **偏差**：实有的 `askReason` 未进 Input，也不会自动改名为 `reason`。 |
| Output · `degradeCause`（`no-service`） | 投影建议：原样取 `data.degradeCause`。 | 没有取得审批通道，直接走拒绝；不表示用户没有响应。 | **偏差**：未输出 `degradeCause=no-service`，无法从面板识别缺少审批服务。 |
| Output · `finalDecision`（`deny`） | 投影建议：原样取 `data.finalDecision`。 | 工具层没有取得批准，当前动作必须停止；不是工具体返回失败。 | **偏差**：未输出已有的 `finalDecision=deny`。 |
| Output · `denyReason`（字符串） | 投影建议：原样取 `data.denyReason`。 | 告诉读者本分支怎样解释拒绝；与 `askReason` 不互代。 | **偏差**：未取 `denyReason`。生产者优先复用 `ask` 的 `reason`，仅缺值时生成拒绝文字，不保证非空（[tools 2223](../../packages/core/tools/src/index.ts#L2223)）。 |

**执行依据与缺口：** 此路径证明需要审批的操作没有通过该门槛，不生成 `ApprovalService.request` 的调用边；无审批请求 ID 不是采集遗漏。

<a id="event-approval-policy"></a>
### `approval/policy` → `approval_policy`

**入口核对 · 部分符合。** `approval_policy` 在来源会话根下记录显式设置、SDK 创建或恢复时的覆盖及委派覆盖。说明及重复的 `result` 将 `ask` 说成必等人工；评测临时强制 `never` 优先，缺值或未知策略另报状态。[投影 4231](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4231)、[投影 700](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L700)、[写入 3451](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3451)、[user-approval 259](../../packages/interaction/user-approval/src/index.ts#L259)。

**出现位置：** 会话设置或子会话准备；它不属于一次工具调用。**触发与源码：** [`setApprovalPolicy`](../../packages/interaction/user-approval/src/index.ts#L101-L117) 持久化会话覆盖；[子会话策略覆盖](../../packages/subagent/subagent/src/child-agent.ts#L263-L279) 可注明委派来源。**处置：** 保留；只写实际设置，去掉由输入可完全复述的 Output `result`。

**Metadata.description：** 记录会话设置的审批覆盖：`ask` 才进入询问途径，`never` 会拒绝需要询问的请求；缺少覆盖记录时，不能从字典反推部署默认值。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `policy`（`ask` 或 `never`） | 取设置时 `data.policy`，依来源会话与源序维护最近已生效记录。 | 为接下来的审批设定分支；`never` 并不删除审批日志，`ask` 不保证有应答者。 | **符合**：Input 取本次 `policy`；服务逆序读最近覆盖，非法设置先抛错，投影不填配置默认值。 |
| Input · `source`（可选枚举） | 原生 `data.source` 为 `delegation` 时原样写；不补来源。 | 标明覆盖来自委派而非当前会话的显式操作；覆盖仍只作用于其来源会话。 | **符合**：仅带来源时取 `source`；子会话写 `delegation`，普通设置和 SDK 覆盖均无此字段（[写入 4440](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4440)、[child-agent.ts 275](../../packages/subagent/subagent/src/child-agent.ts#L275)、[server.ts 2794](../../packages/sdk/server/src/server.ts#L2794)、[server.ts 2853](../../packages/sdk/server/src/server.ts#L2853)）。 |

**执行依据与缺口：** 可回看会话覆盖的版本；`effectivePolicy` 的运行配置默认值和读取时点若无明示证据，不得据相邻事件补造。

<a id="event-tool-execution-plan"></a>
### `tool/execution-plan` → `tool_batch`

**入口核对 · 部分符合。** `tool_batch` 在步骤下按组员编号前移；未核延后项，散项按相邻位置归组。说明把允许交叠说成同时开始。空组、调度异常不写计划；取消只列已启动项。[投影 3332](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3332)、[写入 2113](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2113)、[写入 2152](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2152)、[tool-calls.ts 243](../../packages/core/agent-loop/src/tool-calls.ts#L243)。

**出现位置：** 步骤下、相关工具行外层的排程分组；DeepSeek 视图没有同名原生行。**触发与源码：** [`runGroup`／`appendExecutionPlan`](../../packages/core/agent-loop/src/tool-calls.ts#L237-L295) 在组收尾、知道后续项有没有重新分类后追加；没有记录价值的空组不写。**处置：** 保留；展示可以把计划移到成员前，当前重排也会使用延后项及邻近事件，设计仅允许已核实启动的成员归组。

**Metadata.description：** 一组工具的实际排程方式：`parallel` 允许派发交叠，`exclusive` 形成排他屏障；末尾重新判为排他的项属于延后，不是本组启动。排程和展示次序均不是实测并发时刻。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `scheduleMode`（`parallel` 或 `exclusive`） | 取组结算时的 `data.scheduleMode`。 | 说明本组按并发池还是排他屏障调度；不表示池中每个工具实际同时启动。 | **符合**：Output 仅取真实 `scheduleMode`，并行池和排他组均保留（[投影 1717](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1717)）。 |
| Output · `parallelGroup`（可选整数） | 投影建议：取 `data.parallelGroup`，限定在同来源的本步骤；非跨步 ID。 | 将此回复内的并发池分开；用于读取排程，不代替各调用的原始开始或完成时间。 | **偏差**：并行组原生 `parallelGroup` 未输出。 |
| Output · `exclusiveBarrier`（可选布尔） | 投影建议：源端出现才保留，现行排他组写 `true`。 | 该组的排他工具是前后派发之间的屏障；字段未记录不能据此推断允许交叠。 | **偏差**：排他组有 `exclusiveBarrier=true`，面板未取；并行组原生省略。 |
| Output · `calls`（对象数组） | 投影建议：顺序保留 `data.calls[]` 的 `callId`、`name`、`exactParallel`、`reclassifiedTo`；并行组的尾项若改判排他，标为延后，不放进已启动成员。 | `callId` 和 `name` 指向请求；`exactParallel` 与 `reclassifiedTo` 说明实际排程类别。名单不能证明工具体已进入，取消后只补写的调用也可能不在名单。 | **偏差**：未输出 `calls`；重排只读 `callId`，不检查 `name`、`exactParallel` 或 `reclassifiedTo`，将改判排他的尾项也列为分组候选。 |

**执行依据与缺口：** [`runGroup`](../../packages/core/agent-loop/src/tool-calls.ts#L116-L234)（`sym-08796`）在并发时仍按模型顺序提交结果；排程边能约束允许何时启动，不能证明两操作无数据依赖，也不提供私有槽位的逐次变化。

<a id="event-tool-ptc-dispatch-start"></a>
### `tool/ptc-dispatch-start` → `tool_ptc_dispatch`

**入口核对 · 部分符合。** `tool_ptc_dispatch` 标 `execute_tool`，说明能区分程序与模型，但与父工具同级，会先关闭仍开放的父工具节点。选中后、准备前才写；排队放弃、参数快照失败或无 Agent 不写，孤立开始仍标容器。[投影 3364](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3364)、[写入 3466](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3466)、[ptc.ts 618](../../packages/core/tools/src/ptc.ts#L618)。

**出现位置：** 程序化工具（PTC）的父调用下，显示程序内部发起的子调用。**触发与源码：** [`createRunCodeTool` 中的 `binding` 的启动阶段 `start()`](../../packages/core/tools/src/ptc.ts#L608-L640) 在调度器选中子调用后、准备与权限判断前追加。只入队或启动前放弃，不补开始。**处置：** 保留；修订为显式根、父、子身份归组，当前按层级展示不等于精确配对。

**Metadata.description：** 程序提交的子调用开始准备，展开可查结构化参数及其后结算。它不是模型发起的新顶层工具调用，也不证明子工具体已获准执行。`gen_ai.operation.name` 为 `execute_tool`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `name`（字符串） | 投影建议：从当前 Output 移到 Input，值取 `data.name`。 | 程序请求的子工具名；注册表用它定位工具与权限规则，不是父工具名。 | **偏差**：子工具 `name` 仅在 Output（[投影 1715](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1715)），Input 未取。 |
| Input · `arguments`（结构化值） | 投影建议：按 `data.arguments` 保存日志用独立 JSON 解析副本；需要证明无参数时，`{}` 须登记为有效值例外。 | 说明子程序向调度器提交的实参，避免被接收侧原地修改影响记录；不是模型原始字符串，也不证明包装和校验后最终传入工具体的值。 | **偏差**：生产端为日志另建无损 JSON 副本；Input 未取 `arguments`，包括明确的 `{}`（[ptc.ts 186](../../packages/core/tools/src/ptc.ts#L186)）。 |
| Input · `rootCallId`（字符串） | 投影建议：取 `data.rootCallId`，限同一来源会话。 | 关联最外层工具调用，隔离不同程序发出的同名子工具。 | **偏差**：原生 `rootCallId` 未展示，排程重排也不据此找根调用。 |
| Input · `parentCallId`（字符串） | 投影建议：取 `data.parentCallId`。 | 指立即发起这次子调用的程序调用，不能全部挂回顶层工具。 | **偏差**：原生 `parentCallId` 未展示，写树未据此定位直接父调用。 |
| Input · `subCallId`（字符串） | 投影建议：从当前 Output 移入 Input；同会话按 `{rootCallId,parentCallId,subCallId}` 核对唯一开始和结算。 | 区分同一程序、同一工具的重复调用；与尝试序号无关。 | **偏差**：`subCallId` 在 Output，不在 Input；未用根、父、子三个标识唯一配对。 |
| Input · `submissionIndex`（可选整数） | 投影建议：原生存在时取 `data.submissionIndex`。 | 表明程序内提交顺序；实际派发、完成、日志追加不能按该序号推算。 | **偏差**：原生 `submissionIndex` 从 1 起计，未进 Input。 |

**执行依据与缺口：** 此起点只证明调度准备。若要确认子工具体进入，必须按原生提议序号和根、父、子身份与[工具体记录](#event-tool-body-execution)配对；某些实现会先追加子提议再记录父工具体的进入，不能靠两行先后排除这种归属。没有工具体证据时保留缺口，不从准备参数和派发副本倒推实际参数或耗时。

<a id="event-tool-ptc-dispatch"></a>
### `tool/ptc-dispatch` → `ptc_dispatch_result`

**入口核对 · 部分符合。** `ptc_dispatch_result` 先向绑定函数返回值或错误，再异步整理日志；取消时绑定函数仍可丢弃结果。说明未区分日志预览与实际返回；交错或孤立结果也会关闭当前父节点。[投影 3349](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3349)、[写入 3925](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3925)、[ptc.ts 563](../../packages/core/tools/src/ptc.ts#L563)、[ptc.ts 679](../../packages/core/tools/src/ptc.ts#L679)。

**出现位置：** 对应程序子调用的结算行；缺匹配起点时在已知父调用内单独展示结果，不闭合邻近子调用。**触发与源码：** [`createRunCodeTool` 中的 `binding` 的结算阶段 `settle`](../../packages/core/tools/src/ptc.ts#L563-L605) 先把值或错误送给沙箱程序，再整理并追加日志副本。**处置：** 保留。AutoEval 已在 Output 保留原生提供的父子身份、可读日志正文和失败详情；这些字段提供配对证据，但当前树写入器尚未保证并行或交错子调用按三个调用标识精确挂载。

**Metadata.description：** 这是程序子调用结算时写下的日志副本。内容可能因转存只剩预览和定位符；不能把它当成程序实际返回值、顶层模型输入或父工具最终结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `arguments`（可选结构化值） | 投影建议：仅匹配不到开始记录时，保留本事件实有的 `data.arguments`，标明未知起点；已有开始时不再重复。 | 让孤立结算仍能解释被提交的参数；不能由它倒造开始时刻或实际执行体的实参。 | **偏差**：有无匹配开始都不取 `arguments`，也不标记孤立结算（[写入 4361](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4361)）。 |
| Output · `name`（字符串） | 取 `data.name`，不从父工具名推断。 | 说明哪个子工具产生了这份结算；单次子调用失败不等于程序失败。 | **符合**：Output 取子调用实有的非空 `name`（[投影 609](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L609)）。 |
| Output · `rootCallId`（字符串） | 有值时取原生 `data.rootCallId`，定位时限定来源会话。 | 找到承载本次子调用的顶层工具。 | **符合**：Output 保留非空 `rootCallId`，不改作直接父编号。 |
| Output · `parentCallId`（字符串） | 有值时取原生 `data.parentCallId`。 | 指出直接接收子调用结果的程序调用。 | **符合**：Output 保留非空 `parentCallId`；写树不据此选父节点。 |
| Output · `subCallId`（字符串） | 取 `data.subCallId`，连同根、父身份精确匹配开始。 | 将结果归到相应的重复或并行子调用，不靠相邻位置推断。 | **部分**：Output 保留 `subCallId`，但挂载和闭合未核对三重身份。 |
| Output · `isError`（布尔） | 取 `data.isError`，显式保留 `false`。 | 结果在程序侧走错误或成功值分支；父程序可自行捕获错误并继续。 | **符合**：仅取布尔 `isError`，明确的 `false` 不丢。 |
| Output · `content`（可读块数组） | 取 `data.content` 的日志副本；文本保留已记录原文，非文本按统一白名单；不拼接已经省略的内容。 | 用于在历史中查看子调用的结果样貌。程序接收的是执行返回值或错误文本，不一定等于这里的日志内容。 | **部分**：保留日志副本中的全文与块序，空块列表省略；附件还写白名单外的 `attachmentId`、`bytes`（[投影 2609](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2609)）。 |
| Output · `error`（可选对象） | 只在 `data.isError=true` 且确有内容时取 `data.error` 的 `name`、`code`、`reason`，不带其他字段。 | 解释子程序收到错误的大类及原因，不能凭该对象恢复程序收到的完整异常或其处理分支。 | **符合**：仅 `isError=true` 且有非空详情时写 `error`，限 `name`、`code`、`reason`。 |

**执行依据与缺口：** 多个子调用的日志可能因副本整理而晚于程序实际收值；`submissionIndex` 和并发计数不是逐对因果证明。本事件不保存成功的 `result.value`，现有内容副本不足以逆推出完整返回。

<a id="event-tool-body-execution"></a>
### `tool/body-execution` → 仅执行关联，不建可见节点

**入口核对 · 仅作关联。** `ToolRuntime.invokeToolBody` 仅在有提议、会话且开启取证时记录，默认关闭，追加失败只告警。写入器跳过节点，执行图另验进入和结算；缺记录不等于未派发。[投影 135](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)、[tools 1791](../../packages/core/tools/src/index.ts#L1791)、[execution_graph.py 205](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L205)。

**位置与用途：** 对应工具行或 PTC 子调用，只为该行补充实际工具尝试的关联证据，不新增同级节点。[`ToolRuntime.invokeToolBody`](../../packages/core/tools/src/index.ts#L1791-L1861) 只在启用 `recordBodyEvidence`（默认关闭）、有同源提议和 Session 时尝试追加记录；追加失败只告警。缺记录不等于未派发。

| 关联职责与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input 关联 · `arguments`（值证据） | 在工具体调用前复制准入后冻结的 `exec` 参数中的 `arguments`；不从模型的 `tool/call.arguments` 或结果文本反推。工具定义接口 `ToolDefinition` 的 `execute` 方法所接收的第二个实参 `exec` 并未作为完整绑定值保存。 | 核对工具实际收到的业务参数是否和模型提议一致；不能据此恢复上下文对象、默认值或工具内部的完整调用。 | **关联**：调用前复制已冻结的 `exec` 参数中的 `arguments`，随进入证据保存；不含第二个实参 `exec` 的完整对象。 |
| 源阶段 · `phase`（`entered` / `returned` / `threw`） | 函数调用返回待结算值后写 `entered`；同步抛错时在捕获分支补写 `entered` 和 `threw`。等待实际返回或拒绝后写对应结算。 | `entered` 证明进入过，但记录时间不是函数进入的瞬间。两个工具的记录区间可辅助定位，不用它排除同步部分的重叠。 | **关联**：调用返回待结算值后记 `entered`，随后记 `returned` 或 `threw`；同步抛错补记进入和抛错。校验器另接受非原生 `cancelled`。 |
| Output 关联 · `outcome`（值证据） | 返回取[可保存的 JSON 快照](../../packages/core/tools/src/index.ts#L2411-L2434)，真实 `null` 属已记录值；同步抛错分支只记值不可用，异步拒绝按实际可保存的错误证据记录。 | 区分返回、抛错和返回内容缺证。策略处理后的实时工具值、模型历史正文与工具体原始返回是三份不同的事实。 | **关联**：返回值可无损保存时记快照，含真实 `null`；同步抛错记不可用，异步拒绝提取错误名与消息，不能无损保存时标缺证。 |
| Input 关联 · `sessionReadSeqs`；Output 关联 · `sessionWriteSeqs`（可选同源序号列表） | 结算时把工具显式报告的 Session 读取和提交去重保存。同步写入可早于 `entered` 记录，但必须晚于对应提议；列表不记录每次重复读取或对象的内部赋值。 | 核对工具读了哪个已记录版本、写入指向哪次业务提交；工具后来抛错不抹掉已提交的副作用。缺字段不等于没有读写。 | **关联**：原生结算只记当前尝试显式报告并去重的同会话读写；写须晚于提议。校验器拒绝重复及越界引用，缺项不能证明无访问（[execution_graph.py 279](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L279)）。 |
| 来源关联 · `proposalSeq`、`callId`、`invocationId`、`receiverId`、`symbolRef`（关联身份） | 用同源提议和实际尝试身份配对，PTC 子调用再核 `rootCallId`、`parentCallId`；`receiverId` 标识工具定义对象，`symbolRef` 是注册来源与工具名。 | 区分同一提议下的多次尝试。这些是来源记录的身份，不冒充源码 `sym-*`，不分配本事件的 Observation 展示编号。 | **关联**：以 `proposalSeq`、`callId`、`invocationId` 配对，进入时记 `receiverId` 与注册来源加工具名的 `symbolRef`。子调用再核根和父，父尝试不唯一时标未解析。类型另允许 `symbolStatus=unavailable`，当前进入点直接组合 `symbolRef`，未见该标志实际写出。 |

[工具体证据](APUS/tool-body-evidence.md)要核对实际调用上下文。[记录范围](../../packages/core/tools/src/index.ts#L1602-L1612)限于本次尚未结束的尝试及所属会话中的原事件；写入须晚于提议。可回查[目标读取与提交](../../packages/goal/tool-goal/src/index.ts#L170-L214)和[待办提交](../../packages/todo/tool-todo/src/index.ts#L193-L202)。只有对应的 `sessionReadSeqs/sessionWriteSeqs` 存在才连边，不能根据工具名推定修改者。

<a id="event-tool-execute-deadline"></a>
### `tool/execute-deadline` → `tool_deadline`

**入口核对 · 存在偏差。** `tool_deadline` 位于调用明细，说明和取值把任何带码失败当成本层到期。未设限、下游直接抛错或无 Agent 时不写；上游中止与本层计时器有独立来源。[投影 3390](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3390)、[投影 598](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L598)、[timeout-policy 115](../../packages/guard/timeout-policy/src/index.ts#L115)。

**出现位置：** 对应调用的限时判定；与最终的 `tool_result` 区别。**触发与源码：** [`timeout-policy` 的 `tools/execute` 包装](../../packages/guard/timeout-policy/src/index.ts#L104-L147) 只为声明了 `timeoutMs` 的工具计时，收到下游结果后且有 Agent 才追加；下游直接抛出时没有这一结算。**处置：** 保留，纠正现行以“有错误码”判断到期的错误。

**Metadata.description：** `expired` 说明本层计时器是否真的到期并替换结果；有错误码不等于到期。`elapsed_ms` 计到本层收到结果，可能包含取消后等待工具退出的时间。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 投影建议：取原生 `data.callId`，一次调用下多条限时事实按各自原生序号保留。 | 将判定连接到该工具，不把不同尝试或嵌套包装的结果合并。 | **偏差**：`callId` 仅参与重排，未进 Input，无法靠面板区分多次判定的归属。 |
| Input · `timeoutMs`（整数，毫秒） | 投影建议：仅已安装限时并取得该事件时保留实际判定阈值；不用部署默认值回填。 | 本次真正启用的边界，与 `elapsed_ms` 一起解释到期；不是独立发布未使用的调参值。 | **偏差**：已生效的 `timeoutMs` 未进 Input，只有耗时可见。 |
| Output · `expired`（布尔） | 投影建议：按原生 `data.selfTimerWon` 派生；不再以 `finalErrorCode` 是否非空判断。 | `true` 表示本层计时器使包装器以超时结果替换下游返回；`false` 不排除其他失败或上游中止。 | **偏差**：按 `finalErrorCode is not None` 计算 `expired`，不看 `selfTimerWon`；普通带码错误、上游带码取消甚至空字符串都判为到期。 |
| Output · `abortSource`（枚举） | 投影建议：只保留用于区分业务结果的 `none`、`self-timer` 或 `upstream`，不附信号句柄。 | 区分未取消、本层计时器和上游取消；对上游是用户取消、外层限时等，不作进一步猜测。 | **偏差**：`abortSource` 未输出，丢失 `none`、`self-timer`、`upstream` 的区别。 |
| Output · `error`（可选字符串） | 原生 `data.finalErrorCode` 为字符串时保留原值。 | 当前包装层返回的结构化代码；没有代码既可能是成功，也可能是没有编码的失败，判断最终结果须看配对输出。 | **符合**：`finalErrorCode` 非 `null` 时映射为 `error`，无结构化码不补值。 |
| Output · `elapsed_ms`（毫秒整数） | 取 `data.elapsedMs`，历史浮点兼容记录按现行显示取整。 | 这是限时判定需要的收尾耗时，不是工具体的独占执行时间。 | **符合**：数值 `elapsedMs` 取整为 `elapsed_ms`，含等待下游退出的时间，零值保留。 |

**执行依据与缺口：** 有限时因果分支与包装层输出证据；没有独立的计时器起停时刻、信号状态各版本或工具体的完整实参及返回。

<a id="event-tool-retry-started"></a>
### `tool/retry-started` → `tool_retry_started`

**入口核对 · 部分符合。** `tool_retry_started` 在调用明细中标重试开始，说明提到工具名，面板却没有。前次失败可无错误码；无预算、已成功、额度耗尽、取消码或退避中取消都不再写。[投影 3381](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3381)、[投影 920](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L920)、[retry-policy 81](../../packages/guard/retry-policy/src/index.ts#L81)、[retry-policy 138](../../packages/guard/retry-policy/src/index.ts#L138)。

**出现位置：** 对应调用的重试时间线上，不另建同级工具调用。**触发与源码：** [`retry-policy` 的 `tools/execute` 包装](../../packages/guard/retry-policy/src/index.ts#L127-L154) 检查工具声明、前一结果、尝试限额与取消，在退避后重新校验取消，通过才写入，然后再次执行。**处置：** 保留；将前次错误作为触发输入，不把已开始写成已成功。

**Metadata.description：** 前次失败后，重试策略结束退避并准备再次进入执行链；`attempt=2` 是第一次重试。`priorErrorCode` 用于回看前次失败，本条不证明下一次工具体已经进入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，按同来源和尝试身份配对。 | 指出是在重试哪次工具调用，不产生新的顶层调用 ID。 | **偏差**：原生 `callId` 可供重排，未进 Input，也未按实际尝试身份配对。 |
| Input · `toolName`（字符串） | 投影建议：取 `data.toolName`。 | 读者可直接辨认重试对象；不重复保存原始工具参数。 | **偏差**：原生 `toolName` 未进 Input 或 Output。 |
| Input · `priorErrorCode`（可选字符串） | 投影建议：从现有 Output 移入 Input，有字符串才显示；原生 `null` 是上次失败无可用结构化代码，不是成功。 | 上次失败的分类是本次重试的原因证据；缺码时不以配置或日志位置猜出错误。 | **偏差**：`priorErrorCode` 仍在 Output，无结构化码时连 `null` 一起保留（[写入 3596](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3596)）。 |
| Output · `attempt`（正整数） | 取 `data.attempt`，包装器在再次调用下游执行链之前写入。 | 包含首试，`2` 是第一次重试；不是工具体尝试身份 `invocationId`，也不是同父显示编号。 | **符合**：Output 取 `attempt`；首试计入，第一次重试为 2。 |
| Output · `maxAttempts`（正整数） | 取原生 `data.maxAttempts`，只呈现本次包装器使用的上限。 | 包含首试的预算；即使还有额度，成功、取消或派发前中止也可能结束重试，不表示工具体必然执行这么多次。 | **符合**：Output 取该包装器本次使用的 `maxAttempts`，不是实际完成次数。 |

**执行依据与缺口：** 包装器先收到上次下游结果，再按失败、取消和预算决定是否重试。`priorErrorCode=null` 只表示该错误没有结构化代码；失败本身仍可能符合重试条件。`tool/retry-started` 能说明包装器到了再调用下游的节点，不能证明下一次工具体已经进入；实际进入和结算须看[工具体原生证据](#event-tool-body-execution)。`callId` 按来源和提议核对，不把 `attempt` 与 `invocationId` 按序号直接配对，也不把 `backoffMs` 当实测等待。

<a id="event-tool-pipeline-error"></a>
### `tool/pipeline-error` → `tool_pipeline_error`

**入口核对 · 部分符合。** `tool_pipeline_error` 在调用明细中按阶段解释异常。前置、执行包装、结果处理异常会记，工具体本身抛错只转为失败结果，无 Agent 不写。缺调用身份和抛错方。[投影 3403](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3403)、[投影 1713](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1713)、[tools 1884](../../packages/core/tools/src/index.ts#L1884)、[tools 2145](../../packages/core/tools/src/index.ts#L2145)。

**出现位置：** 对应调用的工具流水线错误细节，可以先于最终结果。**触发与源码：** [`ToolRuntime.appendPipelineError`](../../packages/core/tools/src/index.ts#L2142-L2168) 记录处理阶段抛出的错误被归入工具失败结果；无归属 Agent 不写。**处置：** 保留；补已有调用身份，不把管线失败等同于工具体业务失败。

**Metadata.description：** `stage` 说明失败发生在准备、审批、守卫、执行包装或结果处理的哪个阶段。最终工具结果独立记录，本节点不能替代它。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，同来源精确关联。 | 指向遇到管线异常的调用；不把同一步的其他调用算成失败。 | **偏差**：原生 `callId` 未进 Input；写树只可据其参与分组。 |
| Input · `rootCallId`（字符串） | 投影建议：仅需区分子调用世系时显示 `data.rootCallId`；与 `callId` 相同不再复述。 | 帮助查到嵌套调用的最外层工具，不改变失败归属。 | **偏差**：未取 `rootCallId`，嵌套调用与根调用不同时也省略。 |
| Input · `name`（字符串） | 投影建议：取 `data.name`。 | 说明哪种工具的处理链失败；工具名不是抛错方。 | **偏差**：未在 Input 展示出错工具的 `name`。 |
| Output · `stage`（枚举） | 原样取 `data.stage`。 | `pre-execute`、`approval`、`guard`、`execute-wrapper`、`projectContent`、`post-execute`、`materialize`、`finalizeContent` 区分拒绝前置与处理结果时出错。该阶段会把流水线转入错误结果。 | **符合**：Output 原样取 `stage`，覆盖监听、审批、守卫、执行包装及四类结果处理阶段。 |
| Output · `error`（对象） | 取 `data.error` 的 `name`、`message`、可选 `code`，保留消息全文。 | 说明如何失败；错误本身不能证明工具尚未运行，也不能归因到特定监听器。 | **符合**：Output 取原生 `error` 整对象，含 `name`、完整 `message` 和实有的 `code`。 |
| Output · `thrower`（枚举） | 投影建议：源端确实提供时保留 `data.thrower` 的阶段责任类别，不写实例标识。 | 区分守卫、审批服务、工具定义、监听器及注册表；用于归因，不驱动新的流程，也不能确定具体抛错实例。 | **偏差**：原生 `thrower` 未输出，不能区分监听器、守卫、审批服务、定义和注册表。 |

**执行依据与缺口：** `normalizedToIsError` 是该事件的原生固定条件，不另作运行时可变字段。结算可能在失败后另写，不把阶段错误当作该调用或所有尝试的全部输出。

<a id="event-tool-result-rewrite"></a>
### `tool/result-rewrite` → `tool_result_rewrite`

**入口核对 · 部分符合。** `tool_result_rewrite` 位于调用明细。投影和定稿按内容引用变化记录，执行后按值或内容比较；无变化或无 Agent 不写。说明未区分内容替换和规范值替换；`rewriteStage` 读取后未使用。[投影 3412](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3412)、[投影 631](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L631)、[tools 2073](../../packages/core/tools/src/index.ts#L2073)。

**出现位置：** 工具调用的结果加工区。**触发与源码：** [`ToolRuntime.appendContentRewrite`／`appendPostExecuteRewrite`](../../packages/core/tools/src/index.ts#L1928-L1977) 记录处理器替换内容或规范值；只记录发生变化的阶段，不记录未改变的调用。**处置：** 保留，补调用身份，不承诺存在多阶段数组或前后正文。

**Metadata.description：** 查看哪一段处理替换了工具结果：可能替换展示内容，也可能先替换规范值再渲染。记录替换不等于两份文本逐字不同，也不证明工具执行成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `name`（字符串） | 取 `data.name`。 | 被改写结果所属工具；不表示是哪位监听器改写。 | **符合**：Output 保留原生 `name`，不是处理器身份。 |
| Output · `callId`（字符串） | 投影建议：取 `data.callId`，同来源精确配对。 | 找到受改写影响的实际调用及最终结果。 | **偏差**：`callId` 未进 Output，只有重排可使用调用号。 |
| Output · `rootCallId`（字符串） | 投影建议：嵌套调用且区别于 `callId` 时保留 `data.rootCallId`。 | 将结果改写放回最外层程序执行，与实际被改写的子调用仍是不同层。 | **偏差**：未输出 `rootCallId`，嵌套调用也不例外。 |
| Output · `stage`（枚举） | 取原生单值 `projectContent`、`post-execute` 或 `finalizeContent`。 | 标明投影、执行后处理或内容定稿阶段；同一次调用多次改写分别读，不以一个值概括全链。 | **符合**：Output 实取单值 `stage`，投影、执行后处理和定稿分别记录，不读 `rewriteStage`。 |
| Output · `replacedField`（`content` 或 `value`） | 取 `data.replacedField`；不由最终文本猜测。 | `content` 表示替换结果展示内容；`value` 表示替换规范结果值并重新渲染，后续返回路径可能不同。 | **符合**：按原生 `replacedField` 区分 `content` 与 `value`；执行后两者都变时优先报告规范值（[tools 2106](../../packages/core/tools/src/index.ts#L2106)）。 |

**执行依据与缺口：** 报告了哪一类结果变化的控制点，但没有原值、新值或改写器运行时身份；`attributed:false` 不能补成具体函数名。

<a id="event-tool-result"></a>
### `tool/result` → `tool_result`

**入口核对 · 存在偏差。** `tool_result` 把按序结算、取消补记、崩溃恢复或会话分叉补记、裁剪替换都说成工具返回，并关闭当前父节点。`result_consumed` 仅按待处理列表关联，未核对请求。[投影 3306](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3306)、[写入 3925](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3925)、[写入 4206](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4206)、[repair.ts 141](../../packages/core/session/src/repair.ts#L141)、[compaction-tool-result-pruner 165](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L165)。

**出现位置：** 目标设计把真实结算放在对应工具行下，把裁剪替换留在压缩上下文，不当成新的工具执行。**生产与现状：** [`appendToolResult`](../../packages/core/agent-loop/src/tool-calls.ts#L319-L339) 按模型调用顺序追加最终结果；[`pruneSession`](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L145-L176) 也写 `tool/result`，但只替换历史内容。现行 [`placement_for()`](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3306-L3322) 未按 `surfaceOp` 区分，两者均使用 `tool_result` 与关闭父节点的规则；下表的区分是目标设计，不是现行输出已经实现的保证。

**Metadata.description（实际结算）：** 工具历史收到了这次调用的结算内容与失败标记；它不是工具体内部的原始返回。只有同源提议引用匹配时才能确认对应调用。

**Metadata.description（历史替换，待投影）：** 压缩裁剪替换了历史中已有的工具结果内容，不表示工具重新执行、再次结算或改变了此前请求收到的内容。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `content`（可读块数组） | 从 `data.message.content` 提取，保留已落盘文本全文；非文本只保留类型和允许的来源标识。 | 展示结算或历史替换后框架保留给模型的内容；是否被某次请求实际消费仍要核对请求快照。 | **部分**：`message.content` 保留全文及块序，但附件多写 `attachmentId`、`bytes`，空数组也照写；不标明是否替换后正文（[投影 427](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L427)、[投影 2609](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2609)）。 |
| Output · `isError`（可选布尔） | 保存原生 `data.message.isError`，不以错误对象代替；缺失不自动填 `false`。 | 说明该结果是否标为失败；可决定后续模型收到错误消息还是普通内容，但不能证明业务副作用是否已发生。 | **符合**：仅在 `message` 实有 `isError` 时输出，保留 `false`；裁剪沿用原标记。 |
| Output · `toolCallId`（字符串） | 取 `data.message.toolCallId`；旧形状只有 `message.source.callId` 时保留为兼容值。同来源、同 ID 并核对可得的原生来源序号。 | 将结算连到确切工具提议，避免乱序完成时串到同名工具。 | **部分**：优先取 `message.toolCallId`，兼容 `message.source.callId`。写树仅用前者参与重排，未校验原生提议引用（[写入 1981](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1981)）。 |
| Output · `error`（可选对象） | 从原生 `data.error` 取存在的 `name`、`code`、`reason`，兼容旧记录确有 `message` 时保留；不得生成缺失错误详情。 | `ABORTED_BEFORE_DISPATCH` 表示工具体未派发；`ABORTED` 不应与它合并，也不证明有任一具体副作用。 | **符合**：`error` 取实有 `name`、`code`、`reason` 及旧 `message`；区分 `ABORTED`、`ABORTED_BEFORE_DISPATCH` 与恢复补记的两种错误码。 |
| Output · `call_event_seq`（可选整数） | 目标设计：只有追加结果才从同源 `sourceEventSeqs` 中校验唯一的 `tool/call.seq`，并核对 `callId` 一致。 | 确认结果引用哪一份提议，不据此认定工具已运行；有冲突不按栈顶、同名或最后一次调用补。 | **偏差**：未输出 `call_event_seq`。正常或取消补记引用提议；恢复时 `TOOL_OUTCOME_UNKNOWN` 也可引用提议，`TOOL_NOT_STARTED` 无此引用，不能仅凭 `append` 认定实际结算。 |
| Output · `replaced_result_seq`（整数，目标设计） | 仅在引用唯一且同源的替换分支记录：`surfaceOp.op=replace`，其 `startSeq`、`endSeq` 与 `sourceEventSeqs` 唯一元素都指向同一条较早的 `tool/result`，并核对工具与消息身份。该结果的可读正文仍按 `content` 口径，复用压缩记录，不新增一个等效工具节点。 | 将被裁剪的版本与这次替换连起来，而不是把替换误接到工具提议。缺旧记录或身份冲突时只保留可核来源，不关工具节点，也不把替换计作第二次结算。 | **偏差**：未核 `surfaceOp` 的范围、旧结果身份或输出 `replaced_result_seq`。执行图校验器仍要求其引用指向提议，会拒绝指向旧结果的替换（[execution_graph.py 339](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L339)）。 |

**执行依据与缺口：** 实际结算的 `sourceEventSeqs` 指向工具提议，裁剪替换的引用指向被替换的历史结果。当前[工具体校验器](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L333-L352)对可解析调用身份的 `tool/result` 统一要求该引用属于更早提议，未给历史替换单列分支；替换记录因此可能被拒为提议引用不匹配。本轮仅记录差距，不改变校验规则。展示出来的 `content` 不是实时工具体原始返回，也不保留全部私有 `meta` 或内部副作用。

**证明后续消费：** 用[本次请求的原生视图](#model-request-panels)核对同源工具消息是否实际进入请求，并在派发所用历史前缀上核对生效的结果版本和内容。裁剪保留原消息身份但可改内容，所以仅匹配 `toolCallId` 或消息 ID 仍不够。现行 [`result_consumed` 关系](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4194-L4224)用待处理结果列表填展示关联，不验证该次请求输入；不能据此画消费边。

**恢复与未派发。** [修复开放的调用组](../../packages/core/session/src/repair.ts#L128-L157)时，`TOOL_OUTCOME_UNKNOWN` 表示无法确定先前结果，`TOOL_NOT_STARTED` 表示没有启动。两者都是补记，不能算作新的工具返回。按 `error.code` 与已核实的提议引用区分恢复、执行取消和启动前取消；没有证据时不补一条 `entered`。

**对照 DSH 检查器：** [结果页](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-trajectory/README.zh.md#L58-L70)在活跃 Session 中可以看到策略处理后的实时值，冷读、恢复、fork 和导出只保留能从记录取得的内容。APUS 的目标字段不借这项实时能力补历史值。举例：同一 `toolCallId` 的旧结果先被供给请求 A，裁剪后的结果才被供给请求 B；两条消费边分别指向各自的生效版本，裁剪记录本身不能改写 A 的输入。

<a id="event-spill-spilled"></a>
### `spill/spilled` → `tool_output_spill`

**入口核对 · 部分符合。** `tool_output_spill` 按工具明细挂载。说明误称只留引用，实际还可保留首尾预览。未超预算、无会话、存储或副本生成失败时不写；仅追加失败仍返回有界副本。[投影 3421](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3421)、[投影 588](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L588)、[spill-policy 99](../../packages/spill/spill-policy/src/index.ts#L99)。

**出现位置：** 工具结算或程序化子调用的结果细节。**触发与源码：** [`spill-policy.bound`](../../packages/spill/spill-policy/src/index.ts#L99-L158) 在可保留的内容超过预算、完整文本已保存且能构建有界副本时才追加；存储或副本生成失败维持内联，不以此事件补报成功。**处置：** 保留，补已有大小和调用关联，不重新复制工具正文。

**Metadata.description：** 工具结果超过内联预算后转存文本，当前记录保留有界副本和取回线索。`result` 与 `dispatch` 指不同副本，不表示程序或模型都收到完整原文。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，与同源调用及副本种类关联。 | 指出哪次工具产生了被转存内容；不把子调用结果拿去补父调用正文。 | **偏差**：`callId` 未进 Input；程序子调用写的是子编号，不是根编号。 |
| Output · `toolName`（字符串） | 取 `data.toolName`。 | 标明产生内容的工具，便于查结果来源，不改变转存分支。 | **符合**：Output 原样取 `toolName`，包括程序子调用的工具名。 |
| Output · `label`（`result` 或 `dispatch`） | 从 `data.label` 原样取；不按父节点猜。 | `result` 指工具结果副本，`dispatch` 指子调用相关副本；后者不保证等于子程序收到的规范值。 | **符合**：直接保留 `label`；顶层结果为 `result`，子调用图文副本或日志副本为 `dispatch`。 |
| Output · `locator`（字符串） | 保存 `data.locator` 可授权展示的定位符，不展开存储访问凭据。 | 供获准读者找回存储的文本；非本地路径保证，也不证明将来仍可读取。 | **部分**：原样输出后端 `locator`，本地后端给文件路径；投影不展开正文，也未按可展示范围筛选其他后端的定位符。 |
| Output · `omitted_bytes`（整数，字节） | 映射 `data.omittedBytes`，UTF-8 原文本字节。 | 被有界副本省去的原始文本量，不是存储全文大小；说明模型为何只看到部分内容。 | **符合**：`omittedBytes` 改名 `omitted_bytes`；按省去的 UTF-8 文本字节计算，零值保留（[retention.ts 95](../../packages/spill/spill-policy/src/retention.ts#L95)）。 |
| Output · `spilledBytes`（整数，字节） | 投影建议：原样取后端返回的 `data.spilledBytes`。 | 已转存文本的存储大小，与内联省去的字节不是同一统计口径。 | **偏差**：后端 `ref` 的 `bytes` 已写入原生 `spilledBytes`，面板未取；事件没有嵌套 `ref` 或摘要字段。 |
| Output · `omittedImages`（整数） | 投影建议：从 `data.omittedImages` 取，按副本实际省去的图片计数。 | 说明文本以外是否也省去了图片；定位文本不等于找回二进制图片。 | **偏差**：原生 `omittedImages` 已统计省去的图片数，面板未取。 |

**执行依据与缺口：** 能证明本次产生了替代副本；日志不保存舍弃的逐块版本、完整程序返回值或存储系统内部状态。只有原生定位符成功读回才能把转存文本作为可追踪值使用。

<a id="event-deliverables-presented"></a>
### `deliverables/presented` → `deliverables_presented`

**入口核对 · 部分符合。** `deliverables_presented` 作为当前操作明细说明文件已呈现，不固定在轮次结果区。检查通过且最终成功才写，轮外、文件无效、取消或错误不写；清单不能证明用户已验收。[投影 3429](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3429)、[投影 1168](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1168)、[tool-present 76](../../packages/deliverables/tool-present/src/index.ts#L76)。

**出现位置：** 轮次结果区；能对上调用时关联到呈现工具。**触发与源码：** [`tool-present` 的工具结果监听器](../../packages/deliverables/tool-present/src/index.ts#L84-L109) 在开放轮次内、文件检查完成且最终结果未标错时追加清单。**处置：** 保留；同源调用身份补入关联字段，不复制文件全文。

**Metadata.description：** 这轮向用户列出了哪些交付文件。清单不证明用户已打开、文件此后不变或交付已验收。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `callId`（字符串） | 投影建议：取 `data.callId`，同源查回对应呈现调用。 | 说明哪一次成功的呈现触发它；不代替 Session 身份或展示序号。 | **偏差**：`callId` 可供批内分组，但未随文件清单进 Output。 |
| Output · `files`（对象数组） | 取实际追加的 `data.files[]`，保留 `path` 与实有 `description`，不补无记载的文件。 | `path` 指向向用户展示的文件；`description` 是关联说明而非内容摘要或验收意见。只解释用户会看到什么，不改模型的执行分支。 | **符合**：非空 `files` 按源顺序保留 `path` 与非空 `description`；无清单时不补文件。 |

**执行依据与缺口：** 可证明呈现动作与该工具结算的关系，不保存文件版本、写入调用、完整内容或用户后续操作。

<a id="event-workspace-changes"></a>
### `workspace/changes` → `workspace_changes`（有有效清单时）

**入口核对 · 存在偏差。** `workspace_changes` 随当前操作展示，未检查是否有清单，说明称有路径，原生仅 `turn` 时两面板却都无事实。首次无变化可不写，后续清空仍写轮次。[投影 4138](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4138)、[投影 1144](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1144)、[写入 3814](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3814)、[recorder.ts 353](../../packages/deliverables/workspace-changes/src/recorder.ts#L353)。

**出现位置：** 轮次结果区的工作区变更摘要，与交付清单分开。**触发与源码：** [`TurnRecorder.record`](../../packages/deliverables/workspace-changes/src/recorder.ts#L332-L368) 最多向持久事件放轮次，文件明细另由宿主保存，释放后不可读；首次无变化可不写。**处置：** 有可核实明细时保留；仅有轮次标记时原样留日志，不创建空 I/O 观察点，也不补成无变化。

**Metadata.description：** 本轮宿主观察到的工作区文件变更；只显示有来源的清单，不替代交付物列表或整个工作区审计。若只有持久化标记，历史文件清单不可据此恢复。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `files`（路径数组） | 当前只能从收到的扩展 `data.files` 投影路径。设计要求按来源会话和原生序号核对录制器快照；没有可靠读回入口或来源不唯一时不填。若确能证实空快照为清空旧摘要，须登记空值例外，不能拿缺失补空。 | 列出宿主实际记录的文件变更；只用于检查这轮可见的工作区变化。记录本身不会令文件再改动，也不能证明所有路径都被检查。 | **缺采集**：持久事件不带 `files`；宿主按原序号暂存限量快照，释放即清。仅扩展来料可投影路径，未回查快照或验证空数组确为清空（[recorder.ts 210](../../packages/deliverables/workspace-changes/src/recorder.ts#L210)、[recorder.ts 248](../../packages/deliverables/workspace-changes/src/recorder.ts#L248)）。 |

**执行依据与缺口：** 原生 `turn` 只定位，不能恢复清单。要还原具体文件状态变化，需要同一宿主 Session、事件原序号关联的快照及其覆盖范围；路径不能推导前后内容、写入调用或依赖。

<a id="event-exec-endpoint"></a>
### `exec/endpoint` → `declare_execution_endpoint`（设计名）

**入口核对 · 存在偏差。** 显式端点在消息投递前写入，未指定不写，后续投递仍可失败。写入器以 `exec/endpoint` 原键挂当前开放节点，无专用说明或空载荷拦截，未用设计名。[写入 3232](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3232)、[写入 4304](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4304)、[server.ts 2096](../../packages/sdk/server/src/server.ts#L2096)。

**出现位置：** 来源会话中的执行环境准备区，位于对应消息投递前。DeepSeek Harness 参考视图没有同名行；这是 APUS 补充的环境声明，不挂入后续某个工具调用。**生产与现状：** [`HarnessSdkJsonRpcServer.promptActive`](../../packages/sdk/server/src/server.ts#L2074-L2108) 在调用方显式提供 `execEndpoint` 时先写声明、再调用 `followup`。现行写入器用原始键 `exec/endpoint` 回退，Input 为原载荷，缺专用说明；下表是目标设计，尚未接线。

**Metadata.description：** 用户消息进入会话前，服务收到并记录了这次提交指定的执行环境。远程文件与子进程操作可能读取所属会话的最新声明；这里不证明哪个工具实际选用了它，也不证明端点连通。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `endpoint`（可选字符串） | 取 `data.endpoint` 的获准展示标识，不公开凭据、认证查询参数或未授权地址。无安全可显示值时省略，原值仅按源日志权限访问。 | 说明这次提交声明的执行环境。远程文件和子进程提供方查找所属会话的最新非空声明；找不到时使用各自配置。新声明可能改变后续工具访问的工作区或执行服务，但本节点不是实际选路结果。 | **部分**：Input 原样透传 `endpoint`。常规 SDK 入口拒绝含凭据、查询或片段的地址，但投影不另核展示授权。远程提供方读取本会话最新非空声明，缺省用配置（[server.ts 2643](../../packages/sdk/server/src/server.ts#L2643)、[session 826](../../packages/core/session/src/index.ts#L826)）。 |
| Input · `requestId`（可选字符串） | 取 `data.requestId`；生产端在追加时填的是即将投递的 `message.id`。用同一来源会话和完全相同的消息 ID 回查；未提交、异源或错配时保留原生标识，不附消息正文。 | 定位哪条提交附带了这次声明。它不是 JSON-RPC、评测或工具调用编号，也不限定声明只对这条消息有效。 | **部分**：原生 `requestId` 为预建消息的 `id`，随载荷进 Input；不附正文，也未按同源消息核对是否已投递。 |
| Output · 无 | 此事件只记录声明，不产生连通性、工具选路或执行结果；这些事实另查实际工具记录。 | 没有 Output 不等于工具失败或成功。 | **符合**：回退路径没有该键的结果映射，不生成 Output 或连通结论。 |

**设计反例：** 未提供端点不产生此事件，不为部署默认值伪造声明；有声明而消息尚未提交时，不把声明写成消息已投递。若获准标识和消息 ID 均不可展示，只保留源记录，不生成空节点。

**执行依据与缺口：** [文件提供方](../../packages/fs/fs-remote/src/index.ts#L74-L88)与[子进程提供方](../../packages/subprocess/subprocess-remote/src/index.ts#L110-L126)的源码证明查找规则；要连到某次实际工具调用，还需证明该次读取的是哪个声明版本。不能因日志相邻就补一条实际选路或连通的边。

<a id="event-tool-provider-selected"></a>
### `tool/provider-selected` → `tool_provider_selected`

**入口核对 · 部分符合。** `tool_provider_selected` 作为当前操作明细；网页搜索、抓取和语言服务选中后无论完成或抛错都可写，未选中或无发起者不写。无调用号仍可能按邻项挂载，说明还引用未展示的 `selectionMs`。[投影 4403](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4403)、[写入 2152](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2152)、[web 163](../../packages/web/web/src/index.ts#L163)、[lsp 146](../../packages/lsp/lsp/src/index.ts#L146)。

**出现位置：** 能关联时在工具调用下的选路细节，不能关联时与步骤内外部能力记录并列。**触发与源码：** [网页能力的 `recordProviderSelection`](../../packages/web/web/src/index.ts#L214-L238) 与[语言服务同名入口](../../packages/lsp/lsp/src/index.ts#L170-L198) 记录选中的实现及本次结果。**处置：** 保留一个共享名字，以能力字段区分；将运行结果与选路原因分开。

**Metadata.description：** `capability` 说明要使用网页搜索、网页抓取还是语言服务，`selectionMode` 说明选路规则。`provider` 是选到的后端，`outcome` 才区分这次调用是结束还是因异常失败。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `capability`（枚举） | 取 `data.capability` 的 `web-search`、`web-fetch` 或 `lsp`。 | 指明调用使用哪类能力；不同能力从各自注册的后端选路。 | **符合**：Input 保留 `capability`，区分 `web-search`、`web-fetch`、`lsp`（[写入 4424](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4424)）。 |
| Input · `callId`（可选字符串） | 源端实际携带时取 `data.callId`；不凭相邻事件补号。 | 把选路和实际工具绑定；没号时只能解释这项能力，不能归因到特定工具。 | **符合**：Input 只取真实 `callId`。网页请求可带，现行语言服务生产者不带；未补编号。 |
| Input · `selectionMode`（枚举） | 取原生 `configured`、`auto-single` 或 `extension-route`。 | 表示显式配置、只有一个可用提供方或按扩展名路由；不同模式会让后端候选不同。 | **符合**：`selectionMode` 已进 Input，三种路由值均可保留，并非只在说明中出现（[写入 4424](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4424)）。 |
| Input · `operation`（可选字符串） | 投影建议：原生存在时原样取 `data.operation`。 | 指明语言服务等能力内实际选择的操作，不用工具名代替。 | **偏差**：语言服务已记录 `operation`，Input 未取。 |
| Output · `provider`（字符串） | 由 `data.providerId` 映射。 | 这次能力操作选中的实际提供方；不凭选中认定响应成功。 | **符合**：`providerId` 映射为 `provider`；失败时也保留选中的后端（[投影 793](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L793)）。 |
| Output · `outcome`（`completed` 或 `failed`） | 投影建议：直接保留原生结论，代替可以由其他字段复述的 `result`。 | 区分提供方完成调用还是抛出错误；完成不表示模型已消费响应。 | **偏差**：未保留原生 `outcome`；失败改写为 `result` 文字，完成只复述所选后端，缺结论也可能同形。 |
| Output · `language`（可选字符串） | `data.languageId` 存在时映射。 | 显示语言服务路由识别的语言；不是最终回答的语言。 | **符合**：`languageId` 为字符串时映射为 `language`，网页分支不补。 |
| Output · `fallback_candidates`（可选数组） | 源端提供 `data.fallbackChain` 时按记录顺序保存；空数组若用于证实已计算而无后续候选，须登记例外，不改成候选总数断言。 | 表示回退候选链，不是逐个后端已被尝试的凭证。 | **部分**：非空 `fallbackChain` 原序输出；语言服务固定的空列表改成“只有一个候选，没有走回退”，类型和证据含义均改变。 |

**执行依据与缺口：** 选择模式与结果可约束选路分支；不包含候选提供方的完整实例状态、响应、配置或逐次回退调用边。

<a id="event-web-deepseek-search-llm-request"></a>
### `web/deepseek-search-llm-request` → `web_search_request`

**入口核对 · 部分符合。** `web_search_request` 在工具明细按尝试建生成节点，误标 `chat` 并称只有一次 Messages 请求；实际可切换到 Responses 协议重试。无发起者不写，追加抛错阻止发出，记录后取消也可未发出。模型列可能沿用主模型。[投影 4157](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4157)、[写入 3673](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3673)、[provider.ts 247](../../packages/web/web-search-deepseek/src/provider.ts#L247)。

**出现位置：** 网页检索工具展开后的提供方请求；不与主循环 `assistant_response` 配对。**触发与源码：** [提供方 `recordRequest`](../../packages/web/web-search-deepseek/src/provider.ts#L233-L257) 在协议请求尝试前调用，[插件回调](../../packages/web/web-search-deepseek/src/index.ts#L130-L135) 只在可归属发起 Agent 时落盘。**处置：** 保留；现行把 `chat` 标在本节点，设计按标准对照表仅给 `web_search` 标 `chat`，本节点不填。

**Metadata.description：** 网页检索提供方向模型服务尝试发送的请求。一次检索可能尝试多个协议，只从本行确认尝试内容，不能得知后端是否收到或返回了什么。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `body`（协议对象） | 保留 `data.body` 实有快照；[Messages 或 Responses 请求原形](../../packages/web/web-search-deepseek/src/protocol.ts#L68-L124)不统一改写；记录不含认证请求头，不从认证配置补值。 | `model` 指检索请求模型；`messages` 或 `input` 携带实际查询；`tools` 限定所用搜索能力；`max_tokens` 或 `max_output_tokens` 限定此请求的输出。字段按原协议读，不能把它当主循环模型输入。 | **符合**：Input 原样保留实有 `body`，不递归改空值；持久契约只列 Messages，但生产者也把 Responses 请求体按该类型写入（[写入 4416](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4416)、[写入 979](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L979)、[provider.ts 251](../../packages/web/web-search-deepseek/src/provider.ts#L251)、[protocol.ts 104](../../packages/web/web-search-deepseek/src/protocol.ts#L104)）。 |
| Input · `callId`（可选字符串） | 投影建议：从 `data.callId` 取，按同源搜索工具关联。 | 将此尝试归到某次检索，不将一次工具调用下的多个协议请求合并。 | **偏差**：原生 `callId` 可参与排程重排，未进 Input，多个尝试也未分别标出所隶属的调用号。 |
| Input · `apiVersion`（字符串） | 投影建议：取 `data.apiVersion` 实值，不据它猜具体请求形状；原生只记录配置版本。 | 说明构造请求所用的配置版本标识，不保证该值随所有协议一并发出。 | **偏差**：原生 `apiVersion` 未进 Input；两种协议都记录配置值，只有 Messages 使用对应请求头。 |
| Input · `endpoint`（字符串） | 投影建议：只保留 `data.endpoint` 获准查看的协议路径或端点标识；不暴露凭据。 | 区分本次尝试的目的端与协议，不等于对方受理。 | **偏差**：原生 `endpoint` 未进 Input，也未提供可展示的路径或协议标识。 |

**执行依据与缺口：** 按原事件序号分开多次尝试；没有该尝试对应的响应、实测网络确认或精确完成时刻，不把工具整体搜索结果倒填为这个协议请求的输出。

<a id="event-web-search-route"></a>
### `web/search-route` → `web_search`

**入口核对 · 部分符合。** `web_search` 在当前工具明细汇总检索，缺标准名 `chat`。说明只讲完成；多查询失败会取消其余项并等待结算，参数解析失败或无归属可无记录。缺结果字段时还可误报成功。[投影 4416](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4416)、[投影 818](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L818)、[search.ts 306](../../packages/web/tool-web/src/search.ts#L306)、[search.ts 442](../../packages/web/tool-web/src/search.ts#L442)。

**出现位置：** 网页检索工具的搜索汇总；查询原文看调用，返回给模型的来源正文看结果。**触发与源码：** [`applyWebSearchTool` 注册的执行回调中的 `record`](../../packages/web/tool-web/src/search.ts#L442-L493) 在查询汇合成功或捕获失败时追加；无归属发起者时可能缺记录。**处置：** 保留；删除由字段可复述的成功说明，纠正 `truncated:false` 不能证明“全部交给模型”。

**Metadata.description：** 查看一次网页检索的完成或失败，以及成功时合并后的来源数量和上限影响。失败不等于没有搜到结果，成功也不证明后续模型请求已经读取这些来源。

**操作名核对：** AGENTS.md 的对照表把 `web_search` 列入 `chat`，但现行 [Placement](../../../../AutoEval/src/autoeval/persistence/observation_projection.py) 只为 `web_search_request` 设置 `chat`，`web_search` 本身不带 `gen_ai.operation.name`，二者标准名不一致。字面量方式赋值的标准名有 `chat`、`compaction`、`create_memory`、`execute_tool`、`invoke_agent`、`invoke_workflow`、`search_memory`；`plan` 不在字面量里，而是在 `_system3_placement` 中按 `entry-start`、`entry-decision` 条件赋给 `entry_routing`。只扫描 `Placement(operation=...)` 字面量会漏掉这一项，核对时必须连条件赋值一起看。`gen_ai.operation.name` 按规范为 `chat`（当前未写，属投影建议）。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（可选字符串） | 取源端 `data.callId`，用同源精确匹配工具；缺失不猜配。 | 知道哪一次搜索产生此汇总，不复制原查询或工具输出。 | **符合**：Input 取实有 `callId`，现行成功与失败都写；缺失不补编号（[写入 4458](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4458)）。 |
| Input · `selectionMode`（可选枚举） | 仅兼容源事件带 `data.selectionMode` 时写；正式 APUS 写入未提供该值时看显式关联的选路节点。 | 解释这次搜索采用的后端选择方式，不能从已返回的后端反推。 | **符合**：兼容来料有 `selectionMode` 才进 Input，正式搜索汇总不填，另查选路记录。 |
| Output · `provider`（可选字符串） | 取已有 `data.providerId`。 | 说明检索所用后端；没有报告时不拿配置默认值补。 | **符合**：`providerId` 为字符串时映射为 `provider`，取工具执行前解析的后端，未解析出时不填该字段。 |
| Output · `queries`（非负整数） | 取 `data.queryCount`；失败时也只读已登记的查询数量，不称每条都已发出。 | 表明这一工具请求需要查询几项，不是并发峰值。 | **符合**：`queryCount` 改名 `queries`，成功和失败均保留登记的查询总数。 |
| Output · `outcome`（可选枚举） | 投影建议：原样保留 `data.outcome`；旧记录缺失时不补 `completed`。 | `failed` 说明检索未执行完，`completed` 说明检索结算，不等于下游结果被接受。 | **偏差**：`outcome` 仅用于分支，不原样输出。`failed` 或旧 `error` 写失败文字；状态缺失仍进非失败分支，空载荷还生成成功文字。 |
| Output · `sources`（可选非负整数） | 取非失败分支有证的 `data.sourceCount`；明确完成且为零时保留 `0`。失败的占位零不显示。 | 是多查询按 URL 合并并按上限保留后的来源数；成功零来源与失败区分。 | **符合**：非失败分支 `sourceCount` 映射为 `sources`，零值保留；失败提前返回，不显示占位零。另有重复的数量说明。 |
| Output · `truncated`（可选布尔） | 投影建议：使用非失败分支实有的 `data.truncated`，取代当前夸大含义的 `note`；不显示失败路径占位 `false`。 | `true` 说明来源受上限截断；`false` 只说明本次未报告截断。模型是否已读完要查对应请求。 | **偏差**：失败不显示占位 `false`；其他分支用 `note` 代替 `truncated`，无论真假都对模型实际收到的来源作无证推断。 |
| Output · `failure`（可选字符串） | 失败时取 `data.failure` 的已允许展示原文，旧形状有实际 `error` 才兼容；不得补通用出错文字当源证据。 | 提供失败理由，不能仅凭失败消息断定后端从未执行部分查询。 | **部分**：失败优先取非空 `failure`，兼容字符串 `error`，缺少时不补该字段；直接输出异常文字，未见展示范围筛选。 |

**执行依据与缺口：** 有检索整体结算与调用关联；无每条查询的完整请求—响应配对、来源去重状态版本或后续模型读取证据。

<a id="event-mcp-connection"></a>
### `mcp/connection` → `mcp_connection`（探针）

**入口核对 · 部分符合。** `mcp_connection` 经探针白名单按时间合入根层，已有同键则跳过。说明称会话前完成；实际按服务器名只缓存最新信号，下次创建会话时才记时，`source_session_seq` 为空。增量写入不自动补探针。[投影 2915](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2915)、[写入 3477](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3477)、[assembly.py 78](../../../../AutoEval/src/autoeval/bootstrap/assembly.py#L78)、[runtime.ts 92](../../../../AutoEval/probes/apus-trajectory-probe/src/runtime.ts#L92)、[listeners.ts 82](../../../../AutoEval/probes/apus-trajectory-probe/src/listeners.ts#L82)、[接收 1244](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1244)。

**出现位置：** 轨迹起始的会话外能力准备，不放到某轮工具下；DeepSeek 视图没有对应轮内记录。**触发与源码：** [连接服务](../../packages/mcp/mcp-client/src/connection.ts#L268-L306) 报告失败或放弃，[握手成功分支](../../packages/mcp/mcp-client/src/connection.ts#L425-L450) 报告就绪；[探针监听](../../../../AutoEval/probes/apus-trajectory-probe/src/listeners.ts#L337-L355) 挂到最先出现的会话，[接入层](../../../../AutoEval/src/autoeval/bootstrap/assembly.py#L58-L94) 限白名单投影并避开已出现的原生同键。**处置：** 保留探针节点；不是 APUS 原生 Session 事件，不造 `source_session_seq`。

**Metadata.description：** 这是会话之外的 MCP 连接结果。握手就绪表示服务器可开始提供能力，不表示该会话注册或调用了任何具体工具。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `serverName`（字符串） | 取探针转入的连接实例配置名，不记录认证或启动参数。 | 指明哪台已配置服务器；同名服务器可能只剩最新状态，不能按最后一次重试号补齐各次结果。 | **部分**：`serverName` 已进 Input，但同名连接在下次会话创建前互相覆盖，不能逐次分辨尝试（[写入 4412](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4412)、[runtime.ts 93](../../../../AutoEval/probes/apus-trajectory-probe/src/runtime.ts#L93)）。 |
| Input · `transport`（枚举） | 取 `stdio` 或 `streamable-http`。 | 表示沟通方式，影响握手与错误来源；不是网络连通性证明。 | **符合**：`transport` 原样进 Input，保留 `stdio` 或 `streamable-http`，不取启动参数。 |
| Input · `attempt`（非负整数） | 取插件报告的连续失败计数；初次就绪可为 `0`，重连就绪也可非零。 | 表示连接恢复前的失败进度，不是工具调用或模型尝试编号。 | **符合**：`attempt` 是 Input 字段；初次就绪可为 0，重连成功可非零，达到放弃条件时按上限截取，禁重连时记 1（[connection.ts 273](../../packages/mcp/mcp-client/src/connection.ts#L273)、[connection.ts 296](../../packages/mcp/mcp-client/src/connection.ts#L296)、[connection.ts 440](../../packages/mcp/mcp-client/src/connection.ts#L440)）。 |
| Input · `maxAttempts`（整数） | 取插件报告的连接尝试上限，与当前 `attempt` 一起读。 | 说明何时继续尝试或在政策上限停止；不替代实际终止状态。 | **符合**：`maxAttempts` 已进 Input，禁重连时明确保留 0，并非只在说明里出现。 |
| Output · `status`（枚举） | 原样保留 `ready`、`failed`、`gave-up`。 | 分别表示握手完成、一次失败或不再重试，影响 MCP 能力能否提供给后续工具目录。 | **符合**：探针留存的 `ready`、`failed`、`gave-up` 均原样进 Output；禁重连或超预算可报放弃（[投影 460](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L460)）。 |
| Output · `error`（可选字符串） | 仅记录插件产生的不含凭据的失败文字。 | 解释为什么此次连接失败或放弃，不用作工具执行错误。 | **部分**：失败或放弃时有 `error` 即输出；源端直接将异常转为字符串，未见该链路校验其不含凭据，不能据此认定已有泄露（[connection.ts 421](../../packages/mcp/mcp-client/src/connection.ts#L421)）。 |
| Output · `serverInfo`（可选字符串） | 取就绪报告的服务端名称和版本字符串。 | 帮助核对握手对象，与输入侧的本地配置名不一定相同。 | **符合**：就绪时有服务端信息才写 `serverInfo`，由服务端名称与版本拼成。 |
| Output · `protocolVersion`（可选字符串） | 取就绪报告的协商版本。 | 说明握手实际采用的协议版本，不保证某个工具已成功加载。 | **符合**：就绪时有协商版本才写 `protocolVersion`，未报告则不补默认值。 |

**执行依据与缺口：** [按服务器暂存](../../../../AutoEval/probes/apus-trajectory-probe/src/runtime.ts#L85-L96)后，在[创建会话](../../../../AutoEval/probes/apus-trajectory-probe/src/listeners.ts#L77-L99)时才形成记录；该时间不是原始握手时刻，不能用来补会话内部事件序号；没有连接对象的完整运行实例状态或对某次 Agent 工具执行的直接因果证据。

<a id="event-ptc-settled-overlap"></a>
### `ptc/settled-overlap` → `ptc_settled_overlap`（兼容）

**入口核对 · 存在偏差。** `ptc_settled_overlap` 仅兼容投影，按当前明细挂载，未核子调用。说明预设有重叠，缺名单或类型错误时 Output 却断言无重叠。未见 APUS 注册或生产。[投影 4430](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4430)、[投影 869](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L869)、[写入 4459](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4459)。

**出现位置：** 可核对归属时在程序工具调用内，作为结算重叠的附注；不是兼容层创建的实际结算。**触发与源码：** 仅证实 [AutoEval 投影规则](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4430-L4440) 能接收此键，没有证实 APUS 正式会话上报。**处置：** 兼容条件保留，不计作 APUS 已观察；字段缺证时删除无依据的“没有重叠”结论。

**Metadata.description：** 如果来源明确报告哪个子调用在结算时与其他调用仍有交叠，可沿调用标识检查。它不提供成对起止或数据依赖，不能独立证明具体两段工具体何时同时运行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 来料存在时取 `data.callId`，在同源且已知实例下核对。 | 被描述结算的调用身份；不按相邻 PTC 行猜。 | **部分**：兼容 `callId` 非空时进 Input，归组未验证是否唯一对应同源子调用。 |
| Output · `overlappingCallIds`（可选字符串数组） | 投影建议：从兼容 Input 中移到 Output，保存可用成员标识；未提供不补空；显式空作为确证无重叠时先登记例外。 | 是兼容来源报告的交叠对象；不能由并发池大小、近似时间或显示树反推。 | **偏差**：非空 `overlappingCallIds` 留在 Input，Output 只有计数说明；显式空列表、缺失和无效来料都报无重叠。 |

**执行依据与缺口：** 未确认 APUS 生产者；仅为来料条件契约。现行 Output 生成的计数说明不能补全配对事实。

<a id="event-tool-catalog-exposed"></a>
### `tool/catalog-exposed` → `tool_catalog_exposed`（兼容）

**入口核对 · 存在偏差。** `tool_catalog_exposed` 仅兼容投影，随步骤准备项重排。说明把名单视为实际送达，数量不等即归因策略拦截；两份名单均缺失时仍会建空节点。未见 APUS 注册或生产。[投影 4380](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4380)、[投影 848](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L848)、[写入 4455](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4455)。

**出现位置：** 步骤请求准备区，区别于准入目录；需要派发佐证才可称模型实际收到。**触发与源码：** 仅证实 [AutoEval 投影规则](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4380-L4391) 能接收；未证实 APUS 正式会话产生。**处置：** 兼容条件保留；两表数量差不直接归因为策略拒绝。

**Metadata.description：** 如果兼容来源分别报告准入和暴露两个名单，可以比较差异。只有配对的派发快照能确认该次模型请求携带的定义，名单差异本身不证明原因。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `admitted`（可选数组） | 取兼容来料中已验证身份的 `data.admitted`，保留名单实值，不复述到 Output。 | 候选准入范围，用于与实际暴露名单比较，不能假定字段出现即表示已发出。 | **部分**：非空 `admitted` 原样进 Input，未验证名单成员身份；数量不同时还在 Output 复述准入数。 |
| Output · `exposed`（可选数组） | 投影建议：从兼容 Input 移入 Output，按来料实际保留顺序和标识；缺失不补空。 | 来源认定暴露的名单，变化可能改变可选工具；不自行解释差异是拦截、模式合并还是别的原因。 | **偏差**：非空 `exposed` 在 Input，Output 只写暴露数及可能的差额说明；空列表报零，缺失或非列表无 Output。 |

**执行依据与缺口：** 未确认 APUS 生产者，类型成员不得超出已验证兼容值；不能拿它覆盖原生请求的实际工具列表。

<a id="event-tool-result-attribution"></a>
### `tool/result-attribution` → `tool_result_attribution`（兼容）

**入口核对 · 部分符合。** `tool_result_attribution` 仅兼容投影，按当前明细挂载。说明声称已配对，未核提议；Output 重复工具名，缺名还写出 `None`。未见 APUS 注册或生产。[投影 4392](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4392)、[投影 686](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L686)、[写入 4456](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4456)。

**出现位置：** 已知工具调用的结果关联辅助行。**触发与源码：** 仅证实 [AutoEval 投影规则](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4392-L4402) 能接收同名来料；未证实 APUS 正式会话产生。**处置：** 兼容条件保留；不生成复述工具名的 Output。

**Metadata.description：** 兼容来源标注结果所归属的工具提议；这项标注不是工具结果，也不能覆盖原生 `sourceEventSeqs` 与工具提议不一致的证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `callId`（字符串） | 取已接收来料的 `data.callId`，限同来源会话唯一匹配。 | 指出标注属于哪次调用；并行同名调用仍可区分。 | **部分**：兼容 `callId` 非空时进 Input，未据同源唯一提议和原生引用验证归属。 |
| Input · `toolName`（可选字符串） | 来料实际含值才取 `data.toolName`。 | 帮助读者辨认被标注的工具；不等同于调用身份或实际返回值。 | **符合**：Input 仅在 `toolName` 实有且非空时保留；额外的重复文字来自 Output 分支。 |

**执行依据与缺口：** 未确认 APUS 生产者；标注只是供核对的关联，不能重建因果或代替成功／失败信息。

<a id="domain-memory"></a>
## 无限记忆：从历史来源到当前请求

“无限记忆”保留可追查的历史，**每次推理仍只得到获准且放得下的材料**。要回答“这次为什么想起了它”，先用来源会话和事件序号找到原话，再按 `writeId` 查保存和索引，按 `recallId` 查候选和取舍，最后用 `resultMessageId` 核对本次派发。只看任意一份名单，都不能证明主模型采信了它。任务账本、工作记忆和长期记忆不是同一份存储。

| 要解释的现象 | 首先展开 | 还需核对 |
|---|---|---|
| 回放后没有可用证据 | [输入身份和进度](#event-debug-history-replay-intent) → [最终回执](#event-debug-history-replay) | 是否准许提问、来源和索引能否读回。未完成不能视为空库。 |
| 用户说过，但新的步骤没有搜到 | [记录版本](#event-continuum-memory-record) → [分类](#event-continuum-memory-index) → [索引应用](#event-continuum-memory-index-rebuilt) | [共享和读权限](#memory-access)、是否仍有效、实际查的是哪个快照。 |
| 有候选，但模型输入里没有新的召回消息 | [混合检索](#memory-hybrid) → [即时决策](#decision-map) → [实际选择](#event-continuum-memory-recall-decision) | 核对原话是否已由近期历史交付、字节预算、过期和[补查结果](#memory-lookup)；没重复注入不等于没看见。 |
| 新旧说法不一致 | [关系判断](#memory-comparison) → [本次请求](#event-continuum-history-projection) | 区分事实发生时间、陈述时间、日志时间；保留反例、修正和适用条件。 |

**先认配置。** [产品记忆配置](../../packages/experimental/continuum-jev/cordis.patch.yml#L6-L40)列出 `lexical` 与会话隔离；[评测配置](../../deploy/evaluation.patch.yml#L156-L244)选择 `hybrid`，并配置工作判断、覆盖检查和精排。配置示例不能替代[运行根](#event-run-start)和本次事件。[开关解析](../../packages/context/continuum/src/policy.ts#L40-L45)在未启用、未挂载 Jev 或模式为 `off` 时关闭记忆，原因分别看 `disabled` 与 `reflex-required`。另核选择器模式和详细记录开关 `trace`。影子判断供比较，不能靠它宣称输入已变。

<a id="memory-access"></a>
### `memory_access`：读写范围与原文授权（目标证据区）

**Metadata.description：** 在相应写入、召回或工具节点下说明当时允许索引、查找、读原文和送交 Jev 的范围。没有授权就不展示原文；找不到授权证据也不推定系统拒绝过请求。

| 面板与字段（类型） | 采集位置与条件 | desc：如何影响轨迹 | 当前实现与判定 |
|---|---|---|---|
| Input · `sharing`（`legacy/session/scoped`）、`scopes`（字符串列表）、`fullTextSources?`（角色列表） | [宿主授权](../../packages/context/continuum/src/sharing.ts#L16-L34)和[挂载判断](../../packages/context/continuum/src/service.ts#L663-L670)。只记录受控范围引用，不复制用户分区、授权串或索引路径。 | 受控共享须挂载时开启跨会话开关、使用 `scoped`、有有效分区和相应授权。回放隔离，单会话模式不因同一用户而放宽。旧 `legacy` 不能直接解释成已获共享权。 | **缺采集**：挂载配置有范围和角色，单次记录只有有效范围等局部事实；不能据此重建当次全部共享设置与原文授权。 |
| Input · `accessPolicy?`（对象），`operation`（枚举） | 策略含 `version`、`expiresAt`（Unix 毫秒）和 `index/recall/readback/sendToJev` 四个独立布尔值；按[实际操作时点](../../packages/context/continuum/src/service.ts#L2717-L2724)判定，配置了策略时到期即失效。 | 可索引不代表可外发。无策略不代表没有其他限制；只从本次配置或授权记录取值，不能回填今天的策略。 | **缺采集**：按操作及到期时间检查，记忆配置摘要不含当时的策略全貌；禁止用现行授权反推旧决定。 |
| Output · `scope`（字符串）、`subject`、`audience`（派生枚举） | 从实际 `record.scope` 按[范围编码](../../packages/context/continuum/src/sharing.ts#L36-L49)解析；`subject=profile/preference/event/knowledge/execution/context`，`audience=session/task/project/user/shared`。不识别则只保留合法引用。 | [写入时](../../packages/context/continuum/src/service.ts#L3444-L3506)显式跨会话发布要求单一、未受限真人原文；缺目标授权时[收窄至本会话](../../packages/context/continuum/src/sharing.ts#L120-L174)。授权某条记忆不授予整份源日志的读取权。 | **部分**：已带 `scope` 的快照可按编码解析；[投影 225](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L225) 不拆主题和受众，旧格式不可猜读。 |
| Output · `allowed`（布尔）、`denialReason?`、`generation?`（缺采集） | 目标在实际授权检查及读取权限复核点取本次结果和权限代次；没有独立回执时仅展示有据的有效范围或失败原因。 | 切换开关、撤销共享或替换服务可使在途读取过期；这与关键词未命中不同。 | **缺采集**：授权代次与本次拒绝原因没有成套留存。`stale` 也可能来自快照变化，不是明确的权限拒绝。 |

`memory_access` 是条件字段组，不是新增 Session 键。以下同类“目标证据区”不单独占展示序号；明确列为“目标节点”的业务分支则按共同规则独立编号。

<a id="observation-memory-create"></a>
### `memory_create`：一次写入的合成容器

**入口核对 · 部分符合。** [投影 150](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L150)、[写入 3254](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3254)：创建与相关阶段按来源内写入号归组，取代、停用不归创建。缺身份时有邻接兼容，不能据容器证明写入归属。

**出现位置：** 轮次 → 原触发步骤 → 记忆写入展开区；步骤未确认时保留在可证祖先下，不借当前步骤补归属。**归属与现状：** 正式接收路径分别维护来源状态；[写入器](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3254-L3408)在来源自己的状态内按 `writeId` 聚合，`create_memory` 是叶子，取代和停用不是创建。无自带 `writeId` 的索引优先由同源 `indexEventRefs` 精确认领；相冲突的身份不覆盖。现行另可用[紧邻创建记录](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1693-L1714)推定无 `writeId` 的冷启动 `full` 报告归属；这种展示兼容不能用作精准依赖证据。其他入口若混合多个来源，也不得把单独的 `writeId` 作为跨会话身份。

**Metadata.description：** 这里汇集一次长期记忆写入从候选到结算的证据；准入、记忆记录保存和索引登记由不同子节点报告，不能相互替代。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `purpose`（字符串） | 合成时取分组说明，不写原始事件正文；现行 `phase` 固定为“记忆操作”，因与容器本身重合，设计不另保留。 | 说明展开区承载一次写入的各阶段。它是展示说明，不是 APUS 执行信号；容器无独立 Output。 | **部分**：[写入 3386](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3386) 有用途，但同时重复说明并附固定 `phase`；没有独立业务结果。 |
| Metadata · `owner_turn`、`owner_step`（整数） | 仅解析出原归属步骤时取该步骤的轮次和步号；不能用显示所在步骤倒填。 | 跨批次查看晚到结算时核对原步骤，不控制写入。 | **符合**：[写入 3373](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3373) 仅给已核到原步的组写所属轮、步；[写入 1715](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1715) 冲突或缺归属不据当前步补值。 |
| Metadata · `record_phase`（字符串） | 仅首个分组成员实际带投影阶段时记录；不是源端写入状态。 | 区分回放与当次投影阶段，不说明写入是否成功。 | **符合**：[写入 3380](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3380) 仅从开组成员传入阶段，后续成员不改写容器的来源阶段。 |

容器自身无单条原生事件，`event_key`、`source_session_seq` 和 `source_time_ms` 从成员读取。三条自动路径用 `origin` 区分：[用户消息](../../packages/context/continuum/src/service.ts#L4130-L4257)可以先存原文再单独分类；[压缩](../../packages/context/continuum/src/service.ts#L3553-L3614)从替换范围选材；[执行](../../packages/context/continuum/src/service.ts#L3701-L3777)扫描已结束步骤，允许晚到结算。另有[显式创建、取代或停用](../../packages/context/continuum/src/service.ts#L2029-L2065)，不能因缺自动候选与结算就判漏写。

**执行依据与缺口：** 执行写入的 `triggerRef` 必须指向同来源的真实 `step/end`；执行窗口的 `stepStartSeq`、`stepEndSeq` 应成对属于该步，`nativeWriteDecisionRef` 必须指向同来源的真实写入判断，相互冲突时不猜归属。若证据成立，将晚到的成员放回原步骤、显示在该步骤结尾之前，但保留来源事件时间及序号；未收到结算不补成功。容器证明一组业务事实有共同身份，不证明子节点按展示时间同步执行。[步骤归属与引用核对](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1450-L1736)

<a id="event-continuum-history-projection"></a>
### `continuum/history-projection` → 请求关联记录，不新增可见节点

**入口核对 · 部分符合。** [投影 135](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135)、[写入 1323](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1323)、[写入 2972](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2972)：不建行；按轮步与请求前缀选最后一条，核版本、名单和顺序。没有显式排除工作预览，不能只凭命中就认定是正式选择。

**Metadata.description（请求证据区）：** 这次判断可以利用哪些旧消息，哪些最终留在请求里？先看是不是判别前的预览，再看真正派发的前缀；两份名单即使相同也不是同一次调用。

[准备判断](../../packages/context/continuum/src/request-history.ts#L483-L492)临时绑定候选计划、生成预览，再恢复原计划；[正式投影](../../packages/context/continuum/src/request-history.ts#L1324-L1382)在主模型请求前写出最终视图。两者共用一个事件键，仅作关联，不给投影本身分配展示号。按 `data.work.phase` 和[派发前缀](#event-llm-dispatch)区分，不能只取同一步时间最近的一条。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：如何影响轨迹 | 当前实现与判定 |
|---|---|---|---|
| Input 关联 · `historyRetainTokens`（正整数） | [选择历史额度](../../packages/context/continuum/src/request-history.ts#L834-L889)时取本步生效值。当前轮真人输入、系统与开发者消息、匹配目标修订的指令及有任务段的最新运行上下文另行保护。 | 这是可选历史的额度，不是整次请求大小。旧召回需重新核读权、依赖与原始消息，不能把历史库全文当作本步输入。 | **关联**：原生实际额度可查，不在生成 Input 另写预算，不能由保留条数倒推。 |
| Input 关联 · `work?`（对象） | `phase=prepared/settled`，`ruleVersion`、`requestDigest` 为规则版本和解析后请求摘要，`groups` 是有序消息 ID 二维数组。`preparedSeq?` 只指同会话的准备记录。 | [判断明细](#work-decisions)按组取证。`prepared` 不算已派发；摘要相同也不能合并两个请求。 | **部分**：日志保存阶段、规则版本、摘要、消息组和可选准备引用；[写入 1339](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1339) 的匹配条件不检查 `data.work.phase` 或配套准备记录。 |
| Output 关联 · `work.labels?`（字符串二维数组） | 仅结算有据时按 `groups[i] ↔ labels[i]` 还原。长度不一致不解释该组；组内空标签与没有结算分开。 | 说的是判断结果，不是每条消息都入选。受限投影可无 `work`；普通投影只取任务或近期计划中的一份判断，不能还原全部并行返回。 | **部分**：原生可按组解读标签，未展示逐组结论，也未按标签验证采用；缺标签不等于空标签。 |
| Output 关联 · `retainedMessageIds`、`retainedCount`、`omittedCount` | ID 按最终排列；保留数取列表长度。省略数按选择器已过滤的输入长度减去追加可选证据提示前的保留量计算。 | 启用证据引用时，两个计数相加不能反推原始历史量。核对[请求视图](../../packages/session-query/session-query/src/request-view.ts#L162-L197)中 ID 的唯一性、次序和正文；预览不可替代。 | **部分**：[写入 1342](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1342) 校验保留数及 ID 顺序，不核省略数和内容。缺视图时 [写入 3781](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3781) 可按 ID 给部分转录，不能据此确认发送。 |
| Metadata 关联 · `version=1`、`turn/step`、`capacityStatus?` | 无路由窗口时可写 `unknown`。原生来源、`seq`、轮步与同次 `llm/dispatch.prefixEnd` 交叉核对。 | 缺此状态不表示检查通过。[主动选证](../../packages/context/continuum/src/request-history.ts#L454-L475)还要求有效窗口和输出预留；输入计量加输出预留超过窗口时派发前即拒绝，等于上限可以通过容量检查。 | **部分**：版本、轮步和前缀用于匹配，`capacityStatus` 未参与面板判定；容量检查与派发需另证。 |

**按主模型推理轮，而不是消息条数看近期历史。** [RecentRounds](../../packages/context/continuum/src/round-history.ts#L198-L257)核同会话派发与结算、前缀、轮步及非中断且非空的助手消息。每轮纳入该次首次出现的输入 ID 和回复 ID；反复携带的旧输入不刷新年龄，失败尝试不凑轮。不能确认先前已投影回复的派发时会报错。开启分组证据时还可纳入[通过完整回执校验的导入轮次](../../packages/context/continuum/src/round-history.ts#L92-L174)、合规的创建种子或同快照前缀；它们不计本次模型费用，普通分叉不把父会话调用当自己的。
**窗口如何影响选择。** 主动证据方案且允许使用历史时，[最近 5 轮](../../packages/context/continuum/src/request-history.ts#L897-L932)的合格原始材料受保护；第 6 至 50 轮是[可选范围](../../packages/context/continuum/src/request-history.ts#L643-L742)，受判定、可见性与剩余额度限制，不是固定取满 50 轮。原文被改写、授权已撤、依赖缺失或工具请求与结果组不完整时不能补造。普通工具组按发起调用的回复归轮，查历史的工具还要核实回读许可与依赖。[任务补入](../../packages/context/continuum/src/request-history.ts#L746-L783)只能使用剩余空间，不能挤掉已选历史和召回；工作计划为空、过期或只观察，不应被解释为近期窗口关闭。
**送达证据与采信边界。** [派发观察者](../../packages/context/continuum/src/request-history.ts#L412-L430)只在会话、轮步、前缀全部匹配时把候选视图转为已派发视图。`user:<消息ID>`（分组开启时）、`recall:<消息ID>` 和 `call:<工具调用ID>` 是进程内引用，后者只取成功工具结果；它们不是持久事件。若要展示 `deliveredRefs`（目标派生数组），须从已配对的 `request_view` 的 `messages` 逐项核对，不能把 `recallId` 当召回消息 ID。缺证时标不可核实，不能由答案文本推断模型因哪条材料作答。

[DSH 请求历史服务](../../../Deepseek-Harness/packages/core/agent/src/request-history.ts)把选择接到宿主：`ReactLoopAgent.buildRequest` 在冻结消息前调用 `requestHistory.project(session, messages, position)`，并在返回前调用 `assertRequestFits(request, contextWindow)`；`ContinuumRequestHistory` 在 `continuum/history-projection` 生效的步骤返回筛选后的消息，`NativeRequestHistory` 原样放行。[DSH 请求视图](../../../Deepseek-Harness/packages/session/session-telemetry-autoeval/src/request-view.ts#L168-L186)读取该事件时，按同轮步的 `retainedMessageIds` 过滤重建消息；ID 缺失、非字符串或投影不支持则返回 `RequestViewUnsupportedError`。`allowsSummaryCompaction`、`assertRequestFits` 与 `restoredFromLog` 都是进程内状态，当前未被 `continuum/history-projection` 或 `request/header` 记录，仍需在目标字段补记（见[新版 DSH 增补](#dsh-native-changes)）。

<a id="work-decisions"></a>
#### 即时决策：`work_judgement`、`history_selection`、`memory_budget_choice`（目标证据区）

[预步入口](../../packages/context/continuum/src/context.ts#L893-L960)先排除拒绝和无查询。启用独立证据计划后，[任务、近期历史和长期召回](../../packages/context/continuum/src/context.ts#L1029-L1112)可并行推进，召回等本路预算，实际合并再核近期输入。三路不等于三次服务请求：可以跳过、复用或只询问额度。以下设计挂在步骤的请求准备区；只有对应业务事实可核时才展开，不把三份建议重复挂到每条记忆上。

| 证据区与 Metadata.description | Input：本次判断依据 | Output：读取与生效条件 | 当前实现与判定 |
|---|---|---|---|
| `work_judgement`：本次任务哪些操作、发现或缺口仍有用？ | `lane=task`、当前问题、`turn/step`、`ruleVersion`、`groups`。可重放的[工作状态](../../packages/context/continuum/src/work-context.ts#L129-L194)为 `refs[]` 与可选 `chain[].{role,refs}`；每个引用有 `id/time/turn/step` 和可选 `target/action/uncertain`。它不是又一份长期记忆。 | `labels` 可含 `counter/condition/gap/requirement/result/finding`，有 `needsUpdate/risk` 的组不按已确认发现延续。启用长任务证据时，目标切换、新真人输入与工作区变化可使旧引用失效；按实际保留组和 `work_notice` 核对，不以工具成功替代验证。 | **部分**：可核 `groups/labels` 和实际工作提示；分路、优先级、复用和最终生效原因不在同一持久回执。 |
| `history_selection`：哪些较早的完整材料要继续放入本步？ | `lane=recent`，输入为可选组、已有授权、问题及 `historyRetainRange.{min,max}` 与基础 `historyRetainTokens`。必保轮次不以 Jev 同意为前提。 | `budgetChoice` 的 `decrease/default/increase` 映到下限、基础或上限。有效结算标签可单组或联合提名；按实际 `retainedMessageIds` 核实，旧候选被淘汰仍可能经本次召回重新找到。 | **部分**：实际保留名单和 token 额度有据；候选判断、方向和旧票复用不完整，不能反推逐轮取舍。 |
| `memory_budget_choice`：本步要给查找、选证和交付多少额度？ | `lane=recall`；按本步可调项给 `recallBudgets[key]={min,base,max}` 和 `used.{steps,searches,stalled}`，可只问预算而 `groups=[]`。工作引用和工作字节两个键由任务路询问。 | `recallChoices` 按键给方向，宿主取实际值 `effectiveLimits`（目标字段）；同分、无有效建议或不满足升额依据时不提升。不能把上限当成本次使用量，也不能放宽权限或替模型选择答案。 | **缺采集**：空材料时也可只问额度；动态建议、已用量和实用限制缺同次绑定，不能由空分组推断跳过。 |

**DSH 工作判断新增字段。** [WorkSettings/WorkProjection](../../../Deepseek-Harness/packages/context/continuum/src/work-context.ts#L13-L42) 在 `mode=active && longTaskEvidence` 时把工作投影升为 stateVersion 3，保留 `refs/chain/advised` 并维护组的 `taskRole/taskEvidence/currentAttempt/retainEvidence`；`WorkPlan` 内存还带 `longTaskEvidence/evidence/historyVotes/notice/dates/shadow/budgetChoice`，`WorkGroup` 带 `priority/related/recurring/repeatedRead/failed/repeatedLookup/resultCandidate/replayRound/jointEvidence/readEvidence/uncertain/target/requires`，`WorkJudgement` 带实时 `strengths`。这些字段不属于 `continuum/history-projection.work`（其仅保存 `phase/ruleVersion/requestDigest/groups/labels/preparedSeq`），均为**缺采集**，不能从现有事件重算（详见[新版 DSH 增补](#dsh-native-changes)）。

**哪些字段还缺采集。** [判定器](../../packages/experimental/continuum-jev/src/index.ts#L993-L1038)按判断类别分别管理本轮剩余题数与复用，身份包括规则、输入修订、材料和适用的候选窗口。[准备与结算](../../packages/experimental/continuum-jev/src/index.ts#L1145-L1255)中，`work` 只持久化上表所列的阶段、摘要、组、标签与可选准备引用。`lane`、`applied`、`strengths`（组合强度表）、`reused`、完整额度提议、实际生效额度和超时原因并非该事件的字段。目标在判别返回时记判断身份、路别、是否复用和建议，在消费者绑定时另记实际采用值和失效原因；没有独立证据就不产生这些值。尤其是只询问召回预算时，准备记录不保证有独立结算。两个模式都为 `active` 且判断仍有效才可采用；复用已有标签不继承旧步的成本选择。

**18 个可调键的单位与生效点。** [配置范围](../../packages/context/continuum/src/work-context.ts#L33-L64)必须满足正整数下限 ≤ 基准 ≤ 上限，并受各键预设边界限制。只展示实际提供的维度。[宿主取值](../../packages/context/continuum/src/context.ts#L712-L750)还会受候选数、分组开关和现有固定上限限制。

| 作用范围 | 键和单位 | 怎样改变本步或下一步 | 当前实现与判定 |
|---|---|---|---|
| 工作材料 | `maxRefs`（引用数）、`maxBytes`（字节） | 保存给同轮、同一输入且计划仍有效的下一步；不能追溯裁掉当前已使用的材料。 | **缺采集**：`maxRefs/maxBytes` 仅在下一步且问题和有效性匹配时使用；未逐键记录跨步生效回执。 |
| 单次召回 | `maxExcerptBytes`、`maxTotalBytes`（字节），`lookupLimit`（条）、`maxSourceReads`（原文读取数）、`maxQueryPairs`（比较对数） | 限单条和整段呈现、主动补查条数、来源回读及冲突比较；没有开启的权限或功能不因增额启用。 | **部分**：`maxExcerptBytes/maxTotalBytes` 可在部分限制对象查到。`lookupLimit/maxSourceReads/maxQueryPairs` 缺完整提议和最终值对照。 |
| 本轮补查 | `maxHistoryLookupSteps`（步）、`memorySearchLimit`（次）、`maxStalledLookups`（无进展次数） | 调整剩余可查空间，不清零已经用掉的次数。 | **缺采集**：步数、搜索数、停滞次数各有内部计量；实际 `maxHistoryLookupSteps/memorySearchLimit/maxStalledLookups` 和用量未成套写入。 |
| 分组和关联 | `maxEvidenceGroups`（组）、`maxGroupMembers`（成员）、`maxGroupBytes`（字节）、`maxLinkDepth`（层） | 限制组合判定范围与关联扩展深度；缺少必要成员时不能把片段当整组。 | **缺采集**：`maxEvidenceGroups/maxGroupMembers/maxGroupBytes/maxLinkDepth` 有配置和执行限制，无逐次取值回执。 |
| 选证和交付 | `maxPointQuestions`（题）、`maxScanRefs`（引用）、`maxRankRows`、`maxDeliveryRows`（行） | 分别限制检索点、补扫范围、排名材料和每页交付量；可判定的候选与本页可展示的候选不是一个集合。 | **缺采集**：`maxPointQuestions/maxScanRefs/maxRankRows/maxDeliveryRows` 不等于实际提问、扫描、排名和交付计数；后者不能反算额度。 |

<a id="event-debug-history-replay-intent"></a>
### `debug/history-replay-intent` → 历史输入身份，只关联

**入口核对 · 仅作关联。** [投影 135](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135)、[投影 1872](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1872)：意图仅用于恢复和回放配对；正式上报可能从其后开始。无意图时不能给压力压缩补认回放身份。

**Metadata.description（历史来源区）：** 在导入前固定这批历史的身份与时间依据。恢复先核原输入和已写前缀，不把受理当作已导入。

[SDK 写入与恢复](../../packages/sdk/server/src/server.ts#L1682-L1732)把意图追加到新会话后读回，恢复时核对已写前缀；[快照派生会话](../../packages/sdk/server/src/server.ts#L1337-L1346)有自己的身份。意图可早于原生监控登记，不能要求每份远端轨迹都有该行。

| 关联面板与字段（类型） | 取值位置与条件 | desc：影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `replayId`、`fingerprint`（字符串）、`messageCount`（非负整数） | 取受理标识、请求指纹及实际送入的消息数。对照同会话意图、进度与最终回执。 | 相同 ID 不能覆盖不同输入；指纹不替代正文。数量不是原始数据集中所有消息的总数。 | **关联**：SDK 用身份、指纹及数量拒绝冲突，压缩匹配只取 `replayId`，未重复验证整份历史。 |
| Input · `historyTimeline?`（对象） | [时间线协议](../../packages/sdk/protocol/src/types.ts#L235-L267)：`version=1`、`basis=session`、`source`、`messageCount`、`historySha256`、`sha256` 和有序 `segments`。两个摘要分别绑定历史内容和不含自身摘要的时间线。 | 可将送入的历史映回原会话；无时间线不按日志写入时刻补历史日期。 | **关联**：本地意图携可选版本、来源、数量、两个摘要与区间；不是每次上报的独立字段。 |
| Input · `segments[]`（对象） | `start/end` 为送入列表的左闭右开区间，`sourceSessionIndex` 为原会话下标，`rawMessageCount` 与 `omittedMessageIndices[]` 用于还原过滤前位置；`statementTime` 可为 `null`。 | 时间对象保留 `raw`、可选 `value`、`precision=minute/day/unknown`、`granularity=session`、`zone=unspecified`。只能说明陈述所在会话的时间，不能当作每条消息的 UTC 发送时间或所述事件发生时间。 | **关联**：原文位置按区间和省略下标还原，未给时区或逐消息时间不补；模型输入另核陈述时间。 |
| Metadata · `version=1`、`monitorRunId?`（字符串）及原生定位 | 仅带监控上下文时关联对应运行。 | 只关联，无独立 Output 或展示号；后续来源从下列进度和回执核实。 | **关联**：版本及监控运行号只按存在性关联，不派生可见行。没有运行号不能按时间认领。 |

<a id="event-debug-history-replay-progress"></a>
### `debug/history-replay-progress` → 回放进度与压缩检查点，只关联

**入口核对 · 仅作关联。** [投影 1842](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1842)、[写入 2585](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2585)：预步结束、闭轮、进度、刷新范围要相符。仅低于阈值或已核压缩通过提前闭合；失败进度不能替代最终回执。

**Metadata.description（历史进度区）：** 标明已处理到哪条消息、关闭了几轮，以及是否因窗口压力停下。它不是允许继续提问的回执。

| 关联面板与字段（类型） | 取值位置与条件 | desc：影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `replayId`（字符串），`pressureTokens?`、`thresholdTokens?`（token） | [原生压力判定](../../packages/sdk/server/src/server.ts#L1555-L1642)按当时路由检查；主动记忆的滚动索引路径也能写进度，不要求有压力字段。 | 说明为什么触发压缩；无评估不记零。 | **关联**：`replayId` 用于关联；压力与阈值只在源实际给出时可读，判定不用两者之差重算。 |
| Output · `nextMessageIndex`、`throughSeq`、`closedTurn`（非负整数） | [逐轮检查点](../../packages/sdk/server/src/server.ts#L1796-L1819)和[末段补记](../../packages/sdk/server/src/server.ts#L1967-L1976)记录下一消息位置、完整来源边界和已关闭轮次。失败分支指到本轮 `step/end`，`closedTurn` 仍为前一轮。 | 三个量不是同一序号。续跑必须与原前缀一致，不能按最大进度跳过未结算的轮次。 | **关联**：[写入 2616](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2616) 验闭轮和覆盖位置；`nextMessageIndex` 供 SDK 恢复。失败指向步骤终点，不把未闭轮算成功。 |
| Output · `pressureOutcome?`、`pressureFailure?`（枚举） | 结果为 `below-threshold`、`compacted` 或 `failed`；失败细分 `route-unknown`、`assessment-failed`、`no-safe-range`、`summary-disabled`、`compaction-failed`、`still-pressured`。 | [压力失败](../../packages/sdk/server/src/server.ts#L1861-L1873)可以只返回 `canPrompt=false` 而没有最终回执，不能把进度当作重放成功。 | **关联**：`failed` 保留具体原因，不能进入成功前缀；缺压力字段的滚动检查点也不能当作低于阈值。 |
| Output · `compactionId?`、`compactionThroughSeq?`、`pressureAfterTokens?` | 有据时核同源压缩身份、结束序号和压缩后 token 数。 | 压缩已结束不保证压力解除；不从摘要长度推算剩余窗口。 | **关联**：[投影 1853](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1853) 核压缩身份、结束位置、唯一摘要、替换区间与来源序号；压缩后用量不从摘要推算。 |
| Metadata · `version=1`、`pressureEvidence?` | `inferred-from-closed-turn` 表示按已闭合轮次推得，不是重新测量。 | 该检查点和意图都不生成新的模型轮次或展示号。 | **关联**：推断标记由来源保留；[写入 2621](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2621) 读结果而不区分测量或推断，不能据该分支报告实测 token。 |

<a id="event-debug-history-replay"></a>
### `debug/history-replay` → 历史重放回执，不新增可见节点

**入口核对 · 仅作关联。** [投影 135](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L135)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)：只保留回放结算，不开节点。SDK 校验最后匹配回执；读回、允许提问、模型调用与评分各自独立。

**位置与用途：** [SDK 结算](../../packages/sdk/server/src/server.ts#L1944-L2006)将来源、索引和候选覆盖合成回执。值改变时可再追加，按同会话、同 `replayId` 和指纹核对最后一份持久回执，不能把先前失败和后续修复当作两批导入。回执不进模型历史，不新建业务节点。

| 关联职责与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input 关联 · `replayId`、`fingerprint`（字符串） | SDK 取已受理重放标识与规范化请求指纹，不复制历史正文；恢复时在同一会话日志按标识查找并核指纹。 | 同标识同参数可读回原回执；不同指纹不能复用；重复读回不增加成功次数。 | **关联**：同会话同重放身份与指纹用于恢复；修复后可再追加，不能用第一次失败代替最终结果。 |
| Output 关联 · `data.receipt.historyMode`、`data.receipt.sourcePersistence`、`data.receipt.indexPersistence`（枚举） | SDK 按实际历史处理方式和源记录、索引更新的持久证据生成，分别取 `native/continuum-active`、`durable/unverified`、`durable/pending/unverified/not-applicable`。 | 原生历史与 Continuum 接纳是不同路径；源记录落盘不等于派生索引可用。 | **关联**：三种口径由 SDK 分列，索引 `pending/unverified` 不能按允许提问处理。 |
| Output 关联 · `data.receipt.replayedMessages`、`data.receipt.replayedTurns`（非负整数） | 消息数取获准重放的历史列表长度；轮次数取重放过程中记录的原生轮次起点。 | 分开说明导入了几条消息、形成了几轮原生历史；不当成模型调用次数。 | **关联**：导入消息数与闭合历史轮数分开；失败结果可能只在 RPC 返回，不能据进度构造最终回执。 |
| Output 关联 · `data.receipt.admittedRecords`、`data.receipt.deduplicatedRecords`、`data.receipt.rejectedCandidates`、`data.receipt.failedCandidates`（非负整数） | 按实际候选去向分别统计接纳、已存在、拒绝与失败，不把已存在写成再次创建。 | 用于解释历史如何转成记忆；没有某类结果不意味着相关输入不存在。 | **关联**：按候选结算区分新建、已存在、拒绝和失败，不把去重计作重复保存。 |
| Output 关联 · `data.receipt.uncoveredSources`（非负整数） | 统计缺少用户消息或执行准入检查证据的不同来源事件。 | 大于 0 表示不能宣称已检查全部来源；不以缺覆盖数量推断缺了多少正文。 | **关联**：仅统计未覆盖的不同来源，不能当作未写入记录数。 |
| Output 关联 · `data.receipt.canPrompt`（布尔） | 源须 `durable`，索引不得为 `pending/unverified`，失败候选与未覆盖来源都为零，且候选窗口、写入结算与证据完整。明确为 `false` 时不得按可继续处理。 | `true` 只表示允许另发请求，不证明请求已派发、已返回或官方评分有效。 | **关联**：SDK 根据持久化、写入完整性与失败决定是否放行；[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187) 不把它写成模型或运行成功。 |
| Output 关联 · `receipt.attachments?`、`receipt.snapshotId?`、`receipt.receiptSeq?` | [返回类型](../../packages/sdk/protocol/src/types.ts#L305-L340)中附件含 `total/missing/unverified` 三个计数；快照发布须核混合索引及前缀。主动路径成功读回后可向调用方补回执序号，不强求原生日志内有此字段。 | 快照 ID 绑定可复用历史基底，不是当前索引版本；附件计数不等于附件正文。 | **关联**：核附件三个计数、快照与回执位置；`receiptSeq` 可仅见于 RPC 返回，不能强求 Session 载荷同在。 |
| Output 关联 · `indexFailures?`（对象数组） | 位于 [事件顶层 data](../../packages/sdk/server/src/server.ts#L375-L382)，不在 `receipt` 内。逐项取 `recordId/revision`、`phase/kind`、`inputBytes/outputBytes?`、`elapsedMs`、`recovered`。 | 解释某一版本在哪个索引阶段失败及是否恢复，不能凭一次失败推翻已通过的读回，也不能凭单项恢复放行整批。 | **关联**：带失败诊断时只在事件 `data.indexFailures` 查版本、阶段、字节、耗时及恢复状态；不归入 `receipt`。 |
| Metadata 关联 · `version`、原生来源会话与序号 | 取回执版本及原生信封；以本次重放所属会话校验 `data.receipt.sessionId`。 | 用于核对兼容和回查；没有单独的 `operation_name`、展示顺序或 GenAI 操作名。 | **关联**：版本及原生会话和序号不占展示编号；以回执中的会话和重放号核身份。 |

**重放复用不等于重新执行。** [重绑已结算的写入](../../packages/context/continuum/src/replay-reuse.ts#L101-L232)要求来源窗口和候选覆盖完整，按目标会话重映来源、记录、写入与尝试标识，按当前基域重新授权；不能复制旧词法确认或执行判断引用。混合路径接受的尝试先记 `queued`。另一条[不可变快照路径](../../packages/context/continuum/src/service.ts#L3314-L3366)核来源前缀与快照身份；`snapshotId` 不是一次召回的 `snapshotVersion`。关联设计仅在有重绑映射时保留 `sourceRef → targetRef`；缺映射不以相同正文合并。

<a id="event-continuum-memory-write-candidates"></a>
### `continuum/memory-write-candidates` → `memory_write_candidates`

**入口核对 · 部分符合。** [投影 266](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L266)、[投影 1369](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1369)、[投影 3958](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3958)：用户消息、压缩和执行均可产生准备或跳过记录。非执行路径标记为步前；准备状态被放到输入。

**出现位置：** 轮次 → 触发步骤 → `memory_create` → 候选准备。**触发与源码：** [压缩候选](../../packages/context/continuum/src/service.ts#L3571-L3614)、[执行候选](../../packages/context/continuum/src/service.ts#L3777-L3859)、[用户消息候选](../../packages/context/continuum/src/service.ts#L4130-L4181) 在各自触发路径准备候选或报告跳过、准备失败时写入。**处置：** 保留；与结算按 `writeId` 关联，准备不是创建。

**Metadata.description：** 这次写入先说明从哪个消息、压缩范围或执行步骤取材，再逐项展示实际准备、排除或尚未检查的来源；候选形成不表示已经写入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `writeCandidates`（对象） | 目标字段为 `writeId`、`origin`、`triggerRef?`、`window?`；现行写入器还从这里显示 `status`、可选 `reason`，目标设计移至 Output，不两侧重复。源事件定位及读取窗口按实际触发路径保存；执行窗口使用步骤起止源序号，用户消息窗口以 `messageSeq` 锚定，压缩窗口以被替换范围锚定。`triggerRef` 含源会话、原生序号和事件类型。 | 这些字段给候选扫描划定边界，决定这次可以使用哪些文本；区分同一步的多次写入，不用后来版本补材料。 | **部分**：四个前提均读取，但 `status/reason` 也进入 Input；二者是当次候选准备的结论。 |
| Output · `writeCandidates`（对象：`status`、`reason?`、`candidates`、`exclusions`、`unexaminedSourceRefs?`、`coverage`） | `status`、`reason` 现行在 Input，设计移到 Output。排除项记录逐项来源与原因，未检查来源单列，`coverage` 指明扫描及清单完整度。候选各带 `candidateId`、`sourceRefs`、`normalization`；从可验证来源按声明的连接符、去空白和 UTF-16 长度恢复 `content`，`sourceContent` 只保留有别于候选的源全文，`contentStatus` 记录全文、仅源前缀、源不可解析或无文本。 | 两个面板都使用 `writeCandidates` 路径，但其成员互斥：Input 保存触发取材的前提，Output 保存准备结果。`candidates_ready` 只表示候选可交后续处理；`skipped` 和 `failed` 区分主动不准备与准备失败。正文是准入或直接创建的工作材料；失去原始片段时不能靠长度补正文，未检查也不等于已拒绝。 | **部分**：候选、排除、未查来源及覆盖已取，缺输出状态及原因。[投影 1965](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1965) 可恢复候选，也在正文相同时重复写 `sourceContent`。 |
| Output · `candidates[].targetRecordId?`、`exclusions[].reason`、`coverage` | 真人输入按来源取文本块；`empty-text/no-scope/no-agent` 等跳过原因保留在实际写出的位置。[执行原文](../../packages/context/continuum/src/service.ts#L3751-L3774)仅在 `fullTextSources` 允许 `assistant` 或 `tool` 且授权仍有效时按独立会话范围保存。 | 原文保存与语义判断是不同结果。[执行分支](../../packages/context/continuum/src/service.ts#L3884-L3910)可拒绝历史回读项（`history-readback`），也可在未获标签时保留原文（`record_accepted`、`l1Status=not_applicable`）；不能把转述或回读再次算作独立事实。 | **符合**：按实际对象保留目标 ID、排除原因及覆盖；缺目标 ID 不生成，执行原文被接受仍需核结果。 |

**执行依据与缺口：** 候选版本由同源 `writeId`、`candidateId` 和正文引用关联；[候选正文恢复](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1965-L2009)只恢复版本规则及源事件足以确定的文本，不恢复扫描内部调用、临时变量或未读取的来源。

<a id="event-continuum-memory-admission"></a>
### `continuum/memory-admission` → `memory_admission_prepare`、`memory_admission_result`

**入口核对 · 部分符合。** [投影 4009](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4009)：有准备、结算和兼容名，但说明排除了用户消息；APUS 保存后可补分类，不能把这条解释为是否保留原文的决定。

**规则冲突：** 旧规范将 `user-message` 描述为不做准入，这可以解释直接保存原文，却不能排除保存后的分类。按[分类写入点](../../packages/context/continuum/src/service.ts#L4236-L4256)区分两者；不能为了符合旧说明把 `userMessage=true` 的回执删掉或判成重复保存。

**出现位置：** `memory_create` 下，压缩与执行候选进入判别时，或真人原文保存后补充分类时。[Jev 准入及分类入口](../../packages/experimental/continuum-jev/src/index.ts#L1435-L1559)按 `phase` 区分准备与结算；旧记录阶段不明用 `memory_admission`。同一写入可包含多批判定，允许分类回执晚于写入结果。

**Metadata.description（准备）：** 说明哪些原文或执行候选正在等待判断。若 `userMessage=true`，判断用于给已保存的原文加标签，不是再次决定是否保存。

**Metadata.description（结算）：** 说明判定给出哪些标签、回退到什么结果或为何未完成。实际保存和标签登记分别看 `memory-record` 和 `memory-index`，名单不替代它们。

**Metadata.description（兼容）：** 旧回执没有明确阶段，仅展示已有的来源、候选、请求及结论，不补派发或结算。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `origin?`、`mode`（枚举）、`userMessage?`（真值）、`writeId?` | [归属规则](../../packages/experimental/continuum-jev/src/index.ts#L3314-L3345)：`preserveRecord` 路径写 `userMessage=true`；有判定主体时才给 `execution` 或 `compaction`。来源缺失只可由同源写入身份与窗口核实。 | 模式为 `active/off/shadow`。真人消息原文不靠这次分类放行；失败不等于删除了已提交的记忆。 | **部分**：[写入 4432](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4432) 取 `mode`，不取 `origin/userMessage/writeId`。分组可用写入号，不等于面板有该值。 |
| Input · `candidateIds`、`batchIndex`、`batchSize`、`batchTotal`（有序标识列表、可选整数） | 取本批原生候选顺序、零基批序、本批候选数及整次候选数。候选正文关联同次写入的 `writeCandidates` 的 `candidates`，不复制进名单。 | 保留判定范围与分批边界；批次名称不含编号值，分批并不等于独立写入。 | **部分**：批序、批大小、总候选量和非空候选 ID 可见；未在本面板逐项解析候选原文，裸 ID 不足以解释判定。 |
| Input · `request`（对象或 `null`） | 准备节点保留 [判定请求](../../packages/experimental/continuum-jev/src/index.ts#L3300-L3398)的实际已记录结构；现行结算也可能复制请求，设计只在没有可配对准备节点时保留结算原生附带的请求。`null` 表示本回执没有可用请求体，不证明判定器从未尝试构造；缺字段不写，空 `state` 以无状态表达。 | 请求给判定器提供任务和候选材料；构造和派发不是同一事实。 | **部分**：[写入 4432](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4432)、[写入 4479](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4479) 保留请求及显式的 `null`；结算仍可重复准备请求，未按配对消重。 |
| Input · `preparedSeq`（整数） | 投影建议：只在结算有该字段且指向同来源、同写入／批次的准备事件时保留该关联；找不到不按相邻猜配。 | 不是本节点序号；可定位实际被结算的准备请求。 | **偏差**：原生结算可指向准备序号，[投影 1424](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1424) 与 [写入 4432](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4432) 均未将它放到指定面板。 |
| Output · `requestStatus`、`judgementStatus`（枚举） | 准备：`prepared`、`awaiting_settlement`。结算按 [准入状态分类](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1921-L1942)区分 `judged`、`fallback`、`not_judged`、`unverifiable`；不得把准备回执中的占位榜单显示为结果。 | 只有 `judged` 的名单可读成真实判定；回退可能保留基线或返回空名单，未判定和缺证不构成批准或拒绝。 | **部分**：准备两状态齐备；结算有名单才派生判断状态，不传结算 `requestStatus`。[投影 1927](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1927) 以原因和旧 `outcome` 判类。 |
| Output · `outcome`、`reason`、`failure`、`response`（枚举、字符串、对象） | 结算时按实际字段保留决策来源、原因、失败说明与已记录的原生业务判定响应；不在 Metadata 保存请求或响应。 | 解释后续采用 Jev、回退基线还是未得结果；失败分支不必有响应。 | **符合**：[投影 1434](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1434) 按实值保留结局、原因、失败和对象响应，准备分支提前返回，不借用结算结果。 |
| Output · `admittedIds`、`admittedTags`（有序标识列表、平行标签数组） | 结算实际提供时记录；标签按同序候选绑定，不把无标签误写为没有结果。明确空名单以 `admissionSummary` 对应结论表达；准备不显示。 | 仅在决定是否保留的判定完整时才把名单外候选判为未准入；回退名单只是继续尝试的候选。标签影响 L1 条目，不等同于记录保存。 | **部分**：已取两数组。[写入 1005](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1005) 将全空标签数组压为状态和数量；要和逐候选、无标签、无回执区分。 |
| Output · `admissionSummary`、`notAdmittedCandidates`（对象、列表） | 派生：逐项关联本批 `candidateIds` 与结算 `admittedIds`；`userMessage=true` 时只统计分类，不据此推断原文被拒。其他完整 `judged` 分支写准入条数 `count` 和名单外被判未通过项，未判定写 `notJudgedCount` 及各项状态；不把未判定项计为拒绝。 | 读者可区分判过却未保留、基线保留但未经判定、未尝试或不可核实。 | **部分**：已判用名单差，回退、未判不计拒绝；未识别 `userMessage`，原文后分类也套用准入统计。未知时逐项标签仍可写成未判。 |
| Input · `taxonomy?`、`batches[].request.state` | 分类定义以 `version` 和 `sha256` 固定。合批时取 [实际批次](../../packages/experimental/continuum-jev/src/batch-tags.ts#L440-L455) 的 `protocol/batchId/role/candidateIds/tagIds/rowOffset`、按协议提供的 `count`、`policy` 或 `margin`；按偏移和本成员行数定位。 | `batchIndex` 是业务分批，`rowOffset` 是共享判定中的行起点，不能互代。一个服务批可服务多次写入，不能给每条记忆重复计算整批用量。 | **部分**：顶层 `request.state` 可能带批次绑定，但独立 `taxonomy` 和 `batches[].request.state` 未按目标投影。 |
| Output · `batches[]`、`facets?`、`facetDecision?` | [分类结果](../../packages/experimental/continuum-jev/src/index.ts#L3398-L3434)按 `admittedIds` 的位置对应 `admittedTags` 与片段数组；每段含 `start/end/labels[]`。[共享批次](../../packages/experimental/continuum-jev/src/batch-tags.ts#L261-L295)只在偏移为零的成员上附用量，未附不补零。批次答复和片段判断沿用[即时决策返回约定](#decision-map)。 | 整条主题与原文区间有不同作用。片段判断回退时保留已有结果与缺口，不能把未判区间当作无标签，也不能把片段标签当成原文。 | **偏差**：[投影 1424](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1424) 未选择子批、原文片段和片段判定；`admittedTags` 不能替代它们。 |
| Output · `failureStage?=admission`、`httpStatus?`（整数）、`reason?`、`failure?` | 仅按[源回执](../../packages/experimental/continuum-jev/src/index.ts#L533-L582)实际存在的字段展示。`privacy-denied`、`request-budget`、`persistence-unavailable`、`invalidated` 与服务错误分开。 | 本地不准外发、准备证据不足和判别返回失败不能合并；`request=null` 表示该回执没有可用请求体，不是一次成功的空请求。 | **部分**：有 `reason/failure`，未取 `failureStage/httpStatus`；无法区分所有失败位置。 |

**执行依据与缺口：** [实际准入函数](../../packages/experimental/continuum-jev/src/index.ts#L3299-L3434)的业务输入和响应在源端提供时可追溯；`writeId` 跨节点，`preparedSeq` 只关联准备回执。未确认底层服务实参、客户端重试和各次调用身份；创建结果另看本容器的 `create_memory` 和 `memory_write_result`。

<a id="event-continuum-memory-record"></a>
### `continuum/memory-record` → `create_memory`、`memory_supersede`、`memory_deactivate`

**入口核对 · 部分符合。** [投影 3641](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3641) 仅创建进创建容器，三个合法操作有名称，但取代和停用也标 `create_memory`，缺操作退成创建，未知值可拼入名称。

**出现位置：** 单条创建在 `memory_create` 下；取代和停用归实际触发操作。[记录存储](../../packages/context/continuum/src/records.ts#L121-L170)先校验并形成候选版本，在发布回调中[追加 Session 记录](../../packages/context/continuum/src/persistence.ts#L1014-L1031)，再更新内存。若[创建尝试](../../packages/context/continuum/src/service.ts#L2747-L2809)已产生草稿但追加被拒，`storeStatus=rejected`、`appendStatus=rejected`、`indexStatus=not_attempted`、`l1Status=unverifiable`；没有新快照可供读者读取。追加成功但索引失败则保留已接受记录，不能反向判存储失败。只有创建叶子使用 `gen_ai.operation.name=create_memory`。

**Metadata.description（创建）：** 这条记忆已经被记录系统接收；记录正文和修订号可用于找回准确版本，索引排队和检索可见性要另看同次写入的索引证据。

**Metadata.description（取代）：** 这条修订后的记忆取代指定的旧记录，`previous` 指出旧版本；用于判断后续召回应依哪个版本，而不是在原文上静默覆盖。

**Metadata.description（停用）：** 这条记录被标为不再参与后续召回；停用不等于删除历史正文，旧版本仍可用于核对此前的请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `recordId`（字符串）、`previous`（对象，非创建路径） | 投影建议：以 `record.id` 定位本次记录；`previous` 现行在 Output，设计移入 Input，用 `id/revision/status/sourceRefs` 记录实际旧态。早期事件可缺旧态。 | `previous` 是被取代或停用的旧状态，不是本次写入结果。两份身份相同不能推出修订相同，找不到旧版本不能把新版本倒填成旧态。 | **偏差**：ID 在 Input 的 `record.id` 内，旧态反而在 Output 的 `previous`，不是设计的前置快照。 |
| Output · `record`（对象） | 现行把 `record` 放 Input；设计把变更后的 `revision`、`kind`、`scope`、完整 `content`、`sourceRefs`、`status`、可选 `supersedes` 放结果快照，`id` 只在一个面板显示并用稳定引用关联。 | `scope` 限定可检索范围，`kind` 标记材料类别，`content` 是实际保存正文；修订和状态决定后续用哪条记录。创建从修订 1 开始；取代让旧版修订加一并标 `superseded`，新 ID 从 1 开始；停用同一 ID 加一并标 `deactivated`。已接受不证明日志已刷盘。 | **偏差**：[投影 225](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L225) 整份新态进 Input，[投影 386](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L386) 只有操作和旧态进 Output；新旧方向颠倒。 |
| Input · `previous.sourceTimes?`、`previous.attachmentDerivations?`；Output · `record.sourceTimes?`、`record.attachmentDerivations?` | [旧态](../../packages/context/continuum/src/persistence.ts#L13-L42)与[新态](../../packages/context/continuum/src/records.ts#L28-L85)分别保留其版本的可选数组。相同材料可用受控引用；`source={sessionId,eventSeq}` 必须属于该版本的 `sourceRefs`。 | 前后版本的证据不能互填。缺数组不推断原消息无日期或无附件。 | **部分**：[投影 170](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L170) 两份快照各自可带日期和附件，未按旧态输入、新态输出分工。 |
| `sourceTimes[]` · `sourceSessionIndex/messageIndex/rawMessageIndex`（整数）、`role?`、`statementTime` | 分别是原会话、导入消息及过滤前消息下标；角色为 `user/assistant`，陈述时间按[回放时间线](#event-debug-history-replay-intent)保留原始精度和 `null`。 | 按真实来源区分用户声明、助手建议和相对日期。消息顺序、索引提交时刻与陈述日期不可互代。 | **符合**：快照保留原时间数组、位置、可选角色与日期精度。仅字段内容符合，面板方向见上一行。 |
| `attachmentDerivations[]` · `attachmentId/mediaType/bytes/sha256/text`、`producer`、`generatedAt`、`verification` | 保留附件引用、类型、字节数、摘要、允许展示的派生文字及 `producer.{tool,version,model?}`。时间为 Unix 毫秒；`verification={status,checkedAt}`，状态为 `verified/missing/unverified`。 | 只证明生成当时的核验结果，不把派生文字当用户原话或当前仍能读取附件的证明；不复制附件二进制。 | **部分**：非空派生文字、附件标识、来源、生成者与时间按类型取；`verification` 改名为 `verificationAtGeneration`，无有效文本的项不展示。 |
| Output · `operation`（枚举）、`invalidatesReads`（可选真值） | 从事件保留实际操作；投影建议保留显式 `invalidatesReads=true`，缺失不推定没有作废。 | 操作区分初建、替代和停用；作废标记解释某个进行中的读为什么不能继续使用旧版本。 | **部分**：操作可见，`invalidatesReads` 未取。不能由标识缺失推断旧授权仍有效。 |
| Output · `attemptId?`（字符串）及操作引用 | 取 [原生记录](../../packages/context/continuum/src/persistence.ts#L1021-L1029) 实际携带的 `writeId/origin/attemptId`。混合模式的显式取代、停用也可以有尝试身份。 | 一次写入可有多次尝试；只对自动写入且有对应回执的尝试关联 `attemptResults`，不为显式操作合成回执。 | **偏差**：主节点未写尝试、来源类型或写入号；[写入 3259](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3259) 使用写入号作内部归组而非 Output。 |

**执行依据与缺口：** [记录存储](../../packages/context/continuum/src/records.ts#L121-L170)的可观察值版本以同来源、记录 ID、`revision` 和日志位置为键，取代可以跨记录 ID 引用前驱。`createAttempt` 与对应调用的实际内部额外参数、异常对象、内存状态回滚不能从最终接受记录反推。

<a id="event-continuum-memory-index"></a>
### `continuum/memory-index` → `memory_index`

**入口核对 · 部分符合。** [投影 3676](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3676) 说明只讲原始用户消息，未覆盖执行材料与后置分类；[写入 3274](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3274) 对非创建后的索引可解除创建分组。

**出现位置：** 有确切写入来源时在同一 `memory_create` 展开区，和单条记录、词法索引、结算并列。**触发与源码：** [appendMemoryIndexEvent](../../packages/context/continuum/src/persistence.ts#L989-L1004) 在相应路径追加一条 L1 标签及原文引用；用户消息可以无判定而写无标签条目，没有 L1 的路径也可以已保存记录。**处置：** 保留，不用 L1 条目关闭整次写入。

**Metadata.description：** 写入阶段登记该记忆的 L1 检索条目；标签和来源引用用于区分有标签、无标签及标签来路，这条记录不能替代词法索引应用或召回证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `admission`（可选对象） | 取原生 `source`（`compaction` 或 `user-message`）及 `tagSource`（`reflex`、`fallback-untagged`、`unjudged`）。执行写入路径的 L1 条目不传这个对象，不能把缺失当成旧记录遗漏，也不能填为未经判定。 | 区分标签来自实际判定、失败后无标签回退，还是根本没有判定；不把缺少该字段等同没有索引。 | **符合**：[写入 4394](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4394) 有非空 `admission` 才给来源及标签来路，执行路径可缺。 |
| Output · `operation`（固定 `add`）、`entry_id`（字符串）、`scope`（字符串） | `entry_id` 取 `data.entry.id`，`scope` 为投影建议，取 `data.entry.scope`。 | 说明写入的是哪条可按范围查询的索引登记；不是一次独立记忆创建或原文副本。 | **部分**：[投影 1184](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1184) 有操作和改名后的 `entry_id`，无 `scope`；结算回查可有范围，不替代本行。 |
| Output · `tags`（字符串列表）或 `tagging`（对象） | 非空原标签按序保留，明确空列表用 `tagging.status=untagged` 表达；已记录标签来路由 Input 的 `data.admission.tagSource` 承载。现行可能无证默认 `unjudged`，设计不替历史载荷猜来路。 | 标签供匹配使用，无标签和缺证分开；标签列表空不证明全文数据也无。 | **部分**：非空标签原样，空列表转 `untagged`；缺来源时默认 `unjudged`，有来源时又与输入重复。 |
| Output · `source`（对象） | `data.entry.source` 的 `sessionId` 和 `eventSeq` 原样定位源事件，不复写文本；若发布链未含该源日志，只保留未解析引用。 | 从这条检索登记找到原始材料；不是结果消息，也不是索引已经进入哪一次模型请求的证明。 | **符合**：[投影 1207](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1207) 按原对象保留 `sessionId/eventSeq`。这是引用，不证明已取回正文。 |
| Output · `entry.revision?`、`entry.taxonomy?`、`entry.judgementSeq?`、`entry.facets?` | 记录版本、分类定义的 `version/sha256`、同会话判定结算序号（重绑材料必须复核引用）及原文 UTF-16 左闭右开片段 `[start,end)` 与 `labels[]`。只接受合法区间。[回放时](../../packages/context/continuum/src/persistence.ts#L1153-L1162)按活跃版本、范围及来源核对，旧条目缺修订时按初版匹配。 | [同一条原文](../../packages/context/continuum/src/service.ts#L4218-L4265)可以先登记 `unjudged` 空标签，随后在有发送许可、判定仍有效且分类身份可核时登记 `reflex` 条目。后者增加检索线索，不增加原文条数。 | **偏差**：本节点和结算中的 L1 摘要均不含修订、分类版本、判定引用和语义区间。[投影 1187](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1187)、[投影 2294](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2294)。 |

**执行依据与缺口：** L1 的 `entry_id`、同源 `writeId`／`attemptId` 可关联保存尝试和后续结算；没有记录词法索引的前后状态或实际命中过程，不从 L1 条目推断两者。

<a id="event-continuum-memory-index-queued"></a>
### `continuum/memory-index-queued` → `memory_index_queued`

**入口核对 · 部分符合。** [投影 3736](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3736) 可辨入队且无完成暗示，但把混合索引也解释为词法路径，未展示版本。

**出现位置：** 归到对应记忆写入或索引恢复阶段。[词法路径](../../packages/context/continuum/src/policy.ts#L247-L282)先入队再记录；[混合路径](../../packages/context/continuum/src/service.ts#L2950-L2969)先追加队列事实，再增加在途计数。两路都要另查应用结果。

**Metadata.description：** 该版本已排入派生索引的更新队列。查看积压和后续版本回执，不能凭入队判断现在可以检索。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `recordId`、`revision`（字符串、可选整数） | 直接取被入队的记录 ID；`revision` 为投影建议，仅从源字段读取。归组另用 `writeId`，不要用同名节点的序号替代。 | 指出索引将要处理的快照版本；同一记录更新多次时只靠 ID 不能区分。 | **部分**：[投影 336](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L336) 取 `recordId`，不取 `revision`，另写固定动作；结算摘要可带修订，不是本节点输入。 |
| Output · `pendingRecords`（整数） | 词法索引取应用前 `pendingCount()`；混合索引记录本次在内的 `hybridPending + 1`。保留真实零，缺值不补。 | 是各自范围的待处理量，不是用户记忆总数或本轮已成功写入条数。 | **符合**：[投影 1345](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1345) 仅取整数积压，保留零；两种索引的统计范围见来源列。 |

**执行依据与缺口：** `recordId/revision` 指向目标版本；创建、状态变更和补标签都可能排队。同一版本多次出现时还需操作或写入引用，不按最近的队列记录配对。

<a id="event-continuum-memory-index-rebuilt"></a>
### `continuum/memory-index-rebuilt` → `memory_index_initial_snapshot`、`memory_index_apply_updates`

**入口核对 · 部分符合。** [投影 3709](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3709) 按全量、有界、兼容分名；[投影 1333](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1333) 未知范围也可写成已更新，不能由此认定处理了新快照。

**出现位置：** 派生索引阶段。[词法路径](../../packages/context/continuum/src/policy.ts#L247-L282)首次报告构造时的 `full` 快照，再按批报告 `bounded`；[混合路径](../../packages/context/continuum/src/service.ts#L3039-L3122)也写 `bounded`，覆盖正文、取代、停用或标签，另有[恢复补记](../../packages/context/continuum/src/service.ts#L2189-L2223)。未确认所属写入时保留在可证祖先下；旧记录范围不明用 `memory_index_rebuilt`。

**Metadata.description（初始化快照）：** 这里只报告初始化时建好的派生词法索引，其可随时丢弃重建、不是权威数据。`indexedRecords` 是索引收录记录总数，`pendingRecords > 0` 才表明还有更新等待应用、检索可能落后于记录日志，两数不等本身不代表滞后。

**Metadata.description（应用更新）：** 这里列出本批确认过的记录版本及当时的索引规模和积压。混合索引可在恢复时补记，报告时间未必就是数据库提交时刻。

**Metadata.description（`memory_index_rebuilt` 兼容）：** 这是派生索引报告，不是记录的权威数据；旧记录缺少可识别范围，不能区分初建或应用。`indexedRecords` 是收录总数，只有 `pendingRecords > 0` 表示还有更新待应用，不能用两数之差判断滞后。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `scope`（枚举） | 从 `data.scope` 读取 `full` 或 `bounded`。固定 `action` 与节点名及说明重复，设计不另留。 | 前者报告构造时已有的索引快照，后者应用入队更新；报告时刻不是初次建索引的时刻。 | **部分**：范围按实值进 Input，但附加固定 `action`，未区分混合与词法路径。 |
| Output · `indexedRecords`、`pendingRecords`、`consumed`（整数） | 取对应快照或应用结束时的索引规模和积压数（混合路径按可读范围取 `activeRecords`，积压取在途操作数）；`consumed` 仅在源实际提供时写，当前有界路径传 `1`，不从它推断应用了哪条；`full` 不补 `0`。 | 总数和队列积压是不同量。有界应用改变后续查询可见的数据，未应用的快照仍可能暂时缺席。 | **符合**：[投影 1345](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1345) 按实际整数取索引规模、待处理和消化数，无 `consumed` 不补零。 |
| Output · `appliedRecords`（对象列表）或 `updateApplication`（对象） | 源提供非空时，逐条保留 `recordId`、`revision`、可得 `terms`。`full` 明确带空应用列表时，用 `not_applicable` 和 `initial-full-snapshot` 表达没有应用阶段；历史未提供不填。 | 词条影响后续倒排检索；逐版本事实优先于计数。初始重建不等于应用了零条已排队快照。 | **部分**：非空清单和明确初始空表分开；有界空表未保留。混合路径无词条时不得反推分词结果。 |
| Output · `indexCommit`（目标证据区，独立存储） | [SQLite 写入结果](../../packages/context/continuum/src/bm25-store.ts#L28-L34)含 `recordId/revision/snapshotVersion/deduplicated`。只在有该结果或可核的同一尝试读回时关联；`appliedRecords` 只有 ID 和修订也合法，不反推算法、词条或去重状态。 | 区分已经提交、重复提交和只见排队。索引快照号不是记忆修订号。恢复时核写入身份、可读范围、版本、来源及分类定义；待处理或缺结算不等于未提交。 | **偏差**：独立提交可给 `snapshotVersion/deduplicated` 等。[投影 1333](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1333) 仅收 Session 载荷，无对应提交结果。 |

**执行依据与缺口：** [词法索引实现](../../packages/context/continuum/src/memory-index.ts#L31-L111)的可查应用事实以 `(recordId, revision)` 关联队列；无自身 `writeId` 时由同源写入结果的索引引用关联。本节点不保存全部倒排表、创建快照时的完整参数和方法返回；`startedAt`／`endedAt` 不作专用元数据，未知不能用展示顺序反算。

<a id="event-continuum-memory-write-decision"></a>
### `continuum/memory-write-decision` → `memory_write_decision`

**入口核对 · 静态相符。** [投影 3978](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3978)、[写入 1661](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1661)：只针对执行路径；有确切写入判断引用才据此归组，缺引用不能建立调用因果。

**出现位置：** 触发的已结束步骤 → `memory_create` → 执行写入判断。**触发与源码：** [ContinuumService.admitStepFacts](../../packages/context/continuum/src/service.ts#L3777-L3910)提交结束步骤的长期记忆处置；普通用户消息和压缩不补此回执。**处置：** 保留且不复制候选输入；用结算的 `nativeWriteDecisionRef` 精确认领。

**Metadata.description：** 步骤的执行内容进入长期记忆判断后，在这里显示是否接收、跳过或失败及原因；“没有新事实”是一次真实结论，并非步骤没执行或漏记。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `writeDecision`（对象：`outcome`、`reason`、`writtenRecords?`） | 从决策回执取 `admitted/skipped/failed`、具体原因及源端记录的接受条数。步骤坐标由树和源引用说明，候选清单见同次写入准备节点。 | 无作用域、无准入者、无新事实、取消和失败分别解释为何不写；`admitted` 说明此步骤有接受的记录，不保证 L1 或词法索引已经应用。 | **符合**：[投影 1363](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1363) 仅输出结论、原因和实有写入数；候选数与轮步不作为重复面板。 |

**执行依据与缺口：** 可比较原步骤和结论、区分取消与未产生事实；精确逐候选去向和索引证据必须看写入结算，不能从 `writtenRecords` 反推。

<a id="event-continuum-memory-write-result"></a>
### `continuum/memory-write-result` → `memory_write_result`

**入口核对 · 部分符合。** [投影 3994](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3994)、[投影 1386](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1386)：存在逐项状态及引用，旧载荷缺尝试仍可能被读成未尝试；单一成功项不证明其余引用齐全。

**出现位置：** `memory_create` → 一次触发的收尾。**触发与源码：** [appendMemoryWriteResultEvent](../../packages/context/continuum/src/persistence.ts#L948-L961) 在自动写入路径结算时写，含未尝试、逐项拒绝和部分失败；缺结算时不补成功。**处置：** 保留；匹配原触发步骤而非晚到时所在的步骤。

**Metadata.description：** 写入收尾逐候选说明接受、拒绝、重复、未尝试或部分失败；记录保存、L1 登记和派生索引应用分别核对，准入名单与索引回执都不是整批成功结论。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `writeResult`（对象：`writeId`、`origin`、`triggerRef?`） | 从源结算回执保留实际写入身份、触发路径和同来源触发引用，不带结算清单。 | 限定本节点覆盖哪一次候选准备和写入；此处的路径决定哪些过程本来适用。 | **符合**：[投影 273](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L273) 仅取写入号、来源和可选触发引用，无结果清单。 |
| Output · `writeResult` 的 `attemptStatus`、`candidateResults`、`attemptResults`（枚举、列表） | 有非空且有效 `attemptResults` 时是 `attempted`。**投影建议：**仅源明确空列表时才写 `not_attempted`；现行把缺字段也写为未尝试，旧载荷不足以下此结论。候选项保留 `candidateId/status/reason` 及可用的目标记录或尝试关联；尝试项分别保留 `storeStatus`（存储是否创建）、`appendStatus`（会话是否接纳）、`indexStatus`（派生索引进度）和 `l1Status`（L1 条目的结果）。例如草稿追加被拒时存储未发布；日志已接受而索引失败时记录仍在。`rejectedCandidates` 若作为界面索引从状态筛出，不当第二份业务事实。 | 解释具体候选为何没有变成可召回的记录；没有尝试、被拒绝、已有记录和尝试失败是不同分支。 | **部分**：保留候选和尝试，缺列表与空列表都生成 `not_attempted`。`rejectedCandidates` 还包括已存在和未尝试，不可按拒绝计数。 |
| Output · `attemptResults[].indexStatus`、`l1Status`、`failure?` | [每次尝试](../../packages/context/continuum/src/persistence.ts#L586-L612)分别记录 `observed/queued/not_attempted/unverifiable` 与 `added/not_applicable/failed/unverifiable`；`failure.stage=store/append/index`，可附 `code/message`。 | `queued` 须继续追索应用，内联完成可报 `observed`。`l1Status=added` 也可能只是登记空标签。`indexEventRefs.kind=lexical` 不是判定底层是否 SQLite 的依据。 | **符合**：按尝试原样保留索引和标签状态、失败阶段与可选错误。`queued` 不能转换为已应用。 |
| Output · `writeResult` 的 `recordEventRefs`、`indexEventRefs`、`nativeWriteDecisionRef`（引用列表、可选引用） | 原样保留；按同一来源和原序号查类型。解析记录需核对 ID／版本，索引引用核对真实事件类型及已有 `writeId`，判断引用不得被多次认领。 | 把候选与保存、索引、判断三类事实连起来；引用不等于已找到，更不证明实时状态。 | **部分**：引用原值有据；[写入 1631](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1631) 另核归属。[投影 2443](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2443) 的展示回查对每项不完整校验写入身份及版本，不能等同严格审计。 |
| Output · `writeResult` 的 `records`、`storage`、`l1Index`、`lexicalIndex`（派生对象或列表） | [写入器按原生引用回查](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2276-L2497)：分别取当时记录正文、状态和修订；记录的原生 Session 日志位置；L1 的条目、标签和来源；词法索引的排队、应用及对应词条。明确区分无证据项 `none` 与引用不可解 `unresolved`；目标是逐项标出声称已添加却缺相符事件的冲突。 | 区分“已有记忆”“已有标签索引”和“某版本已进入可丢弃词法索引”；不把有记录日志当成已刷新或已发给模型。 | **部分**：有记录和位置、L1、队列及应用摘要。部分引用成功时其余缺项可被隐藏；同 ID 同修订的应用覆盖队列，不区分不同作业。[投影 2412](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2412)、[投影 2459](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2459)。 |
| Output · `writeResult` 的 `reportedCounts`、`partialFailures`、`missingEvidence`（源计数对象、原因列表） | 计数来自源判决，不拿可解析清单重算；存在实际尝试时才报告部分失败，缺证逐项保留。 | 解释为何本次写入后可用的新记忆少于候选；计数不能代替逐项状态，缺证不是失败或零写入。 | **符合**：计数与缺证从来源读取，[投影 1413](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1413) 无非空尝试时移除部分失败。事件记录仍须另外保留，不能由面板省略反推没有失败。 |

**执行依据与缺口：** `writeId`、`attemptId` 和版本化日志引用可串起真实的业务状态变化，但无法还原内部参数绑定、异常栈和未产生事件的执行次数；同批多个候选也不能单凭顺序断言互相依赖。[离线校验](../../../../AutoEval/src/autoeval/persistence/memory_execution_evidence.py#L112-L171)要求整数 `version=1`、同次结算内唯一且非空的 `attemptId`，且 `recordEventRefs` 与已接纳尝试集合精确一致。未接纳尝试不得声明 `recordEventRef`；索引引用必须指向相符的 L1 或词法事件，L1 和排队记录还需核同一 `writeId`。这些约束不满足时不生成成功写入边。

<a id="memory-comparison"></a>
### `memory_comparison`、`memory_relation`、`memory_order`：新旧陈述如何共同使用（目标节点，独立存储）

**Metadata.description：** `memory_comparison` 解释两份材料能否比较，`memory_relation` 说明写入后确认了哪种关系，`memory_order` 只说明这次问题的使用建议。前两项按写入或本次比较归属，最后一项放在召回内；关系变化不删除旧陈述，不等于 `memory_supersede`。

[比较入口](../../packages/context/continuum/src/service.ts#L739-L890)在启用比较的路径核对实际来源。查询侧按[候选对](../../packages/context/continuum/src/service.ts#L959-L1037)复核范围与原文；跨会话的来源要符合共享和真人陈述限制。没有单写者、必要服务、权限或有效读取授权就不能据此宣布已比较。带“截至当时”条件的查询还须区分[历史截止](../../packages/context/continuum/src/conflict-cutoff.ts)与最新状态。[启用冲突保护时](../../packages/context/continuum/src/context.ts#L1247-L1279)，主动工具补查不能绕过截止条件。自动查询要求明确截止、隔离历史、非混合模式和可限制的历史视图；找不到符合时间证据的来源时拒绝该步，而不是读取当前全库。

| 节点和面板 | 来源、类型与记录口径 | desc：影响 | 当前实现与判定 |
|---|---|---|---|
| `memory_comparison` Input · `identity/material/keys` | [独立比较记录](../../packages/context/continuum/src/conflict-store.ts#L19-L68)取身份与材料摘要、判定键列表。两端按版本、来源、范围和分类配置核实，不把摘要当作正文。 | [比较顺序](../../packages/context/continuum/src/conflict.ts#L230-L278)先判断可比性 `scope`，可比才问 `relation`；查询可复用已确认关系，再按需要问 `use`。 | **偏差**：独立比较存储有身份、材料摘要和问题键；Session 投影未接该记录，摘要不能恢复原始材料。 |
| `memory_comparison` Output · `status`、`stop?`、`probabilities?`、`selection?` | `prepared` 只表准备；停止保留阶段、原因、期望量、已完成量与失败键，未知保留空值。`settled` 的 `probabilities` 记录问题置信度，`selection` 另存 `choice` 和选项概率。 | 非法响应、证据未落定、失效或取消不补成功。即使收到答案，低于最低置信度或非唯一最高选择也可能只能判 `unknown`。 | **偏差**：准备、停止、结算和选择分布仅在比较存储可查，业务 `memory-decision` 不替代它。 |
| `memory_relation` Input · `left/right`；Output · `relation/status` | 两端为版本身份。标明复述、并存、纠正、更新、冲突未解、互补、回答、支持、因果或推导；[关系与双向引用](../../packages/context/continuum/src/conflict-store.ts#L480-L544)由 `pending` 经双端核验到 `committed`。 | 只在主动写关系且读回一致时作已确认关系；时间靠后不是纠正证据。影子比较不能替代提交。 | **偏差**：双向引用与关系提交有独立写入，未投影；`pending` 不算 `committed`。 |
| `memory_order` Input · `sessionId/recallId/mode/before`；Output · `proposed/decisions/requiredMessageIds/reason/digest` | [应用回执](../../packages/context/continuum/src/service.ts#L1077-L1089)保存原序与提议序（`id@revision` 列表）、各对的 `left/right/status/keys/relation?/reused?`、依赖消息、`observe/question/unchanged` 和呈现摘要。 | [宿主](../../packages/context/continuum/src/context.ts#L2214-L2239)核对同一候选集合、重新计量后无丢项、回执确认、权限和依赖仍有效才可在 `active` 采用。影子只观察；采用后仍须看最终请求。 | **偏差**：比较应用另有前后顺序、依赖和摘要；没有直接出现在 `memory_select`，不能用选中顺序倒推。 |

**Metadata 关联：** 原始材料属于私有 `continuum_conflict` 存储，按授权关联 `records`、`relations`、`adjacency` 和 `applications`。不借 Session 序号、不以未取得私有记录推断“无冲突”，也不把单次比较的建议跨问题复用。

<a id="observation-memory-recall"></a>
### `memory_recall`：一次预步召回的合成容器

**入口核对 · 部分符合。** [投影 159](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L159)、[写入 3312](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3312)：同来源按召回号归组；结果消息按精确 ID 查号。旧材料及重复认领不能仅凭容器位置确认身份，混合诊断不自动进入组。

**独立存储的核查边界：** 本版比对了 APUS 的 `recordHybridRecall`、`recordRecall`、`readRecall` 以及独立比较存储与 AutoEval 的接收、投影和写树入口。对 AutoEval 的 `src/autoeval` 下 Python 源码检索 `bm25_recall_traces`、`readRecall`、`continuum_conflict`、`DSH_MEMORY_QUERY` 和 `DSH_MEMORY_SELECTION` 均为 0 处。当前面板可有同一候选的局部引用，但不据此认定独立记录已接入或根本没有发生检索。

**出现位置：** 轮次 → 对应步骤 → 模型请求之前的召回展开区；拒绝或取消的提议没有 `step/start` 时留在所属轮次，绝不挂到前一步。**触发与源码：** [写入器](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3310-L3408) 按 `(来源会话, recallId)` 跨批次归组，独立于 `memory_create`。召回结果 [用户角色消息](#event-user-message) 本身没有 `recallId` 时，按同来源决策的 `resultMessageId` 精确匹配消息 `id`；无法确认不猜。`pre_step` 是步骤的准入节点，与此容器并列，不是召回的成员。

**Metadata.description：** 模型请求准备期间，框架检查能否从长期记忆补充本步上下文；展开可分别查看查询、候选取舍与结果，实际发给模型的内容仍须核对配对的请求视图。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `purpose`（字符串） | 合成时取召回用途，不写 `phase` 固定套语；无独立 Output。 | 指出本次操作是在生成前查找可复用上下文，不表示本步一定执行或召回成功。 | **部分**：[写入 3386](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3386) 保留用途和多余的固定阶段，说明重复；无独立业务输出符合容器职责。 |
| Metadata · `gen_ai.operation.name`（固定 `search_memory`） | 只在容器生成时设置，成员不复写标准操作名。 | 表示整次记忆检索，不把一次操作中各阶段计成多次检索；不影响检索。 | **符合**：[投影 161](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L161)、[写入 3371](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3371) 只把 `search_memory` 给该召回容器，非每个阶段再计一次。 |
| Metadata · `record_phase`（字符串） | 首个分组成员实际有投影阶段时记录；无值省略。 | 区分记录所处的投影阶段而非 LLM 已读状态，不影响召回。 | **符合**：[写入 3380](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3380) 开组事实有投影阶段才写；派生叶子的传播另核。 |

**执行依据与缺口：** 合成容器无自身源事件。真实召回 ID 缺失时，历史分组不能充当精准依赖证据；树的父子关系不证明数据依赖，选中或生成召回消息也不等于派发成功。

<a id="memory-hybrid"></a>
#### `memory_retrieval` 的混合模式：九路候选、融合、覆盖与交付

**Metadata.description：** 这次检索从哪个索引版本找到了什么，哪些候选没被判、哪些在交付前又被删去？先核记录渠道，再看排名。路线命中说明值得继续检查，不表示这条材料足以回答问题。

[详细记录分支](../../packages/context/continuum/src/context.ts#L1800-L1859)是区分渠道的依据。控制器路径上，`trace=true` 且为自动召回才记录这组明细。`lexical` 与 `all` 走下节的 Session 事件；`hybrid` 有草稿时经 [recordHybridRecall](../../packages/context/continuum/src/service.ts#L2618-L2626)写入用户分区内的 [bm25_recall_traces](../../packages/context/continuum/src/bm25-store.ts#L630-L668)，然后返回，不再从这一分支写四条检索、打分、预算和注入事件。关闭明细、没有草稿或显式工具补查时，不能要求存在这份诊断。`memory-decision`、预步 `memory-recall-decision` 和实际消息各有自己的写入条件。

**关联规则。** 以下是现有 `memory_recall` 内的目标展示，不是新增 Session 类型。独立记录须经授权按用户分区和 `recallId` 查询，再核 `sessionId`、载荷 `version=1`、内外 `recallId` 及可用的 `snapshotVersion`。库列 `created_at` 是诊断提交时间，不能当派发时间。来源不符、未获访问或只有事件而无诊断时，保留已有证据并标明缺口，不用当前索引重跑来补历史，也不虚构 `source_session_seq`。

| 面板与字段（类型） | 原始字段与采集口径 | desc：作用与边界 | 当前实现与判定 |
|---|---|---|---|
| `memory_retrieval` Input · `query`、`scopes`、`snapshotVersion`、`retrievalPolicy` | 取实际查询、授权范围、该次 SQLite 快照号和候选限制。草稿以 [直接检索与查询方向](../../packages/context/continuum/src/context.ts#L1391-L1418)并行产生；本会话尚未入索引但获准读取的原文可以作为增量候选。 | 相同查询在不同快照下不一定相同。增量命中不等于 SQLite 已提交；后续不能混用另一快照的分数。 | **偏差**：独立诊断可含检索策略、范围、版本及路线查询，自动投影未读。不能用启动配置反算实际范围。 |
| `memory_retrieval` Output · `retrievalFacts.routes[]`、`participants[]`、`candidates[]`、`handoff[]` | [九路计划](../../packages/context/continuum/src/recall-routes.ts#L176-L256)包括 `metadata`、七个窗口 `2` 至 `8` 和分类路 `l1`。完成时读取实际 `routeId/method/index`，索引为 `sqlite_bm25`；草稿和未激活的计划可能没有完整路线。 | 元数据限制来源，窗口按文本召回，分类可补无字面命中的材料。九路是可能的输入，不是每次都有九个非空结果；不要虚构九个服务调用。 | **偏差**：`routes/participants/candidates/handoff` 在独立诊断可有值，现行只消费同名 Session 明细，不自动连接数据库。 |
| `memory_fusion` Output · 版本与得分（条件明细） | [候选引用](../../packages/context/continuum/src/context.ts#L3289-L3350)有 `recordId/revision`，可带 `recordSessionId/recordEventSeq`、`snapshotVersion`、`fusedRank`（名次）、`fusedScore`（数值）、`routeContributions`（按路数值表）；`excerptStart/excerptEnd` 标明摘录。 | 按同版本合并各路名次，去重后只让有正贡献的结果进入融合排序。分数不是 Jev 概率；描述一个成员多次命中不等于发现多份原文。只有融合字段存在才展开，不为纯词法候选补零。 | **部分**：融合名次、分数、贡献与快照可随选择引用带出，未形成由各路线核实的融合明细。 |
| `memory_retrieval` Output · `retrievalFacts.excluded[]`、`excludedRecords[]`、`retrievalFacts` 的 `coverage` | [排除依据](../../packages/context/continuum/src/context.ts#L3312-L3357)取 `recordId/reason`，独立诊断有版本时保留 `revision`。除无匹配和摘录限制，还可有 `route-capacity/l1-gate/no-fusion-contribution/unsettled`。`coverage` 的 `complete` 和 `missingEvidence[]` 反映检索证据是否齐全。 | 区分容量排除、分类筛除、没有有效贡献和未结算；列表未逐项列明时不能反推每一路的淘汰顺序。快照冲突可以令整次选择失效。 | **偏差**：独立排除版本及未覆盖项未导入；不能把分类未触发、无贡献与快照失效统称未命中。 |
| `memory_coverage` Input · `coverage` 的 `mode`；Output · `missing[]`、`nominated[]`、`sourceReads`、`recovered[]` | [覆盖检查](../../packages/context/continuum/src/coverage.ts#L433-L450)按 `off/shadow/active` 记录缺失主题、补提名 ID、回读计量和恢复出的 `id/revision/from/to`。该对象是诊断的顶层 `coverage`，不是 `retrievalFacts` 的 `coverage`。 | 缺项触发补查或提示；读取过不等于成功还原。影子结果不改变交付；`missing=[]` 也不能证明回答正确。 | **偏差**：顶层 `coverage` 的缺项、提名、回读数和恢复区间未接入；不是 `selectionFacts` 的 `coverage`。 |
| `memory_select` Input · `selection` 的 `policy`、`questionBindings`；Output · `selection` 的其余结果 | `selection=null` 表明该诊断没有选择器结果。有值时保留 `baselineIds/selectedIds/rankedIds/unscoredIds/judgedIds/outcome`、实际 `l1Route` 与 `routing.{taxonomy,tags}`。`judgedIds` 取宿主限制后的 `limitedIds`，不是判别服务实际调用次数。 | 基线、返回名单、可用候选及仍未判的记录不可互换。若同源选择回执已有同值，只在此给引用。 | **部分**：选择器原回执另有策略、绑定和排名；SQLite 的 `judgedIds` 等未按同一诊断来源核对。 |
| `memory_select` Output · `injectedIds[]`、`dropped[]` | 诊断中的 `injectedIds` 取渲染候选的原记录 ID，`dropped` 保留本次排除的 `id/reason`。对照[渲染后的再次校验](../../packages/context/continuum/src/context.ts#L2435-L2466)。 | 记录在最终快照检查前就可能写入。即使列表非空也可能随后 `stale`；以实际选择回执、消息和派发为准。 | **偏差**：混合路径渲染候选和丢弃表不走 [投影 1534](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1534)；最终是否入选须查后续回执，不能从缺表判零。 |

**多路补查的目标字段。** [按检索点补查](../../packages/context/continuum/src/context.ts#L1555-L1604)时，`memory_retrieval` 的 Input 增加 `points[]`（目标下标、实际查询或授权引用、分到的扫描行数），Output 增加 `routesByQuote[]`（原文版本与片段、`channel/point?/rank`）。子查询只在同一选择范围、同一有效快照且无未结算区间时合并。仅有内存中的 `routeTargets`、`routesByQuote` 或 `routeRanks` 时标缺采集，不能从融合分逆算各路名次。

**DSH 规范化排序提供方。** [@deepseek-ai/dsh-continuum-normalization](../../../Deepseek-Harness/packages/context/continuum-normalization/src/index.ts#L19-L62)通过本地 Python worker 为 L1 路线提供 `continuum` 的 `rank` 方法、`continuum` 的 `indexDocument` 方法、`continuum` 的 `rankStored` 方法 与 `continuum` 的 `fuse` 方法；配置项、槽位轮转、索引分页（`indexPages` 最多 8 页、整帧 `maxFrameBytes`）、存储读超限重试一次和快照冲突 `-32041` 的行为以[新版 DSH 增补](#dsh-native-changes)为准，事件侧仍只落到既有 `retrievalFacts.routes[]`（`routeId=l1` 等）、`memory_scored` 与 `memory_budgeted` 字段；`indexFailure` 和 `DSH_HISTORY_DIAG_RANKER` 只在错误对象/stderr，标缺采集，不写成 Session 字段。

[区间与关联补提名](../../packages/context/continuum/src/context.ts#L1670-L1789)可从同一记录选出多个片段。`candidateId` 是选择阶段的身份，片段用原始 `scope + sourceRefs + revision + [excerptStart,excerptEnd)` 及原文核对，不拆成多条长期记忆。`recordIds` 允许指回同一原文。若完整记录已在本次近期视图里，[合并时](../../packages/context/continuum/src/context.ts#L2109-L2141)可沿用原消息，按 `coveredByMessageId`（目标引用）解释为何未重复注入；只有内容相似而无同源证据不够。

<a id="event-continuum-memory-retrieval"></a>
### `continuum/memory-retrieval` → `memory_query`、`memory_retrieval`、`memory_filter`

**入口核对 · 部分符合。** [投影 3810](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3810) 主节点总为 `memory_query`；只要有对象才增检索或过滤。主节点未限 Output，出现结果时也显示在查询节点，和分项重复。

**出现位置：** `memory_recall` → 查什么、查到什么、哪些内容本步已有，共用一个源事件。**触发与源码：** [recordMemoryRetrieval（`sym-08590`）](../../packages/context/continuum/src/retrieval-events.ts#L116-L138) 记录预步读取；只有源带 `retrievalFacts` 或 `filterFacts` 才分别拆相应节点。**处置：** 保留条件拆分，独立 `session_seq`、同源 `source_session_seq` 和时间；派生节点不照抄父节点 `record_phase`。现行 `memory_query` 可能带两类结果，设计显式禁止，阶段状态、路线和覆盖只归结果侧不在两面板重复。

**Metadata.description（查什么）：** 这里显示组成召回查询时实际查看的消息或目标，以及最终采用的文本；授权读取范围和检索结果不在本节点。

**Metadata.description（查到什么）：** 这里显示授权范围内参与检索的记录版本、实际搜索路线和交给后续处理的候选；被预筛或预算排除的记录不会因出现在日志里而进入请求。

**Metadata.description（去重复）：** 这里把每项候选与本步传入消息比较；本步已经完整包含其正文时将它排除，命中原消息可从排除项找回。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| `memory_query` Input · `queryFacts`（对象） | 来自 `data.queryFacts`：`status/queryText/origin/sourceLocation`，实际检查的 `requestMessages/surfaceMessages/goalObjective`，`lookupPolicy/sourceChecks/selectedSource/lengthUtf16`。消息保留 ID、角色、来源、当时抽取的文本；无文本与缺消息分开。文本全量按原始值，`lengthUtf16` 不是字节数。 | [composeRecallQueryRecord（`sym-08542`）](../../packages/context/continuum/src/context.ts#L2901-L2991)按优先次序决定查什么；换查询来源或正文会改变匹配范围和排序。已采纳查询只在本 Input，不另造相同 Output。 | **符合**：[投影 284](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L284)、[写入 3519](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3519) 保留查询、来源检查和顺序；空文本改用块类型或不可用状态，不借用邻接正文。 |
| `memory_query` Input · `queryFacts.surfaceTail?`（对象） | [扫描尾段复用](../../packages/context/continuum/src/retrieval-events.ts#L54-L102)按 `sessionId/eventSeq/count` 回指同会话较早的已提交查询；先递归展开被引查询，再把它最后 `count` 项接到本条 `surfaceMessages` 后。`turn/start` 或 `monitor/run-intent` 隔断复用。 | `surfaceMessages=[]` 可能是整段复用。跨会话、未指向更早事件、缺页、越界或循环均标不可还原；不要改用上一次问题或新会话文本。此规则同样适用于 `recall_decision` 的 `queryFacts`。 | **部分**：[写入 1088](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1088) 校验同会话、向前引用、合法计数和来源类型后展开；坏链抛错而不是展示缺证状态，不能跨轮猜读。 |
| `memory_query` Input · 旧 `query`、`queryOrigin`、`queryChars`、`queryTruncated`（可选文本、枚举、整数、布尔） | 无分段事实时，投影建议读源摘要而不是默认把查询充作产出；`query` 仅为已记录片段，`queryChars` 是原 UTF-16 长度，兼容常量 `querySource=latest-user-message` 不能覆盖真实 `queryOrigin`。 | 让历史记录能说明实际保留的搜索文本及其限制；被截断时不冒充精确查询。 | **偏差**：旧式全无分段对象时 [投影 1699](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1699) 只在 Output 回退 `query/scopes/limits`，未按目标写入查询来源、长度或截断标志。 |
| `memory_retrieval` Input · `retrievalFacts`（对象） | `retrievalPolicy` 取实际匹配规则、候选池（`lexical` 或 `all`；`hybrid` 见[独立诊断](#memory-hybrid)）、候选数量限制、单摘录及总字节限制、排序规则；`participants` 含已记录的记录版本及可解析的源日志引用。现行原生参与项包含 `score` 和 `matchedTerms`。目标只在结果侧保留这些评分事实；当前 Output 尚未呈现它们。候选 `candidates` 不重复作检索的输入。 | 解释为什么某授权记录参加、被预筛或只在全池模式被保留；将搜索范围和限制视作前提，不把实现返回当作输入。 | **部分**：查同源版本与摘录，但 Input 还带候选、评分、路线及状态；[投影 290](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L290) 只去掉排除和交接字段。 |
| `memory_retrieval` Output · `retrievalResult`（对象） | `status/routes` 保留实际路线、索引方式和授权范围；`excluded` 记录预筛或预算等原因，`handoff` 记录交接版本；投影建议在结果侧汇入 `candidates` 的分数和摘录起止、参与记录的 `score/matchedTerms`（与词法打分节点共用来源，不在同节点 Input 复写）。已定位原生位置的现行引用含 `recordSessionId`、`recordEventSeq`、`recordId` 和 `revision`；要核对会话、检索前的事件位置、记录身份与修订，任一不符都不能改用另一条正文。只有历史或没有原生位置的引用才可能仅含 ID 和修订；同会话快照可供兼容展示，但不能据此生成精准读取边。摘录边界是以记录正文为基准的 UTF-16 偏移，起点包含、终点不包含；不得按 UTF-8 字节或源消息的偏移切片。区间无效时标 `excerptStatus=unresolved`。保留 `coverage` 的 `complete/missingEvidence`。 | 这是搜索产生的候选池，不是采纳名单；匹配、限制和去重都可能令观测方向不同。时点或版本缺证时，不使用同 ID 的后来正文。 | **部分**：[投影 1268](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1268) 输出状态、路线、排除、交接与覆盖；分数和摘录在输入而不是结果。显式引用不符时 [投影 2210](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2210) 不借同号记录。 |
| `memory_filter` Input · `filterFacts`（对象） | `comparisonScope`、排序候选的记录版本和输入位次、`comparisonMessages` 的消息 ID/角色/来源/按可读块白名单保留的内容、`comparisonRule`。规则把比较消息的文本块按换行连接并去首尾空白；记忆正文不裁剪，以区分大小写的全文子串匹配。[受保护历史](../../packages/context/continuum/src/context.ts#L1483-L1505)还要核对原消息身份或召回记录身份，不能仅凭同文认领。 | [alreadyPresentIn（`sym-08543`）](../../packages/context/continuum/src/context.ts#L2993-L3004)比较本步消息与整条记忆，不是摘要相似度；比较范围改变会改变去重结果。 | **部分**：比较条件和材料可见；[投影 297](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L297) 保留状态、覆盖及嵌套比较消息，没有对所有内容块重新套可读白名单。 |
| `memory_filter` Output · `filterResult`（对象） | `kept` 带输入／输出排名，`excluded` 带原因与 `matchedMessageId`，另有 `status/coverage`；源有 `alreadyPresentCount` 时派生 `alreadyPresentStatus`，区分确认为零和缺失；投影建议不保留现行 `alreadyPresentStatus` 的 `records` 对 `excluded` 的重复副本。不把过滤结果复写在查询节点。 | 给后续选择的是去重后候选；通过被命中的实际消息可以解释为什么某条明明已检出却没有被注入。 | **部分**：保留去重结果和命中身份。[投影 2268](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2268) 又将 `excluded` 复制进状态；无列表时可能写为零条。 |

**执行依据与缺口：** [retrieveMemoryWorkingSetWithReport（`sym-08596`）](../../packages/context/continuum/src/retrieval.ts#L161-L246)的可见输入是查询、规则和部分/完整的版本参照；经匹配、摘录和限制产出交接候选，随后才去重。此节点不提供每次评分函数的调用身份、运行对象快照，以及源已省略的候选详情；缺一项时不能称作完整执行图。

<a id="event-continuum-memory-scored"></a>
### `continuum/memory-scored` → `memory_scored`

**入口核对 · 存在偏差。** [投影 3873](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3873) 的说明承诺逐条分数，但 [投影 1299](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1299) 实际只给计数及召回号，非空排名也不能逐项核对。

**出现位置：** `memory_recall` → 粗召的词法打分补充。**触发与源码：** [recordMemoryRetrieval（`sym-08590`）](../../packages/context/continuum/src/retrieval-events.ts#L139-L147)在排名非空时产生；空排名不能靠无节点证明，追加失败也可能没有记录。**处置：** 保留，现行只显示计数和召回 ID，设计补投影已记录的分项。

**Metadata.description：** 粗召用查询词匹配记录，为候选给出词法排序和命中词；这里的分数不是模型概率，列出的候选也不等于最终注入名单。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `candidates`（有序对象列表） | 投影建议：逐项保留源排名的 `id/score/matchedTerms`；不扩大源端限量，用 `recallId` 与同次粗召的版本参照关联。 | `score` 是词法匹配强弱，`matchedTerms` 解释命中材料，排名会影响有候选或字节上限时谁先获得额度。 | **偏差**：生产端已给 `id/score/matchedTerms`，实际面板只算列表长度，没有输出三项。 |
| Output · `matchedRecords`、`listedRecords`、`omittedRecords`（整数） | 分别取源完整正分数、实际排名摘要长度及 `max(matchedRecords - listedRecords, 0)`；`all` 可能列入零分候选，差值只能按这个公式读，不叫精确漏展示数量。 | 完整正分数量与摘要条数不同，不能凭数量认定哪条被排除、补出缺项或评价模型置信度。 | **符合**：取真实匹配数、列表长度和非负差值。全池含零分时差值不是精确漏掉的 ID 数。 |
| Output · `recallId`（字符串） | 只取源非空召回标识；不在 Metadata 写业务组号。 | 区分同一步多次召回，回看用，不改变排序。 | **符合**：仅保留非空字符串召回号，不用时间或步号生成替代值。 |

**执行依据与缺口：** 排名和命中词不替代每次评分函数的实际调用身份或完整入参；摘要之外的候选没有逐项证据时不得补齐。

<a id="event-continuum-memory-budgeted"></a>
### `continuum/memory-budgeted` → `memory_budget`（现行）；目标区分召回与选择预算

**入口核对 · 存在偏差。** [投影 3890](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3890) 将粗召、选择两阶段统一命名 `memory_budget`；[投影 1318](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1318) 的输出缺少说明承诺的裁剪依据。

**出现位置：** 同一次 `memory_recall` 的展开区；按来源会话和 `recallId` 归属，不用相邻顺序认领。**生产与现状：** [`recordMemoryRetrieval`](../../packages/context/continuum/src/retrieval-events.ts#L148-L165) 在粗召或选择后有实际排除项时，各写一条记录。当前两个阶段都投影为 `memory_budget`，不显示阶段、逐项排除或字节数；下表是待接线的目标设计。事件缺失不证明没有应用预算。

**Metadata.description（`memory_recall_budget`）：** 粗召的候选或字节限制排除了记录；这里的 `dropped` 是未交给下一阶段的候选，不是选择器投票拒绝。

**Metadata.description（`memory_selection_budget`）：** 应用选择顺序后，实际渲染预算继续排除候选；查看 `dropped` 就知道哪些建议项未进入本次工作集，不代表请求已经发出。

**Metadata.description（`memory_budget` 兼容）：** 旧记录无法确认裁剪阶段，只解释实际报告的排除，不能把它归到粗召或选择之后。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `stage`（可选枚举） | 从追加时的 `data.stage` 取 `recall` 或 `selection`，分别选择两个固定名称。缺失或不识别时保留兼容名称 `memory_budget`，省略该枚举，不按展示位置推断。 | 前者决定哪些记录能交给后续处理，后者决定已选择的记录中哪些能渲染；两阶段即便丢弃数相同，对后续的影响也不同。 | **偏差**：未取 `stage` 进 Input；说明提及两个阶段，不能定位本次发生在哪一阶段。 |
| Output · `dropped`（可选有序列表） | 逐项取本事件的 `id`、`reason`，保留顺序。`candidate-limit`、`byte-budget`、`excerpt-budget`、`no-query-match`、`jev-k2` 分别表示候选上限、总字节、单条摘录、未匹配或选择后条数限制。 | 说明具体哪条记录因候选上限、总字节或摘录预算被排除，[允许续页](../../packages/context/continuum/src/context.ts#L2178-L2186)时留待后页的材料不当然算作 `jev-k2` 排除。 | **偏差**：实际只算排除列表长度；候选 ID、裁剪原因和 `jev-k2` 未展示。 |
| Output · `bytes`（可选非负整数，UTF-8 字节） | 粗召取 `report` 的 `bytes`；选择后取 `injection.workingSet.bytes`，均为该阶段产出的工作集大小。只在源有可靠数值时写，保留真实零。 | 表示裁剪后渲染材料的大小，含格式包装；不是预算上限、被丢弃材料的大小、token 数或实际请求大小。 | **偏差**：报告有工作集字节数，[投影 1324](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1324) 未转交该数值。 |
| Output · `droppedRecords`、`listedRecords`、`omittedRecords`（可选整数）、`recallId`（可选字符串） | 总数取 `data.droppedRecords`；有列表时 `listedRecords` 取已报告项数；两数齐全且总数不小于列表数时才写差值。粗召简表可截断，选择后按源端实际列表。仅在源有值时保留召回身份。 | 解释排除清单是否完整；缺少列表不能读成零，差值不能复原被省略的 ID。召回身份只供归属，不改变预算。 | **部分**：有计数和召回号；总数小于列表时用零截断，掩盖数据冲突。缺列表或总数不造差值。 |

**设计反例：** 两阶段各排除一条时仍用不同基础名，不靠 `(2)` 区分；总数为 `70`、已报告列表为 `64` 条时只确认省略 `6` 条；缺列表或总数少于列表数时不输出一个看似有效的差值。找不到同源召回身份时不挂到相邻召回。

**执行依据与缺口：** 逐项原因可以证明哪些记录被该阶段挡住；没有未报告的名单及预算函数每次实参，也不能把该结果直接画成模型已消费的边。

<a id="decision-map"></a>
### 即时决策：先定位判断的对象，再核对谁采用了结果

Jev 回答某个具体问题，宿主决定是否采用。读一条轨迹时，先问“要决定什么”，再找“这个回答改变了哪一条消息、哪次搜索或哪次调用”。**一次业务判断可拆成多批服务请求；多个业务判断也可共享一个请求。** 不另建与原生回执同义的通用 Jev 节点，不把判别服务请求计成主模型推理轮。

| 要判断的对象 | 判断记录 | 实际改变轨迹的证据 |
|---|---|---|
| 当前任务和近期历史 | [工作组、历史选择和预算](#work-decisions) | 同次派发的 `retainedMessageIds` 与请求视图，或下一步已核的额度；只有 `prepared` 不算生效。 |
| 一条原文的主题和片段 | [写入分类](#event-continuum-memory-admission) | 指回结算的 `data.entry.judgementSeq`、版本与标签。无标签也可能已有正文。 |
| 当前问题要找什么、候选是否可用 | [方向、分类路由、相关性和证据组合](#event-continuum-memory-decision) | `selectionFacts`、召回消息或补查结果，再核请求实际包含的材料。 |
| 两份材料是否可并用 | [关系与问题内顺序](#memory-comparison) | 独立关系记录与本次采用的呈现；不能由两个相似片段断言互相印证。 |
| 使用哪个模型、委派谁、是否装入技能 | [入口判定](#event-system3-entry-decision)、[技能判定](#event-system3-skill-decision) | 看实际请求模型、子会话描述或注入消息。`data.candidate.delegate` 是选中目标，`injectionMessageId` 是预定消息，不等于已执行。 |
| 是否改变执行或提醒主模型 | [影子对照](#event-system3-decision)、[规则判断](#event-system3-judgement)、[过程提示](#event-system3-process-notice) | 对照不改结果；规则判断看 `applied`；过程规则可不经过 Jev，提醒还要核实是否实际进入请求。 |

**Jev 请求与回执的共用字段。** 以下是有原生判定材料时使用的面板设计。字段从各自事件中的 `request/response` 或子批次取，没有保存请求的事件不补造。原始键按[请求与回答定义](../../packages/experimental/apus-dsh-jev-plugin/src/types.ts#L4-L65)和[返回类型](../../packages/experimental/apus-dsh-jev-plugin/src/types.ts#L116-L184)解释。

| 面板与字段（类型） | 采集与对应规则 | desc：读者能核实什么 | 当前实现与判定 |
|---|---|---|---|
| Input · `request.{providerId?,model?,effort?,state,questions}` | `effort` 为 `low/high`；`state` 是当时可合法保留的判定材料，`questions` 以题键索引，每题保留 `type`、`instructions?` 和 `criteria`。`choice` 按选项名，`score` 按有序等级，`noul` 是二值问题，可带正反条件。 | 解释判定器看到的前提与可选结果。按题键关联，不按数组邻接；原始状态被裁剪时不能拿全量记忆补齐。原生批量标签的紧凑协议另按其 `state` 解读。 | **部分**：有请求的分支可见题目与状态，但准入合批和工作判定的材料不齐，不能从摘要逆推原请求。 |
| Output · `response.{model,answers,usage?}` | `answers[key]` 依 `type` 保留 `choice` 或 `score` 与 `legend`，两者均有 `probabilities` 和 `confidence`；`noul` 保留其数值，不补 `choice`。`usage` 是实际返回的数值表。 | 概率、离散选项和采用结论各有含义。按真实批次只计一次用量；缺项不是零，尾批不是全量。 | **部分**：响应可随判定返回；不能以合并的答案复原各次网络响应。批次用量仅在实际给出时可核。 |
| Input 关联 · `preparedSeq?`；Output · `batches[]`、`kind`、`failure?`、`reason?` | [分批返回](../../packages/experimental/continuum-jev/src/index.ts#L1859-L1885)的成员含 `request/response/preparedSeq?`，业务层 `answered` 可带依题序的 `probabilities`，`fallback` 保留 `request` 或 `null`、可选 `callerDeadline/httpStatus` 等实际值。请求归准备节点；缺配对时只保留随结算来的原件。 | `preparedSeq` 引用来源日志，不是 HTTP 请求 ID。服务层 `ok/unknown`、业务层 `answered/fallback` 与最终 `applied` 不可互换。取消可以直接抛出，不能用没有回执判定服务失败。 | **部分**：记忆选择的嵌套评估保留批次与引用，准入 [投影 1424](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1424) 未取这些字段。失败未必有准备序号。 |
| Metadata · `event_key/source_session_seq/description`，可选 `record_phase` | 固定业务节点名称；绑定来源会话、实际阶段和所属运行。聚合查询按 `writeId` 或 `recallId` 加同源准备序号核实，不将业务 ID 拼入基础名。 | 说明本行是准备、返回还是实际使用。不同判断即使用同一 Jev 模型也不归为一次主模型生成。 | **部分**：常规节点有源键和序号；[写入 3859](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3859) 的派生节点不复制 `record_phase`，不能默认属于当前执行。 |

<a id="jev-dispatch"></a>
**`jev_dispatch`（目标诊断区，缺逐次绑定）。** 在对应判断下解释“等待名额、实际外发、返回或停发”。[请求调度](../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L522-L616)按配置控制并发、单会话队列和在途开销，当内置提供方启用 `stopOnProviderFailure` 时，符合条件的下游故障可触发共用停发；已派发后的超时或协议异常另受 `stopOnUncertainDispatch` 约束，排队取消不能直接判作下游故障。[普通判定](../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L737-L786)能拆题并合并答案与用量；[原生批次](../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L442-L519)另有二值、选择和位置打分入口。不得把 `questions` 长度、准备记录数或 `batches` 长度当作实际外呼次数。

| 面板与字段 | 采集位置与条件 | desc：如何判读 | 当前实现与判定 |
|---|---|---|---|
| Input · `background`（布尔）、`bytes/tokens/questions`（整数） | [可选诊断](../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L631-L675)记录调度开销。`bytes/tokens` 是调度占用或预留，不是实际服务用量；未开启计量时不可按零解释消费。 | 判断是否在本地受限。后台请求、前台调用和具体业务路别是三个概念。 | **偏差**：仅可选计量诊断给后台标志、字节、预留和题数，[写入 3515](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3515) 未接入单次判断。 |
| Output · `outcome`、`waitMs/runMs/prepareMs/headersMs/responseMs/settleMs`、`httpRequests/httpResponses`、`inputTokens/outputTokens/encodedSequences` | 只在启用诊断时从 `DSH_HISTORY_DIAG_JEV` 取实际数值。等候与运行分别计毫秒，尚未发送或未读完响应时保留相应 `null`。结局 `ok/failed/cancelled` 按本次调度读取。 | 区分排队超时和已发送后失败。返回头不证明读完内容，诊断成功也不代表所有业务题均通过。 | **偏差**：耗时、网络收发次数、用量只在诊断条件成立时可见，缺完整回包可为 `null`，不可补到最接近的请求。 |
| Metadata 关联 · `decisionRef/batchRef/attemptId`（目标引用，缺采集） | 目标在发出前绑定同次业务判断、实际子批和尝试，结算沿用；可选诊断本身没有稳定的全套关联。禁止将无关错误日志、接入地址和凭据写入面板。 | 没有精确引用时只报告可核的聚合诊断，不把邻近请求的耗时或错误归给这次判断。 | **缺采集**：没有稳定贯通逻辑判定、共享批次与实际网络尝试的三重身份；题键本身不够。 |

**`memory_decision_budget`（目标诊断区）：为什么判断没有继续？** 这组字段解释判别的时间、题数和复用，与[调整摘录和交付额度](#work-decisions)分开。按实际来源附在本次判断下；只有运行级诊断时保留在根的诊断区，不创建无主业务节点。

| 面板与字段 | 采集位置与条件 | desc：读法与影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `recallClock`、`maxRecallQuestions?`、`workDecision` 的 `maxQuestions`、`recallPacing?` | [选择器](../../packages/experimental/continuum-jev/src/index.ts#L875-L991)区分 `elapsed` 的经过时间和 `active-time` 的有效读取时间；可选节奏参数为 `initialMs/refillMs/minimumMs`。按配置或另采的运行快照取，不属于全部回执。 | 普通召回题数与工作判断各路的题数分别管理。有效时间下并行读取共用区间，不把各路耗时相加；启用分步补给时，新完成步骤只从剩余储备中拨给，不重置整轮额度。 | **缺采集**：配置有两类时钟和限额，但缺本次判断完整、可验证的生效配置快照。 |
| Output · `stage/cached/elapsedMs`、`reason?`、`remainingMs?/remainingQuestions?/reserveMs?/trigger?` | [查询诊断](../../packages/experimental/continuum-jev/src/index.ts#L856-L867)中，方向判断[提前返回](../../packages/experimental/continuum-jev/src/index.ts#L1259-L1292)可携 `recallId` 与 `stopped/deadline/question-budget/step-timeout/refill`。 | 分开长期停发、本次时限、题数用尽、单步超时和等待补给。`cached=true` 是复用，不是新的判定调用。没有 `recallId` 不按相邻时间关联。 | **偏差**：查询诊断可附阻断原因、余量和触发阶段；非每条有召回号，未进入对应业务面板。 |
| Output · `candidates/judged/reused/kept/selected/batches/complete/elapsedMs` | [选择诊断](../../packages/experimental/continuum-jev/src/index.ts#L3013-L3027)记录候选行、消耗题量、复用条目、保留与选中数量、批次、完整性和耗时。 | 一条候选可引出多个问题，`judged` 不等于已判记录数；`complete` 不代表所有材料都已送达。 | **偏差**：选择诊断的计数与完整标记未接入；`judged` 是消耗题数，不能代替逐项证据。 |
| Output · `role/rows/writes/outcome/cause/status?/providerCalls/slotWaitMs?/callMs?` | [合批诊断](../../packages/experimental/continuum-jev/src/batch-tags.ts#L374-L387)按非查询批次取实际候选行、参与写入数、结局及等待和调用毫秒数。 | 此处 `providerCalls` 是是否进入调用的 0 或 1，不是网络重试次数。上述诊断依赖 `DSH_HISTORY_DIAGNOSTICS`，不会自动成为 Session 字段。 | **偏差**：非查询合批诊断另存参与行、写入数和时延，实际未按批次显示；`providerCalls` 不是重试次数。 |

<a id="event-continuum-memory-decision"></a>
### `continuum/memory-decision` → 方向、分类路由、精排和证据判定

**入口核对 · 部分符合。** [投影 4036](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4036) 只看 `data.evaluation.phase`，方向、分类、路由共用精排名称。结算说明提到 `applied`，该事件并不提供这一通用布尔值。[投影 4075](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4075) 还过滤顶层 `outcome`。

**可复查的反例。** `evaluation.phase=settled`，源给 `mode=active`、`outcome=jev` 并返回选中项。转换先组装结局，但[阶段白名单](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4072-L4078)不保留顶层 `outcome`；[输入构造](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L341-L348)又只返回请求。仅从面板上的名单不能确定本次采用了哪种策略。准备、结算和后续消费的证据要分别查。

**出现位置：** 自动召回下按来源会话和 `recallId` 归组；显式补查若有同次调用证据则归该工具。每次[选择](../../packages/experimental/continuum-jev/src/index.ts#L1350-L1410)可产生多次准备、部分返回及最终结算，也可复用已核判断。[回执写入器](../../packages/experimental/continuum-jev/src/index.ts#L3542-L3554)保留 `evaluation` 和业务结论。下表是目标分支，旧版面板统一精排名不能证明执行的就是精排。

| 目标节点和 Metadata.description | Input：出现条件与判定前提 | Output：返回、影响和限制 | 当前实现与判定 |
|---|---|---|---|
| `memory_direction_prepare`、`memory_direction_result`：本次问题应检索哪些目标？ | [查询方向](../../packages/experimental/continuum-jev/src/index.ts#L1295-L1319)取 `evaluation.stage=direction`、`phase`、请求、`recallId` 和准备引用。可与初始检索并行。 | 结算取 `response/batches/reason/outcome`。该阶段的 `selectedIds/baselineIds/rankedIds/unscoredIds` 均可为空；答复之后才解码目标，不能据空名单断言检索为空。 | **部分**：`stage=direction` 可随评估保留，但准备与结算仍叫精排；空数组是方向约定，不证明无候选。 |
| `memory_route_prepare`、`memory_route_result`：本次问题需要哪些主题？ | `data.evaluation.routing` 中取 `request`、`taxonomy?.{version,sha256}`、已发生的 `batches`。路由准备可能只有这里有请求，外层 `evaluation.request=null`。 | [路由](../../packages/experimental/continuum-jev/src/index.ts#L2165-L2226)按实际批次分配结果，或按 `minRouteProbability` 取 `tags[]`。保留 `response/failure/httpStatus`；无类别、服务不可用和未触发是三种情况。 | **部分**：`routing` 对象可见于 Output，准备请求藏在其内部时主 Input 仍可为 `null`，未单独分名。 |
| `memory_l1_route`：主题命中补进了哪些候选？ | 取同一分类定义、查询标签和授权版本。仅 `data.evaluation.l1Route` 存在才展开。 | [L1 结果](../../packages/context/continuum/src/service.ts#L2594-L2615)取 `status=ranked/empty/unavailable`、`offered/matched/compensated` 及 `rows[]`。逐项保留 `recordId/revision`、`fusedRank/fusedScore/routeContributions`、`matchedTags`、`compensation` 和可选 `matchSpan.{start,end}`。本路名次不是最终排名；无标签补偿不冒充标签命中。 | **部分**：`l1Route` 的状态、规模、补偿和逐版本行随评估传递，没有专用阶段和解释。 |
| `memory_l1_gate`：哪些候选在分类筛选时被排除？ | 只在 `data.evaluation.l1Gate` 有据时读取 `candidateCount`，对照 `policy.routeAbove/protectLexicalRecall`。 | 取 `outcome=filtered/empty-categories/unavailable` 与 `excludedIds[]`。混合路径[按去重版本数和是否全排决定触发](../../packages/context/continuum/src/recall-routes.ts#L346-L405)，保护开启时直接命中可免分类淘汰。没有筛选对象不能写成“全部通过”。 | **部分**：`l1Gate` 可保留筛选前规模、结果及排除 ID，未分离成条件节点，不能从缺对象猜通过。 |
| `memory_rerank_prepare`、`memory_rerank_result`：哪些候选值得用于回答？ | 取实际候选顺序、版本、摘录、目标和问题绑定。`data.evaluation.phase` 只分准备与结算，`strategy=batch-relevance` 不是识别方向、分类或路由的充分条件。 | 读有据的逐题回答、建议顺序、未判项和选择器返回项。过期、局部失败及回退按下表说明；真实应用另查 `memory_select`。 | **部分**：准备和结算的名称符合；`mode/outcome` 未穿过最终字段筛选，无法仅靠回执区分所有实际采用分支。 |
| `memory_classification_prepare`、`memory_classification_result`：选中的材料分别能说明什么？ | [分类准备](../../packages/experimental/continuum-jev/src/index.ts#L3232-L3250)看 `evaluation.stage=classification`，结算通常嵌在最终 `data.evaluation.classification`，不要求另一条同名顶层结算。 | 按 `kind=answered/fallback`、`preparedSeq?`、逐批响应或失败读取。`annotations` 标明目标和材料关系，`classification-incomplete` 表示分类不完整，不能读成否定证据。 | **部分**：准备可有 `stage=classification`，返回可能只在 `data.evaluation.classification`，未按业务目的拆读。 |

**分支去重。** 先认明确的 `stage`，再读 `routing`、`l1Route`、`l1Gate`、`classification` 等分项。路由回执可被后续精排携带多次；按同一次准备引用和批次身份展示一次。未能证明是独立阶段时只列已知字段，不能把嵌套对象各算一次调用。没有明确阶段的旧载荷沿用 `memory_rerank` 兼容说明。

**Metadata.description（精排准备）：** 说明判定器要比较哪些材料、依据什么问题和限制。准备通过不保证实际外发或结算。

**Metadata.description（结算）：** 精排结束后显示建议排序、未评分项及实际返回名单；影子模式的建议不一定生效，真实选择和注入另看同次召回。

**Metadata.description（`memory_rerank` 兼容）：** 旧记录缺少精排阶段证据；只显示实有的请求和结果，不推断处于准备还是结算。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `request`（对象或 `null`） | 取 `data.evaluation.request` 的实际判定输入；配对准备存在时只在准备节点显示，旧结算找不到准备且实有请求时保留。`null` 表示这一位置无请求体；另查 `data.evaluation.routing.request`、`classification` 和批次，不能据此排除其他请求。 | 为每个候选构造的判定材料；请求是准备内容，不证明发出，缺失时不能把组成规则当作实参。 | **部分**：[投影 341](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L341) 提取本层请求，结算仍可能重复写；嵌套路由和子批不受这一层的去重规则保护。 |
| Input · `mode`、`baselineIds`、`data.evaluation.preparedSeq`（枚举、列表、可选整数） | 投影建议：模式和实际基线名单是前提，保留其顺序；结算可用 `preparedSeq` 精确关联同源同次召回的准备事件，不能使用邻接。 | 区分关闭、只观察和启用；基线排序用于对照，主动模式回退可以返回空名单。引用不冒充底层服务调用 ID。 | **偏差**：`mode` 未到达最终面板；`baselineIds` 只在结算输出，`data.evaluation.preparedSeq` 随评估对象输出，均未按目标进入 Input。 |
| Output · `requestStatus`、`judgementStatus`（准备阶段枚举） | 从 `phase=prepared` 派生 `prepared`、`awaiting_settlement`。不重复展示由标题和阶段已表达的固定文案。 | 确认此时只准备，还没有可采用的判定。 | **符合**：[投影 1224](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1224)、[投影 4075](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4075) 准备时实际给 `prepared/awaiting_settlement`，不把暂存选择当作结果。 |
| Output · `outcome`、`selectedIds`、`failure`（枚举、排序标识列表、字符串） | 仅结算或有实值的阶段未知旧记录；取源的结论来源、返回顺序及失败，准备不读占位值。 | `jev/baseline/off/unknown` 说明如何得出选择器返回名单；影子模式保留基线，不能把建议排序理解为已注入。 | **部分**：`selectedIds/failure` 有据时可见；`outcome` 在 [投影 1212](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1212) 组装后不在 [投影 4075](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4075) 白名单中，不能由建议名单反推。 |
| Input · `evaluation.policy/limits`（可选对象） | [有效策略](../../packages/experimental/continuum-jev/src/index.ts#L2089-L2132)保留 `selection=rank/threshold`、`minRelevance`、`routeAbove`、`minRouteProbability`、`evidenceSelection?`、`protectLexicalRecall?`、`maxRerankCandidates?`、`maxCandidates?`。`limits` 按源补候选池、`maxPool`、精排名额、单条与总字节及准入方式。 | 区分候选池大小、可精排数量、可选数量与最终页面容量。有效策略可与配置不同，不能以全局预设填回本次判断。 | **偏差**：策略及限制随 `evaluation` 在 Output，不在设计要求的 Input；预设上限不能替代生效额度。 |
| Input · `evaluation.targets[]`、`evaluation.questionBindings[]` | [目标](../../packages/context/continuum/src/context.ts#L248-L264)含 `text/purposes[]`，类型允许 `inferredPurposes?/incomplete?`，但本路径写 `targets` 时只映射文本与用途。`questionBindings` 按 `key/candidateId/stage` 绑定，阶段为 `routing/relevance`。 | 复原这道题判的是哪个候选。缺失的推断用途、问题是否完整或复用答案不能用排列位置补回。 | **偏差**：目标和问题绑定是评估中的嵌套输出；未作指定输入。判定前提的完整程度仍受源端裁剪限制。 |
| Output · `evaluation.rankedIds/unscoredIds`、`response?`、`batches?` | 取[结算事实](../../packages/experimental/continuum-jev/src/index.ts#L326-L398)。回答按批次与题键定位；顶层响应可复用尾批，不能再计一次。 | 未评分项仍可能出现在排序列表内。`outcome=jev` [可同时带局部失败](../../packages/experimental/continuum-jev/src/index.ts#L2796-L2811)，不能一律读成全部完成。 | **符合**：[投影 1234](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1234) 保留实际排名、未判项、响应和批次。空未评列表可改为显式无项状态；局部成功仍须查失败信息。 |
| Output · `evaluation.reason/emptyReason?/failureStage?/checkpointFailure?/httpStatus?` | `emptyReason` 区分 `below-min-relevance/no-candidates/empty-categories/no-eligible-candidates`；失败阶段为 `routing/relevance`。准备持久化检查另分 `unavailable/flush/open/read/read-timeout/mismatch`，HTTP 状态只在实际记录时取。 | [读回准备记录](../../packages/experimental/continuum-jev/src/index.ts#L651-L706)后仍可能[超时、过期或超额](../../packages/experimental/continuum-jev/src/index.ts#L1695-L1733)。`reason=prepared` 时的暂存值不计失败；`baseline` 不保证采用任何候选。 | **符合**：嵌套原因、空原因、失败位置、检查点及状态码按实有值保留；准备阶段的占位原因被排除。 |
| Output · `evaluation.collections[]` | 每项取 `target`（目标下标）、`inspected`（检查数）、`complete`（布尔）、`matched/pending`（ID 列表）。只有同一目标同一范围可比较。 | [集合核对](../../packages/context/continuum/src/context.ts#L2192-L2206)会把待确认成员移出确认集合；提及次数不是独立事件数，待核材料不能凑入总数。 | **符合**：有集合判断时按目标保留检查数量、完整性、已匹配和待确认成员，不能据此判定所有事实齐全。 |
| Output · `evaluation.annotations[]` | 每项保留 `target/kind/ids`；类别可标明直接支持、条件、反例、依赖或联合证据。联合判断可按多个目标展开，`kind` 可能是复用回执标识。 | 不把联合证据拆成每条都独立成立，也不把同一材料对应多个目标当多次命中。`groupJudgements` 在写入时剔除，`reusedAnswers/supplementalIds` 也不是此事件的持久字段。 | **符合**：按事件携带的 `target/kind/ids` 保留索引，不足以恢复已在源端剔除的完整组合判断。 |

**建议何时才算可用。** [宿主复核](../../packages/context/continuum/src/context.ts#L3128-L3205)要求有效的主动模式、`outcome=jev`、已结算、逐候选绑定无冲突。证据排序下有合法置信度的 `keep` 与数值投票不同；数值须在 `[0,1]`，要求门槛时还须满足 `minRelevance`。未判、无答或重复键不能作为独立通过依据。另有组合判断，只有经核验的必要成员才能一起成立。判定返回的 `selectedIds` 与[实际入选](#event-continuum-memory-recall-decision)分开看。

**复用与时效。** [选择器](../../packages/experimental/continuum-jev/src/index.ts#L1350-L1369)对可复用的整批结果核对当前权限、查询、候选和上下文指纹；只复用一项旧投票不代表新组合也判过。混合读取可在[初始草稿阶段](../../packages/context/continuum/src/service.ts#L2331-L2369)重取本地快照；开始选择后发生冲突，不能拿新快照拼旧榜单，也不能把复用计作重新调用。只有准备没有结算的分支保留未结算，不借后一次成功补齐。

<a id="memory-evidence-group"></a>
#### `memory_evidence_group`：共同成立的材料是否一起交付（目标证据区）

**Metadata.description：** 在 `memory_select` 内对照一组材料要支持的条件和实际交付的成员。旧证据不可用时，只重开依赖它的缺口，不把没看到当成否定事实。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `group`（对象，缺完整持久记录） | [组合判定](../../packages/context/continuum/src/evidence-group.ts#L4-L27)取 `identity/ballot`、成员 `members`、必需 `required`、可替代集合 `alternatives/secondAlternatives?`、可选 `optional`、目标 `goals`、`confidence`。历史判断另取 `history.{version,rule,ballot,selected,receipts}`。 | 确定哪些材料必须同在、哪些可择一。原生 `annotations` 中的 `ids` 只是已留证部分，不能反推完整选项表或旧投票。 | **缺采集**：`annotations` 仅保留部分目标和成员，缺完整必需、可替代、可选集合和历史票绑定。 |
| Input · `conditions[]`（对象数组，运行态） | 每项取 `target/name`、`state=supported/negative/unknown/incomplete`、`ids`、`supplied`、可选 `bases`（能共同证明条件的引用组）。 | 明确缺的是某个事实、限制还是反证。`negative` 要有否定依据，`unknown` 不表示用户否认过。 | **缺采集**：条件状态、依据和已给定标志在运行态使用；不能由空名单反推出否定结论。 |
| Input · 运行时证据批次（`corrections[]`、`related[]`、`collections`、`joint`） | [EvidenceBatch/evidenceJudgement](../../../Deepseek-Harness/packages/context/continuum/src/evidence-use.ts#L20-L45)按同次页面构造：`corrections[]` 取 `{from,to,kind}`（`kind=correction/update/unresolved`，版本为 `{id,revision,scope,sourceRefs}`）；`related[]` 取 `{row,receipt}`（receipt 为 `message:<id>`、`call:<callId>` 或 `recall:<messageId>`）；`collections` 取 `evaluation` 的 `collections`；`joint` 链接来自已确认完整证集。 | 说明本轮哪些记录版本被修正/取代、同页相关材料及其来源回执；`related` 的 `receipt` 是页内定位，不是新增授权；`joint` 只由完整证集产生，不由缺失成员补出。 | **缺采集**：只在 `collectsEvidence` 开启时的内存 grant、通知文本与续页对象中存在，未进入 `memory-recall-decision`、`memory-injected` 或 `history-projection` 的字段；渲染文本不能替代逐项结构。 |
| Output · `delivered[]`、`gaps[]`、本次有效 `bases`（目标记录） | [实际装入](../../packages/context/continuum/src/context.ts#L2142-L2186)时检查独立证据、成员、页数和字节；后续按[条件复核](../../packages/context/continuum/src/evidence-group.ts#L180-L199)及[派发确认](../../packages/context/continuum/src/evidence-group.ts#L271-L304)核每个引用的原版本与对应派发回执。 | 有成员未交付或已换版就不能沿用该证明；未选备选项变化时只保留仍可证实的实际成员。缺完整绑定时仅显示可查的候选、摘录和请求，不写整组“已采用”。 | **缺采集**：确认按交付与当前版本逐项复核；持久事件不足以恢复全部 `delivered/gaps/bases`。 |

<a id="event-continuum-memory-injected"></a>
### `continuum/memory-injected` → `memory_injected`

**入口核对 · 部分符合。** [投影 3908](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3908) 将渲染集合称为交给模型的材料，但调用前可过期，不能由此证明实际交付。

**出现位置：** `memory_recall` → 工作集渲染后，位于选择建议与实际结果消息的检查链。**触发与源码：** [recordMemoryRetrieval（`sym-08590`）](../../packages/context/continuum/src/retrieval-events.ts#L154-L174)只在有注入工作集时报告；没有集合不追加此事件，其他召回结果仍可能有效。**处置：** 保留；改正“已经发给模型”的过强表述，实际派发以请求视图为准。

**Metadata.description：** 召回已生成准备补入上下文的工作集；这里显示记录顺序、可追溯版本和渲染大小，原记录正文不等同于模型实际收到的摘录。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `records`（有序对象列表） | 按 `injectedIds` 的原顺序逐项列 `recordId`；以事件序号为截止点、只从同来源日志回查 `kind/scope/revision/content`。查不到标 `content.status=unresolved`，不以空正文或新版本代替；若源有字符串 `data.selection.outcome`，每条记录的 `selectionReason` 都取同一个召回级取值，不是单条入选理由；`sourceRefs` 中的 `recallId` 是操作关联而非记忆正文出处。 | 说明选定的各条材料以及何种路径决定排序；不同版本内容可改变后续上下文。逐项 `content` 来自记录快照，不保证等于渲染摘录。 | **部分**：[投影 1552](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1552) 逐 ID 查事件之前的快照，未得到逐项显式修订或外部来源时不可把同号命中当作实读；找不到写不可解析。 |
| Output · `injectedRecords`、`listedRecords`、`omittedRecords`（整数） | 原生总数、已列有效项数、二者非负差；原生 ID 上限 64，不能用编号补齐。 | 区分实际工作集大小和资料可见范围，允许读出还缺多少项，但不能说明哪些缺项。 | **部分**：按源总数、已列有效 ID 数和非负差计算；总数小于有效列表长度时也给零，不能据此排除计数冲突。 |
| Output · `renderedBytes`（整数） | 取原生 `bytes`，完整工作集含标题、记录头和分隔符的 UTF-8 字节数。 | 说明实际占用的上下文预算，不等同于正文字符数或 token，也不说明请求已发。 | **符合**：[投影 1575](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1575) 将 `bytes` 改为 `renderedBytes`；不把渲染字节当 token 或可用额度。 |

**执行依据与缺口：** [renderMemoryWorkingSet（`sym-08597`）](../../packages/context/continuum/src/retrieval.ts#L266-L276)产生的正文需以同次召回结果消息和配对原生请求核实。若引用、摘录边界或请求视图不齐，不得把渲染文本或请求消费关系写成已核实。

<a id="event-continuum-memory-recall-decision"></a>
### `continuum/memory-recall-decision` → `recall_decision`，有选择事实时另建 `memory_select`

**入口核对 · 部分符合。** [投影 3749](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3749) 有对象才拆 `memory_select`，主判断和派生选择会同时得到策略。跳过、失败和生成消息可区分，但仍缺部分原因。

**出现位置：** `memory_recall` → 判断回执及有条件出现的实际选择。**触发与源码：** [召回上下文的回执](../../packages/context/continuum/src/context.ts#L3041-L3075)不要求详细检索成功；旧载荷或没有实际选择的分支不建 `memory_select`。**处置：** 同事件条件拆分，分别编号、共用源序号和毫秒时间；现行可能在两个节点同写 `selectionPolicy`，设计仅保留在执行实际选择的 `memory_select`。

**Metadata.description（判断）：** 请求准备时，记录本次召回是采用、跳过还是失败，以及原因；`resultMessageId` 若有，指向同次召回生成的消息，不代表模型已经收到它。

**Metadata.description（选择）：** 有真实选择过程时，按采用的规则显示候选如何重排、排除并保留；`appliedOrder` 是应用后的顺序，`selected` 是预算裁剪后的名单，两者不同。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| `recall_decision` Input · `queryFacts`（可选对象） | 仅在源回执实际带查询依据时保留，结构与 `memory_query` 的 `queryFacts` 相同；仅在详细记录整组写成时由源端省略；部分追加后失败时可能重复，投影按同次身份去重，不从相邻查询补值。旧载荷可保留原生 `querySource/queryOrigin`，顶层旧 `queryText` 只有真实存在才取。 | 解释没有检索节点时使用了什么查询前提。没有查询与记录中找不到查询，不同。 | **部分**：回执有查询时可复原尾段。旧载荷仅在无显式输入对象时退到 [写入 4399](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4399) 的查询来源；同次早先部分追加失败可导致查询再次记录。 |
| `recall_decision` Output · `decisionOutcome`、`failureCode?` | 取 `outcome/reason`，及源实际提供的 `activeRecords/candidateRecords/injectedRecords/alreadyPresentRecords/resultMessageId`。`injected` 是形成召回结果，`error/cancelled` 对应 `failed`，其他跳过为 `skipped`。强制选择器缺失时[捕获](../../packages/context/continuum/src/context.ts#L2561-L2571) `failureCode=selector-required` 并继续抛错。 | `step-rejected/no-query/empty-store/no-candidates/selection-empty/unavailable/stale` 分别看执行资格、查询、授权库、取舍和时效；[控制器未挂载](../../packages/context/continuum/src/context.ts#L1216-L1226)可直接返回，不能补一条失败事件。 | **部分**：[投影 1503](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1503) 保留结论、计数与消息号，但漏 `failureCode`；`no-query-match` 加非零已存在数被改写成 `already-present`，不是原始原因。 |
| `memory_select` Input · `selectionPolicy`（对象） | 从 `selectionFacts` 只取实际 `selectionPath/maxTotalBytes/topKApplied`；[选择构造器](../../packages/context/continuum/src/context.ts#L3252-L3274)写 `topKApplied=false`，不代表前面没有精排、交付行数或分页限制。 | 三条路线区分带选择器的控制器、无选择器的控制器和直读存储；实际字节限制决定后续保留条目，`false` 不等于没有其他限制。 | **部分**：三项策略按实际取值，但 [投影 3778](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3778) 与 [投影 3795](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3795) 同时给判断和选择，未只留在选择阶段。 |
| `memory_select` Output · `selectionFacts`（对象） | 只在选择事实对象出现时写：`eligible` 带候选版本、顺序、分数及摘录边界；`selectorResult` 保留选择器的 `mode/selectedIds/baselineIds/outcome/failure?` 摘要，`appliedOrder/duplicateSelections/invalidSelections/selected/excluded/appliedSource/renderedBytes/coverage` 保留实际应用证据。`selectionPolicy` 已在 Input，不复写；`actualSelectedCount` 不替代列表。 | 重复提议取原位置，越界 ID 忽略，不产生新对象；`selected` 决定工作集，`appliedSource` 区分实际使用的是建议、基线还是关闭模式。覆盖缺失时不补未记录的删选事实。 | **部分**：[投影 1522](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1522) 传递顺序、排除、覆盖与渲染量，删 `actualSelectedCount`；`selectorResult` 是来源摘要而非完整评估原件。 |
| `memory_select` Output · `eligible[].record`、`appliedOrder[].record`、`selected[].record` | [版本引用](../../packages/context/continuum/src/persistence.ts#L200-L215)有融合证据时同样带 `fusedRank/fusedScore/routeContributions/snapshotVersion`；选择结果、检索及 `candidateResults[].record` 只按各自实际载荷取值。保留 `inputRank/appliedRank/finalRank` 及实际区间。 | 同一记录可被多次切片；版本相同但片段不同不能相互覆盖。`selectionFacts` 的 `coverage` 针对选择依据，不替代检索覆盖、授权和送达。 | **符合**：引用中已有的名次、分数、贡献、快照及位置可沿嵌套对象传递，不保证每份旧引用都有这些值。 |

**执行依据与缺口：** 回执与消息只靠同来源 `resultMessageId=message.id` 精确联系，不按到达顺序匹配。可建立选取条件到消息生成的业务关联；没有请求视图时，不能证明该消息在某次模型调用完整入参中，亦不能据准备序号恢复选择器全部内部调用。

**为什么本步没再注入。** [相邻步骤](../../packages/context/continuum/src/context.ts#L1324-L1351)在同一问题、控制器、权限和快照仍有效且满足复用条件时，可沿用已送达的材料，记 `no-query-match` 并带 `alreadyPresentRecords`。[直接读存储](../../packages/context/continuum/src/context.ts#L560-L605)可因无存储记 `no-store`，有结果时也可以不带 `selectionFacts`；不能从缺少选择面板推断没有召回。明确禁止使用历史可记 `unavailable`；完全自足的引号内翻译也可直接跳过。因此不能把 `no-query-match` 统一读成库中没有相关记录。缺详细检索时，回执自身可以带 `queryFacts`；是否省略取决于详细记录是否真的写成，不仅看 `trace`。

<a id="memory-lookup"></a>
#### 主动补查与证据交付：复用 `tool_call`、`tool_result` 和 `work_notice`

**Metadata.description：** 自动召回没有解决问题时，区分模型主动查找、读取原文和翻到下一页。每个工具请求只记录一次；只有实际返回并进入匹配请求的材料才能算新交付。

| 面板与字段（类型） | 来源、触发与记录口径 | desc：影响 | 当前实现与判定 |
|---|---|---|---|
| `tool_call` Output · `name/arguments/callId` | [memory_search](../../packages/context/continuum/src/context.ts#L797-L889)取非空 `query`、可选 `source=user/assistant`、含首尾的陈述日期 `time_range`、正整数 `limit` 和条件开放的 `cursor`。同一轮次须有有效搜索窗口、主动控制器和选择器。 | 参数原文留在提议节点，生效上限另看宿主，不复制到结果。主动搜索不是预步自动召回，不强求同一个 `recallId`，更不能凭文本相似关联两次搜索。 | **符合**：[投影 469](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L469) 工具提议保留名称、原始参数文本和调用号；`cursor` 在原参数内，展示或外送还需按权限处理。 |
| `tool_call` Output · 原文定位参数 | [history_search](../../packages/session-query/tool-history-recall/src/index.ts#L112-L136)查不区分大小写的字面 `query`，可限 `checkpoint`；[history_read](../../packages/session-query/tool-history-recall/src/index.ts#L72-L110)取 `event` 或 `checkpoint` 和字符 `offset`。允许的 `session_id` 仍受[当前会话限制](../../packages/context/continuum/src/service.ts#L1228-L1238)。 | 搜索片段只是定位，回读要保留真实来源、说话者和可见范围。只获共享记录授权不能据此读整个外部会话。 | **符合**：查找与读取定位值随原始工具参数保存，不把 `offset` 当成事件序号或自动召回 ID。 |
| `tool_result` Output · 结果消息、错误、续页指示 | 保留实际返回的文本块；续页须匹配问题、过滤条件、页限、仍有效的快照及已派发前页。首次领取在异步校验前占用游标；已读页仅在调用 ID、限制与字节条件相符时重用。 | 游标是继续读取的凭据，不作为新事件名或公共元数据。未返回合格材料、页已失效、权限拒绝、仍可续页分别解释；无匹配不证明不存在。 | **部分**：[投影 427](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L427) 有文本、错误和调用号；继续读取的凭据可随正文出现，未提供逐页前提及绑定校验回执。 |
| `system_prompt`、`work_notice` Output · 实际提示与工具目录 | [覆盖提示](../../packages/context/continuum/src/service.ts#L1208-L1227)可在未注入记忆时加入 `continuum:history-guidance`。回放后的[受控补查](../../packages/context/continuum/src/lookup-budget.ts#L225-L369)可出现 `Incomplete history`、`Missing visible answer`、`continuum:count-check` 或 `continuum:finish-history`。 | 仅匹配回放后的相应窗口：计数提示区分计划和事实；耗尽或恢复回答时可撤下工具并在执行前拒绝。不能据提示推断已经搜索、已经答复或所有普通对话都有此限制。 | **部分**：[投影 942](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L942) 保留系统正文；工作提示走 [投影 4623](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4623) 动态来源回退而非固定名称。工具是否撤下需核请求定义。 |
| 请求 Input 关联 · `deliveredRefs`、`requiredMessageIds`、`visibleRanges`（目标引用） | [实际读回](../../packages/context/continuum/src/request-history.ts#L243-L275)按本次请求中工具结果 ID、调用 ID、原文来源与区间复核。缺少确切绑定就保留工具文本，不补整个来源。 | 只交付部分摘录时不能声称已交付全文；重复片段不是新证据。[证据提示](../../packages/context/continuum/src/request-history.ts#L532-L581)只有在原视图、引用、权限与容量仍匹配时才随请求发送。 | **缺采集**：可用消息核对部分交付，运行态授权、必要引用及逐片段可见范围没有完整持久映射。 |

**同一条提示的两种来源。** 启用证据引用时，[自动召回](../../packages/context/continuum/src/evidence-use.ts#L193-L205)核对完整消息和有序 `recordIds`；[主动补查](../../packages/context/continuum/src/evidence-use.ts#L217-L234)按 `toolCallId` 取本次读取授权，要求结果成功、原生消息与请求中的消息相符，且唯一文本块逐字等于获准返回的正文。[续页](../../packages/context/continuum/src/context.ts#L857-L870)只关联本页实际渲染项，不沿用整批候选。两条路径的 `selection.{rows,links,targets}` 是[运行时授权材料](../../packages/context/continuum/src/request-history.ts#L307-L331)，不等于 `memory-injected.selection` 的名单摘要。权限过期、消息被改写或依据丢失时不应补认交付。现有面板可展示提示正文，仍不能还原整套授权关系。

**DSH 证据批次字段。** [evidenceNotice](../../../Deepseek-Harness/packages/context/continuum/src/evidence-use.ts#L486-L525)与 `collectsEvidence` 只在最终视图的原生 `continuum-memory` 消息、仍有效的 recall/lookup grant 与 `history` 的 `collectsEvidence` 同时成立时构造 `rows/links/targets/collections/conditions/corrections/related` 批次；`evidenceJudgement` 会把已确认证集的 `joint` 链接加入，`related` 的 `receipt` 用 `message:<id>`、`call:<callId>` 或 `recall:<messageId>` 指向同页材料。当前这些结构只在内存和通知/续页文本中，未进入 Session 字段（详见[新版 DSH 增补](#dsh-native-changes)）。

**校验实例（读法，不是运行样本）。** 同一步有两个内容相同的原文，其中一条已经在近期窗口。先按原文版本和来源核对那一条，不能把另一条也当已交付。若 Jev 选中第二条但复核时快照已换，保留判定和 `stale`，不连注入边。只有回执指向真实 `continuum-memory` 消息、同次请求确含这份消息，才确认主模型输入新增了这条材料；这仍不等于模型用它作答。

<a id="event-continuum-task-binding"></a>
### `continuum/task-binding` → `task_binding`

**入口核对 · 部分符合。** [投影 3931](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3931) 生成瞬时绑定，说明引用了实际未展示的退役依据；不能由后续提交推断首次绑定。

**出现位置：** 会话与任务记忆接入位置；不是记忆召回或准入展开区的默认子节点。**触发与源码：** [ContinuumTasks.assertBinding（`sym-08654:method:assertBinding`）](../../packages/context/continuum/src/task-service.ts#L304-L324)首次建立授权绑定时写；恢复到已有绑定时校验，任务要求退役依据改变则拒绝沿用旧会话。**处置：** 保留并补充可复算的日志身份，不靠相邻回执反填。

**Metadata.description：** 会话接入任务记忆时，核定绑定的任务、工作区和账本修订；这里说明会话可在哪个任务范围继续，不能代替后续提交回执。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `taskId`、`workspace`（字符串） | 取首次写下的实际任务身份与宿主规范化工作区，不取晚到回执代替。发布侧不得额外复制主体身份。 | 任务与工作区共同约束该会话可接触的任务范围，不代表此刻已经提交任务修改。 | **符合**：[投影 1696](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1696) 只取实际任务和工作区等允许值，不展示主体标识。 |
| Output · `retirementDigest`、`retirementBasis`（字符串、可选证据列表） | 摘要原样取源；依据清单为投影建议，保留原生已记录的退役条目的 `id/status/supersedes?`，按快照序保留，不从摘要反算正文。 | 已退役要求的依据变化会阻断沿用旧会话，避免旧历史或压缩摘要继续施加该要求。 | **部分**：只有退役摘要，未展开 `retirementBasis` 中的条目、状态与前驱。 |
| Output · `journalRevision`（可选整数） | 取首次绑定时账本的 `revision`，旧记录没有则省略。 | 它是账本修订，不是业务日志序号，也不代表一次提交。 | **符合**：有账本版本才取，不从会话顺序生成。 |
| Output · `journalId`（可选字符串，派生） | 投影建议：只在同版确定 [初始化规则](../../packages/context/continuum/src/task-service.ts#L79-L96) 且有完整原 `domainId` 时计算原字符串 UTF-8 的 SHA-256 小写十六进制；不规范化、不删改、不显示原主体 ID；条件未满足时缺证。 | 可与同任务、同工作区的账本回执核对身份；同哈希不独自证明不同部署共享同一物理账本，更不能反推已有提交。 | **偏差**：绑定面板不按授权域派生账本 ID。可由同版规则计算不等于已展示。 |

**执行依据与缺口：** `ContinuumTasks` 的 `journalId` 属性（`sym-08654:attribute:journalId`）可在上述前提下确定；绑定并不记录授权校验过程的调用实例、全部实参和返回。

<a id="event-continuum-task-operation"></a>
### `continuum/task-operation`：只保留独立账本记录，不建业务 Observation

**入口核对 · 仅作关联。** 独立账本先 `init` 再 `commit`，不投业务行。若错误地把裸记录送入通用树，[写入 3231](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3231) 仍可能转储；入口必须隔离。

**本条不投影是设计要求。** `init` 的主体只用于身份复核；`commit` 对 `create/append/supersede/deactivate` 分别要求新增条目、追加内容、前驱或停用对象。成功镜像仅展示业务回执，独立账本的序号和 `requestId` 也不能当成展示编号。

**出现位置：** 无业务轨迹节点；写在独立任务账本，而不是业务 Session，回看同任务的已镜像事实看 [`task_receipt`](#event-continuum-task-receipt)。**触发与源码：** [TaskJournal.persist（`sym-08634:method:persist`）](../../packages/context/continuum/src/task-journal.ts#L151-L167)追加 `init` 或 `commit`，flush 后按同序号读回核对，再推进日志序号；不确定的写入令账本进入需恢复状态。**处置：** 不建节点。通用写入器收到裸事件会整段回退，不是正式设计；禁止把 `identity`、完整请求和账本事件当作业务面板转储。

**执行依据与缺口：** [独立账本](../../packages/context/continuum/src/task-types.ts#L41-L103)的 `version=1`；`kind=init` 保存 `identity.{domainId,principalId,workspace}`，只核授权域，不转储主体。`kind=commit` 用 `request.{requestId,expectedRevision,command}`、请求 `digest` 与 `receipt.{taskId,requestId,revision}` 对照。[提交与恢复](../../packages/context/continuum/src/task-journal.ts#L105-L185)按请求 ID、摘要和预期修订检查重放与冲突，结果未知须恢复。`command.kind=create/append` 带 `taskId` 和 `entry`；`supersede` 另指 `predecessor`，`deactivate` 只指定任务及 `entryId`。条目含身份、`input/progress` 角色、正文和来源会话、事件序号、块下标与摘要。没有获准读回的账本不能从业务镜像反填原文、原命令或前后快照。

<a id="event-continuum-task-receipt"></a>
### `continuum/task-receipt` → `task_receipt`

**入口核对 · 部分符合。** [投影 3946](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3946) 只显示提交摘要，未保留跨账本核验所需的 `journalId`；写镜像失败也不回滚提交。

**出现位置：** 业务会话的任务记忆提交摘要，与任务绑定同处会话上下文但不是绑定结果。**触发与源码：** [ContinuumTasks.appendJournalReceipt（`sym-08654:method:appendJournalReceipt`）](../../packages/context/continuum/src/task-service.ts#L326-L336)在账本提交后尽力写镜像；写镜像失败不撤销业务提交。**处置：** 保留，`journalId` 补投影不改生产源码；回执缺失不能证明未提交。

**Metadata.description：** 这条业务会话记录镜像了一次已经发布的任务账本修订；用任务、请求和账本身份核对归属，账本本身保存权威提交事实。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `taskId`（字符串）、`requestId`（字符串） | 直接取原生提交回执。 | `taskId` 是提交对象，`requestId` 标识幂等请求。相同请求回看不能当成两次新修订，不把业务会话事件 ID 当任务请求 ID。 | **符合**：[投影 1698](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1698) 分列任务和请求身份；重看幂等结果不能增加修订次数。 |
| Output · `revision`（整数） | 按任务域账本回执的实际修订号记录，不换成业务 `source_session_seq`。 | 是该操作发布的任务版本；再读或再修改遇到版本变化时应以账本当前状态为准。 | **符合**：取实际提交修订；这是任务域版本，不是本会话的事件序号。 |
| Output · `journalId`（字符串） | 投影建议：直接读取 `data.journalId`，不使用后来绑定值覆盖；`version` 是负载协议版本，不当作业务修订。 | 把不同任务域中的同名任务、相同修订号分开；读回账本仍须核部署与授权，身份本身不触发提交。 | **偏差**：原生携带 `journalId`，[投影 1698](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1698) 未传；同名任务和同值修订不能单独确认账本。 |

**执行依据与缺口：** [TaskJournal 提交流程](../../packages/context/continuum/src/task-journal.ts#L105-L148)先持久化再发布；有正确回执可确定发布结果及版本，不记录原命令全文、不记录发布函数的完整输入，未知的提交不能用计数、邻接或归属身份补造。

<a id="domain-delegation"></a>
## 委派、团队、工作流与执行监督

这些节点区分谁决定委派、哪个子会话实际运行、结果如何结算。建议、受理、入队和执行成功分别取各自的原生记录；父子显示关系不证明调用或数据依赖。DeepSeek 参考视图可展开所属工具和子调用，System3、团队邮箱及任务板是 APUS 扩展，不宣称参考视图有对应专用行。

<a id="event-subagent-catalog"></a>
### `subagent/catalog` → `subagent_catalog`

**入口核对 · 存在偏差。** `subagent_catalog` 挂父会话当前操作下，无开放轮次时可落根。说明误称模型候选池；单条登记没有 `subagents`，两面板皆空。本地一次性子会话登记失败会释放该运行。[投影 4473](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4473)、[投影 864](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L864)、[写入 4464](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4464)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[subagent 739](../../packages/subagent/subagent/src/index.ts#L739)。

**出现位置：** 父会话委派相关明细；会话级初始化可在轮次外。**触发与源码：** [establishCatalogChild](../../packages/subagent/subagent/src/catalog.ts#L150) 在父会话登记直接子会话。**处置：** 保留名称；现行按 `subagents` 列表投影，但 APUS 原生事件是单条登记，改用下列字段。

**Metadata.description：** 父会话登记一个直接子会话供后续识别或恢复；这是单条登记，不是模型可调用的完整候选列表。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `childId`（字符串） | 投影建议：登记时取 `data.childId`，连到同根的该子会话。 | 目录所指的直接子会话；同一标签的不同子会话不能合并。 | **偏差**：父会话登记的 `childId` 未投影，不能据此连接子会话。 |
| Output · `childCreatedAt`（时间戳） | 投影建议：保存 `data.childCreatedAt`，单位毫秒；不是本条登记时间。 | 子会话创建时刻，便于识别目录成员的历史；不能据此判断本次启动了执行。 | **偏差**：没有读取子会话头的 `childCreatedAt`；登记事件时间不能替代。 |
| Output · `mode`（枚举） | 投影建议：取 `continuable`、`one-shot` 或来源实际报告的 `unknown`。 | 目录所知的生命周期模式；可继续模式是恢复候选，不代表已被恢复；`unknown` 不猜默认值。 | **偏差**：实时版本 0 的 `one-shot`、`continuable` 和迁移版本 1 可用的 `unknown` 都未展示。见 [migration.ts 168](../../packages/session/session-format-v3-to-v4/src/migration.ts#L168)。 |
| Output · `label`（字符串，可省略） | 投影建议：原生携带时保留标签，不从相邻记录补。 | 父会话给子会话的显示名；不充当选中身份或父子边。 | **偏差**：`continuable` 必有 `label`，其他模式可省略；有值时也不显示。 |

**执行依据与缺口：** 证明该父会话记录了该成员；没有目录前值、内部索引或当前完整候选池，不把单条事件画成模型选择。

<a id="event-subagent-descriptor"></a>
### `subagent/descriptor` → `invoke_agent_delegate`

**入口核对 · 部分符合。** 非根来源首条描述建 `invoke_agent_delegate` 容器，标 `invoke_agent`；按声明挂父，收口仍找不到父则挂根。说明只讲来源，输出整份含 `version`，无白名单或空值筛选，无子项仍标容器。一次性首步获准才写，可继续会话冷恢复不重写。[投影 3534](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3534)、[接收 937](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L937)、[接收 1113](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1113)、[接收 1144](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1144)、[接收 1165](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1165)、[continuation-activation.ts 624](../../packages/subagent/subagent/src/continuation-activation.ts#L624)。

**出现位置：** 经来源包络确认的父会话下，作为子会话的展开入口；子会话内部按它自己的轮次和步骤查看。**触发与源码：** [子代理首步描述写入](../../packages/subagent/subagent-in-process-driver/src/index.ts#L87)、[可继续子会话的激活装配](../../packages/subagent/subagent/src/continuation-activation.ts#L627)在子会话写描述。**处置：** 保留容器；[正式接收路径](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1136-L1174)将原生描述整份放 Output，设计改为字段白名单，保留真实来源关系。

**Metadata.description：** 打开原生确认为子会话的委派执行；作用方式和运行提供方看本节点，实际模型请求、工具和结算看展开后的子记录。标准操作 `gen_ai.operation.name=invoke_agent`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `session_id`（字符串） | 接收子会话包络时取其来源 Session，不用父会话或 `runId` 替代。 | 展开目标的身份；路由到这个会话的历史，而不是同名的另一次运行。 | **符合**：正式来源容器用 `source.origin.source_session_id` 写 `session_id`；普通事件投影不自行补。[接收 1170](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1170)。 |
| Output · `mode`（枚举） | 取 `data.mode`，区分 `one-shot`、`continuable`。 | 一次性或可继续生命周期，决定能否沿这个子会话继续执行。 | **符合**：正式与普通路径均保留 `mode` 的两种原值。[接收 1171](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1171)、[投影 1623](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1623)。 |
| Output · `provider`（字符串） | 取 `data.provider`，不是配置的 LLM 供应商。 | 承接委派的子代理运行提供方；影响后续由哪类驱动执行。 | **符合**：两条路径均取 `provider`，与恢复配置的模型供应商分开。 |
| Output · `label`（字符串，可省略） | 正式接收路径原生已有 `label`，普通投影的 `name` 不作为替代。 | 用户识别子会话的标签；运行身份仍由来源会话和关联记录确认。 | **部分**：正式路径保留可继续会话必填、一次性会话可选的 `label`，空串也保留；普通投影读的是 `name`。[接收 1171](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1171)、[投影 1623](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1623)。 |
| Output · `persona`（字符串，可省略） | 仅可继续记录实际携带时保留原文。 | 可继续会话的角色说明；恢复装配可用它还原角色约束，不代表每次请求均已发送这份文字。 | **部分**：正式路径保留可继续描述中已有的 `persona`，空串未过滤；一次性描述无此字段。见 [descriptor.ts 161](../../packages/subagent/subagent/src/descriptor.ts#L161)。 |
| Output · `agentProvider`（字符串，可省略） | 可继续会话描述原生携带时保留。 | 恢复组装的模型供应商；与执行子代理的 `provider` 区分，真正调用仍看已配对请求。 | **部分**：正式路径保留创建时解析的 `agentProvider`，但不会筛空串；普通投影不读。[接收 1171](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1171)、[descriptor.ts 292](../../packages/subagent/subagent/src/descriptor.ts#L292)。 |
| Output · `agentModel`（字符串，可省略） | 可继续会话描述原生携带时保留。 | 恢复组装的模型名称；它能影响后续选择，不证实历史某次调用。 | **部分**：正式路径有 `agentModel` 就保留，缺值不补，空串未过滤；普通投影不读。见 [continuation.ts 115](../../packages/subagent/subagent/src/continuation.ts#L115)。 |
| Output · `agentReasoningEffort`（字符串，可省略） | 可继续会话描述原生携带时保留。 | 恢复组装的推理级别；只有请求采用时才影响相应模型处理选项。 | **部分**：正式路径保留已有 `agentReasoningEffort`，不从请求补值；常规工具限制非空，描述投影本身不筛空串，普通投影不读。 |
| Output · `toolFilter`（对象，可省略） | 可继续会话描述携带时取 `allow`、`deny` 规则及其顺序，不补默认清单。 | 恢复时允许或禁止的工具范围；实际派发目录另看该步解析结果。 | **符合**：正式路径深拷贝 `toolFilter`，保留 `allow`、`deny` 原顺序和显式空数组；普通投影不读取。 |

**执行依据与缺口：** 来源序号取子会话描述原生序号；正式路径以独立的 `source_session_seq` 保存原生序号，以 trace 内唯一的 `session_seq` 保存节点号。父子定位共用[来源字段](#child-source-metadata)。对照 [DSH 子会话描述](DSH/dsh_observation_source_objects.md#L1745-L1749)时，把子 Session 身份、每次驻留的 `runId` 和模型实际派发分别匹配：同一个可继续会话可以先后承接多次运行，`persona` 或 `agentModel` 的恢复配置不能代替任何一次运行中的实际请求。不能从描述推定委派指令全文、执行者内部参数或本次已成功启动。

<a id="event-session-source"></a>
### 子会话来源降级 → `session_source`

**入口核对 · 部分符合。** 非根来源缺描述时等到最终或部分收口才建 `session_source`，按声明挂父，未解析则挂根。说明不推定委派，同父计数、基础名和唯一节点号已写，无伪造源序号或标准操作。但先建容器再滤只关联记录，若仅有此类记录也会留空容器。[接收 954](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L954)、[接收 1180](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1180)、[接收 1206](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1206)、[接收 1290](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1290)、[写入 3187](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3187)、[写入 4269](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4269)。

**出现位置：** 明确父会话下；父关系未知时挂在根的独立分支，而非某次委派下。**触发与源码：** [EventSink 的来源收口](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1174-L1195)在必须投影且仍无原生描述时建合成容器。**处置：** 保留降级节点；写稳定 `operation_name` 和 trace 内唯一 `session_seq`，并纳入同父重复计数。不填标准调用操作或伪造原生事件序号。

**Metadata.description：** 这个会话有可见记录，但没有可核实的原生子会话描述；仅按已知来源关系归档，不据此判断曾发生委派。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `session_id`（字符串） | 强制收口时取实际来源会话标识。 | 界定下方记录的所属会话；不会改变 APUS 执行。 | **符合**：`session_id` 取该来源首个信封的来源会话标识。[接收 1183](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1183)。 |
| Output · `descriptor`（字面值 `unknown`） | 只在无原生描述的分支给出，不合成描述对象。 | 明示入口动作尚不可证；不能把结果为空解释为没有发生委派。 | **符合**：只在无描述分支写 `descriptor` 为 `unknown`；有描述时走原生容器。[接收 1144](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1144)、[接收 1184](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1184)。 |

<a id="child-source-metadata"></a>
#### 子会话的共用定位字段

| Metadata 字段（类型） | 来源、采集时点与记录口径 | desc：视图用法与判断边界 | 当前实现与判定 |
|---|---|---|---|
| `source_session_id`（字符串） | 取来源包络确认的子会话标识；Input 引用同一身份，不能由 `runId` 推出。 | 标识展开后记录实际属于哪个来源。 | **符合**：两种容器均取 `source.origin.source_session_id`，与各自输入相同。[接收 1137](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1137)。 |
| `root_session_id`（字符串） | 取该评测 trace 归集的根会话。 | 标识整条轨迹的会话根，不等价于子会话的直接父级。 | **符合**：取用例记录的 `root_session_id`；正式信封明确给根，旧信封缺根时依次退回父、来源。[接收 1138](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1138)、[接收 2744](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2744)。 |
| `parent_session_id`（可选字符串） | 只在包络给了声明时记录；不能解析时仍不凭树位置补值。 | 定位包络声称的直接父来源，不证明委派调用或时间先后。 | **符合**：APUS 实时上报要求非根来源有父标识。接收器仅保存声明的 `parent_session_id`，即使未解析也保留；冲突或成环拒收。[接收 801](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L801)、[接收 1140](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1140)、[session-telemetry-autoeval 868](../../packages/session/session-telemetry-autoeval/src/index.ts#L868)。 |
| `parent_relationship`（`declared` 或 `unknown`） | 取接收器依据声明与来源树确认的显示归属；缺失或归属未明时为 `unknown`。 | 判断是否可沿已知父来源回查；`declared` 不证明目标 Agent 已执行。 | **符合**：声明指向根或能解析到父容器时写 `declared`；兼容信封无声明或收口仍找不到父时写 `unknown`。[接收 1115](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1115)。 |

**执行依据与缺口：** 可确认来源归属，不能确认委派者、参数、实例调度关系。补齐原生描述或明确关系证据才能升级解释。

<a id="event-subagent-model-selection-policy"></a>
### `subagent/model-selection-policy` → `subagent_model_policy`

**入口核对 · 部分符合。** `subagent_model_policy` 说明是允许名单，按当前层级挂明细。会话装配时首次写入，可继承，无策略不写，并非每次委派都写；输出重复列出清单和计数。[投影 4461](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4461)、[投影 674](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L674)、[写入 4462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4462)、[tool-subagent 658](../../packages/subagent/tool-subagent/src/index.ts#L658)。

**出现位置：** 父会话工具委派的选模准备明细。**触发与源码：** [recordSubagentModelSelection](../../packages/subagent/tool-subagent/src/model-selection-state.ts#L99)记录允许模型。**处置：** 保留 `allowedModels`；取消重复的列表文字与计数结果。

**Metadata.description：** 子代理请求选模前，列出策略允许的模型；这是约束集合，实际转发的模型参数看选模结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `allowedModels`（对象数组） | 取 `data.allowedModels[]`，逐项保留 `provider`、`model`；若明确允许集合为空才按空值例外表达，不代填默认模型。 | 模型路由的允许名单；超出名单的请求受策略约束。此数组不证明其中任一项被选中。 | **部分**：非空 `allowedModels` 按序保留每项 `provider`、`model`。空数组会从输入丢弃，只在输出报零；启用时源端实际拒绝空名单。[写入 4469](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4469)、[写入 4619](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4619)、[model-selection-settings.ts 54](../../packages/subagent/tool-subagent/src/model-selection-settings.ts#L54)。 |

**执行依据与缺口：** 保留决策输入的候选约束；没有本次子运行标识，不以相邻事件绑定到某个子会话。

<a id="event-subagent-model-selection-observation"></a>
### `subagent/model-selection-observation` → `subagent_model_observation`

**入口核对 · 存在偏差。** `subagent_model_observation` 在父会话误称实际选模及理由，输入面板为空，输出“子代理选用 None/None”。前台启动或可继续子会话受理后才记；一次性后台分支不记，追加失败只告警。[投影 4461](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4461)、[投影 679](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L679)、[写入 4463](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4463)、[tool-subagent 562](../../packages/subagent/tool-subagent/src/index.ts#L562)、[同文件 604](../../packages/subagent/tool-subagent/src/index.ts#L604)。

**出现位置：** 父会话工具委派阶段的选模结果。**触发与源码：** [recordModelSelectionObservation](../../packages/subagent/tool-subagent/src/model-selection-state.ts#L118)记录请求与约束后转发设置。**处置：** 保留名称。现行写入器读顶层 `provider`、`model`、`reason`，而此 APUS 事件的设置在 `requested` 与 `forwarded` 内；不能把由缺字段拼出的结果文案当实际路由。目标字段如下，待接线。

**Metadata.description：** 前台子运行启动或可继续会话受理后，核对请求与实际转发的模型设置；一次性后台分支不记此回执；受策略约束不等于已用这些设置调用模型。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `requested`（对象，可省略） | 投影建议：取 `data.requested` 的 `provider`、`model`、`reasoning_effort`，按实际传入项保留。 | 调用方对模型的要求；供策略解析，省略某项不应写成模型拒绝。 | **偏差**：输入只找顶层 `provider`、`model`、`reason`，未读 `requested` 内的供应商、模型和 `reasoning_effort`；未指定时原生可省略。 |
| Output · `forwarded`（对象，可省略） | 投影建议：取 `data.forwarded` 的 `provider`、`model`、`reasoningEffort`、`maxTokens`、`subagentDepth`；与请求不是同一对象。 | 将交给子代理装配的设置；影响模型、输出限制或委派深度，未写转发值时不以请求值填补。 | **偏差**：未读 `forwarded` 内的 `provider`、`model`、`reasoningEffort`、`maxTokens`；无选项可省略。类型允许 `subagentDepth`，常规工具不填，深度在子代理装配时另设。见 [child-agent.ts 115](../../packages/subagent/subagent/src/child-agent.ts#L115)。 |
| Output · `policyConstrained`（布尔） | 投影建议：保留原生真假。 | 表示是否受选模策略约束；与转发值结合核对策略改变了什么。 | **偏差**：`policyConstrained` 无论真假都不展示；原生表示是否有策略，不证明改写了参数。 |
| Output · `subagentId`（字符串） | 投影建议：保留原生子代理身份，不充当运行标识。 | 指向这次准备的子代理；没有子会话及请求配对时，不能据此断言调用已发生。 | **偏差**：未投影 `subagentId`；源端前台取 `run.id`，可继续分支取 `started` 的 `childId`，均非生命周期 `runId`。 |

**执行依据与缺口：** 可比较请求和转发这一领域边界，缺实际派发号与内部选模调用身份，不能重建算法或具体模型调用。

<a id="event-subagent-run-end"></a>
### `subagent/run-end` → `delegate_end`

**入口核对 · 部分符合。** `delegate_end` 说明运行结束，挂父会话当前明细而未按运行号匹配。未发启动通知不记；一次性运行结果抛错或可继续会话释放失败可记 `error`，追加失败不改变结算。[投影 3544](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3544)、[投影 914](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L914)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[lifecycle.ts 276](../../packages/subagent/subagent/src/lifecycle.ts#L276)、[同文件 369](../../packages/subagent/subagent/src/lifecycle.ts#L369)。

**出现位置：** 委派关联的结束明细；以实际来源和运行身份归组。**触发与源码：** [appendRunEnd](../../packages/subagent/subagent/src/lifecycle.ts#L201)写最终停机原因。**处置：** 保留名称和 `stopReason`；不用旧投影的 `lastAssistantMessage` 填补原生未报的正文。

**Metadata.description：** 这次子代理运行已到终止点；查看 `stopReason` 判定完成、取消或失败，回复正文另查实际消息。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `stopReason`（枚举） | 结算取 `completed`、`aborted`、`error`、`max-tokens`、`refusal`，保留原词。 | 子运行如何结束；父执行可据此选择收用结果、报告失败或继续处理，但事件不证明父会话采取了某个分支。 | **符合**：五种 `stopReason` 原值均保留；投影也读取 `lastAssistantMessage`，但该正文只见于实时通知，持久事件不带，不会自动补入。 |
| Output · `runId`（字符串） | 投影建议：保留原生运行号，作用域为这条委派链。 | 区分同一个子代理的不同运行，供进度、控制与终止回查。 | **偏差**：未展示每次启动新生成的 `runId`；同一子会话多次驻留不能据此区分。 |
| Output · `id`（字符串） | 投影建议：取原生生命周期 `data.id`，不改称会话 ID。 | 识别被结算的子代理，与 `runId` 区分同一代理的各次运行。 | **偏差**：未展示 `id`。本地可对应子会话，外部驱动也可单独生成标识，不能一律当作可展开会话。见 [run.ts 444](../../packages/subagent/subagent-codex/src/run.ts#L444)。 |
| Output · `provider`（字符串） | 投影建议：取执行提供方，不能拿 LLM 供应商值补写。 | 告诉读者哪个驱动报告了终止；不会改变已结束的运行。 | **偏差**：父会话写入的执行驱动 `provider` 未进入输出。 |
| Output · `local`（布尔） | 投影建议：保留源端报告的本地标记。 | 用于判断这条结算来自本地还是其他执行路径，不据此推断进程或机器身份。 | **偏差**：`local` 两值均未展示；一次性按是否有本地代理判定，可继续驻留写 `true`。 |

**执行依据与缺口：** 有子运行终态和稳定运行关联；无完整结果值与父方消费证据，不能推断任务达成或工具已全部成功。

<a id="event-subagent-steer"></a>
### `subagent/steer` → `subagent_steer`

**入口核对 · 部分符合。** `subagent_steer` 在父会话记录已接受的引导，拒绝或接收前取消不写，未按运行配对。说明把工具重述写成必然，实际前台可重述，后台作业结算不带引导。[投影 3553](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3553)、[投影 1625](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1625)、[subagent 573](../../packages/subagent/subagent/src/index.ts#L573)、[run-settlement.ts 37](../../packages/subagent/subagent/src/run-settlement.ts#L37)。

**出现位置：** 父会话委派执行中的人工转向明细，对应参考视图的中途引导语义。**触发与源码：** [SubagentRuntime.steerByParent](../../packages/subagent/subagent/src/index.ts#L573-L590)校验父会话、等待运行驱动接受后才写入；拒绝或接收前取消不写接受记录。**处置：** 保留，补充关联身份。

**Metadata.description：** 运行驱动已接受发送给子代理的人工引导；这是接收回执，不代表指令已进入子模型请求或产生进展。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `text`（字符串） | 取接受后保存的原生完整正文。 | 被接受的引导内容，可能改变子代理后续任务方向；是否实际进入模型仍须核对请求。 | **符合**：输出保留驱动接受的 `text` 全文；空白及超长请求在源端校验时拒绝。 |
| Output · `runId`（字符串） | 投影建议：取被引导的原生运行号。 | 只关联到这一子运行，不向同一标签的别次运行归因。 | **偏差**：源端按 `runId` 找到运行并核对父会话，输出未保留该号。 |
| Output · `provider`（字符串） | 投影建议：保留承接引导的运行驱动。 | 指出接受方；不是生成回复的模型供应商，也不替代执行证据。 | **偏差**：未读取接受引导的运行驱动 `provider`。 |

**执行依据与缺口：** 证明驱动返回接受且父会话追加了记录；不包含内部 `run.steer` 参数全量、子侧消息或执行结果。

<a id="event-subagent-supervision-steer"></a>
### `subagent/supervision-steer` → `supervision_steer`（目标名称）；现行统一为 `supervision`

**入口核对 · 存在偏差。** 父会话中自主引导与恢复共用 `supervision` 和泛化说明，未区分受理与恢复。串行派发时复核运行、人工修订及可用的线程和轮次；失效或拒绝不追加。[投影 3563](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3563)、[投影 1579](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1579)、[subagent 614](../../packages/subagent/subagent/src/index.ts#L614)、[lifecycle.ts 243](../../packages/subagent/subagent/src/lifecycle.ts#L243)。

**出现位置：** 父会话委派执行中，自主监督引导明细。**触发与源码：** [SubagentRuntime.steerFromSupervisor](../../packages/subagent/subagent/src/index.ts#L603-L621)检查父会话、人工修订和原生线程/轮次仍相同，等驱动接受再写。**处置：** 由含混的 `supervision` 改为固定名称；不同于人工 `subagent_steer` 和中断恢复。

**Metadata.description：** 执行期间，子运行接受了监督者的引导；记录的是自主干预而非用户命令，是否产生进展看后续记录。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `text`（字符串） | 驱动接受后取原生完整文本。 | 本次监督提出并获接受的行动建议，可能改变后续任务；不等于所建议动作已完成。 | **符合**：有效的非空 `text` 全文进入输出；没有文本则不生成该面板。 |
| Output · `runId`（字符串） | 投影建议：取真实受控子运行。 | 将建议归到这次运行；旧运行的回执不承接新运行。 | **偏差**：未写 `runId`，不能精确归属这次干预。 |
| Output · `provider`（字符串） | 投影建议：取接受建议的原生运行驱动。 | 驱动接受了建议，不代表供应商模型已生成回复。 | **偏差**：未展示原生驱动 `provider`。 |
| Output · `source`（枚举） | 投影建议：按原生取 `reflex-supervision`。 | 区分自主监督和人类输入；据此不把文本标成用户原话。 | **偏差**：未展示 `source` 的 `reflex-supervision`；同名节点不能代替来源标志。 |

**执行依据与缺口：** 父会话证明控制请求受理；内存中的人工修订前后值、调度和模型读取未纳入此事件。

<a id="event-subagent-supervision-recovery"></a>
### `subagent/supervision-recovery` → `supervision_recovery_prepare`、`supervision_recovery_result`（目标名称）；现行统一为 `supervision`

**入口核对 · 存在偏差。** 父会话的准备和回执均以 `supervision` 显示为干预或恢复，未按状态分名配对。开始前过期无记录；先记 `intent`，正常记回执，异常尝试写 `unknown` 后重抛。[投影 3563](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3563)、[投影 1089](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1089)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)、[subagent 651](../../packages/subagent/subagent/src/index.ts#L651)。

**出现位置：** 委派执行监督下；与协调层 [reflex_recovery](#event-system3-reflex-recovery) 分开。**触发与源码：** [SubagentRuntime.recoverFromSupervisor](../../packages/subagent/subagent/src/index.ts#L641-L665)检查运行和人工修订仍有效后写 `intent`；驱动返回后写回执，抛错时写 `unknown` 后继续抛错；开始前判过期可无该层记录。**处置：** 原名 `supervision` 改为固定准备和结果名，按 `state` 分支，不依赖出现顺序。

**Metadata.description：** 准备节点显示监督者拟恢复哪个原生轮次及依据；结果节点显示驱动报告的结局，`continued` 不是进展证明，`unknown` 不声明成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `id`（字符串） | 投影建议：两阶段取原生恢复意图 ID，连同来源会话、`runId` 精确配对。 | 恢复尝试身份；区分同一运行的第二次恢复，不能凭邻接匹配。 | **偏差**：准备和回执同用的恢复 `id` 都未进入输入。 |
| Input · `runId`（字符串） | 投影建议：两阶段取同一个原生子运行号。 | 指定要恢复的运行；不与供应商线程号混用。 | **偏差**：两阶段均未展示 `runId`，不能区分同一来源的不同运行。 |
| Input · `provider`（字符串） | 投影建议：准备取原生提供方；结果凭配对查，不重复显示。 | 决定调用哪个驱动的恢复接口，不代表模型回复已恢复。 | **偏差**：两阶段原始数据都有 `provider`，准备输入未保留，结果也无配对键可回查。 |
| Input · `observation`（对象） | 投影建议：仅准备取 `threadId`、`turnId`、`waiting`、`lastActivityAt`（毫秒）、`retryCount`、`activeSideEffects`。 | 恢复作决定时看到的线程与轮次以及活动、等待、重试和未结副作用；若证据变旧，不能继续对新状态下同一指令。 | **偏差**：准备未读取 `observation` 的 `threadId`、`turnId`、`waiting`、`lastActivityAt`、`retryCount`、`activeSideEffects`。 |
| Input · `text`（字符串） | 投影建议：准备取原始续接文本；结果不重放同份。 | 仅在条件仍成立时交给驱动继续，准备本身不证明发送。 | **偏差**：准备未显示续接 `text`；源端回执虽也有正文，投影两次都不读。 |
| Output · `state`（枚举） | 结果节点取原生 `completed`、`continued`、`stale`、`unknown`；`intent` 只作准备名称分支。 | 表明驱动报告的恢复状态；`stale` 需停止原动作，`unknown` 不推定未执行。 | **部分**：四种回执 `completed`、`continued`、`stale`、`unknown` 原样输出，但准备的 `intent` 也被写成结果，未用于分名。 |
| Output · `turnId`（字符串，可省略） | 投影建议：结果仅在驱动返回轮次号时保留。 | 用于核对恢复后采用哪个原生轮次；不以先前观测轮次顶替。 | **偏差**：驱动回执有顶层 `turnId` 时未展示；如 Codex 的 `continued` 返回新轮次，非观测的旧轮次。见 [wire.ts 368](../../packages/subagent/subagent-codex/src/wire.ts#L368)。 |

**执行依据与缺口：** 同恢复 ID 串起意图和回执；没有调用时信号、实时重检的值版本或完整错误，不能确定中断和续接的每一次内部变化。

<a id="event-team-member"></a>
### `team/member` → `invoke_agent_team_member`

**入口核对 · 部分符合。** `invoke_agent_team_member` 挂队长会话当前明细，说明把准备和失败也称为加入。仅队长能创建，先登记，正常核实初始消息或重启核对后再记激活或失败；已结算不重复写。[投影 3571](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3571)、[投影 1040](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1040)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[roster.ts 277](../../packages/experimental/agent-team/src/roster.ts#L277)、[同文件 392](../../packages/experimental/agent-team/src/roster.ts#L392)、[同文件 475](../../packages/experimental/agent-team/src/roster.ts#L475)。

**出现位置：** 团队操作所在会话的成员准备/就绪明细；不能仅按成员名归到子会话。**触发与源码：** [TeamRoster.spawnAdmitted、reconcileProvisioning 和 settleProvisioning](../../packages/experimental/agent-team/src/roster.ts#L277-L475)分别登记准备、核对待准备和终态。**处置：** 保留，现有状态等字段之外补真实成员身份；不把准备或失败写成已加入。

**Metadata.description：** 团队成员的装配状态改变；`phase` 区分准备中、已激活和失败，名称相同的成员按各自身份查阅。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `teamId`（字符串） | 投影建议：取原生队伍 ID。 | 界定名册和邮件的归属，不同团队的成员不合并。 | **偏差**：队长用 `TeamId(root.id)` 登记团队，输入未取 `teamId`。 |
| Output · `id`（字符串） | 投影建议：取 `data.member.id`。 | 成员身份可与同团队的负责人、邮箱目标关联，也是预分配的子会话 `childId`；准备或失败不证明子会话已经创建。 | **偏差**：未展示 `data.member.id`。它就是预分配给 `startContinuable` 的 `childId`，但准备或失败不证明会话建成。见 [roster.ts 259](../../packages/experimental/agent-team/src/roster.ts#L259)、[同文件 283](../../packages/experimental/agent-team/src/roster.ts#L283)。 |
| Output · `name`（字符串） | 取当前成员名称。 | 名册和协作工具所识别的显示名；稳定配对用 `id`。 | **符合**：从快照取 `data.member.name`；同队已用名称不能重新分配给他人。 |
| Output · `description`（字符串） | 取 `data.member.description` 原文。 | 成员职责说明；用于选择协作对象，不证明该成员已执行相应任务。 | **符合**：保留 `data.member.description` 的已存全文；源端登记前会去首尾空白并拒绝空描述。 |
| Output · `context`（枚举） | 投影建议：取 `data.member.context` 的 `fork` 或 `fresh`。 | 区分以既有上下文分支还是新上下文装配成员；实际继承内容另求原生证据。 | **偏差**：未展示 `data.member.context` 的 `fresh` 或 `fork`；团队工具按此选择相应驱动。 |
| Output · `provider`（字符串） | 投影建议：取成员的运行提供方。 | 指定执行驱动，不等于选中的 LLM。 | **偏差**：未读取成员的 `provider`；并非原生缺失。 |
| Output · `phase`（枚举） | 取 `data.member.phase`：`provisioning`、`active`、`failed`。 | 准备中的成员不能当作已可工作；已激活允许进入后续协作，失败应看对应错误。 | **符合**：`data.member.phase` 原样写出 `provisioning`、`active` 或 `failed`，并非仅记录成功。 |
| Output · `error`（字符串，可省略） | 仅有源端说明时保留原文。 | 告诉读者成员为何未能就绪；不能以缺错误证明执行了任务。 | **部分**：已有 `data.member.error` 原文进输出，无字段时省略；只排除空指针，空错误字符串仍会保留。[投影 1046](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1046)、[error.ts 19](../../packages/experimental/agent-team/src/error.ts#L19)。 |

**执行依据与缺口：** `(teamId, id)` 关联阶段快照，源序展示登记先后；不包含装配方法实参、内部前态和激活后工作结果。

<a id="event-team-message-queued"></a>
### `team/message/queued` → `team_message_queued`

**入口核对 · 部分符合。** `team_message_queued` 说明先记录再投递，挂队长会话明细，并非一定写在发件成员会话。自发自收、超限不入队；投递失败保留待重试，未按团队与消息配对。[投影 3580](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3580)、[投影 1060](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1060)、[写入 4179](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4179)、[mailbox.ts 117](../../packages/experimental/agent-team/src/mailbox.ts#L117)、[同文件 266](../../packages/experimental/agent-team/src/mailbox.ts#L266)。

**出现位置：** 队长会话中登记的邮箱发送明细；与后续投递记录关联，不归为用户消息。**触发与源码：** [TeamMailbox.sendAdmitted](../../packages/experimental/agent-team/src/mailbox.ts#L140)先记录入队再尝试投递。**处置：** 保留。

**Metadata.description：** 团队消息已经进入邮箱，尚不能据此说目标成员已收到；按同一团队和消息号核对投递与后续请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `teamId`（字符串） | 投影建议：取事件顶层 `data.teamId` 作为邮箱范围。 | 同队的关联键，限制查找消息及目标成员的范围。 | **偏差**：输入未取 `teamId`；[投影 1630](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1630) 虽登记为输出，[投影 1060](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1060) 的专用分支先返回，实际两侧都没有。 |
| Output · `messageId`（字符串） | 取 `data.message.id`，不使用宿主事件顺序号。 | 入队消息身份；后续投递必须指到这条消息。 | **符合**：`message.id` 改名为 `messageId`，保存原生入队身份。 |
| Output · `senderId`（字符串） | 取 `data.message.senderId`。 | 区分同一显示名的发送成员，帮助核对消息来源。 | **符合**：`message.senderId` 原样写出，取发件人的会话标识。 |
| Output · `senderName`（字符串） | 取入队时 `data.message.senderName`，不以后来名称回填。 | 告诉读者当时由谁发出；身份仍以 `senderId` 为准。 | **符合**：`message.senderName` 取入队时成员名，不回查现有名册。 |
| Output · `targetId`（字符串） | 取 `data.message.targetId`。 | 决定邮箱尝试投给哪个目标成员；不是送达回执。 | **符合**：`message.targetId` 取入队时解析到的目标会话，不代表已送达。 |
| Output · `content`（可读块数组） | 取 `data.message.content`，文本全量，非文本只留类型及标识。 | 入队正文，成员实际收到后才能用它走下一步；不是用户发言。 | **部分**：文本和推理全文按序保留，工具块不带参数，`toolName` 转 `name`。附件还输出白名单外的 `attachmentId`、`bytes`，未取嵌套 `name`；空数组也保留。[投影 1076](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1076)、[投影 2626](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2626)、[投影 2639](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2639)、[写入 982](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L982)。 |
| Output · `deliveryStatus`（字面值） | 由此持久事件确定 `queued-not-yet-delivered`；不跟随未来状态回写。 | 表示入队这一步未证明已送达，不是否定以后送达。 | **符合**：有消息对象就写 `queued-not-yet-delivered`，后续回执不改写此值；无对象时不造状态。 |

**执行依据与缺口：** 队列新增与后续投递可按 `(teamId, messageId, targetId)` 串接；收件方何时读取或纳入模型请求须另证。

<a id="event-team-message-delivered"></a>
### `team/message/delivered` → `team_message_delivered`

**入口核对 · 存在偏差。** `team_message_delivered` 说明为送达，挂队长会话明细。目标历史或持久待收队列有凭据才可确认；已确认或目标不符不复写。投影误报“消息已投递给成员 None”，不等于目标模型读取。[投影 4450](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4450)、[投影 665](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L665)、[写入 4461](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4461)、[mailbox.ts 278](../../packages/experimental/agent-team/src/mailbox.ts#L278)、[同文件 285](../../packages/experimental/agent-team/src/mailbox.ts#L285)、[session-message.ts 25](../../packages/experimental/agent-team/src/session-message.ts#L25)。

**出现位置：** 发送侧团队邮箱的投递结算；接收方的 `team_message_received` 是另一条会话记录。**触发与源码：** [TeamMailbox.markDelivered](../../packages/experimental/agent-team/src/mailbox.ts#L291)记录这个目标的投递状态。**处置：** 保留；修正现行读取 `memberId` 的不匹配，原生字段是 `targetId`。

**Metadata.description：** 邮箱确认该消息对目标成员完成投递；查入队记录读正文，查接收侧请求确认它是否成为模型输入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `teamId`（字符串） | 投影建议：从旧 Input 移至 Output，取 `data.teamId`。 | 投递回执所属邮箱，不跨团队匹配消息。 | **偏差**：`teamId` 非空时只在输入，不在回执输出。 |
| Output · `messageId`（字符串） | 投影建议：从旧 Input 移至 Output，取投递结算引用的消息号。 | 准确连接入队与投递；不复刻正文。 | **偏差**：`messageId` 非空时只在输入；未用它关联入队节点。 |
| Output · `targetId`（字符串） | 投影建议：直接取 `data.targetId`，不以 `memberId=None` 生成说明。 | 显示该条回执对应的成员；只有相同目标的入队与投递才能连边。 | **偏差**：两侧都查不存在的 `memberId`；真实 `targetId` 丢失，输出文字拼入 `None`。 |

**执行依据与缺口：** 证明邮箱认可送达这一步；没有接收侧模型读取的调用证据，不能直接连到下一次模型回答。

<a id="event-team-task"></a>
### `team/task` → `invoke_agent_team_task`

**入口核对 · 部分符合。** `invoke_agent_team_task` 挂队长会话明细，说明只称状态变化，未涵盖仅编辑文字或依赖。创建及更新均取快照三项，版本冲突不追加；未核版本连续性或区分同名任务。[投影 3588](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3588)、[投影 1050](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1050)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)、[task-board.ts 56](../../packages/experimental/agent-team/src/task-board.ts#L56)、[同文件 115](../../packages/experimental/agent-team/src/task-board.ts#L115)、[同文件 203](../../packages/experimental/agent-team/src/task-board.ts#L203)。

**出现位置：** 团队任务板的创建或更新明细。**生产与现状：** [TeamTaskBoard.create、update](../../packages/experimental/agent-team/src/task-board.ts#L66-L208)持久化 `{version, teamId, task}` 的完整任务快照。现行写入器的 Input 为空，Output 只显示 `subject`、`status`、`description`；下表其余字段属于已有源数据、待补投影。**处置：** 保留；补任务身份、修订、依赖与责任范围，避免同名任务合并。

**Metadata.description：** 团队任务板保存了一版任务状态；按任务和修订号检查责任、依赖及授权范围如何改变，状态不替代实际工作证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `teamId`（字符串） | 待投影：取 `data.teamId`。现行输入尚未呈现。 | 界定任务板、成员和任务依赖的身份空间；不能拿会话或任务 ID 代替。 | **偏差**：快照顶层 `teamId` 未进输入，无法按任务板区分同号任务。 |
| Output · `taskId`（字符串） | 待投影：取 `data.task.id`；原生快照字段名是 `id`。 | 任务身份；与 `teamId` 合起来区分同名任务。现行只显示主题、状态和说明。 | **偏差**：未将 `data.task.id` 转为 `taskId`；[投影 1627](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1627) 的顶层字段表不经实际快照分支。 |
| Output · `revision`（整数） | 待投影：取 `data.task.revision`，保留源值。 | 单任务版本；据此并排比较连续修改，不拿节点序号当作任务修订。 | **偏差**：未展示 `data.task.revision`。源端从 1 开始，更新含删除都加一；写入器不标缺版。 |
| Output · `subject`（字符串） | 取 `data.task.subject`，现行已显示。 | 显示任务要处理的事项，便于在人读轨迹中区分多个任务。 | **符合**：输出快照 `data.task.subject`，不从相邻版本补写。 |
| Output · `description`（字符串） | 取 `data.task.description`，现行已显示。 | 任务执行要求；派发可引用这版，不由后来文案反推旧要求。 | **符合**：保留 `data.task.description` 已存全文，源端拒绝空白说明。 |
| Output · `status`（枚举） | 取 `data.task.status`：`pending`、`in_progress`、`completed`、`deleted`，现行已显示。 | 任务板状态；影响负责人可否承接及下游能否继续，`completed` 不证明工具运行详情。 | **符合**：`data.task.status` 四态均保留，包括删除后新版本的 `deleted`。 |
| Output · `ownerId`（字符串，可省略） | 待投影：取 `data.task.ownerId`。它是负责人 Session ID；按同一历史切点的团队成员核对，而不是按当前成员名单补值。 | 说明哪一位成员拥有任务；`release` 清除归属，`claim` 设置归属。所有者缺省不等于这个节点来源会话接手。 | **偏差**：未取 `data.task.ownerId`。领取或指派后有值，释放、重开或清空指派后省略；负责人也可为队长。 |
| Output · `blockedBy`（有序任务 ID 数组） | 待投影：取 `data.task.blockedBy`，只按同队、同一历史切点解引用任务；`[]` 明示未声明前置任务，缺值不能补空。 | [承接判断](../../packages/experimental/agent-team/src/task-board.ts#L128-L137)还要求本任务待处理且依赖任务均已完成。列表说明任务板约束，不等于任一次调用已读取全部依赖或成功领取。 | **偏差**：未取有序 `data.task.blockedBy`，显式空列表和缺值无法区分。领取时源端核对待处理状态和全部依赖，投影未还原这些关系。 |
| Output · `writeScopes`（字符串数组） | 待投影：取 `data.task.writeScopes` 实际列表。 | 说明任务板给负责人的可写范围，不等同每次工具执行已获有效权限。 | **偏差**：未展示 `data.task.writeScopes` 的规范化去重列表或空列表。这是协作提示，不是写入授权；重叠告警仅属运行时视图。见 [task-view.ts 43](../../packages/experimental/agent-team/src/task-view.ts#L43)。 |

**执行依据与缺口：** 按 `(来源会话, teamId, task.id)` 聚合，并核对 `revision`：创建取首版，更新在旧版本检查通过后追加 `revision + 1`，删除仍保存新版本的 `status=deleted`。缺中间版本就标版本链不完整，不用最后一版补历史。`blockedBy` 是声明的前置任务；只有后续承接判断确实读取了相应快照，才画实际的读或控制边。原生不存更新动作的 `expectedRevision`、被拒的请求或处理器完整绑定参数，不能由后态倒推。

[DSH 对照](DSH/dsh_observation_source_objects.md#L1756)列出的 `ownerName`、`ready` 和 `writeScopeWarnings` 不写成 APUS 原生快照字段。APUS 将它们定义在运行时 [TeamTaskView](../../packages/experimental/agent-team/src/types.ts#L74-L97)，更新是[先提交快照，再生成视图](../../packages/experimental/agent-team/src/task-board.ts#L203-L209)。查旧任务时不能拿当前成员名或就绪状态回填历史。

<a id="event-team-mode"></a>
### `team/mode` → `team_mode`

**入口核对 · 部分符合。** 新版 DSH 在根会话单开一个模式选择记录，不建成员或任务节点；当前 AutoEval `placement_for()` 未登记该键，由 `_write_unmodelled` 在原位置写瞬时 span，名称和 `operation_name` 取事件键，Input 为整份 `data`。字段与语义来自 [DSH 类型](../../../Deepseek-Harness/packages/team/agent-team/src/types.ts#L172-L185)、[服务](../../../Deepseek-Harness/packages/team/agent-team/src/index.ts#L90-L121)和 [团队投影](../../../Deepseek-Harness/packages/team/agent-team/src/projection.ts#L104-L110)。

**出现位置：** 根会话的文件级设置，先于其后的步骤与子会话读取；子会话不写自己的 `team/mode`，按当前运行根的选择执行。**触发与源码：** [TeamService.setEnabled](../../../Deepseek-Harness/packages/team/agent-team/src/index.ts#L109-L121) 仅根会话可调用，当前值与入参相同不追加，变化时写 `{enabled}` 再刷盘；新建根（含普通 fork）在 `defaultEnabled=true` 时于首个模型步骤前保存选择，恢复会话不套用默认值。**处置：** 保留为独立设置入口；模式选择生效只改变后续步骤可见的 Team 工具与指导，不停止子代理、不删除已有任务。

**Metadata.description：** 这个根会话的 Team 模式被设为开或关；它影响后续步骤的工具和提示，不表示任务已开始、成员已创建或旧任务板被清空。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · 无 | 事件只保存提交后的选择；调用入口、操作者、期望旧值、当前选中子代理和恢复/新建来源均未写入。 | 不能从事件推出谁切换了模式或前值；省略事件只表示当前没有新选择，恢复的旧选择仍在历史中。 | **偏差**：未建模回退把整份 `data` 写进 Input，没有显式输入字段或去重条件。 |
| Output · `enabled`（布尔） | 取 `data.enabled` 原值，保留真实 `false`；只有根会话写入；`team/mode` 的域投影跳过 fork 继承前缀（`seq < inheritedEventCount`），后代与后续步骤读当前根的值。 | 表示当前根及其后代步骤是否启用 Team 工具与指导；关闭保留任务和子代理；历史任务板没有保存选择时仍按启用解释。 | **部分**：回退节点保留 `enabled`，但节点名为 `team/mode`、没有固定 `team_mode` 名称与层级位置。 |
| Metadata · 事件键、来源序号与时间 | 取原生 `type=team/mode`、`seq`、`time`；同一根可有多次切换，按源序号定位最后选择；继承前缀中的选择不重新计入本次切换。 | 用于定位状态版本与恢复切点；新根默认写入不等于用户切换，缺记录不证明 Team 从未可用。 | **符合**：回退节点保留源序号、源时间，`operation_name/event_key` 为 `team/mode`。 |

**执行依据与缺口：** 选择本身有完整布尔值；数量上限、默认值来源、实际工具目录和提示文本须由各自记录与运行时视图补齐，不能用一条模式事件替代。

<a id="event-tool-workflow-run-start"></a>
### `tool-workflow/run-start` → `invoke_workflow`

**入口核对 · 部分符合。** `invoke_workflow` 容器和标准操作正确，但层级会关闭 `tool_call`，无法挂在调用内；说明误称按顺序执行，实际可并发。仅顶层前后台调用记录，启动拒绝不记，首次追加失败不跟踪。[投影 3596](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3596)、[投影 3299](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3299)、[写入 3466](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3466)、[tool-workflow 289](../../packages/workflow/tool-workflow/src/index.ts#L289)、[同文件 440](../../packages/workflow/tool-workflow/src/index.ts#L440)、[runtime.ts 296](../../packages/workflow/workflow-ptc/src/runtime.ts#L296)。

**出现位置：** 工具相关操作下的一次工作流容器。**触发与源码：** [createWorkflowRecorder.start](../../packages/workflow/tool-workflow/src/index.ts#L140)写工作流起点。**处置：** 保留；成员起止只按同源 `runId` 归组。

**Metadata.description：** 一次工具工作流开始，展开后可逐个核对成员及整体结算；开始记录本身不证明任何成员成功。标准操作 `gen_ai.operation.name=invoke_workflow`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `name`（字符串） | 取 `data.name`，保留工作流显示名，不拼入节点基础名称。 | 说明开始执行哪类工作流，不是某个成员名称。 | **符合**：原生 `run.meta.name` 写至 `data.name`，输出保留 `name`，不拼进基础名。[投影 1631](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1631)。 |
| Output · `runId`（字符串） | 投影建议：取工作流运行号并限定来源作用域。 | 开启本次运行的关联链；同名工作流重复执行按此分开。 | **偏差**：源端以 `run.id` 写 `runId`，投影既未展示，也未据此建立运行容器索引。 |

**执行依据与缺口：** 唯一运行号区分开始及后续成员；没有完整工作流调用输入，不靠开始记录证明预定或实际的成员顺序。

<a id="event-tool-workflow-agent-start"></a>
### `tool-workflow/agent-start` → `workflow_member`

**入口核对 · 部分符合。** `workflow_member` 说明启动成员，按当前开放层级挂明细；未按运行号归组，交错时可挂错。启动失败不发成员起点，找不到活动运行则跳过，追加失败停记而不取消执行。[投影 3610](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3610)、[投影 1152](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1152)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[tool-workflow 115](../../packages/workflow/tool-workflow/src/index.ts#L115)、[runtime.ts 183](../../packages/workflow/workflow-ptc/src/runtime.ts#L183)。

**出现位置：** `invoke_workflow` 展开区的成员起点。**触发与源码：** [createWorkflowRecorder 的成员启动监听](../../packages/workflow/tool-workflow/src/index.ts#L125)记录框架报告的成员、阶段及子会话。**处置：** 保留，补 `runId` 配对。

**Metadata.description：** 工作流启动一名成员；成员编号用来配对结算，子会话用于查看成员实际执行，不把两种身份互换。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `runId`（字符串） | 投影建议：取事件的工作流运行号。 | 决定所属工作流；不能仅用成员顺序号跨工作流配对。 | **偏差**：监听器用 `info.id` 定位会话并写 `runId`，输出未保留。 |
| Output · `seq`（整数） | 取 `data.seq`，它是该运行内部的成员编号，不是事件信封序号。 | 让同一次工作流内的不同成员及其结算一一对应。 | **符合**：保留 `data.seq`，按运行从 1 编号，取得并发名额前已分配，不代表实际启动次序。 |
| Output · `label`（字符串） | 取成员开始时的显示名。 | 在展开区识别该成员的工作；不等于独立的运行身份。 | **部分**：原样显示 `label`，未指定时源端从提示生成；显式空串也保留。[投影 1155](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1155)、[runtime.ts 176](../../packages/workflow/workflow-ptc/src/runtime.ts#L176)。 |
| Output · `phase`（字符串，可省略） | 原生报告时取工作流内阶段。 | 说明这名成员在哪个阶段执行，不能单凭阶段推断成员间的数据依赖。 | **部分**：`phase` 有值时原样输出，无值时省略；显式空串不会过滤。源端优先用成员指定值，再取当前阶段。 |
| Output · `childId`（字符串） | 取已报告的子会话标识。 | 把成员明细和对应子轨迹连接，不能用它取代工作流运行号。 | **符合**：保留源端 `childId`，来自子运行 `run.id`；能否展开还要核对来源会话，不以此替代工作流运行号。 |

**执行依据与缺口：** `(来源会话, runId, seq)` 连接成员开始、结算；`data.childId` 只连接子会话。录制器的[两个监听器](../../packages/workflow/tool-workflow/src/index.ts#L114-L135)只在 `active` 还能找到所属会话时写记录，追加失败会移除该运行的活动录制项，不等于取消工作流。与 [DSH 同类记录](DSH/dsh_observation_source_objects.md#L1758-L1761)对照时复用其身份读法；不从 `seq` 或 `phase` 推断工作流等候顺序，且未记录成员调用的完整绑定参数。

<a id="event-tool-workflow-agent-end"></a>
### `tool-workflow/agent-end` → `workflow_member_end`

**入口核对 · 部分符合。** `workflow_member_end` 说明成员结算，不关整体容器。仅记录活动运行，追加失败后停止录制；按当前父节点展示，未与同次启动配对。[投影 3620](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3620)、[投影 1159](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1159)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[写入 3919](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3919)、[tool-workflow 127](../../packages/workflow/tool-workflow/src/index.ts#L127)。

**出现位置：** 同次工作流展开区内的成员结算。**触发与源码：** [createWorkflowRecorder 的成员结算监听](../../packages/workflow/tool-workflow/src/index.ts#L135)写成员结局。**处置：** 保留并补 `runId`；不关闭整次工作流。

**Metadata.description：** 工作流中的一名成员已结算；它的结果不等于整次工作流结论，成员正文另查子会话。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `runId`（字符串） | 投影建议：取同一工作流原生运行号。 | 限定成员结算的归属。 | **偏差**：原生结算含 `runId`，输出未展示；不同运行可复用同一成员号。 |
| Output · `seq`（整数） | 取成员编号，使用同源的 `(runId, seq)` 回查启动。 | 精确确认第几个成员结算；不能把展示顺序当成该编号。 | **符合**：原样输出成员 `data.seq`，不取事件信封序号；缺运行号时仅凭此值无法配对。 |
| Output · `outcome`（枚举） | 保留结算的 `completed`、`failed`、`cancelled`。 | 成员执行的终态，影响工作流如何处理剩余成员；不能凭它判定已向主模型提交结果。 | **符合**：保留 `completed`、`failed`、`cancelled`。缺预期结构化结果可记失败，清理时未结成员可补取消。见 [runtime.ts 211](../../packages/workflow/workflow-ptc/src/runtime.ts#L211)、[host.ts 304](../../packages/workflow/workflow-ptc/src/host.ts#L304)。 |

**执行依据与缺口：** 能关联一次成员终止，不能恢复方法返回值或工作流随后决策所读的结果对象。

<a id="event-tool-workflow-run-end"></a>
### `tool-workflow/run-end` → `workflow_end`

**入口核对 · 部分符合。** `workflow_end` 表示整体终止，但直接关闭当前父节点，运行交错时可能误关。前台释放抛错会停记而无结尾；后台释放抛错只告警，仍尝试结算。[投影 3628](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3628)、[投影 1165](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1165)、[写入 3462](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3462)、[写入 3925](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3925)、[tool-workflow 294](../../packages/workflow/tool-workflow/src/index.ts#L294)、[同文件 470](../../packages/workflow/tool-workflow/src/index.ts#L470)。

**出现位置：** 对应 `invoke_workflow` 容器内的整体结算，结算后关闭容器。**触发与源码：** [createWorkflowRecorder.finish](../../packages/workflow/tool-workflow/src/index.ts#L146)写工作流停止原因。**处置：** 保留，拟按 `runId` 核实归组再关闭，不能随邻接位置闭合别的工作流。

**Metadata.description：** 此节点结算整次工作流，而非单个成员；停止原因说明整体状态，真正返回给模型的正文看相关工具结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `runId`（字符串） | 投影建议：保留原生运行号，与同源开始记录核对。 | 指出哪一次工作流结束，防止多个工作流交错时误关。 | **偏差**：源端按 `runId` 查找活动会话并结束录制；投影未展示或核对该号就关闭父容器。 |
| Output · `stopReason`（枚举） | 取 `completed`、`cancelled`、`error`。 | 说明总体为何停止；不等价于某一成员状态，也不提供完整工具返回值。 | **符合**：输出原生 `stopReason` 的 `completed`、`cancelled` 或 `error`，不混用成员的 `failed`。 |

**执行依据与缺口：** 确认工作流生命周期边界；成员结果汇聚所用参数及输出内容不在此事件。

<a id="event-system3-entry-start"></a>
### `system3/entry-start` → `entry_routing_prepare`（目标名称）；现行统一为 `entry_routing`

**入口核对 · 存在偏差。** 准备与结算同名 `entry_routing`，均是 `plan`，按当前开放父节点挂明细，不按请求定位。说明称已开始询问，但非文本输入也会先记开始再跳过；关闭前置判别时两条都不写。[投影 2842](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2842)、[投影 2883](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2883)，[写入 3466](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3466)，[entry-routing.ts 245](../../packages/experimental/system3/src/entry-routing.ts#L245)、[entry-routing.ts 282](../../packages/experimental/system3/src/entry-routing.ts#L282)。

**出现位置：** 用户请求的入口，在该请求选择执行者之前；可先于轮次，不能挪到邻近的旧步骤。**触发与源码：** [createSystem3EntryRouter.route](../../packages/experimental/system3/src/entry-routing.ts#L243-L304)在前置判别开启并解析判别路由后写开始记录，输入审查及真正的请求仍在其后。**处置：** 将与结果混用的 `entry_routing` 改为固定准备名。

**Metadata.description：** 系统开始为本次输入选择执行路线；此时尚未必准备好判别请求，是否实际获得答复看入口结果。标准操作 `gen_ai.operation.name=plan`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `requestId`（字符串） | 投影建议：取事件的用户请求号；和同源入口结果原样匹配。 | 标识由哪次输入触发路线选择；它不是判别服务发出请求的证明，也不拿相邻的用户文本补入。 | **偏差**：唯一的 `requestId` 进了 Output，Input 为空；未据此配对结算。[投影 969](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L969)。 |

**执行依据与缺口：** 证明已开始评估入口，不能证明判别服务已被调用，也没有已解析的候选、完整输入、应答和最终路线。

<a id="event-system3-entry-decision"></a>
### `system3/entry-decision` → `entry_routing_result`（目标名称）；现行统一为 `entry_routing`

**入口核对 · 部分符合。** 结算仍是 `entry_routing` 明细，保留 `plan`，未按请求分阶段。说明归为 Jev 建议，但无候选、隐私拒绝可未请求；低置信可沿用旧模型，委派只给建议。[投影 2843](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2843)、[投影 2883](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2883)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[entry-routing.ts 357](../../packages/experimental/system3/src/entry-routing.ts#L357)、[entry-routing.ts 376](../../packages/experimental/system3/src/entry-routing.ts#L376)。

**出现位置：** 本次输入的入口选路结果；候选采用委派时，实际起跑另查后续工具或子会话。**触发与源码：** [createSystem3EntryRouter.route](../../packages/experimental/system3/src/entry-routing.ts#L344-L385)在 `finally` 写结果，覆盖跳过、隐私准入拒绝、低置信和服务错误；未建立候选时不伪造。**处置：** 将现行共用的 `entry_routing` 改为固定结果名；它与准备节点同属一次选路，两个阶段沿用 `plan` 分类，不计为两次选路。候选与请求进入 Input，真正的决策进入 Output，不用翻译串重复状态。

**Metadata.description：** 入口评估已返回选路结果；直换模型看 `selected`，委派建议看 `data.candidate.delegate`，退回既有路线看 `retained`，均不代表模型或子任务已执行。标准操作 `gen_ai.operation.name=plan`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `requestId`（字符串） | 投影建议：从旧 Output 移入 Input；按来源匹配入口准备记录。 | 锁定触发本次路线评估的输入；不是模型派发号。 | **偏差**：`requestId` 留在 Output，指用户输入而非判别调用；未关联同源准备节点。 |
| Input · `baseline`（对象） | 投影建议：读取 `provider`、`model` 和已记录的 `reasoningEffort`。 | 判别没有改变路线时的基础选择；用于判断换模或委派后仍保留哪个模型。 | **偏差**：事件保存 `baseline` 的供应商、模型和可选推理级别，Input 均未取。 |
| Input · `candidateIds`（字符串数组） | 投影建议：从旧 Output 移入 Input；保留来源报告的候选列表，不推断全目录；如无候选，须按可区别于缺失的口径表达。 | 表示进入评估的路线身份；实际选项的说明可对照请求的选项，不能把全部已安装能力视作可选。 | **偏差**：`candidateIds` 含空数组原样进 Output，未移入 Input，`[]` 也未登记保留例外；尚未筛选和筛后无候选都可能为空。[投影 959](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L959)，[写入 982](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L982)。 |
| Input · `avoided`（对象数组，可省略） | 投影建议：从旧 Output 移入 Input；保存 `id`、可选 `label`、`reason`，仅源端报告时写。 | 因首 token 慢、输出慢或错误而避开的路线；用于解释为何历史选择本次没有被采用。 | **偏差**：仅有替代路线时才排除降级候选；`avoided` 及其原因保留在 Output 而非 Input。 |
| Input · `routeId`（字符串） | 投影建议：取本次判别通道的原生身份。 | 区分入口判别服务；与候选路线及模型供应商分别解读。 | **偏差**：未展示判别通道 `routeId`；选中项的 `data.candidate.id` 不是通道号。 |
| Input · `executionDomain`（枚举） | 投影建议：保存原生 `local`／`network`。 | 说明判别走本地还是网络，影响隐私策略能否允许。 | **偏差**：未取准入时解析的 `executionDomain`，无法分辨本地与网络判别。 |
| Input · `dataClasses`（枚举数组） | 投影建议：取 `public`、`workspace`、`sensitive`、`secret` 分类标签；不采集秘密值。 | 与判别通道一起限制允许提交的数据；存在标签不证明数据已离开本地。 | **偏差**：源端复制会话分类到 `dataClasses`，面板未展示分类标签。 |
| Input · `request`（对象，可省略） | 投影建议：结算回填实际准备的判别 `questions`、`state` 及可用 `effort`、`providerId`、`model`；原生 `null` 由未准备状态表达，不回填输入全文或凭据。 | 说明判别器拿到的问题与状态。存在快照只证明准备过，网络接收另证。 | **偏差**：准备好的 `request` 未回填；`null` 也未转成未准备状态，无法区分未准备与缺记录。 |
| Output · `outcome`（枚举） | 取原生包含 `selected`、`abstain`、`low-confidence`、`privacy-denied`、`no-candidates` 等结果码，不将传输、取消或坏返回合为拒答。 | 说明为何继续原路线、保留旧选择、改换模型或给出委派建议。 | **部分**：`outcome` 保留原码，但另写 `result`；非选择型答复也可记 `abstain`，译为主动弃权过强。[投影 995](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L995)、[投影 2731](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2731)，[entry-routing.ts 360](../../packages/experimental/system3/src/entry-routing.ts#L360)。 |
| Output · `candidate`（对象，可省略） | 取结算给出的 `id`、可选 `label` 与 `delegate`；只保留原生确有的委派描述。 | 选到的路线；`delegate` 表示它要求走子代理工具，不是已经调用。 | **符合**：有 `candidate` 就保留其身份、可选标签和 `delegate`；沿用旧模型也可有候选。 |
| Output · `selected`（对象，可省略） | 取 `provider`、`model` 和已报 `reasoningEffort`。 | 非委派的直接选模设置；与实际模型请求仍须按本次输入核对。 | **符合**：直接选模时原样写 `selected`，委派和沿用旧模型不合成；实际采用、使用另核。[runtime-projection.ts 189](../../packages/experimental/system3/src/runtime-projection.ts#L189)、[runtime-projection.ts 196](../../packages/experimental/system3/src/runtime-projection.ts#L196)。 |
| Output · `retained`（对象，可省略） | 取旧 `requestId` 及保留的 `selection`（供应商、模型、可选推理级别）。 | 未选新路线时若保留旧模型，说明旧选择继续生效；并不回放旧请求。 | **符合**：弃权或低置信且旧路线仍获准、兼容时，`retained` 保留旧 `requestId` 和 `selection`。 |
| Output · `response`（对象，可省略） | 投影建议：取真实判别答复 `answers`、`model`、可选 `usage`，不根据本地候选造答案。 | 展示判别答案与置信度来源，可据此解释弃权或低置信；不是用户任务的回答。 | **偏差**：未展示 `response`；答案和置信度在 `response.answers.route` 内，顶层 `confidence` 白名单取不到。 |

**执行依据与缺口：** 同源 `requestId` 只能连接入口准备和结算；未带本地路由对象各次写入、真实模型发出指令或调用参数绑定，不能完整反演 `route`。

<a id="event-system3-goal-entry"></a>
### `system3/goal-entry` → `goal_entry_prepare`、`goal_entry_start`、`goal_entry_result`（目标名称）；现行统一为 `goal_entry`

**入口核对 · 部分符合。** 根会话预步的准备、启动和结算均叫 `goal_entry`，只按开放父节点挂明细。说明列举状态但未展示；可直接放弃，恢复时无主的旧委派记中断并阻断，不重跑。[投影 2857](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2857)、[投影 2884](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2884)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[goal-entry-routing.ts 80](../../packages/experimental/system3/src/goal-entry-routing.ts#L80)、[goal-entry-routing.ts 129](../../packages/experimental/system3/src/goal-entry-routing.ts#L129)。

**出现位置：** 根会话的目标轮次，在步骤准入前等待委派的阶段；不并入普通入口选模。**触发与源码：** [installGoalEntryRouting](../../packages/experimental/system3/src/goal-entry-routing.ts#L59-L148)仅对当前激活且可运行的目标版本处理；有人类待处理输入或处于子会话时不照常开启新委派。未选中时可以直接放弃；正常启动时先写 `reserved`，获子会话身份后写 `started`，再按原生结果或中断写结算；恢复时发现旧委派无活跃所有者会记录 `interrupted` 并阻断，而非重跑。**处置：** `goal_entry` 分为固定准备、启动和结果；保留原状态的差异，不按父节点出现序号挑阶段。

**Metadata.description：** 准备节点说明当前目标打算交给谁，启动节点确认取得子会话，结果节点解释放弃、结束、失败或中断；子输出是否实际进入主请求看目标委派消息及请求视图。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `goalId`（字符串） | 投影建议：每阶段取原生目标身份。 | 确认由哪个目标驱动委派，不能与子任务或调用号互用。 | **偏差**：各阶段 `goalId` 都未进入 Input，无法按目标关联。 |
| Input · `goalRevision`（整数） | 投影建议：保留事件触发时的目标版本。 | 目标条件变化后应走新版本，旧结果不能冒充对新要求的验证。 | **偏差**：未取 `goalRevision`；恢复检查用的是目标身份和修订，不是相邻轮次。 |
| Input · `round`（整数） | 投影建议：取原生目标轮次，不是会话 `turn`。 | 区分同目标在不同轮的任务；和目标版本及来源共同描述归属。 | **偏差**：未取目标消息的 `round`，会话轮次不能代替。 |
| Input · `input`（字符串，可省略） | 投影建议：只在准备阶段记录保存的实际委派输入；无值不补目标正文。 | 准备交给子代理的要求，不证明子代理已执行此文本。 | **偏差**：预留时生成的委派原文 `input` 未展示；后续快照虽沿用该值，也未做阶段选择。 |
| Output · `state`（枚举） | 投影建议：保留 `abstained`、`reserved`、`started`、`completed`、`failed`、`interrupted`；按源值决定阶段名称。 | 委派生命周期；开始前放弃与已开始失败不是同一条路径。 | **偏差**：`state` 未取，通用分支取的是 `status`；放弃、预留、启动、完成、失败、中断均不据此命名。 |
| Output · `candidateId`（字符串，可省略） | 投影建议：仅在准备或无准备记录而直接结算时取已选对象，不重复呈现同次已有的值。 | 确认哪条路线获委派；没有候选不表示某子代理被拒绝。 | **偏差**：预留后快照可带 `candidateId`，写入器只取 `candidate` 或 `candidateIds`；路线失效直接失败时源值为 `null`。 |
| Output · `provider`（字符串，可省略） | 投影建议：和 `candidateId` 同阶段取已知驱动。 | 表示由哪个运行方承接，不能当作其模型名称。 | **偏差**：未取预留时确定的 `provider`；未预留时可能为 `null`。 |
| Output · `childSessionId`（字符串，可省略） | 投影建议：启动后取原生回执身份；缺启动或回执时不按名称推定。 | 本地可指向子会话；[远端驱动](../../packages/subagent/subagent/src/types.ts#L418-L432)只保证在父级范围内唯一。若结算已有启动关联，引用该关联而不另造子会话。 | **偏差**：未展示启动后的 `childSessionId`，也未关联结算。它取 `run.id`，本地等于子会话号，远程仅保证在父级范围唯一。[types.ts 424](../../packages/subagent/subagent/src/types.ts#L424)。 |
| Output · `reason`（字符串，可省略） | 结果阶段取原生停止原因或诊断。 | 区分没有候选、执行失败、取消、被新要求取代或已终止；异常状态不能声明已完成目标。 | **部分**：原生 `reason` 能显示停止原因或异常，但未限定结算，预留、启动和无原因放弃也会写 `null`。[投影 962](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L962)、[写入 982](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L982)。 |
| Output · `output`（字符串，可省略） | 投影建议：结果阶段保留持久化的序列化子结果原文，不从下一条消息倒填。 | 子运行交回的输出；主模型是否读取、目标是否满足要分别核查。 | **偏差**：子运行返回后保存的 `output` 序列化原文未投影；不等于未产生结果。 |

**执行依据与缺口：** 可见目标版本取用与运行状态提交；原生未给每次尝试的独立调用号、注册参数全量或各阶段读写对象版本，不能仅凭 `(goalId, goalRevision, round)` 假定并发或重复尝试是同一次。

<a id="event-system3-handoff-pack"></a>
### `system3/handoff-pack` → `handoff_pack`

**入口核对 · 部分符合。** `handoff_pack` 是预步明细，未按请求关联。说明称转交清单，实际只见请求号和结论；无历史、隐私拒绝、无匹配或失败均可空包，备妥不代表送达。[投影 2859](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2859)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[handoff-pack.ts 108](../../packages/experimental/system3/src/handoff-pack.ts#L108)、[handoff-pack.ts 143](../../packages/experimental/system3/src/handoff-pack.ts#L143)。

**出现位置：** 委派准备链，早于子任务接收。**触发与源码：** [prepareSystem3HandoffPack](../../packages/experimental/system3/src/handoff-pack.ts#L91-L148)按历史与判别结果整理约束，返回或失败后写回执。**处置：** 保留；分开判别所读的信息和实际准备的转交材料。

**Metadata.description：** 委派前整理要带给子任务的既有要求；`packed` 仅表示交接材料已备妥，是否交给子代理需检查启动及实际输入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `requestId`（字符串） | 投影建议：将当前 Output 中的关联号移到 Input；同源回查触发委派的请求。 | 界定交接材料属于哪次输入，不当作子会话身份。 | **偏差**：委派入口的 `requestId` 进了 Output，未用于 Input 关联。 |
| Input · `request`（对象，可省略） | 投影建议：从结算载荷读取已准备的 `state`、`questions` 及可选 `effort`、`providerId`、`model`；原生未准备不得合成。 | 这些是判别器评估哪些约束需移交时所用的信息；不是子会话实际请求。 | **偏差**：已构造的 `request` 未展示；无历史、准入拒绝等分支源值为 `null`。 |
| Output · `constraints`（有序消息 ID 数组） | 取原生 `data.constraints`，它只保存 `message.id`。用所属来源会话和精确消息 ID 解析获准显示的正文；缺正文仅保留引用并标缺，不从任务摘要或判别器响应补写。 | 说明哪些既有要求被选入交接包。找到原文不等于证实子代理后来实际收到或采用；空包也不证明任务本来无约束。 | **偏差**：未取按先后排列的 `constraints` 消息号，也未按来源回查正文或标注缺证。 |
| Output · `outcome`（枚举） | 取 `packed`、`no-history`、`none` 或原生失败类别。 | 决定是否有包可供后续使用；隐私拒绝与判别器选不出内容分开看。 | **符合**：`outcome` 原码保留，能区分 `packed`、`none`、`no-history`、拒绝和服务错误；取消抛出时源端可能仍写默认不可用码。 |
| Output · `response`（对象，可省略） | 投影建议：取确有的 `answers`、`model`、可选 `usage`。 | 显示判别器返回的依据，不能取代最后转交的 `constraints`。 | **偏差**：成功判别即使没有匹配约束也可带 `response`，两种情况下均未展示。 |

**执行依据与缺口：** 显示准备输入和可交付约束；缺子模型实际消费关系，原生未记录完整交接函数实参与内部选项版本。

<a id="event-system3-interjection"></a>
### `system3/interjection` → `interjection`

**入口核对 · 部分符合。** `interjection` 随开放父节点挂明细，没有按插话定位。说明把 `steer` 当作已改变任务；影子引导、移队失败和转发失败均不能由判定推出送达。[投影 2860](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2860)、[投影 963](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L963)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[task-frame.ts 331](../../packages/experimental/system3/src/task-frame.ts#L331)、[task-frame.ts 349](../../packages/experimental/system3/src/task-frame.ts#L349)。

**出现位置：** 运行中的根会话，接到新用户插话后的中途引导判定。**触发与源码：** [installSystem3TaskFrame.interject](../../packages/experimental/system3/src/task-frame.ts#L316-L351)处理正在运行且排入下一轮的真人输入；主动模式可移动到当前任务，成功后才尝试转发给可引导的子运行。**处置：** 保留，补区分判定、队列移动和子运行接收。

**Metadata.description：** 本步判断新插话要调整当前任务还是留待后续；`delivered` 只说明已移进引导队列，转发对象另看 `forwardedTo`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `messageId`（字符串） | 投影建议：以当前会话原生身份定位同一输入，可回查正文；无匹配不得指向邻近消息。 | 被判别的用户插话，提供决定转向的具体对象。 | **偏差**：未展示 `messageId`，无法回查被判定的同源插话。 |
| Output · `decision`（枚举） | 取原生 `steer` 或 `keep`。 | `steer` 表示该输入应加入当前任务，`keep` 表示不移动；它是判定而非送达。 | **符合**：原样保留 `decision`：生效判定为 `add` 时是 `steer`，其他为 `keep`；不代表队列已变。 |
| Output · `delivered`（布尔） | 投影建议：取队列操作是否成功的原生值，保留 `false`。 | 为真表示输入已被移动；为假可因影子、未判引导或队列更新失败，不单凭布尔归因。 | **偏差**：成功移动才置真的 `delivered` 未输出，`false` 也丢失。 |
| Output · `forwardedTo`（字符串，可省略） | 投影建议：仅成功转发时取运行驱动名。 | 说明哪个驱动确认接受转发，不是子会话 ID；实际转发文本和运行号见子代理引导节点。 | **偏差**：移动后子运行接受引导才有 `forwardedTo`，面板未取驱动名。 |

**执行依据与缺口：** 同源 `messageId` 可以把判定连到队列动作；无队列前后完整版本和模型读取时点，不能用此事件替代 `agent/inbox/spliced` 或原生请求。

<a id="event-system3-task-frame"></a>
### `system3/task-frame` → `task_frame`

**入口核对 · 部分符合。** 已登记 `task_frame` 和中文说明。明细随开放父节点，说明把目标限于消息且称可见条目；正式目标也能建帧，仅主动模式落日志，影子仅存内存。[投影 2868](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2868)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[task-frame.ts 246](../../packages/experimental/system3/src/task-frame.ts#L246)、[task-frame.ts 280](../../packages/experimental/system3/src/task-frame.ts#L280)。

**出现位置：** 根会话的任务状态明细。[任务帧写入](../../packages/experimental/system3/src/task-frame.ts#L238-L254)在主动模式下持久化，影子模式只保留内存状态；既可取真人消息，也可取正式目标。[当前映射](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2868-L2873)已使用固定名称并给出中文说明。输入来源与实际追加的要求仍须分别核对。

**Metadata.description：** 主动监督更新了当前任务和已纳入的补充要求；只记录这里真实保存的版本，不根据缺节点判断影子状态未变化。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `goal`（对象） | 取 `data.goal.text` 原生字段及原生 `goalId` 或 `messageId`；如源端构造范围有限，不以原始文件补全文。 | 当前要执行的任务及来源，决定后续插话是补充还是另起任务。 | **符合**：Output 原样保留 `data.goal.text` 和所带的 `goalId` 或 `messageId`，不另补原文。[投影 964](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L964)。 |
| Output · `items`（对象数组） | 投影建议：取已纳入快照的有序 `messageId`、`text`；按输出快照记录，源端空值确有移除意义才登记保留例外。 | 已累计的要求、纠正或条件，不是所有曾收到的消息；其内容决定后续判定用哪版任务。 | **偏差**：未取 `items`；追加要求保留最近若干项，创建或切换任务时清空，面板都看不到。 |

**执行依据与缺口：** 可用原生任务身份和来源事件序号比较已持久化快照；影子内存版本和建立条目的每次调用参数不可还原。

<a id="event-system3-completion-review"></a>
### `system3/completion-review` → `completion_review`

**入口核对 · 部分符合。** `completion_review` 随开放父节点挂明细，非按工具调用号匹配。说明称列出未满足要求，实际只有判定；过期可判不确定并拒绝，影子或额度耗尽即使不完整也不拒绝。[投影 2853](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2853)、[投影 963](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L963)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[completion-review.ts 211](../../packages/experimental/system3/src/completion-review.ts#L211)、[completion-review.ts 233](../../packages/experimental/system3/src/completion-review.ts#L233)。

**出现位置：** 请求完成目标的工具预执行检查，不是整个会话结算。**触发与源码：** [installSystem3CompletionReview](../../packages/experimental/system3/src/completion-review.ts#L197-L249)评估目标是否满足；主动模式对过期判断或未完成结论可在拒绝额度内拒绝当前完成请求。**处置：** 保留；拟增加实际拒绝和未满足答复，不用结论一个词推断是否拦截。

**Metadata.description：** 目标完成请求在执行前接受审查；`decision` 是判定，`refused` 才说明是否拒绝本次完成请求，二者不能互代。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `goalId`（字符串） | 投影建议：取审查时的目标身份；原生不带修订，不从当前可变目标反填。 | 指向被审查目标，不证明该目标版本仍有效。 | **偏差**：未取受审 `goalId`；该事件也不带目标修订或工具调用号。 |
| Output · `decision`（枚举） | 取 `complete`、`incomplete` 或 `unsure`。 | 给出审查结果，但是否放行要看实际拒绝字段。 | **符合**：`decision` 原样展示三种判定；任务帧在答复期间变更时写 `unsure`。 |
| Output · `unmet`（有序消息 ID 数组） | 取原生 `data.unmet`；它保存未满足要求的 `messageId`，不是要求文本。按同源任务帧 `items[].messageId` 核对并回查原消息，未找到时只保留缺证引用。 | 让读者定位哪些要求被判未满足；不能用 ID 当要求正文，也不能只凭该列表证明后续工作已安排。 | **偏差**：未取 `unmet` 中的消息号，也未对照任务帧和原消息；过期或无答复时源端给空列表。 |
| Output · `goalUnmet`（布尔） | 投影建议：取目标本身是否被认为未满足的原生布尔。 | 区分目标本身与单条要求未满足；用于解释不完整结论，不单独证明拦截。 | **偏差**：未展示 `goalUnmet`，无法分辨目标本身与个别要求未满足。 |
| Output · `refused`（布尔） | 投影建议：保留实际拒绝标志，必须保留 `false`。 | 为真说明这次完成工具动作被拒绝；为假不保证目标确实满足，可能处于影子模式、额度已耗或没有形成未完成结论。 | **偏差**：实际拒绝标志 `refused` 的真假均未输出，不能从 `decision` 推定工具被拒。 |

**执行依据与缺口：** 证明完成工具能否通过这一层。原生未提供工具 `callId`、内部拒绝额度的前后值和该审查所用完整目标快照，不能假定邻近工具就是审查对象。

<a id="event-system3-decision"></a>
### `system3/decision` → `supervisor_decision`

**入口核对 · 部分符合。** `supervisor_decision` 是随开放父节点写的影子明细，说明指出不生效却称可见请求；实际只有 `outcome`，无两套动作对照。取消可先记再抛，意外异常可无回执。[投影 2847](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2847)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[decisions.ts 171](../../packages/experimental/system3/src/decisions.ts#L171)、[decisions.ts 201](../../packages/experimental/system3/src/decisions.ts#L201)。

**出现位置：** 目标执行监督的影子对照明细。**触发与源码：** [recordSystem3Decision](../../packages/experimental/system3/src/decisions.ts#L145-L212)记录判别请求及和确定性检查的对照；本源事件 `mode` 固定 `shadow`，建议不生效。**处置：** 保留；补机制相反的两套结论，不能把 `advice` 显示为已执行动作。

**Metadata.description：** 监督器在影子模式比较模型建议与确定性检查；这条比较不改变 Agent 的实际执行，结合两套结论可以看出分歧。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `goalRevision`（字符串） | 投影建议：保留原生目标版本标识，不强转成数值轮次。 | 界定建议依附的目标版本，后续目标变化不替换这一版。 | **偏差**：未展示字符串 `goalRevision`，无法确定建议针对的目标版本。 |
| Input · `id`（字符串） | 投影建议：取原生监督判别身份。 | 区分重复评估；与客户端请求号、目标 ID 分开。 | **偏差**：每次生成的监督判别 `id` 未进 Input，无法按此区分重复评估。 |
| Input · `request`（对象） | 投影建议：取原生准备好的判别状态和问题及可选通道设置，按准许范围记录。 | 判别器评估时使用的事实；它不是主模型输入，也不保证远端已接收。 | **偏差**：未展示 `request`；即使预先取消或隐私拒绝，源端也已构造问题和状态，不能据此断言已发送。 |
| Input · `evidenceRefs`（引用数组） | 投影建议：保留明确引用，按来源与目标版本解析证据，未找到的标缺证。 | 显示建议依据；无引用对应的材料不能当作已核对证据。 | **偏差**：未取建议所引的 `evidenceRefs`，也未按目标版本查证或标出缺项。 |
| Input · `routeId`（字符串） | 投影建议：取原生监督判别路线。 | 区分判别通道，不等价于主模型路线。 | **偏差**：准入检查所用的 `routeId` 未进 Input。 |
| Input · `executionDomain`（枚举） | 投影建议：取 `local` 或 `network`。 | 同数据类别限定可交给判别器的范围，不是网络成功凭证。 | **偏差**：`executionDomain` 未展示，无法辨别判别通道的执行位置。 |
| Input · `dataClasses`（枚举数组） | 投影建议：取原生分类标签，不记录标签所指凭据或秘密值。 | 解释通道可能受隐私策略限制，不表示敏感值已送出。 | **偏差**：未展示 `dataClasses` 中的分类标签。 |
| Output · `outcome`（对象） | 取原生 `kind=ok` 与答复，或 `kind=unknown` 的错误 `code` 和可选 `status`。 | 区分确有模型建议的结果和服务不可用、隐私拒绝、传输问题；未知不等于建议继续。 | **符合**：`outcome` 整体进 Output，含 `ok` 的答复或 `unknown` 的错误码和可选状态码；对象不走字符串 `result` 翻译。[投影 956](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L956)、[投影 996](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L996)。 |
| Output · `advice`（枚举） | 投影建议：取 `retry`、`unknown`、`candidate_done`、`continue`、`escalate`。 | 表示模型认为应采取哪一步；`candidate_done` 只是候选，绝不向后连成已结束。 | **偏差**：未取 `advice`；服务失败或答复不合要求时源端记 `unknown`，不表示继续执行。 |
| Output · `baseline`（对象） | 投影建议：保留 `accepted`、`action`、`reason`、`missingChecks`、`missingEvidenceRefs` 的原生值。 | 确定性检查给出的动作与证据缺口，可比较为何不应接受模型建议。 | **偏差**：未取确定性检查的 `baseline`，缺是否接受、动作、原因和缺失检查及证据引用。 |
| Output · `comparison`（对象） | 投影建议：取 `agrees`、`divergence`，不再次复制 `baselineAction`、`modelAction`。 | 说明双方是否一致及为何分歧；不会单独触发重试、升级或停机。 | **偏差**：整个 `comparison` 未展示，既无 `agrees` 也无 `divergence`，无法判断两套结论是否相同。 |

**执行依据与缺口：** 能比较两套已记录判别结果，但该节点不产生执行分支；无完整检查函数参数、同一内存对象的变化版本或已应用命令。

<a id="event-system3-judgement"></a>
### `system3/judgement` → `judgement`

**入口核对 · 部分符合。** `judgement` 随开放父节点写明细，说明称可见是否应用，实际仅见问题、判定和原因。影子可记明确建议却返回回退值；调用方取消或意外异常可不写回执。[投影 2849](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2849)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[decision-kernel.ts 155](../../packages/experimental/system3/src/decision-kernel.ts#L155)、[decision-kernel.ts 169](../../packages/experimental/system3/src/decision-kernel.ts#L169)。

**出现位置：** 对应监督操作的判定结果明细。**触发与源码：** [runSystem3Decision](../../packages/experimental/system3/src/decision-kernel.ts#L146-L179)在正常应答或预计的回退分支记录判定；上游取消或未预计异常可直接传播，不写这一回执。**处置：** 保留，补 `applied`、模式和请求结果区分，不将 `outcome` 一律视作实际采用。

**Metadata.description：** 监督判定已结算；只有主动模式下得到可用判定才应用，`applied=false` 时执行方收到该问题的回退值而非本次判别意见。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `decision`（字符串） | 投影建议：从现行 Output 移入 Input，保留原生问题标识。 | 表示在判断什么；同名问题值不能当作一次调用的唯一标记。 | **偏差**：问题标识 `decision` 被放进 Output 而非 Input。[投影 963](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L963)。 |
| Input · `decisionVersion`（整数） | 投影建议：取规则定义的版本。 | 选定如何解释问题和回退语义，避免用新版规则解释旧判定。 | **偏差**：未取 `decisionVersion`，不能在面板上按同版问题核实回退规则。 |
| Input · `mode`（枚举） | 投影建议：保留 `active`、`shadow`、`off`。 | 规定判别是否能产生实际影响；影子模式评价仍可见，但不能改变执行。 | **偏差**：未展示 `mode`；主动和影子都可能记 `reason=judged`，关闭也可能在调用内核前已跳过。 |
| Input · `request`（判定对象或 `null`） | [规则内核](../../packages/experimental/system3/src/decision-kernel.ts#L130-L178)在关闭、隐私拒绝、没有可用服务等路径可写 `null`；实际有请求时按[判定字段](#decision-map)读取。 | 区分没有构造请求、已构造但没有可用答复和已答复。取消可以直接传播，不把缺回执补为 `off`。 | **偏差**：`request` 对象和显式 `null` 都不展示，无法区分未构造与已构造但无可用答复。 |
| Output · `outcome`（字符串） | 取 `data.outcome`，用 `decision` 及版本解释；它可能只是未应用的建议或回退。 | 读者可查本次判定方向，必须结合 `applied` 判断其是否真的改变后续执行。 | **部分**：保留 `outcome` 但缺采用标志；目标选路回退 `abstain` 也可能被 `result` 误译为主动弃权。[投影 2731](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2731)，[goal-entry-routing.ts 24](../../packages/experimental/system3/src/goal-entry-routing.ts#L24)。 |
| Output · `reason`（枚举） | 取 `off`、`deadline`、`timeout`、`transport`、`invalid-response`、`judged`、`unsure` 等原生原因。 | 区分关闭、系统故障和判别本身无法确定；它们不能用一个失败状态替代。 | **符合**：原样保留 `reason`，内核截止、服务超时、不确定和明确判定可区分；`judged` 不等于已应用。 |
| Output · `applied`（布尔） | 投影建议：保留原生返回的真假。 | 为真表示返回判别意见；为假表示调用方收到规则回退，不能把建议画成已执行边。 | **偏差**：主动且判定明确才为真的 `applied` 未展示，影子返回回退值也看不到 `false`。 |
| Output · `response`（对象，可省略） | 投影建议：保留实际 `answers`、`model`、可选 `usage`。 | 展示判别返回本身，和调用方最终收到的回退/判定分开。 | **偏差**：即使已有 `response` 并完成判定，答复、模型和用量也不进 Output。 |
| Output · `elapsedMs`（毫秒）及 `effectiveOutcome`（目标派生值） | 前者取 `data.elapsedMs`，含内核本次判断经过时间；后者在 `applied=true` 时引用 `outcome`，否则只在同版 `decision/decisionVersion` 对应的判定规格 `spec` 的 `fallback` 可核时列出。 | 即使影子判断明确，调用方也得到回退值。耗时不是纯网络耗时，`applied` 也不是后续动作已提交的证据。 | **偏差**：`elapsedMs` 未投影，瞬时明细不代表内核耗时；未派生 `effectiveOutcome`。如 `decision=completion.review` 第 1 版影子可记 `incomplete` 而实际返回 `complete`。[completion-review.ts 70](../../packages/experimental/system3/src/completion-review.ts#L70)、[completion-review.ts 86](../../packages/experimental/system3/src/completion-review.ts#L86)。 |

**执行依据与缺口：** 可恢复当前判别是否应用，原生未在所有情形写明实际返回的回退值和被调用包装器的独立调用号；缺时只按同版源码的确定规则求得，不默认等同 `outcome`。

<a id="event-system3-skill-decision"></a>
### `system3/skill-decision` → `select_skill`

**入口核对 · 部分符合。** `select_skill` 在预步写明细，按开放父节点挂载。说明区分推荐和提交；目录不全或无候选仍可判意图，过期、超限或取消不代表注入。部分结果另加重复或过强的译文。[投影 228](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L228)、[投影 978](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L978)、[投影 2835](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2835)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[skill-selection.ts 137](../../packages/experimental/system3/src/skill-selection.ts#L137)、[skill-selection.ts 230](../../packages/experimental/system3/src/skill-selection.ts#L230)。

**出现位置：** 步骤准入中的 Skill 推荐，在拟注入说明进入请求之前。**触发与源码：** [installSystem3SkillSelection](../../packages/experimental/system3/src/skill-selection.ts#L209-L233)复核候选仍可用及正文不超限制，结算时写请求、候选、判定和拟注入身份。**处置：** 保留；`selected: null` 与空候选池是明示事实，不能用节点改名代替。

**Metadata.description：** 步骤入口检查 Skill 候选及意图判别；未选中看 `selected: null`，选中也只证明拟注入，须用消息号核对是否提交并进入请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `candidateNames`（字符串数组） | 取源端实际候选；空数组使用已登记保留例外，不以空值替代未记录。 | 给出可被选择的 Skill；没有候选与判别弃权是不同情形。 | **符合**：直接投影 `candidateNames` 列表，`[]` 不丢；目录不全、未进入筛选也可为空。[投影 230](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L230)，[写入 4470](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4470)、[写入 4571](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4571)。 |
| Input · `request`（对象，可省略） | 保留源端准备的 `questions`、`state` 与可选 `effort`、`providerId`、`model`；`null` 不写为伪请求。 | 说明判别器准备评估什么，出现该快照不等于网络完成。 | **符合**：仅对象型 `request` 进入 Input，原生 `null` 由状态表达；写入器将空状态对象改为 `status=none`。[投影 232](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L232)，[写入 925](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L925)、[写入 3542](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3542)。 |
| Input · `userRequestReference`（对象） | 来源 `requestId` 可核且非空时保留其值，否则按现行明确 `status: not_recorded`；这是用户输入关联。 | 区分用户的哪次输入触发选技，不把这个号当作判别服务调用号。 | **符合**：`userRequestReference` 取最后一条用户消息的 `requestId`；原生空串或 `null` 写 `status=not_recorded`，整键缺失则不补。[投影 235](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L235)，[skill-selection.ts 156](../../packages/experimental/system3/src/skill-selection.ts#L156)。 |
| Output · `outcome`（字符串） | 保留原生结果码，包括候选不完整、无候选、旧候选和取消等分支；说明不另写重复 `result`。 | 解释本步为何没有添加 Skill，或为何准备添加；意图结果可独立存在。 | **部分**：原码保留，但另写 `result`；目录不全和无候选有专用说明。取技能正文时取消也可已有答复，不能一概称判定未完成。[投影 995](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L995)、[投影 1001](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1001)、[投影 2734](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2734)。 |
| Output · `selected`（字符串或 `null`） | 选中时取原生名；可信事件且候选已有记录、未选者写 `null`，缺资料不推断。 | 指出准备采用的 Skill；未选中不是节点丢失，选中也不证明正文已进入模型。 | **符合**：有 `selected` 保留技能名，未选且有 `candidateNames` 键才补 `null`；两键都缺不补。[投影 976](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L976)。 |
| Output · `intent`（枚举，可省略） | 有原生意图答复时取 `action`、`conversation`、`creation`、`research`、`retrieval`、`uncertain`。 | 判别器给出的请求类型，可影响推荐方向；没有选中 Skill 仍可能已判出意图。 | **符合**：仅转录原生 `intent`，类型合法且置信度达标才写，未选技能也可存在。[skill-selection.ts 193](../../packages/experimental/system3/src/skill-selection.ts#L193)。 |
| Output · `response`（对象，可省略） | 取实际返回的 `answers`、`model`、可选 `usage`。 | 模型如何答复意图或 Skill 问题，不能据此认定教程已使用。 | **符合**：原生 `response` 存在即保留答复对象，后续候选失效或正文超限也不抹去已收到的答案。 |
| Output · `requestStatus`（枚举，可省略） | 复用确定规则：存在 `response` 对象为 `response_recorded`；仅 `request` 对象为 `request_recorded`；原生 `request=null` 为 `not_prepared`。 | 区分准备、收到应答和根本未准备；缺状态不保证未调用。 | **符合**：`requestStatus` 依次取 `response_recorded`、`request_recorded` 或显式空请求的 `not_prepared`，无证据不补。[投影 985](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L985)。 |
| Output · `injectionMessageId`（字符串，可省略） | 保留拟添加的消息 ID，源端未产生时不填。 | 精确核对真正写入的 `skill_invocation` 用户角色消息；只有后续匹配请求包含它才说明已生效。 | **符合**：仅创建拟注入消息后转录 `injectionMessageId`；提交另核同名同号消息和请求。[runtime-projection.ts 244](../../packages/experimental/system3/src/runtime-projection.ts#L244)。 |
| Output · `injectionStatus`（字面值，可省略） | 依 `injectionMessageId` 存在确定 `proposed`，不根据候选名称推断。 | 表明这是拟注入，不是成功提交或被模型使用。 | **符合**：仅有 `injectionMessageId` 键时写 `injectionStatus=proposed`，不宣称已经提交。[投影 991](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L991)。 |

**执行依据与缺口：** 能表示候选、意图、选择和拟注入之间的领域关系；缺实际消息或配对请求时，不证明影响了模型输入，也不重建选技内部各次方法调用。

<a id="event-system3-delegation-progress"></a>
### `system3/delegation-progress` → `delegation_progress`

**入口核对 · 存在偏差。** `delegation_progress` 随开放父节点写明细，未按运行归属。说明只称进度更新，开始、按间隔合并的活动和终态两面板均空；结束会取消待写快照。[投影 2864](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2864)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)，[delegation-progress.ts 137](../../packages/experimental/system3/src/delegation-progress.ts#L137)、[delegation-progress.ts 179](../../packages/experimental/system3/src/delegation-progress.ts#L179)。

**出现位置：** 父会话委派运行的时间概览明细。**生产与现状：** [installSystem3DelegationProgress.write](../../packages/experimental/system3/src/delegation-progress.ts#L137-L185)在开始、受间隔限制的活动更新和结束时写快照，原生载荷包含 `runId`、`provider`、`state`、`elapsedMs`、`completed`、`current`、`lastStepAt`、`note`、`steerable`。现行写入器通过通用 System3 映射生成 `delegation_progress`，但输入和输出都为空；下表待投影。**处置：** 保留，追加实际进展字段；不把一次快照当完整活动流水。

**Metadata.description：** 父会话记录了一次子运行进度；`current` 和分类累计数只反映写入时已报告的活动，不能替代工具细节或最终结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `runId`（字符串） | 待投影：取原生 `data.runId`，按来源精确关联。 | 指定被观察运行，不用临近模型请求猜归属。 | **偏差**：未展示 `runId`，无法在面板中把连续快照连回同一运行。 |
| Input · `provider`（字符串） | 待投影：取报告进度的运行驱动 `data.provider`。 | 用于区分执行路径，不说明当前活动的模型供应商。 | **偏差**：原生 `provider` 未进 Input，无法区分子运行驱动。 |
| Output · `state`（枚举） | 待投影：取 `data.state`：`running`，或根源报告的 `aborted`、`completed`、`error`、`max-tokens`、`refusal`。 | 区分仍在运行与已停止；该字段报告进度，不触发恢复。 | **偏差**：未取 `state`；运行中与完成、取消、拒绝、错误、用尽输出额度等停止原因均不可见。 |
| Output · `elapsedMs`、`startedAt`（毫秒整数） | 待投影：分别取原生快照中的相对运行时刻和起始绝对值。 | `elapsedMs` 是快照写出时距启动的时间，可用于理解进度节奏；它不是模型或工具耗时，也不将 `startedAt` 当作本节点展示时间。 | **偏差**：未展示相对运行时长 `elapsedMs` 和绝对起点 `startedAt`；节点展示时间不能替代二者。 |
| Output · `current`（枚举，可省略） | 待投影：只取报告的当前活动类别，如 `reasoning`、`tool`、`command`；原生无值时不用空类别补。 | 说明取样时子代理在做哪类事；不证明所有并发动作都属于这一类。 | **偏差**：未展示 `current`；活动开始写类别，匹配活动完成或运行结束时清空为 `null`。 |
| Output · `completed`（分类计数对象，可省略） | 待投影：取 `command`、`file-change`、`message`、`other`、`reasoning`、`tool`、`web-search` 的原生累计值，不补未报类别。 | 汇总自运行启动以来的完成活动；用于读进度而非恢复各动作顺序，动作正文查子轨迹。 | **偏差**：未取 `completed` 分类累计值；源端每次复制当前计数，初始为空对象，不补零项。 |
| Output · `lastStepAt`（相对毫秒数，可省略） | 待投影：取原生 `lastStepAt`，它是距启动最近一次活动的毫秒数（可能为 0）；原生 `null` 表示尚未观测到。 | 按子运行起点解释多久曾有进展，不当作 UTC 时间。可与告警核对，但不能仅凭差值判定故障。 | **偏差**：未取 `lastStepAt`，相对时间 `0`、未见活动的 `null` 和旧记录缺键在面板上均不可辨。 |
| Output · `note`（字符串，可省略） | 待投影：原生记录且非空时保留活动提示原文。 | 补充可见进展；它可以来自前一次活动，不能覆盖状态或时间证据。 | **偏差**：未展示非空 `note`。驱动提示在上报时已去首尾空白并限长，未报新提示时沿用前值。[lifecycle.ts 292](../../packages/subagent/subagent/src/lifecycle.ts#L292)。 |
| Output · `steerable`（布尔，可省略） | 待投影：仅源端报告时保留原生真假。 | 提示该运行是否支持引导；仍须通过当前运行状态和授权校验，不能据此推断引导获接受。 | **偏差**：未展示原生 `steerable` 的真假；旧记录可缺键，运行结束也可能保留启动时的能力值。 |

**执行依据与缺口：** 现行通用 System3 分支只给名称和说明，所有上述字段均未落到面板；文档中的“待投影”与实际空面板一致。可比较同次运行的快照，活动可能在采样间隔内合并，不还原每次调用、真实并行或副作用。

<a id="event-system3-delegation-alert"></a>
### `system3/delegation-alert` → `delegation_alert`

**入口核对 · 存在偏差。** `delegation_alert` 随开放父节点写明细，未按运行定位。说明只称告警，三种触发均无面板；未配置监控不告警，总时长告警可与启动或停滞告警同时发生，不中止运行。[投影 2863](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2863)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)，[delegation-progress.ts 117](../../packages/experimental/system3/src/delegation-progress.ts#L117)、[delegation-progress.ts 123](../../packages/experimental/system3/src/delegation-progress.ts#L123)。

**出现位置：** 父会话委派运行的监控明细。**触发与源码：** [installSystem3DelegationProgress.watch](../../packages/experimental/system3/src/delegation-progress.ts#L117-L135)在启用监控且达到启动、停滞或时长条件时追加告警。**处置：** 保留名称；现行通用出口没有这些专用字段，补充告警类别及判定依据，不能把告警当故障定论。

**Metadata.description：** 子运行达到配置的观察阈值；区分还没看到活动、已有活动后暂时无进展和累计运行过久，告警不会自行中断子运行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `runId`（字符串） | 投影建议：取告警指向的实际子运行号。 | 限定被监控的运行；一次告警不改变别的运行。 | **偏差**：未取告警所属的 `runId`，不能在面板内与同次进度配对。 |
| Input · `provider`（字符串） | 投影建议：取源端运行驱动。 | 标识哪类子运行被监控，不决定告警类别。 | **偏差**：未取发出告警的运行驱动 `provider`。 |
| Input · `lastStepAt`（相对毫秒数，可省略） | 投影建议：取截至告警最近一次活动距运行开始的原生毫秒值；原生 `null` 明示还没有观测到活动，不用 0 替代。 | 有活动时间才会按停滞判定；无活动时走启动告警条件。 | **偏差**：`lastStepAt` 未进 Input；无活动的 `null` 与刚启动就有活动的 `0` 无法区分。 |
| Output · `kind`（枚举） | 投影建议：取 `starting`、`stalled`、`overtime`。 | 说明触发的是启动等待、活动间隔还是总时长；不是目标失败或网络故障的证据。 | **偏差**：未取 `kind`；未见活动为 `starting`，活动后停滞为 `stalled`，总时长每达阈值倍数可再报 `overtime`。 |

**执行依据与缺口：** 证明监控走了哪个告警分支。实际总耗时用 `elapsedMs` 影响原生判定；面板不单列纯耗时，保留在原日志以核对确切计时。事件不包含配置阈值历史、干预或观测后的动作。

<a id="event-system3-output-fold"></a>
### `system3/output-fold` → `output_fold`

**入口核对 · 存在偏差。** `output_fold` 是工具后处理明细，按开放父节点挂载，缺调用号。说明提到影子估算，但两面板均空；仅匹配的顶层成功单文本结果且净节省达标才记，主动模式才返回折叠文。[投影 2862](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2862)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)，[output-folding.ts 185](../../packages/experimental/system3/src/output-folding.ts#L185)。

**出现位置：** 工具体完成后、结果交回模型前的改写明细。**触发与源码：** [installSystem3OutputFolding](../../packages/experimental/system3/src/output-folding.ts#L183-L201)仅在符合折叠条件并产生折叠方案时写记录；影子模式仅估算，主动模式把已折叠文字返回给后续处理。**处置：** 保留；拟增加有业务含义的实际改写判定。

**Metadata.description：** 工具结果满足文本折叠条件；`applied` 区分仅估算与实际改写，最终回给模型的正文看工具结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `tool`（字符串） | 投影建议：取原生工具注册名，不写进节点名。 | 说明哪种工具结果被检查；工具名不能唯一标识一次调用。 | **偏差**：工具注册名 `tool` 未进 Input；同名也不能唯一定位调用。 |
| Output · `applied`（布尔） | 投影建议：保留原生真假。 | 为真则此插件返回折叠结果，为假则留原结果；最终是否收到其他改写另核。 | **偏差**：未输出 `applied`；影子保留原结果，主动返回改写结果，最终进入请求仍需另证。 |
| Output · `foldedLines`（整数） | 投影建议：在改写事实旁保存被折叠行数，不独立成节点。 | 说明本方案影响多少行；`applied=false` 时是预计影响。 | **偏差**：未取 `foldedLines`，看不到被标记替代的原文行数或影子估算值。 |
| Output · `savedChars`（整数） | 投影建议：保存原生计算出的字符减少量，不换算 token。 | 描述改写规模，不能从该数字还原省略文本。 | **偏差**：未取 `savedChars`；源值是原文与折叠文长度差，不是节省的词元数。 |

**执行依据与缺口：** 有替换决定，无前后文本、`callId` 和函数中间值；缺确切调用身份时不按同名工具就近配对，使用实际结果只能证明对应阶段可见的版本。

<a id="event-system3-process-notice"></a>
### `system3/process-notice` → `process_notice`

**入口核对 · 存在偏差。** `process_notice` 随开放父节点写明细，说明称记录是否已提示主模型，实则两面板均空。顶层工具、停轮、评测预步和委派均可触发，不依赖 Jev；提醒须另核注入与请求。[投影 2861](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2861)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)，[process-supervision.ts 231](../../packages/experimental/system3/src/process-supervision.ts#L231)、[process-supervision.ts 330](../../packages/experimental/system3/src/process-supervision.ts#L330)、[process-supervision.ts 365](../../packages/experimental/system3/src/process-supervision.ts#L365)。

**出现位置：** 所属轮次的执行监督区。[过程监督](../../packages/experimental/system3/src/process-supervision.ts#L196-L265)由工具结果、预步、停轮和委派活动触发，不必先有 Jev 请求。按实际 `rule/subject` 读去重范围；不要用同一轮所有工具的计数解释单个委派。

**Metadata.description：** 执行监督命中一条流程规则；`advised` 说明系统是否提出提醒，提醒是否真正进入模型请求仍需查注入消息与请求视图。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `triggerKind`、`policy`（可选关联，缺逐次配置时省略） | 取真实运行上下文及同版生效的 `repeatedError/failedAttempts/stalledSteps/delegateFailures`，有长任务设置时另取 `longTask.budgetMs/reserveMs`。这些值不在本事件载荷中。 | 说明哪项规则适用。无人值守的评测分支要求 `triggerKind=evaluation`，不能看到一次失败就假设是长任务。 | **关联**：`triggerKind` 可查运行来源，根记录的 `trigger_kind` 还可来自默认值；该通知不含逐次 `policy`，Input 从略，不能用默认值反推长任务配置。[投影 137](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L137)，[接收 191](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L191)、[接收 2837](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L2837)，[写入 519](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L519)。 |
| Output · `rule`（枚举） | 投影建议：取 `delegate-failures`、`failed-attempts`、`missing-evidence`、`no-progress`、`repeated-error`。 | 解释哪种运行事实使规则命中，帮助判断为何可能提示补验证、停止重复或核对委派。 | **偏差**：五类 `rule` 均未取。顶层工具按规则和对象去重；搜索无匹配且无错误迹象的退出码 1 不计错，复合命令退出码 0 仍可能计错。 |
| Output · `subject`（字符串，可省略） | 投影建议：仅源端报告的关联工具或规则对象非空时取值。 | 说明告警针对哪项，不能用相邻工具填补。 | **偏差**：未展示 `subject`。停轮缺验证时无对象；长任务评测预步进入预留期记 `delivery-check`，剩余不超三分之一可直接记 `delivery-final`；委派报驱动名。 |
| Output · `count`（整数） | 投影建议：取触发时与 `rule` 配对的计量，不作为通用错误数。 | 解释系统为何此时达成该规则判定，不替代原生失败调用或工具结果。 | **偏差**：未展示 `count`。评测成功清连续失败数而保留同错历史；长任务评测按相同参数和结果跨步计，重复至少两次且读取步数达阈值才报，编辑、委派或非只读会重置。缺证记 1，委派按运行累计至阈值。 |
| Output · `advised`（布尔） | 投影建议：保留真假；用实际监督注入消息核对是否提交。 | 为真表示该逻辑准备或提出了提醒，为假只有发现记录；均不表明模型采取了建议动作。 | **偏差**：未取 `advised`。一般规则仅 `advise` 模式提出提示；委派失败即使在该模式也只记 `false`，不证明模型收到提醒。[process-supervision.ts 264](../../packages/experimental/system3/src/process-supervision.ts#L264)、[process-supervision.ts 371](../../packages/experimental/system3/src/process-supervision.ts#L371)。 |

**同一规则的计数口径。** [工具后处理](../../packages/experimental/system3/src/process-supervision.ts#L247-L327)只观察顶层工具。识别为搜索无匹配、退出码为 1 且无错误迹象时不记失败；复合命令即使返回 0 也可能因输出包含失败证据而计错。评测中成功可清空连续失败数，不清除同类错误的历史。长任务下 `no-progress + repeated-read` 按同工具参数与同结果在不同步骤的重复次数计，同一步重复不累加；编辑、委派或非只读操作会重置读比较。

**交付提醒与证据。** [停轮与预步](../../packages/experimental/system3/src/process-supervision.ts#L330-L373)都可能写 `missing-evidence`。修改后未验证的停轮提示没有交付阶段；长任务评测预步按轮次起点算剩余时间，进入预留区间为 `delivery-check`，不超过预留的三分之一为 `delivery-final`，均记 `count=1`。后者可直接触发，不必出现前者。只有 `advise` 才提出提示；实际交付另核 `source.kind=system3-supervision` 的消息和请求。`delegate-failures` 按委派 `runId` 累计，达到阈值才记，`subject` 是提供方，不是一次失败的调用号。

<a id="event-system3-reflex-evidence"></a>
### `system3/reflex-evidence` → `reflex_evidence`

**入口核对 · 存在偏差。** `reflex_evidence` 仅随开放父节点挂明细，说明称有证据引用，实则两面板均空。可引导的 Codex 运行且目标仍有效才接纳；影子也可记证据，不能据此认定介入或完成。[投影 2865](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2865)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)，[reflex-supervision.ts 245](../../packages/experimental/system3/src/reflex-supervision.ts#L245)、[reflex-supervision.ts 399](../../packages/experimental/system3/src/reflex-supervision.ts#L399)、[reflex-supervision.ts 423](../../packages/experimental/system3/src/reflex-supervision.ts#L423)。

**出现位置：** 父会话对目标委派的监督证据明细。**触发与源码：** [installReflexSupervision 的证据监听](../../packages/experimental/system3/src/reflex-supervision.ts#L423-L435)只在子运行与当前目标仍有效时写入，把获准证据放入监督窗口。**处置：** 保留，补原生证据实体；不用指纹冒充原始操作。

**Metadata.description：** 监督器接收一条可用于判断进展的子运行证据；指纹可对比操作或结果是否相同，不能还原原文或证明目标已达成。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `goalId`（字符串） | 投影建议：取证据入窗口时所关联的原生目标 ID。 | 限定证据服务于哪个目标，不跨目标复用。 | **偏差**：未取证据被接纳时的 `goalId`，面板不能按目标核对。 |
| Input · `goalRevision`（整数） | 投影建议：取证据被接纳时的目标版本。 | 目标改变后，旧证据不能直接证明新要求满足。 | **偏差**：未取 `goalRevision`；目标修订变化时证据窗口会重置。 |
| Output · `evidence`（对象） | 投影建议：取原生 `id`、`runId`、`turnId`、`provider`、`kind`、`operation`、`operationDigest`、可选 `resultDigest` 及 `outcome`；只有原生准入 `semantic` 时记录其 `actions`、`truncated` 等实际报告字段，不补被舍弃的语义。 | 这是被接纳的操作、结果指纹及运行身份；监督可根据重复失败或新验证调整建议。没有可回查原值时，指纹只提供比对能力。 | **偏差**：未展示 `evidence` 的运行、轮次、驱动、操作、指纹、结果和获准的 `semantic`。`data.evidence.id` 取 `run.id`，并非逐条证据号。[lifecycle.ts 301](../../packages/subagent/subagent/src/lifecycle.ts#L301)，[reflex-supervision.ts 252](../../packages/experimental/system3/src/reflex-supervision.ts#L252)。 |
| Metadata · `observedAt`（时间戳） | 投影建议：取 `data.observedAt`（毫秒），区分监督采集时刻和信封追加时间。 | 标示何时观察到材料，用于理解监督时间线；不提供执行起止或直接因果。 | **偏差**：未写 `observedAt`；`source_time_ms` 取信封时间而非证据采集时间。[写入 3480](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3480)。 |

**执行依据与缺口：** [发出证据时](../../packages/subagent/subagent/src/lifecycle.ts#L294-L302)，证据对象的 `id` 取 `run.id`，不是逐条证据的唯一编号。逐条回查还需来源会话与原生序号；指纹只支持对比，不能恢复原始实参、返回值或副作用。

<a id="event-system3-reflex-recovery"></a>
### `system3/reflex-recovery` → `reflex_recovery_prepare`、`reflex_recovery_result`（目标名称）；现行统一为 `reflex_recovery`

**入口核对 · 存在偏差。** 父会话的 `reflex_recovery` 仅作通用明细，说明只称恢复动作，意图与结算均只输出原因。复核后才写意图并调用驱动，影子回退不恢复；异常记未知，未做同次配对或标缺证。[投影 2866](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2866)、[投影 962](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L962)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)，[reflex-recovery.ts 123](../../packages/experimental/system3/src/reflex-recovery.ts#L123)、[reflex-recovery.ts 133](../../packages/experimental/system3/src/reflex-recovery.ts#L133)。

**出现位置：** 父会话的目标监督恢复链；协调层持久化准备与回执，原生驱动层另看 [supervision_recovery](#event-subagent-supervision-recovery)。**触发与源码：** [installReflexRecovery.review](../../packages/experimental/system3/src/reflex-recovery.ts#L111-L141)要求目标、人工输入与观测仍有效，且原生没有待处理副作用等阻止条件；写 `intent` 后才请求调用驱动；抛错落 `unknown`。**处置：** 将 `reflex_recovery` 拆为固定准备与结果；补消息中可读的触发与角色证据。

**Metadata.description：** 准备节点说明拟恢复的运行、目标和观测依据；结果节点给出原生驱动报告的结局，不把触及超时阈值解释成网络故障或授权变更。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `id`（字符串） | 投影建议：两阶段保存同一恢复 ID；同源、同运行和同 ID 可与驱动回执核对。 | 区分每次恢复尝试，不以回执相邻判断归属。 | **偏差**：两阶段共用的 `id` 未进 Input，也未与驱动回执按同源、同运行核对。 |
| Input · `runId`（字符串） | 投影建议：关联被评估的原生子运行。 | 保证恢复指向当时的运行，非模型派发身份。 | **偏差**：未展示 `runId`，不能定位被审查的子运行。 |
| Input · `goalId`（字符串） | 投影建议：准备节点取本次恢复所依附的目标。 | 只有同一目标才可能继续；结果优先引用准备记录。 | **偏差**：意图与结果都有 `goalId`，未展示首条身份，也未在缺准备时保留结果关联。 |
| Input · `goalRevision`（整数） | 投影建议：准备保留当时目标修订。 | 新的目标修订使原恢复请求失效，不误作用于替换后的目标。 | **偏差**：未取 `goalRevision`，看不到恢复前复核的目标版本。 |
| Input · `humanRevision`（整数） | 投影建议：准备保留校验用的人工输入修订。 | 人类输入改变后旧恢复可能过期，不能让自治恢复覆盖新指令。 | **偏差**：未展示 `humanRevision`；人工输入改变可使先前的恢复判定失效。 |
| Input · `observation`（对象） | 投影建议：准备取原生线程与轮次 `threadId`、`turnId`、活动时间 `lastActivityAt`（毫秒）、`retryCount`、`waiting`、`activeSideEffects`。 | 是恢复审查时的状态快照；活动、等待或副作用仍在会使原条件不成立。 | **偏差**：未取 `observation` 的线程、轮次、最近活动、重试、等待和副作用快照；仍在等待或有副作用时不发起恢复。 |
| Input · `reason`（枚举） | 投影建议：准备取 `native-inactivity-budget` 或 `retry-budget`。 | 表示因原生无活动或重试达到预算而审查，不说明故障的现实根因。 | **偏差**：`reason` 在两阶段都进 Output，未限定为准备 Input；重试达限优先于原生静默超时，不代表故障诊断。[投影 962](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L962)，[reflex-recovery.ts 105](../../packages/experimental/system3/src/reflex-recovery.ts#L105)。 |
| Output · `state`（枚举） | 投影建议：按原生值分辨 `intent` 与结算；只在结果面板写 `continued`、`completed`、`stale`、`unknown`。 | 区分尝试已继续、已结束、过期及不可核实；继续或受理不等于任务有进展。 | **偏差**：未按 `state` 区分 `intent` 与 `continued`、`completed`、`stale`、`unknown`；驱动层可在记意图前直接返回过期。[subagent 653](../../packages/subagent/subagent/src/index.ts#L653)。 |

**执行依据与缺口：** 证实协调层满足审查分支并记录意图或结果；实际中断、续接、副作用和实时校验值仍以驱动回执和后续证据为准。若结果无准备节点，保留原生关联并标缺证，不从别次修订补齐。

<a id="event-system3-reflex-supervision"></a>
### `system3/reflex-supervision` → `reflex_supervision_prepare`、`reflex_supervision_result`、`reflex_supervision_feedback`（目标名称）；现行统一为 `reflex_supervision`

**入口核对 · 存在偏差。** `reflex_supervision` 随开放父节点写空明细，说明只称运行快照，未区分意图、结果和反馈。`observe` 可直接记 `inconclusive`，不能一律算反馈；同源同运行同建议已受理也不证明改进。[投影 2867](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2867)、[投影 950](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L950)，[写入 3468](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3468)、[写入 4604](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4604)，[reflex-supervision.ts 301](../../packages/experimental/system3/src/reflex-supervision.ts#L301)、[reflex-supervision.ts 341](../../packages/experimental/system3/src/reflex-supervision.ts#L341)、[reflex-supervision.ts 371](../../packages/experimental/system3/src/reflex-supervision.ts#L371)。

**出现位置：** 父会话介入委派运行的监督链，区别于中断恢复。**生产与现状：** [installReflexSupervision.record 与 review](../../packages/experimental/system3/src/reflex-supervision.ts#L266-L371)每次都追加单条快照，含 `version`、`id`、`goalId`、`goalRevision`、`runId`、`state`、`action`、`evidenceCount`，不区分准备与结算字段。现行写入器经通用 System3 映射只生成 `reflex_supervision`，输入和输出为空；下表的目标名称和字段待接线。**处置：** 将原 `reflex_supervision` 按意图、操作结果和后续反馈区分；反馈只在同源同 `runId`、同 `id` 的已有受理可证时单列，否则保留报告状态并标阶段缺证，不凭邻接判断。

**Metadata.description：** 准备节点说明拟采取的监督动作，结果节点说明是否受理或不再适用；反馈节点检查已有建议之后的证据，`accepted` 本身不表明改进。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `id`（字符串） | 投影建议：取原生建议身份；以来源、`runId`、`id` 关联各阶段。 | 区分同一运行上的独立干预，对照后续反馈对应哪条建议。 | **偏差**：`id` 未取，无法按同一建议核对受理及反馈，也没有阶段缺证标记。 |
| Input · `runId`（字符串） | 投影建议：取受监督运行身份。 | 只对这次运行施加或回查建议。 | **偏差**：未取 `runId`，无法隔离并行或先后执行的不同运行。 |
| Input · `goalId`（字符串） | 投影建议：第一条可核的记录取 `goalId`，后续引用。 | 说明判断为什么服务于这个目标，不替代任务指令。 | **偏差**：首条快照的 `goalId` 未展示，后续也未引用；直接限额或过期时可没有准备节点。 |
| Input · `goalRevision`（整数） | 投影建议：从相同原生快照取修订，不使用当前目标回填。 | 指明采用哪一版目标要求；新修订可使建议判为过期。 | **偏差**：快照自带 `goalRevision` 但未展示；过期结算可保留评估时的旧版本。 |
| Input · `evidenceCount`（整数） | 投影建议：记录本次评估所报告的证据累计数，仅在与报告阶段及可回查证据一起阅读时保留。 | 表示观察累积规模，可核对反馈前是否有新证据；不能由计数恢复具体证据或窗口内容。 | **偏差**：未取 `evidenceCount` 或关联证据。源端记录本次运行累计数，不是有界窗口长度；恢复或目标修订可清窗口而不清累计数。 |
| Output · `action`（枚举） | 投影建议：保存源端 `diagnose`、`narrow`、`observe`、`realign`、`verify`，后续同次不复制。 | 所选监督方式；`observe` 与发出实质引导不同，选中动作不表示已执行。 | **偏差**：未展示 `action`；`observe` 可只记录观察，其他动作即使写了意图也可能过期或未确认受理。 |
| Output · `state`（枚举） | 待投影：保留原生 `intent`、`accepted`、`limit`、`stale`、`unknown`，以及 `improved`、`unchanged`、`inconclusive`。`observe` 可直接产生 `inconclusive`，仅在能核实同一建议已受理时把它读作反馈。 | 区分拟采取的意图、本次已接收、受额度限制、条件失效、结果无法判定和后续观察；`unknown` 或 `inconclusive` 不能写成失败、成功或确定无变化。 | **偏差**：`state` 八种值均未取。可直接限额或过期，意图后可受理、过期或未知；受理后才核反馈。判改进至少要有成功验证，不变与不确定不同，无新证据或复核失败可记不确定。[reflex-supervision.ts 139](../../packages/experimental/system3/src/reflex-supervision.ts#L139)、[reflex-supervision.ts 447](../../packages/experimental/system3/src/reflex-supervision.ts#L447)。 |

**执行依据与缺口：** 可关联同建议的意图、接受与后续反馈；事件未记录证据快照的全部读取、建议生成完整参数或模型使用情况，不能把反馈归结为单一建议的因果效果。

<a id="domain-session"></a>
## 会话设置、用户交互与后台收尾

<a id="event-agent-preset-selected"></a>
### `agent-preset/selected` → `agent_preset`

**入口核对 · 存在偏差。** `agent_preset` 挂在来源会话根下。首轮前重新装配成功才记，已开轮拒绝；说明误称能力的唯一来源，输出只复述选项。[投影 4243](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4243)、[投影 644](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L644)，[写入 4441](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4441)，[agent-preset-registry 321](../../packages/preset/agent-preset-registry/src/index.ts#L321)。

**出现位置：** 来源会话的设置记录，早于该会话首轮；不是首条模型请求。**触发与源码：** [AgentPresetRegistry.select](../../packages/preset/agent-preset-registry/src/index.ts#L313-L334) 拒绝已开轮的会话，空白会话重新装配成功后追加选中身份。**处置：** 保留；把当前 Input 的选中标识移至 Output，去掉重复的 `result` 文案。

**Metadata.description：** 会话首轮前改用了这个 Agent 预设；预设标识说明随后采用的装配来源，当次请求的实际提示、目录与模型仍以其记录为准。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `agentPreset`（字符串） | **投影建议：** 取重新装配完成后追加的 `data.agentPreset`，不以会话创建头或父会话当前值替代。 | 选中的预设身份；改变它可使下一轮使用不同插件组与默认设置。恢复、分支按生效选择读；子会话独立选定时不以父会话近期选择覆盖。它不说明某一项插件或具体请求已开始。 | **偏差**：`agentPreset` 取重装返回的 `preset` 的 `id`，只进 Input；Output 是 `result` 文案。 |

**执行依据与缺口：** `sym-12616` 的 `select` 从期望预设到实际返回标识；有事件即取得这次已提交的身份，不能从标识复原 `recompose` 的完整输入、插件实例及后续配置读取。

<a id="event-command-run"></a>
### `command/run` → `command_invocation`

**入口核对 · 部分符合。** `command_invocation` 随开放操作，否则挂根。解析失败、未注册或事先取消不记；说明扩大为宿主也可发起，`result` 把附件准入前登记写成执行。[投影 4290](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4290)、[投影 671](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L671)，[写入 4445](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4445)，[commands 367](../../packages/interaction/commands/src/index.ts#L367)。

**出现位置：** 来源会话中发起斜杠命令的位置；轮次内贴近当前动作，轮次外单独显示。**触发与源码：** [CommandRuntime.execute](../../packages/interaction/commands/src/index.ts#L360-L392) 解析并查到命令、确认未取消后，在附件准入和调用处理器之前写入；无法解析、未注册或预先取消不产生这条边界。**处置：** 保留，去掉重复命令名的 `result`。

**Metadata.description：** 这里显示用户发起了哪个斜杠命令及已允许记录的参数；命令进入记录不表示处理器已经运行，结算按命令编号查找。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `name`（字符串） | 解析后、调用前取 `data.name`。 | 注册处理器的查找键；换命令名会选择另一处理器。它不是工具调用名或模型角色。 | **符合**：Input 取解析后的 `name`；另在 `result` 重复命令名。 |
| Input · `args`（字符串，可缺） | 取 `data.args` 参数原文，不重新编码；处理器设 `recordInput=false` 时源端有意不写。 | 处理器接收的文字指令，可改变命令的操作对象；字段缺失不能推出没有参数或参数为空。 | **符合**：Input 照录非空 `args`；禁记时源端省略，显式空串也被 [写入 4619](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4619) 滤掉，不能据缺值判断未传参。 |
| Input · `source`（对象） | 调用建立时取 `data.source`；原生键 `kind` 的值为 `user`。 | 标识命令由用户交互入口提交。只区分命令入口，不把随后由处理器产生的内容误认成用户聊天消息。 | **符合**：Input 保留整个 `source`，生产者固定写 `kind=user`。 |
| Output · `commandId`（字符串） | **投影建议：** 取本次分配并写入的 `data.commandId`，按来源会话配对。 | 命令生命周期标识。相同命令文字可以多次提交，此键区分各次结算；编号本身不改变处理过程。 | **偏差**：源端已分配 `commandId`，Output 仅按 `name` 拼文案，无法区分重复提交。 |

**执行依据与缺口：** `sym-11908` 的 `execute` 提供已解析调用入口；事件未采集被禁记的输入、获准附件、接收 Agent 对象或取消信号，也不证明处理器真正进入。[调用实际入参](../../packages/interaction/commands/src/index.ts#L389-L430)

<a id="event-command-done"></a>
### `command/done` → `command_completion`

**入口核对 · 部分符合。** `command_completion` 随开放操作，说明只分成败，不区分附件拒绝和处理器异常；异常追加失败时可无结算。[投影 4290](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4290)、[投影 787](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L787)，[写入 4447](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4447)，[commands 379](../../packages/interaction/commands/src/index.ts#L379)、[commands 434](../../packages/interaction/commands/src/index.ts#L434)。

**出现位置：** 同来源会话中斜杠命令的结算点，通常晚于 `command_invocation`；不把邻近模型输出当成命令结果。**触发与源码：** [CommandRuntime.execute 的 settle 与 settleThrown](../../packages/interaction/commands/src/index.ts#L379-L442) 写入正常结算、附件拒绝或异常记录；异常分支若追加失败，仍按原异常返回。**处置：** 保留；用原生枚举代替前端生成的 `result` 文案。

**Metadata.description：** 这是命令处理结论。`error` 也可能在附件准入时发生；缺结算只表示未取得记录，不能自动判为成功或失败。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `commandId`（字符串） | **投影建议：** 取结算的 `data.commandId`，仅与相同来源会话的对应命令匹配。 | 标识办完的是哪一次命令。它不改变结果；配对缺失时独立显示结论，不补发起内容。 | **偏差**：开始与结算共用的 `commandId` 未进面板，未按同源编号配对。 |
| Output · `kind`（`success` 或 `error`） | **投影建议：** 保留 `data.kind` 原值；现行将其映为 `result` 文案。 | 区分命令完成与失败，可解释为什么界面接纳结果或展示错误；不是工具、当前轮次或评测的终态。 | **偏差**：`kind=success` 变成成功文案，其余一律写失败；连缺值也会误判，未保留枚举。 |
| Output · `text`（字符串，可缺） | 取处理器结算或异常分支写入的 `data.text` 原文。 | 命令反馈或失败原因，能解释调用拒绝；除非有另一个明确的注入事件，否则文字不进入主循环请求。 | **符合**：非空 `text` 原样输出，含附件拒绝和异常消息；缺值或空串省略。 |
| Output · `sourceEventSeq`（非负整数，可缺） | **投影建议：** 仅成功且源事件给出时照录，验证同来源对应记录；缺失不按时间补配。 | 有些命令从一条已记录的事实返回结论，它让读者查对应证据；不是此命令的结束序号，也未标明其完整副作用。 | **偏差**：成功时可写 `sourceEventSeq`，面板未取；源端仅校验非负安全整数，不核同源对象与因果。[commands 233](../../packages/interaction/commands/src/index.ts#L233)、[commands 383](../../packages/interaction/commands/src/index.ts#L383)。 |

**执行依据与缺口：** `sym-11908` 的 `execute`、`settleThrown` 可定位不同失败边界；`commandId` 可建立开始到已记录结算的联系，不能仅从 `error` 断定调用未进入处理器，或恢复它的全部异常与副作用。与 [DSH 命令记录](DSH/dsh_observation_source_objects.md#L1707-L1708)一样，`sourceEventSeq` 指向域事实而不是第二份命令结果。APUS [先核返回值形状再复制序号](../../packages/interaction/commands/src/index.ts#L232-L248)，这里不检查域事实是否属于本次命令。用于重建写入边时，还须核该引用指向同源的较早提交、匹配命令产生的领域对象及因果身份；只检查序号是整数不够。

<a id="event-feedback-message-delete"></a>
### `feedback/message-delete` → `feedback_message_delete`

**入口核对 · 存在偏差。** `feedback_message_delete` 挂在来源会话根下，说明确指撤回评价；版本冲突或无反馈不写事件，冷写不保证实时上报。唯一标识放错面板。[投影 4441](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4441)、[投影 668](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L668)，[写入 4460](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4460)，[message-feedback 207](../../packages/feedback/message-feedback/src/index.ts#L207)、[message-feedback 261](../../packages/feedback/message-feedback/src/index.ts#L261)。

**出现位置：** 来源会话的消息反馈记录，关联已评价的消息；不是消息删除。**触发与源码：** [MessageFeedbackService.delete](../../packages/feedback/message-feedback/src/index.ts#L201-L220) 检查记录和期望版本，只有确实撤回现存反馈才追加；原本没有反馈不写。冷会话可从持久句柄写入，不保证正在评测的实时事件串包含它。**处置：** 保留；将 `messageId` 放在 Output，去掉重复的 `result` 文案。

**Metadata.description：** 用户撤回的是指定消息上的反馈，不是那条消息；原回答与评测分数不因本记录改写。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `messageId`（字符串） | **投影建议：** 取撤回登记后的 `data.messageId`；用事件来源会话限定消息身份，`data.sessionId` 只用于核对归属。 | 标识撤回作用的消息。在反馈视图可用它取消相应评价显示；不触发主循环或重新生成。 | **偏差**：`messageId` 在 Input，Output 仅拼进 `result`，未用载荷 `sessionId` 复核归属。 |

**执行依据与缺口：** `sym-11325` 的 `delete` 记录有变更的删除边界；回执未保存被删反馈、期望版本或拒绝调用，不能还原删除前的值。

<a id="event-feedback-message-put"></a>
### `feedback/message-put` → `feedback_message_put`

**入口核对 · 部分符合。** `feedback_message_put` 挂在来源会话根下，说明未区分消息与会话反馈。在线和冷写均须目标存在、版本匹配，同值不追加。名称由集合分支生成，命名测试另扫 `key in`。[投影 4119](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4119)、[投影 1024](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1024)，[message-feedback 170](../../packages/feedback/message-feedback/src/index.ts#L170)、[message-feedback 221](../../packages/feedback/message-feedback/src/index.ts#L221)，[test_observation_projection.py 1727](../../../../AutoEval/tests/persistence/test_observation_projection.py#L1727)。

**出现位置：** 来源会话的消息反馈检查区；与实际回答相关，但不是助手生成。**触发与源码：** [MessageFeedbackService.put](../../packages/feedback/message-feedback/src/index.ts#L172-L199) 在期望版本核对通过后写入新反馈；同值不重写。在线和冷会话使用不同写入路径，不以一条通知证明上传成功。**处置：** 保留，补投影反馈对象与版本。

**Metadata.description：** 这里保存对指定消息的新反馈或修订；它属于用户评价，不是基准判分，也不会改写模型回答。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `messageId`（字符串） | **投影建议：** 取提交记录 `data.item.messageId`；以来源会话限定关联。 | 评价归属的消息；不同 ID 对应不同反馈对象，不按最近回答推定。 | **偏差**：`data.item.messageId` 未取，无法从该节点定位被评价的回答。 |
| Output · `rating`（`positive` 或 `negative`） | 取提交的 `data.item.rating` 原值。 | 人的评价方向，改变反馈显示，不改变已生成回答或任务分数。 | **符合**：`data.item.rating` 原样输出 `positive` 或 `negative`，不转换为基准分数。 |
| Output · `note`（字符串，可缺） | 取 `data.item.note` 原文；省略不等于无人反馈。 | 人补充的具体原因，帮助读者理解评价为何产生；本事件不把意见重新发送给模型。 | **符合**：有 `data.item.note` 才输出原文；源端拒绝空白或超长留言。 |
| Output · `category`（字符串枚举，可缺） | 取 `data.item.category`；保留协议枚举，例如 `task-result`、`instruction-following`。 | 用户选择的反馈主题，用于按问题分类，不作为模型置信度或正式错误码。 | **符合**：`data.item.category` 有值才输出，保留七种原生分类，不推断缺省。 |
| Output · `version`（字符串） | **投影建议：** 取 `data.item.version`，保存提交的版本标识，不将其解释为递增数字。 | 反馈并发更新所用的版本；区分同一消息的不同修订，后续更新可能因版本不符而被拒。 | **偏差**：源端新建或修订生成的 `data.item.version` 未输出，不能据此区分同一消息的修订。 |

**执行依据与缺口：** `sym-11325` 的 `put` 产出已记录版本；字段可对照同一消息的有序提交，无法复原被拒请求或并发调用的真实先后。

<a id="event-feedback-record"></a>
### `feedback/record` → `feedback_record`

**入口核对 · 部分符合。** `feedback_record` 挂在来源会话根下，说明与消息评价共用。命令拒绝空正文，但直接记录可两项皆缺，写入器仍建空节点。[投影 4119](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4119)、[投影 1034](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1034)，[写入 3814](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3814)，[command-feedback 58](../../packages/feedback/command-feedback/src/index.ts#L58)、[command-feedback 73](../../packages/feedback/command-feedback/src/index.ts#L73)。

**出现位置：** 来源会话的整体反馈，不挂到某个回答或工具结果下。**触发与源码：** [recordFeedback](../../packages/feedback/command-feedback/src/index.ts#L51-L81) 写入用户提交的会话反馈；外部观测链与它分开。**处置：** 有有效正文或分类时保留；两者均无可展示值时只留源日志，不建空面板。

**Metadata.description：** 这条记录是会话级反馈，按正文和分类查看；它不代表模型成绩、某条消息评价或反馈上报成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `text`（字符串，可缺） | 取追加时存在的 `data.text` 原文；不从命令或聊天记录补正文。 | 用户想反馈的具体问题，供人工回查，反馈记录本身不驱动下一轮。 | **符合**：取源端去首尾空白后的 `text`；空白在追加时省略，不从命令补写。 |
| Output · `category`（字符串枚举，可缺） | 取 `data.category`；未指定不推断类别。 | 对会话体验的主题分类，不代表程序已检测出相应故障。 | **符合**：有 `category` 才原样输出；只有分类也有可读结果。 |

**执行依据与缺口：** `sym-11313` 的 `recordFeedback` 可定位反馈写入；事件不证明外部反馈出口处理成功，也未记录传输状态或全部调用输入。

**命名现状：** `feedback/message-put` 与 `feedback/record` 由转换层用 f-string 拼出 `feedback_message_put`、`feedback_record`，名称随事件键固定，不是动态值；`feedback/message-delete` 走独立分支。三者符合“全小写下划线、只写操作”的规则，且都已在 `_NAMING_SAMPLES` 登记。守卫的 `modelled` 集合由扫描 `placement_for` 源码中的 `key == "..."` 和 `key in {...}` 得到，拼接式分支同样被算作已建模；新增这类事件时仍须补样本，否则 `missing` 断言会失败。

<a id="event-goal-change"></a>
### `goal/change` → `goal_change`

**入口核对 · 部分符合。** `goal_change` 挂在来源会话根下，说明列出七种操作，未解释后态和清除版本。六种快照缺修订与轮次，清除丢身份。[投影 4128](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4128)、[投影 1010](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1010)，[写入 4405](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4405)，[goal 448](../../packages/goal/goal/src/index.ts#L448)、[goal 643](../../packages/goal/goal/src/index.ts#L643)。

**出现位置：** 来源会话的目标状态记录。参考视图没有独立目标变更行；APUS 在会话活动区显示，不把它当成当前步骤的结算。**生产与现状：** [`GoalService.commit`](../../packages/goal/goal/src/index.ts#L636-L656) 追加目标快照或清除记录后发布通知。现行 Output 保留 `operation`、`objective`、`phase`、可选 `blockedReason`；清除分支只写 `cleared: true`。下表中版本、轮次预算和结构化清除身份属于已有源数据、待补投影。

**Metadata.description：** 会话在这里提交一次目标变更：非清除分支可读提交后的目标修订和轮次预算，清除分支可读清除记录的身份。目标完成、清除或暂停都不表示本轮模型已经结算或外部验收已经通过。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · 无 | 原生事件是已提交的后态或清除记录，不含促成变更的完整呼叫参数。 | 不把后态或清除身份复制到 Input 当作触发值。 | **符合**：输入字段表为空，未把已提交快照或清除记录再列为输入。 |
| Output · `operation`（枚举） | 提交时取 `data.operation`：`create`、`edit`、`pause`、`resume`、`complete`、`block`、`clear`。 | 区分创建、修改、继续、暂停、完成、受阻或清除；不由操作名推断后续调用已经发生。 | **符合**：七种 `operation` 均原样输出，含 `clear`；缺值不补。 |
| Output · `objective`、`phase`、`blockedReason`（非清除分支，后者可缺） | 取实际提交的 `data.goal.objective`、`phase`、可用的 `blockedReason`；正文原样，不补默认值。 | 目标文本是后续推进依据，只有满足其他运行条件的活跃状态才可能自动推进；受阻原因说明尚待解决的问题。 | **符合**：从 `goal` 提取 `objective`、`phase` 及存在的 `blockedReason` 对象，保留 `code`、`message`。 |
| Output · `goalVersion`（可选对象，非清除分支） | 待投影：取同一 `data.goal` 的 `id`、`revision` 组成 `{id, revision}`。源记录未提供可靠身份时省略，不按主旨或行号猜。 | 标识本次提交后的目标修订。修订未变时仍可能有新的已接纳轮次；要定位完整状态版本还要核对原生位置及轮次证据。 | **偏差**：未从 `data.goal.id` 和 `data.goal.revision` 组成 `goalVersion`；同文修订不可区分。 |
| Output · `roundsStarted`、`maxGoalRounds`（可选整数，非清除分支） | 待投影：分别取 `data.roundsStarted` 和 `data.goal.maxGoalRounds`；保留真实已启动轮次 `0`，不读现行部署默认值填历史。 | 对比已启动轮次和当时上限，解释后续还有没有轮次额度；不是工具次数或已完成轮次数。 | **偏差**：`roundsStarted` 与 `data.goal.maxGoalRounds` 均未选取，已启动轮次为 `0` 也看不到。 |
| Output · `cleared`（可选对象，清除分支） | 待投影：取原生 `data.cleared` 的 `{id, revision}`。[`GoalService.clear`](../../packages/goal/goal/src/index.ts#L440-L457) 用旧目标 ID 和旧修订加一形成清除记录；该 `revision` **不是被清除快照的修订号**。缺原生身份时不造 `id` 或 `revision`。 | 说明哪个目标已被撤出当前状态，并标识清除动作留下的版本；不表明目标已完成。 | **偏差**：无 `goal` 且操作为 `clear` 时固定写 `cleared=true`；丢失 `id` 和清除修订，例如旧版 `6` 对应的 `7`。 |

**设计反例：** 清除旧修订 `6` 时，若源 `cleared.revision=7`，Output 保留 `7`，不写成旧目标版本；清除分支不带 `goalVersion` 或空目标。两个同正文目标不得合并；源缺轮次值不能补零。

**执行依据与缺口：** 快照和清除记录用来源会话、目标 ID、修订及原生日志位置定位；这是目标业务版本，不代表 `GoalService` 的进程内状态版本。[自动推进生成的消息来源](../../packages/goal/goal-round-driver/src/index.ts#L166-L185)带目标 ID 与修订；只有该消息与当次原生请求精确配对，才把目标版本关联到下游模型输入。进程内激活、被拒的修改和触发参数不由后态恢复；目标已清除但仍有历史消息的请求，按自身派发前缀取证，不以当前目标覆盖。

<a id="event-hook-invoked"></a>
### `hook/invoked` → `hook_invoked`

**入口核对 · 部分符合。** `hook_invoked` 随轮内开放操作，说明以工具前调用为例。对两种协议，投影都误读旧键，输出两个 `None`；会话启动钩子不写此行。[投影 4302](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4302)、[投影 661](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L661)，[写入 4448](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4448)，[events.ts 75](../../packages/hooks/hook-protocol/src/events.ts#L75)。

**出现位置：** 来源轮次中相应处理环节的钩子调用行；不是每次都位于工具之前。**触发与源码：** [appendHookInvoked](../../packages/hooks/hook-protocol/src/events.ts#L70-L83) 为轮次内实际进入的处理器追加记录；会话开始钩子走上下文注入而不在轮次外造此事件。**处置：** 保留；使用原生 `handlerId`、`point`、`matcher`，替换只认 `hookName` 和 `event` 的不适用映射与重复文案。

**Metadata.description：** 这里显示哪个处理器在轮次的哪个环节被调用；调用只是取得处理意见的前提，不表示目标动作已被改写或拒绝。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `point`（字符串） | **投影建议：** 取 `data.point` 原生钩子点，例如 `PreToolUse`；不填同名扩展 `event`。 | 触发点决定处理器可影响的动作边界，例如在工具执行前介入；不是工具调用或处理结论使用的名称。 | **偏差**：源为 `point`，Input 和文案却找 `event`，原生触发点不显示。 |
| Input · `dialect`（`claude-code` 或 `codex`） | 取开始事件的 `data.dialect`。 | 所用桥接协议，影响输出的解析方式。不能据此推断主模型的提供方。 | **符合**：`dialect` 在 Input 原样保留 `claude-code` 或 `codex`。 |
| Input · `matcher`（字符串，可缺） | **投影建议：** 只取源端记录的 `data.matcher`；未提供时不造匹配表达式。 | 调用组的匹配条件，解释为何这次启用该组处理器；没有记录不等于发现完整的匹配或拒绝清单。 | **偏差**：源端可选 `matcher` 有值也未列入 Input。 |
| Output · `handlerId`（字符串） | **投影建议：** 取 `data.handlerId`；同一来源会话内以轮次、`point`、`handlerId` 配对。 | 本次调用与结果共用的身份，可区分同一钩子点的多次启动，不代表处理成功。 | **偏差**：`handlerId` 未输出，文案改读不存在的 `hookName`，缺少同轮、同点的配对身份。 |

**执行依据与缺口：** `sym-11677` 证明调用边界和匹配组；没有完整请求、执行输入或环境。配对按[原生钩子约束](../../packages/hooks/hook-protocol/src/invariant.ts#L20-L80)，不能凭相邻位置猜测。

<a id="event-hook-result"></a>
### `hook/result` → `hook_result`

**入口核对 · 部分符合。** `hook_result` 固定名，计算的决定后缀未使用。随轮内开放操作，只说明处理意见，未展示配对或诊断；原生无 `stopReason`。[投影 4175](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4175)、[投影 923](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L923)，[events.ts 92](../../packages/hooks/hook-protocol/src/events.ts#L92)、[invariant.ts 26](../../packages/hooks/hook-protocol/src/invariant.ts#L26)。

**出现位置：** 同轮次钩子处理器的结算行。**触发与源码：** [appendHookResult](../../packages/hooks/hook-protocol/src/events.ts#L85-L104) 将桥接层解析结果落为一条持久摘要；按同来源、轮次、钩子点和处理器联结开始记录。**处置：** 保留；原生没有旧文所列的 `stopReason`，按原生结论与可得诊断设计。纯运行耗时不在 I/O 单列。

**Metadata.description：** 这里显示单个处理器返回的决定及可得错误诊断；最终是否拦截、改写或允许动作，另看聚合后的步骤、轮次或工具结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `handlerId`（字符串） | **投影建议：** 取结算的 `data.handlerId`，与 `point` 一起保留。 | 标识有结果的是哪一次处理器调用；无法唯一配对时仍保留结论，不宣称有开始节点。 | **偏差**：源端以 `turn`、`point`、`handlerId` 检查配对，Output 未取 `handlerId`。 |
| Output · `point`（字符串） | **投影建议：** 取结算的 `data.point`，不从展示父节点猜。 | 指出这次意见作用在哪个处理阶段；同一决定在不同钩子点不一定产生相同后效。 | **偏差**：未取结算自带的 `point`，同一决定所作用的环节不可辨。 |
| Output · `decision`（字符串） | 取 `data.decision` 原值；源端优先记录解析意见，否则由 `continue=false` 得出 `stop`，再回退为 `pass`。 | 一个处理器的处置意见，例如建议停止；与同批其他决定合并后才可能改变执行方向，`pass` 不等于目标操作已成功。 | **符合**：`decision` 照录：源端优先解析意见，否则 `continue=false` 写 `stop`，其余写 `pass`。 |
| Output · `exitCode`（整数，可缺） | **投影建议：** 有 `data.exitCode` 才照录，包括 `0`。 | 子进程实际留下的退出码，辅助区分处理器自身执行错误和正常返回拒绝；不能替代处理意见。 | **偏差**：原生按是否已定义写 `exitCode`，输出连 `0` 也不取。 |
| Output · `stderrSummary`（字符串，可缺） | **投影建议：** 原样保存 `data.stderrSummary`，它在源端已去首尾空白并按上限截取；投影不再截断，也不称为完整标准错误。 | 帮助读者理解钩子执行诊断，但不能重建完整输出或作为是否阻断的唯一依据。 | **偏差**：源端去空白、按上限截取的 `stderrSummary` 未展示；空白原本就不写。 |

**执行依据与缺口：** `sym-11678` 的 `appendHookResult` 提供持久结论，不包含完整 `HookOutput`、实际改写数据或最终决策。`durationMs` 留在日志，不能用本点的展示起止补造执行耗时。

<a id="event-job-settled"></a>
### `job/settled` → `job_settled`

**入口核对 · 部分符合。** `job_settled` 随开放操作，说明未限定第一个终态。无归属不写，晚到不覆盖；同一步命令文本唯一时，可据此把结算排入工具调用。[投影 4185](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4185)、[投影 580](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L580)，[写入 2009](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2009)、[写入 2147](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2147)，[jobs-local 633](../../packages/jobs/jobs-local/src/index.ts#L633)、[jobs-local 691](../../packages/jobs/jobs-local/src/index.ts#L691)。

**出现位置：** 后台作业所归属的会话，通常不在启动工具的执行区间内；可晚于该工具结果。**触发与源码：** [LocalJobRegistry.settle](../../packages/jobs/jobs-local/src/index.ts#L611-L661) 提交首个终态、通知等待者，再由 [recordSettled](../../packages/jobs/jobs-local/src/index.ts#L691-L706) 向归属会话尽力追加；无归属会话不写，晚到的生产方结果不覆盖首个终态。**处置：** 保留，仅写 Output。

**Metadata.description：** 这里显示后台作业的第一个终态。用作业 ID 确认归属，不能因命令文字相同或日志相邻就把它归给某次工具调用。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `jobId`（字符串） | 已取 `data.jobId`；只有启动证据带同一来源和同一作业 ID 才连线。 | 标识实际终止的后台作业。多个同名作业可分别结算；此字段不等于工具的 `callId`。 | **部分**：[投影 580](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L580) 已输出 `jobId` 及 `owner`，[投影 917](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L917) 不可达；[写入 2028](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2028) 仍可凭命令文本归组，未用同一 `jobId` 核对启动证据。 |
| Output · `label`（字符串） | 取结算快照 `data.label`。 | 供读者认出作业做什么，不用标签充当作业身份。 | **符合**：结算快照的 `label` 原样输出，未替代面板内的 `jobId`。 |
| Output · `kind`（字符串） | 取结算快照 `data.kind`，不改为固定的作业类型列表。 | 区分不同后台能力的处理类别，解释读者应找何种启动和读结果方式。 | **符合**：`kind` 按生产者登记的作业类型输出，不限于命令作业。 |
| Output · `status`（`completed`、`failed` 或 `killed`） | 只取 `settle` 写入的首个终态；不把声明类型中的 `running` 或 `stopping` 当合法结算。 | 说明正常办完、失败或被终止；发出停止请求仍可能因生产方先返回而得到完成或失败。本节点不证明模型已消费结果。 | **部分**：`JobOutcome` 只给三种终态，注册表首个终态生效；投影直接转写 `status`，未排除持久化类型也允许的 `running`、`stopping`。 |
| Output · `detail`（字符串，可缺） | 取源端已组装的 `data.detail`，包括终止分支确有记录的原因；不拼原始 stderr、退出码或内部 `cause`。 | 说明结算细节和失败缘由，不代替实际作业输出。 | **符合**：有 `detail` 才取原文；实际 `killed` 可含终止原因，不另写内部 `cause` 或 `producerReported`。 |
| Output · `finishedAt`（Unix 毫秒整数） | **投影建议：** 取 `data.finishedAt`，与记录追加时间、展示顺序分开。 | 标定作业终态发生时间，不能独立决定异步任务之间的因果先后。 | **偏差**：源端记录 `finishedAt`，输出未取，事件追加时间不能替代终态时刻。 |

**执行依据与缺口：** `sym-11961` 的 `settle`、`recordSettled` 提供一次首终态提交；记录不包含作业对象的所有修改、完整结果值、启动函数参数或等待者后续运行顺序。

<a id="event-permission-preset"></a>
### `permission/preset` → `permission_preset`

**入口核对 · 存在偏差。** `permission_preset` 挂在来源会话根下。首次设置、切换、恢复补记和委派均可写；说明把预设等同于实际权限，策略另行提交。[投影 4206](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4206)、[投影 641](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L641)，[写入 4438](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4438)，[permission-presets 416](../../packages/interaction/permission-presets/src/index.ts#L416)、[permission-presets 428](../../packages/interaction/permission-presets/src/index.ts#L428)，[child-agent.ts 277](../../packages/subagent/subagent/src/child-agent.ts#L277)。

**出现位置：** 会话权限设置；与工具准入、审批和沙箱记录分开。**触发与源码：** [PermissionPresetService.apply、pinInitialPermission](../../packages/interaction/permission-presets/src/index.ts#L392-L455) 在切换身份、首次设值或恢复时补记；[委派覆盖](../../packages/subagent/subagent/src/child-agent.ts#L267-L281) 也可追加。**处置：** 保留，将已记录的身份放入 Output，删除重复的 `result`。

**Metadata.description：** 会话记录了这个权限预设。预设的身份和各项策略分别提交；某次工具是否获准，仍看当时的沙箱、审批和执行记录。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `preset`（字符串） | **投影建议：** 取 `data.preset` 的实际生效或补记身份，不换成界面标签，不从键名生成沙箱和审批设定。 | 预设决定接下来尝试应用哪组策略；身份变化可能导致不同的审批或沙箱行为，但不证明各项调整均已完成。 | **偏差**：`preset` 原值在 Input，Output 仅生成会话按该预设运行的文案。 |

**执行依据与缺口：** `sym-11921` 的 `apply`、`pinInitialPermission` 与 `sym-14642` 提供预设身份来源；事件不携带发起人、作用中的策略全集或精确请求关联，不能推断都是用户点击切换。

<a id="event-plan-mode"></a>
### `plan/mode` → `plan_mode`

**入口核对 · 存在偏差。** `plan_mode` 挂在来源会话根下，轮外立即提交，轮内等获准预步，同值不记。说明和输出把计划提示误写为禁用工具。[投影 4266](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4266)、[投影 712](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L712)，[写入 4442](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4442)，[plan-mode 15](../../packages/plan/plan-mode/src/index.ts#L15)、[plan-mode 419](../../packages/plan/plan-mode/src/index.ts#L419)、[plan-mode 442](../../packages/plan/plan-mode/src/index.ts#L442)。

**出现位置：** 来源会话的计划引导模式切换；开轮时可显示在下一次获准的请求准备前。**触发与源码：** [PlanModeController.set、onBoundary](../../packages/plan/plan-mode/src/index.ts#L403-L454) 在轮次外立即提交，在开轮期间等下一次接受的预步；相同状态不另写。**处置：** 保留；将提交布尔值移到 Output，删除“不执行任何工具”文案。

**Metadata.description：** 这次切换会改变后续请求的计划引导提示；`false` 表示退出，不是没记录。模式本身不改工具目录、沙箱或审批替代规则。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `active`（布尔） | **投影建议：** 取提交后的 `data.active`；显式保留 `false`，不能用待处理意图补值。 | 持久的已提交计划引导状态；开启时请求组装可附加计划提示，关闭则回到默认模式。它不证明任何工具被拒或已执行。 | **偏差**：`active` 布尔值只进 Input，`false` 未被过滤；Output 按真假写文案，缺键也会被写成关闭。 |

**执行依据与缺口：** `sym-12600` 的 `set`、`onBoundary` 可定位提交边界；内存中待处理、抵消的切换不写事件，不能从此节点还原这些过程或切换发起人。

<a id="event-sandbox-mode"></a>
### `sandbox/mode` → `sandbox_mode`

**入口核对 · 存在偏差。** `sandbox_mode` 挂在来源会话根下，说明区分委派。三种覆盖均转为权限断言，尤其将完整访问写成可写任意路径。[投影 4219](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4219)、[投影 689](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L689)，[写入 4439](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4439)，[session-mode.ts 53](../../packages/sandbox/sandbox-policy/src/session-mode.ts#L53)，[child-agent.ts 271](../../packages/subagent/subagent/src/child-agent.ts#L271)。

**出现位置：** 来源会话的沙箱覆盖设置；对子会话展示它自己的委派覆盖。**触发与源码：** [setSandboxMode](../../packages/sandbox/sandbox-policy/src/session-mode.ts#L24-L55) 更新会话覆盖；[appendDelegatedPolicyOverrides](../../packages/subagent/subagent/src/child-agent.ts#L267-L281) 也可写委派来源。**处置：** 保留，将已提交覆盖及来源移至 Output；删除同值文案和“可写任意路径”的过度承诺。

**Metadata.description：** 这里显示会话记录的沙箱覆盖模式；标注委派时，它由委派侧指定。某次工具实际采用的权限仍要看该次执行证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `mode`（`read-only`、`workspace-write` 或 `danger-full-access`） | **投影建议：** 取 `data.mode` 原值，不从当前部署默认值填补。 | 是后续沙箱策略解析的会话覆盖。不同模式可改变执行的读写约束，但不能据此保证任意路径、网络或进程访问权限。 | **偏差**：`mode` 原值只进 Input，Output 以 `result` 概括读写范围，不能代替本次工具权限。 |
| Output · `source`（`delegation`，可缺） | **投影建议：** 只有原生确有 `data.source=delegation` 时写。 | 表示覆盖由委派路径指定；不自动证明父子使用相同模式。缺失不证明本会话用户亲自授权。 | **偏差**：`source=delegation` 仅在 Input 保留，Output 改为 `note`；普通覆盖没有该字段。 |

**执行依据与缺口：** `sym-12768` 和 `sym-14642` 可定位覆盖版本，事件不含最终策略解析出的目录、调用授权条件或有效后端。

<a id="event-schedule-change"></a>
### `schedule/change` → `schedule_change`（仅历史）

**入口核对 · 非当前生产路径。** 旧提醒仅在会话加载时折叠并告警，新投递写 `user/message`。兼容 `schedule_change` 挂在来源会话根下，说明却承诺未来重新触发。[投影 4335](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4335)、[投影 650](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L650)，[写入 4451](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4451)，[schedule 188](../../packages/schedule/schedule/src/index.ts#L188)、[runtime.ts 133](../../../../AutoEval/probes/apus-trajectory-probe/src/runtime.ts#L133)。

**出现位置：** 以旧会话日志回放时的会话活动记录；不是现行宿主排程里一次新建、修改或执行。**触发与源码：** 旧格式由 [foldScheduleEvents](../../packages/schedule/schedule/src/domain.ts#L1211) 读取；[会话加载监听器](../../packages/schedule/schedule/src/index.ts#L188-L205) 检查并警告活动的旧提醒，不自动迁移或运行；现行任务有独立宿主存储，实际注入另看 [schedule 投递](../../packages/schedule/schedule/src/runtime.ts#L112-L131)。**处置：** 历史保留；去掉现行只认识旧扩展枚举的 `result` 和原生没有的 `label`。

**Metadata.description：** 这是一条旧会话的提醒记录：发生了创建、删除或接受历史投递。它不说明今天的宿主任务是否仍活跃，也不代表模型已经执行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `operation`（`create`、`delete` 或 `dispatch`） | **投影建议：** 取旧版 `data.operation` 原值，从当前 Input 迁移。 | 说明旧提醒的变化种类；接受历史投递不等于产生模型步骤或结束运行。 | **偏差**：旧 `create`、`delete`、`dispatch` 在 Input，Output 原词拼入 `result`；翻译表仅识别 `add`、`update`、`cancel`、`remove`。 |
| Output · `schedule`（对象，创建分支） | **投影建议：** 原样保留 `data.schedule` 的 `id`、`kind`、`scheduledAt`、`prompt` 和可选 `title`；`afterSeconds` 只取 `after`，`everySeconds` 只取 `every`。 | 建立旧任务的已保存版本。规则和计划时刻决定当时何时尝试提醒，正文是准备投递的请求；不能用现代规则或主机时间补齐旧记录。 | **偏差**：创建未取 `schedule` 的 `id`、`kind`、`scheduledAt`、`prompt`、可选 `title`，也未取 `afterSeconds` 或 `everySeconds`；另找原生没有的顶层 `label`。 |
| Output · `id`（字符串，删除或接受投递分支） | **投影建议：** 取旧记录 `data.id`，按同一来源会话关联其创建时的 `data.schedule.id`。 | 指明哪个旧任务被删除或接受投递，不等同于现行宿主全局任务 ID。 | **偏差**：删除和接受投递均未取 `id`，无法与同会话的 `data.schedule.id` 对照。 |
| Output · `acceptedAt`（原生日期时间字符串，可缺） | **投影建议：** 只在原生 `dispatch` 明确提供时照录，不拿事件时钟替代。 | 固定间隔旧分支折叠最近到期项的时刻；不是投递确认号，也不是模型运行时刻。 | **偏差**：未取 `acceptedAt`。旧 `every` 投递必须带此时间，单次投递禁止带，见 [domain.ts 1140](../../packages/schedule/schedule/src/domain.ts#L1140)。 |

**执行依据与缺口：** 旧的已持久事件可折叠旧提醒版本；现行代码只读此键。对新运行，真实 `user/message` 中的 `source.kind=schedule` 只说明交付了什么，不补造此节点或主机调度决定。

<a id="event-session-log-deepseek-delivery-accepted"></a>
### `session-log-deepseek/delivery-accepted` → `log_flush`（远端接受汇总）

**入口核对 · 部分符合。** `log_flush` 由写入器直接挂在来源会话根下，说明分清远端与本地，不用 [投影 4104](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4104) 的落盘文案。累计有回执后，后续批次即使无新回执也会再写汇总，仍带计数和区间。[接收 1244](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L1244)，[写入 2789](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2789)、[写入 3192](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3192)、[写入 3979](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3979)。

**出现位置：** 轨迹根下的日志上传检查，显示一组远端接受记录，不给每次回执各建节点。**触发与源码：** 启用日志扩展时，[accept](../../packages/session/session-log-deepseek/src/index.ts#L182-L241) 在端点接受上传后追加确认；不出现时不能认定本地日志未写。**处置：** 保留汇总。AutoEval 本地实现已使用 `operation_name=log_flush` 和同父计数，展示位置跟随节点编号。当前仍按所收集的回执计算最大值与区间，未按会话和格式版本校验；不能将其按下表的新设计解释。设计将 Metadata 中的 `count`、单纯回执数和容易误读的 `grew_to_seq` 区间移出契约。

**Metadata.description：** 这里显示指定会话、指定格式的远端上传确认水位；这不是本地落盘，也不表示中间每个序号都有独立回执或任何评测已通过。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `scope`（对象） | **投影建议：** 从实际验过的 `data.sessionId`、`data.sessionFormatVersion` 生成 `{sessionId, sessionFormatVersion}`；后者缺失按源端的 `0` 口径，仅在可核对当前会话头版本时参与聚合。用来源会话、格式版本分别累积，拒绝跨来源或继承格式混算。 | 解释合计覆盖的是哪个日志世代；不会把另一会话的较大水位误作这里的完成事实。 | **偏差**：`scope` 是固定英文字符串。信封已按来源分流，但未核载荷 `sessionId`、缺省为 `0` 的格式版本及会话头，无法隔离同一来源内的继承回执。[接收 890](../../../../AutoEval/src/autoeval/benchmarks/event_sink.py#L890)，[写入 4005](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4005)。 |
| Output · `accepted_through_seq`（非负整数） | 取有效 `data.throughSeq` 的最大值，含该序号；**投影建议：** 依[acceptedThrough](../../packages/session/session-log-deepseek/src/index.ts#L136-L174) 核对非负安全整数、回执序号严格在其后、会话与格式匹配后再取。没有可核实水位不造值。 | 端点已接受到哪里，源端后来从此水位后的日志组成上传前缀；它不证明已本地持久化或有进程外耗时证据。 | **部分**：`accepted_through_seq` 取整数 `throughSeq` 最大值，含 `0`，无整数则省略；未核非负、安全范围、早于回执、会话及版本。[写入 3200](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3200)、[写入 4008](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4008)，[session-log-deepseek 153](../../packages/session/session-log-deepseek/src/index.ts#L153)。 |
| Metadata · `last_receipt_time_ms`（整数，可缺） | 取汇总所见最后一条带有效源时间的回执原始毫秒值，不写成该汇总的单条 `source_time_ms`。 | 便于回查确认时间；不参与界面排序或估算上传耗时。 | **符合**：`last_receipt_time_ms` 取遍历中最后一个整数 `time`，无值省略，不冒用 `source_time_ms`。展示时刻另受已有节点下限约束，不按该字段重排。[写入 3193](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3193)、[写入 3994](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3994)、[写入 4014](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4014)。 |
| Metadata · `source_receipt_seqs`（整数列表） | **投影建议：** 只列本汇总实际采用的同来源确认事件序号，按原生顺序记录。共用 `event_key`，汇总有自己的 `session_seq`；不把最后一个回执冒充单一 `source_session_seq` 或 `source_time_ms`。 | 指向形成水位的确认事件，便于区分可核对的聚合结果和不可核实的旧实现；不参与 Agent 决策。 | **偏差**：未保存 `source_receipt_seqs`，只累计次数和水位。未冒用单条 `source_session_seq`，但无法反查实际成员。 |

**执行依据与缺口：** `sym-13737` 的 `acceptedThrough` 折叠格式世代内的接受水位；[现行聚合](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3979-L4014) 不足以证明同版同会话，也没有上传尝试的完整参数、结果和未获确认的尝试链。

<a id="event-session-end-seed"></a>
### `session/end-seed` → `session_seed`

**入口核对 · 存在偏差。** `session_seed` 挂在来源会话根下，说明泛称父会话继承。新建继承切点有标记，恢复可带非空历史却追加普通边界，后者被误说成空历史。[投影 4347](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4347)、[投影 718](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L718)，[写入 4452](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4452)，[session 647](../../packages/core/session/src/index.ts#L647)。

**出现位置：** 来源会话的历史继承或恢复分界；不是新用户轮次。**触发与源码：** [Session 构造](../../packages/core/session/src/index.ts#L614-L650) 校验并纳入历史，给新建的历史子会话留下带标记的切点；其他带种子的恢复或重放路径视末尾是否已有边界追加普通标记。**处置：** 保留，将说明改为已确认的边界类型，删除“无标记即空历史”。

**Metadata.description：** 这条记录标明种子历史在何处结束；`inherited_cut` 指带标记的继承切点，`seed_boundary` 只说明存在普通边界，不声明历史为空。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `boundary`（`inherited_cut` 或 `seed_boundary`） | **投影建议：** 仅由此已存在事件确定：`data.inherited=true` 写 `inherited_cut`，原生键不存在写 `seed_boundary`；不制造没有事件的边界。 | 读者可区分继承切点与普通种子边界，不把恢复出来的内容当成这次新执行，也不凭它补父会话身份。 | **偏差**：有标记时 Input 写 `inherited=true`，无标记时省略；Output 都是 `result`，没有两类 `boundary`，无事件不建点。 |

**执行依据与缺口：** `sym-08868` 的 `constructor` 可定位 `firstLiveSeq` 和继承切点计算；事件只作已提交边界，不保存构造函数的所有入参、种子模式、整段前缀和父会话运行时状态。

<a id="event-environment-change"></a>
### `environment/change` → `environment_change`

**入口核对 · 部分符合。** 新版 DSH 记录会话从此跟随哪个已保存环境；事件只携带环境 ID，不包含目录、授权或模型上下文正文。当前 AutoEval 未登记该键，走 `_write_unmodelled` 回退。定义和写入点见 [会话环境插件](../../../Deepseek-Harness/packages/session/session-environment/src/index.ts#L26-L39)及 [轮首记录](../../../Deepseek-Harness/packages/session/session-environment/src/index.ts#L160-L177)、[README](../../../Deepseek-Harness/packages/session/session-environment/README.md#L58)。

**出现位置：** 来源会话的环境设置记录，位于记录它的轮次开始前或设置写入点；没有该事件表示会话不跟随环境。**触发与源码：** 轮开始时插件从工作区注册表解析默认环境，或对新子代理读取存活创建者日志中的环境，若日志尚无记录则追加 `{id}`；fork 继承复制事件，无写入者删除已记录环境；[Host 专用环境投影](../../../Deepseek-Harness/packages/session/session-environment/src/index.ts#L80-L86)仅折出 `{id}` 或空值。**处置：** 保留为独立环境身份记录；环境目录、沙箱 `workspace-write` 授权和模型上下文中的目录列表由注册表与运行期授予提供，均不写入事件。

**Metadata.description：** 会话从此指向一个已保存环境；这解释后续目录列表与授权取自哪个环境，不表示目录存在、已被授予写权限或已进入模型提示。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · 无 | 事件仅保存提交后的环境身份；首次默认解析、子代理继承创建者、显式设置、调用者及配置参数不在事件。 | 不从事件推断环境由谁选择或从哪条规则得到；空历史不证明工作区没有环境。 | **偏差**：回退节点把整份 `data` 放 Input，没有显式输入字段或触发条件。 |
| Output · `environmentId`（字符串） | 取 `data.id` 原值；末条事件决定此后的环境，无写入者删除。 | 说明会话当前跟随的已保存环境身份；目录清单和写权限另由工作区注册表与运行时决定，环境 ID 不是目录路径。 | **部分**：回退节点保留 `id`，但节点名为 `environment/change`，无固定 `environment_change` 名称与 `environmentId` 字段。 |
| Metadata · 事件键、来源序号与时间 | 取原生 `seq/time`；轮首自动写入的时点是首次记录时刻，不是环境创建时间；fork 继承记录按来源保留。 | 用于确定路径从哪一步开始指向该环境；不能把自动写入当成用户变更或把继承事件重算为本次新建。 | **符合**：回退节点保留源序号、源时间与 `event_key`。 |

**执行依据与缺口：** 环境 ID 与日志位置可定位生效切点；目录可用性、不存在的目录、实际授权及模型上下文目录文本须由工作区注册表、沙箱策略和请求上下文另证。

<a id="event-session-flushed"></a>
### `session/flushed` → `log_flush`（本地持久化）

**入口核对 · 部分符合。** 本地 `log_flush` 挂在来源会话根下，说明区分上传；首道屏障有参与且覆盖非负才写，未说明第二道保存回执仍可失败，普通投影也未复核来源。[投影 4088](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4088)、[投影 1295](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1295)，[写入 3451](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3451)，[server.ts 2453](../../packages/sdk/server/src/server.ts#L2453)。

**出现位置：** 归属会话末段的持久化检查；不按事件到达时间挂进已结束的模型步骤。**触发与源码：** [HarnessSdkJsonRpcServer.drainSettled](../../packages/sdk/server/src/server.ts#L2436-L2475) 等待派发和记忆结算，固定覆盖序号，首次存储屏障返回参与成功且覆盖非负后才追加；再执行存储屏障保存确认事件本身。**处置：** 保留。与远端汇总同基础名，用 `event_key` 和说明区分，而非以同层编号区分语义。

**Metadata.description：** SDK 等待结算后执行本地存储屏障。`persisted_through_seq` 是这次确认涵盖的最后一条事件，不是远端接受水位、确认记录自身的序号或整条评测完成。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `persisted_through_seq`（非负整数） | 取第一次屏障前固定的 `data.throughSeq`，包含该序号；以 `data.sessionId` 核对来源，不把等待时新增事件或回执自身纳入。 | SDK 报告的本地持久覆盖位置；判断日志重启可回放范围时至少先核对这个水位。已收到回执不等于确认记录本身经第二次屏障已写妥，也不能证明底层所有部署均有实际写入者。 | **部分**：整数 `throughSeq` 改名为 `persisted_through_seq`，保留 `0`；未核非负和 `sessionId`。[写入 2633](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2633) 的来源与序号检查只用于重放收尾，不约束普通面板。 |

**执行依据与缺口：** `sym-13107` 的 `drainSettled` 已留下第一道屏障的报告边界，不包含实际磁盘读回、第二道屏障的独立结果或内部等待器版本。源码中 `true` 表示有回调完成，真实写入仍取决于部署中该会话的存储参与方。

<a id="event-session-title"></a>
### `session/title` → `session_title`

**入口核对 · 部分符合。** `session_title` 挂在来源会话根下，说明列出人工、回退与提供方，却暗示另有对应模型请求。过时或无效建议不提交；已提交记录无唯一请求配对键。[投影 2936](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2936)、[投影 1640](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1640)，[写入 4597](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4597)，[session-title 412](../../packages/session/session-title/src/index.ts#L412)、[session-title 605](../../packages/session/session-title/src/index.ts#L605)、[session-title 790](../../packages/session/session-title/src/index.ts#L790)、[session-title 819](../../packages/session/session-title/src/index.ts#L819)。

**出现位置：** 来源会话标题的提交记录，独立于主回答。**触发与源码：** [用户改名](../../packages/session/session-title/src/index.ts#L401-L419)、[当前提供方的结果获采纳](../../packages/session/session-title/src/index.ts#L587-L620) 或[回退标题写入](../../packages/session/session-title/src/index.ts#L781-L825) 均可提交；过时或不合格的建议不当作已生效标题。**处置：** 保留；已有 `messageRefs` 解析建议严格限定同来源、较早的已验证用户消息。

**Metadata.description：** 这里显示会话实际采用的标题和来源。来源可为人工改名、内置回退或标题提供方；与相邻辅助请求不一定是同一次操作。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `messageRefs`（有序对象列表，可缺） | 有非空 `data.messageSeqs` 时按顺序投影。每项含 `sourceSeq`；可定位时含实际 `messageId`、`role`、`sourceKind` 和经过消息块规则的 `text`。**投影建议：** 验证同源、较早且符合标题服务的用户消息选择，不把任意一条序号相同的事件当输入；无法解析留 `status: unresolved`。 | 标明提交标题关联的消息内容，读者不用仅靠 ID 猜测。这是标题采用依据，不是辅助模型收到的逐字输入；人工改名没有源消息引用时不提供。 | **部分**：非空 `messageSeqs` 按序查本来源索引，补身份、角色、来源与消息块，无可读块标 `unresolved`。未验较早、真人 `user/message` 或有效文本，角色可默认成 `user`，附件还可带 `bytes`。[写入 1047](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1047)、[写入 2834](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2834)、[写入 3540](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3540)，[投影 2637](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2637)。 |
| Output · `title`（字符串） | 取提交后的 `data.title`，保留已接纳文本，不用原始模型返回或现行标题回填过去。 | 生效的会话显示名称；改变导航列表和历史辨认，不改变主模型已见的消息。 | **符合**：`title` 取当次已采纳的规范化文本，未拿候选、后来标题或模型原文替换。 |
| Output · `source`（按 `kind` 区分的对象） | 原样保留 `data.source.kind`：`user`、`fallback` 或 `provider`；后者另取同对象的 `provider` 和可选 `model`（`provider`、`model`）。 | 解释标题如何产生；标题提供方与实际用的模型路由是两层信息，不能从提供方名推断主回答的模型。 | **符合**：完整保留 `source`：`user`、`fallback` 及 `provider` 分支的提供方与可选嵌套模型路由。 |

**执行依据与缺口：** `sym-13980` 的 `rename`、`runProvider`、`appendFallback`、`ensureFallback` 都能改变当前标题；字段可重建已提交标题版本，不能判定哪个辅助请求产出当前值，因为原生未给唯一请求配对键。

<a id="event-session-title-llm-request"></a>
### `session/title-llm-request` → `session_title_request`

**入口核对 · 存在偏差。** `session_title_request` 在来源会话根下，说明把组装说成调用。追加后仍可取消；只读原生没有的 `body`，输出固定提示。无流时节点仍入栈，后续明细可误挂其下。[投影 4149](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4149)、[投影 1136](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1136)，[写入 4417](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4417)、[写入 3935](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3935)，[session-title-llm 293](../../packages/session/session-title-llm/src/index.ts#L293)。

**出现位置：** 会话级标题辅助请求，不是主回答的 Step，也不计入主调用请求视图。**生产与现状：** [generateSessionTitleWithLlm](../../packages/session/session-title-llm/src/index.ts#L260-L305) 检查输入与路由、组装参数后先追加请求记录，再查取消和读取流。原生 `data` 有 `titleProvider`、`messageSeqs`、`route`、`system`、`messages`、`maxTokens`，没有 `body`；现行写入器读 `body`，因此 Input 为空，Output 只有固定的“仅记录请求”说明。**处置：** 保留；目标字段如下，取消或流读取失败可能没有标题，仍不能据此推断派发或返回。

**Metadata.description：** 这是生成会话标题时组装的辅助请求，不是已发出或已返回的确认。标题实际提交另看 `session_title`；未提交也可能是取消、返回无效或建议过时。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · `titleProvider`（字符串） | 待投影：取组装时的 `data.titleProvider`。 | 选择标题生成逻辑的注册身份，不等于请求选中的模型提供方；不同标题提供方可选不同来源消息。 | **偏差**：未取 `titleProvider`，看不到本次选用的标题提供方。 |
| Input · `messageSeqs`（整数列表） | 待投影：按 `data.messageSeqs` 的输入顺序保留已选择消息的同源引用，与 `messages` 共同显示，不再另取原消息副本。 | 说明合成的标题请求由哪些已保存消息组成；这些序号不是辅助模型输入正文、展示次序或请求 ID。 | **偏差**：源端按选择顺序保存 `messageSeqs`，请求 Input 未取；标题提交的引用不替代本次请求。 |
| Input · `route`（`{provider, model}`） | 待投影：两项均取 `data.route`；不回填主循环路由，且只有实据才设置调用结束或用量。 | 实际组装请求选择的辅助模型路由，决定请求送往哪个模型实现；它不保证路由已响应。 | **偏差**：未取 `data.route.provider`、`data.route.model`；即使标题另选路由，生成节点也可沿用此前顶层 `model`。`response_recorded=false` 不证明未响应。[写入 2995](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2995)、[写入 3673](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3673)。 |
| Input · `system`（字符串） | 待投影：取辅助请求 `data.system` 原文，不替换为主循环系统提示。 | 标题生成用的独立约束，改变输出格式与文字选择，不改变任务回答的提示词。 | **偏差**：未取标题专用 `system` 原文，也未从主请求补写。 |
| Input · `messages`（有序消息列表） | 待投影：按 `data.messages` 原顺序采集 `role`、`content` 与 `source.kind`。本生产者构造 `dsh-session-title-llm`，不给 `messages[].source.entrypoint` 填用户渠道；正文为构造的标题上下文，文本全量，非文本只保留允许的类型与标识。 | 是标题模型准备收到的内容，与原始用户消息引用的粒度不同；不可把合成消息误记为用户发起的新轮次。 | **偏差**：未投影 `messages`。源端构造一条 `user` 角色消息，正文是选定消息的封装文本，`source.kind=dsh-session-title-llm`，没有真人 `entrypoint`。 |
| Input · `maxTokens`（正整数） | 待投影：取已绑定至本次辅助请求的 `data.maxTokens`；不填部署默认或把它写为实际消耗。 | 这次生成的输出上界，解释允许产生的长度范围；它不证明已经产生任何 token。 | **偏差**：未取本次实际绑定的 `maxTokens`；原值来自 `maxOutputTokens`，不是实际消耗。 |

**执行依据与缺口：** 现行读取的 `body` 不是该事件的原生字段，六个原生字段尚未呈现。`sym-13966` 提供日志中的 `GenerateOptions` 可序列化子集；没有完整调用输入（如取消信号）、逐字原始返回或与标题提交的一对一关联，不得补首 token 时间或推断耗时。

<a id="event-skill-loaded"></a>
### `skill/loaded` → `skill_loaded`

**入口核对 · 部分符合。** `skill_loaded` 首个分支挂在来源会话根下，后一个不可达。命中并验证定义且有会话才尝试追加，说明却认定已进请求；未命中或名称不符不记。[投影 2954](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L2954)、[投影 3121](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3121)、[投影 1622](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1622)，[写入 4402](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4402)，[skill 555](../../packages/skill/skill/src/index.ts#L555)、[skill 584](../../packages/skill/skill/src/index.ts#L584)。

**出现位置：** 来源会话获取技能定义的检查点；与技能候选目录、选择及发给模型的注入分开。**触发与源码：** [SkillRegistry.get 与 recordLoaded](../../packages/skill/skill/src/index.ts#L548-L598) 检索并校验成功、可定位查询会话时尽力追加；未命中、名称不一致或无来源会话不见此回执。**处置：** 保留；更正当前“已加入本次请求”的说明，并把同属返回定义的字段归到 Output。

**Metadata.description：** 来源会话已经取得并校验一份技能定义；实际正文是否进了后续请求，要核对对应工具结果、注入消息或已配对请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `name`（字符串） | 取验证后追加的 `data.name`，不使用未命中的请求名。 | 返回定义的实际注册名，帮助读者定位后续用途；加载不等于系统已选它行动或模型已读正文。 | **符合**：Output 取已通过校验且与候选同名的 `name`，不是未命中的查询词。 |
| Output · `provider`（字符串） | **投影建议：** 从 Input 迁移，取已校验的 `data.provider`。 | 返回该技能定义的提供者；同名技能可能来自不同候选层。提供者名不是模型提供者。 | **偏差**：`provider` 来自已返回定义，但放在 Input，Output 只选 `name`。 |
| Output · `source`（字符串） | **投影建议：** 从 Input 迁移，取已校验的 `data.source` 原始发现来源。 | 指出这份技能在哪一层被发现，便于解释具体来源覆盖；它不是聊天消息的 `source` 对象。 | **偏差**：定义的发现来源字符串 `source` 在 Input，不在 Output；`cached` 不代表正文命中缓存。 |

**执行依据与缺口：** `sym-14264` 的 `get`、`recordLoaded` 留下定义身份，不保存完整查找选项、技能正文或缓存状态变化；`cached` 只表示目录发现缓存，不是正文是否从缓存返回，`loadedAt` 单独不代表调用时长。

<a id="event-todo-write"></a>
### `todo/write` → `todo_write`

**入口核对 · 存在偏差。** `todo_write` 随开放操作，说明未区分整表替换与清空。校验失败或无所属会话不写；成功只输出计数。原生日志可另由工具体的 `sessionWriteSeqs` 追溯，投影不据此配对。[投影 4313](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4313)、[投影 858](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L858)、[投影 138](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L138)，[写入 4449](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4449)、[写入 4469](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4469)，[tool-todo 193](../../packages/todo/tool-todo/src/index.ts#L193)。

**出现位置：** 所属轮次或会话中的待办状态更新，不等同于工具调用完成。**触发与源码：** [待办工具处理器](../../packages/todo/tool-todo/src/index.ts#L193-L208) 规范化、校验参数并确认有归属会话后，提交完整替换列表。**处置：** 保留；从现行 Input 迁至 Output，去掉仅复述数量的 `result`，为 `todos: []` 登记业务空值。

**Metadata.description：** 这里显示一次提交后的完整待办清单。空列表是主动清空，缺字段不是；待办项标为完成也不是对工具或任务的独立验收。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `todos`（有序对象列表） | **投影建议：** 取提交后的 `data.todos`；逐项保留正文 `content` 和 `status`（`pending`、`in_progress` 或 `completed`），不改序，不当作增量；空数组需在 `_EMPTY_IS_A_FACT` 登记后保留。 | 是会话待办对象的新版本；任务文字与进展能解释读者看到的计划变化，不强制模型下一次执行特定工具。`[]` 替换为无待办，字段缺失不产生可确认版本。 | **偏差**：非空 `todos` 在 Input 按序保留 `content` 和 `status`；`[]` 被 [写入 4619](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4619) 过滤，仅剩零项文案。缺字段则无计数，均无结构化 Output 清单。 |

**执行依据与缺口：** 处理器使用 `sym-15466`（`toTodoList`）规范化输入并写后态；原生没有 `callId`、未记录规范化前完整调用对象或宿主视图的每次临时重置，不能把相邻工具行当作精确因果边。开启[工具体证据](#event-tool-body-execution)时可按 `sessionWriteSeqs` 反查实际提交。

<a id="event-user-question-answered"></a>
### `user-question/answered` → `user_question_answered`

**入口核对 · 部分符合。** `user_question_answered` 随开放操作。收到答复后才尝试记录；无 Agent、评测拒绝或取消报错无回执。说明称记录作答者，实际无法归因，原生无答案正文。[投影 3473](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L3473)、[投影 1634](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L1634)，[user-questions 114](../../packages/interaction/user-questions/src/index.ts#L114)、[user-questions 157](../../packages/interaction/user-questions/src/index.ts#L157)、[user-questions 178](../../packages/interaction/user-questions/src/index.ts#L178)。

**出现位置：** 来源轮次内的人机问答回执；在有已知调用身份时关联相应工具，不替代工具结果。**触发与源码：** [UserQuestionService.ask 与 recordAnswered](../../packages/interaction/user-questions/src/index.ts#L134-L177) 取得答复后尽力记录；无 Agent 的询问无会话回执，取消或拒绝分支也不补答复。**处置：** 保留；APUS 原生不提供 `answer` 或 `answers[]`，去掉将 DSH 或同名扩展载荷当 APUS 正文的说明。

**Metadata.description：** 问答服务已收到答复；`unattributed` 表示没有可核实的应答者身份，不表示答复为空。能按调用关联到结果时，去相应工具行看答复。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `answeredBy`（`unattributed`） | 照录原生 `data.answeredBy`；不根据 UI、最近消息或工具名猜身份。 | 说明回执的归因限制；它不代表模型或任何特定用户已读取答复。 | **符合**：Output 照录 `answeredBy=unattributed`；投影表兼容的 `answer` 不是 APUS 回执字段。 |
| Output · `callId`（字符串，可缺） | **投影建议：** 源端携带才取 `data.callId`，仅关联该来源会话中确切的调用与结果，不复制答复。 | 说明这次答复归属的工具调用，读者可检查继续执行所依据的内容；没有关联时不能从回执重建答案。 | **偏差**：有 `callId` 可用于批内重排，未进 Output；问答工具传顶层编号，计划审批只传嵌套意图编号，回执可缺。[写入 1978](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L1978)、[写入 2147](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2147)，[tool-ask-user 89](../../packages/interaction/tool-ask-user/src/index.ts#L89)，[plan-mode 320](../../packages/plan/plan-mode/src/index.ts#L320)。 |

**执行依据与缺口：** `sym-11952` 的 `ask` 实际返回答复对象，`recordAnswered` 只追加最小回执。仅有此节点不能恢复原问题、返回值、应答者或模型是否实际消费。

<a id="event-action-cards-decision"></a>
### `action-cards/decision` → `action_card_decision`

**入口核对 · 部分符合。** 新版 DSH 用该事件保存用户操作卡片后的决定或后台进度；它不是工具审批、不是工具执行结果。当前 AutoEval 未登记该键，走 `_write_unmodelled` 回退。字段与生命周期来自 [类型](../../../Deepseek-Harness/packages/interaction/action-cards/src/types.ts#L8-L71)、[服务](../../../Deepseek-Harness/packages/interaction/action-cards/src/index.ts#L170-L198)和 [卡片投影](../../../Deepseek-Harness/packages/interaction/action-cards/src/projection.ts#L80-L128)。

**出现位置：** 挂在含卡片提案的助手回答所属轮下；提案来自本轮第一条非中断助手消息中的有效 `action-card` 代码块，卡片身份取该助手消息 ID；子代理与被 fork 继承的旧事件不产生新提案。**触发与源码：** `dismiss` 由服务记录共享 `phase=dismissed`，其他动作由注册 kind 的 `act/reconcile` 经 `ActionCards` 的 `record` 方法 写入；同一 `cardId` 以最后事件覆盖前值。用户动作后，下一主请求前由 `agent/pre-step` 前插一条状态通知 `user/message`：`source.kind=action-cards`、`through=<最晚待报决定序号>`、`form=notice`、`summary=Action card status updated`，正文含过滤后的 JSON 状态；投影随后清除待报集合。**处置：** 保留为独立用户决定入口；不并入 `approval/decided` 或 `tool/pre-execute-decision`。

**Metadata.description：** 某张操作卡片被用户关闭或由对应动作种类记录到新阶段；决定本身不是后台操作成功或模型已读取通知。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · 无正式输入（目标补卡片与动作身份） | 事件仅保存记录后的决定；提案标题/详情、用户动作 verb、拒绝原因、调用入口与 kind 注册状态不在本事件。 | 不从 `cardId` 反推提案内容或用户选择了哪个 verb；决定不等于外部资源已经创建完成。 | **偏差**：回退节点把整份 `data` 放 Input，未与提案 `assistant/message` 或旧插件记录关联。 |
| Output · `cardId`、`action`（字符串） | 取 `data.cardId`（提案助手消息 ID，也是卡片身份）与 `data.action`（已注册动作种类名）；同卡片后续决定覆盖前值。 | 把决定挂回原助手回答下的卡片并识别动作种类；不是工具调用号、审批 ID 或会话 ID。 | **部分**：回退节点保留两字段，但没有固定 `action_card_decision` 名称和按卡片取最新的覆盖关系。 |
| Output · `phase`（字符串） | 取 `data.phase`：共享 `dismissed` 或 kind 定义阶段；`openPhases` 决定仍可操作阶段；kind 可经历史 `plugin:action-cards/decision` 记录处置。 | 说明卡片被关闭或推进到哪一步；不表示外部资源或后台任务完成；未识别 kind 的卡片仍可共享 `dismiss`。 | **部分**：回退节点保留 `phase`，但未标示可操作阶段、旧插件记录来源或后续通知覆盖。 |
| Output · `data?`（对象，kind 定义字段） | 仅源存在时保留该决定的 kind 字段（如所选位置、已建包）；字段集合和校验由 kind 定义，状态通知只带 `statusFields` 指定字段。 | 提供该决定的具体业务参数；它仍是决定记录，不是底层操作的原始返回或成功回执。 | **部分**：回退节点保留对象，但不区分 kind 字段、过滤规则或业务参数含义。 |
| Metadata · 来源序号、时间与状态通知关联 | 取源 `seq/time`；通知 `user/message` 的 `through` 指向被覆盖的最晚决定序号，`source.form=notice`、`summary=Action card status updated`；`through` 到达后待报集合移除。 | 区分决定已写入与实际进入下一请求的模型可见状态；`through` 不是卡片序号，也不证明模型已消费或后台工作完成。 | **缺采集**：决定事件自身无通知注入记录；`through` 只在被投影的 `user/message` 上，须跨事件按 `cardId/action/phase/data` 关联。 |

**执行依据与缺口：** `cardId`、`through` 与 `source.kind=action-cards` 可核对决定和通知；提案完整详情、verb 实参、拒绝、后台任务身份与外部结果需另查消息、工具记录或业务日志。

<a id="event-job-registered"></a>
### `job/registered` → `job_registered`

**入口核对 · 部分符合。** `job_registered` 说明区分登记与结算，启动器抛错、无归属或追加失败可缺记录。未指定会话级位置，无调用引用也可挂最近开放工具；探针不补。[投影 4324](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4324)、[投影 656](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L656)，[写入 2152](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L2152)、[写入 3466](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L3466)，[jobs-local 294](../../packages/jobs/jobs-local/src/index.ts#L294)、[jobs-local 332](../../packages/jobs/jobs-local/src/index.ts#L332)、[jobs-local 666](../../packages/jobs/jobs-local/src/index.ts#L666)。

**出现位置：** 有明确归属的会话中，作业登记成功后的受理节点。**触发与源码：** [本地作业注册表](../../packages/jobs/jobs-local/src/index.ts#L315-L333) 提交到注册表并发布原有实时通知后，尝试向所属会话追加可忽略的 `job/registered`。启动器抛错或没有所属 Agent 时不追加。探针采集仍只用于审计，不重复投影。**处置：** 在原有 122 个键之外新增一个原生键，复用现有 `job_registered` 投影；仅本机验证，未核实部署。

**Metadata.description：** 后台作业已由注册表受理；用来源会话和 `jobId` 对照结算。受理并不说明底层任务已启动、已经完成或成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Output · `jobId`（字符串） | 取注册表分配的原生标识；用其所属来源会话限定。 | 关联这个受理事实与同一作业的结算；不是触发工具的调用号。 | **符合**：非空 `jobId` 在 Output 保留，可按来源对照作业结算；没有 `toolCall` 或 `startedAt`。 |
| Output · `owner`（字符串） | 取已确认的所属 Agent 标识，不从相邻会话猜测。 | 说明作业受哪个 Agent 管理；不证明哪次模型调用触发了作业。 | **符合**：取作业所有者对象的 `id` 写入 `owner`；无归属时源端不追加。 |
| Output · `kind`、`label`（字符串） | 取注册提交时的作业种类和生产者标签，不复制到 Input。 | 用于区分等待中的作业，不显示合成的进度或结果。 | **符合**：`kind`、`label` 经过非空检查，均只进 Output；不合成进度或执行结果。[写入 4450](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4450)。 |

**执行依据与缺口：** 记录追加是观察行为，不改变作业结果。Session 不接受重入追加时可能只有后续结算，没有受理日志；不可用结算倒推出此前发生的受理记录。与 [DSH 作业登记](DSH/dsh_observation_source_objects.md#L1723-L1724)不同，[APUS 登记载荷](../../packages/jobs/jobs-local/src/index.ts#L665-L679)没有 `startedAt` 或 `toolCall`。`source_time_ms` 只是登记事件时间，不能冒充底层启动时刻；没有确切创建引用，不挂到最近工具下，也不画该工具创建作业的调用边。

<a id="event-workspace-root-change"></a>
### `workspace-root/change` → `workspace_root_change`

**入口核对 · 部分符合。** 新版 DSH 记录会话目录的移动、执行主机的选择或两者的组合；旧 `working-directory/change` 已废弃且无写入者。当前 AutoEval 未登记该键，走 `_write_unmodelled` 回退；仅旧 `working-directory/change` 保留兼容分支。定义与提交点见 [工作目录服务](../../../Deepseek-Harness/packages/session/working-directory/src/index.ts#L74-L97)及 [`set`/`setHost`/`commit`](../../../Deepseek-Harness/packages/session/working-directory/src/index.ts#L237-L330)。

**出现位置：** 会话设置中的目录/执行主机变更；不可变会话头仍保留原始项目目录。**触发与源码：** 服务在真实目录移动或主机选择变化时追加 `{cwd, host?}`；`host` 缺失（含显式 `null` 或本地移动）表示选择本地主机；仅目录未变的主机选择保留原拼写且不发目录通知，真实移动写规范化绝对路径；相同选择不追加。**处置：** 保留为目录与执行主机状态入口；目录通知由单独的 `user/message`（`source.kind=working-directory`）承担，目录读取器按本地 `cwd` 读取并忽略 `host` 的 `cwd`，工具调用则按所选主机与主机侧 `cwd` 解析相对路径。

**Metadata.description：** 会话从这条事件起使用这个本地目录，并可选地让 Agent 的后续工具调用指向一个非本地执行主机及其目录；它不证明主机可达、目录存在或模型已收到通知。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 | 当前实现与判定 |
|---|---|---|---|
| Input · 无（触发参数未保存） | 事件只保存提交后的目录与可选主机；`set`、`setHost`、`ensure` 恢复、首建确认、调用方与访问监听结果不在事件。 | 不能从事件推断切换来自用户、模型、恢复还是启动；只改主机、目录不变时没有目录通知，不等于未发生移动。 | **偏差**：回退节点把整份 `data` 放 Input，未提供固定输入字段或触发路径。 |
| Output · `cwd`（字符串） | 取 `data.cwd` 的绝对本地目录；真实移动取规范化路径，不移动的主机选择保留当前已记录拼写；工作目录投影以 `header.cwd` 为初值，收到事件后更新为该值。 | 表示此事件后本地目录；会话头原始项目目录是另一事实，不代表该目录存在或已被读取；非本地主机下工具相对路径按 `host` 的 `cwd` 解析。 | **部分**：回退节点保留 `cwd`，但没有固定节点名、与旧兼容键的区分或本地/主机目录语义。 |
| Output · `host?`（对象：`id`、`cwd`） | 取 `data.host` 原样（非本地执行主机句柄与主机侧绝对目录）；缺失表示本地主机；服务不核主机是否注册或会话是否有权使用，由调用方决定；主机投影折叠为 `{id,cwd}` 或 `null`。 | 说明后续工具调用选择哪个执行主机及其目录；不证明主机在线、已授权或路径可读；缺失不是保留旧主机。 | **部分**：回退节点保留对象，但未把 `id/cwd` 分列或标示其非本地执行/相对路径解析含义。 |
| Metadata · 来源序号与时间 | 取原生 `seq/time`；每次真实移动、主机选择或两者组合各追加一条；相同选择不写，`working-directory/change` 的旧读取不产生新记录。 | 用于按序折叠当前目录与主机及计算继承切点；单条记录不证明目录权限、工具执行成功或模型上下文已包含目录。 | **符合**：回退节点保留源序号、源时间与 `event_key`。 |

**执行依据与缺口：** `cwd`、`host` 与事件序号可定位目录/主机状态版本；实际目录检查、访问监听拒绝、提示文本投递和主机连通性须另查服务结果、`user/message` 与工具记录。

<a id="event-working-directory-change"></a>
### `working-directory/change` → `working_directory_change`（通用投影预留）

**入口核对 · 非当前生产路径。** APUS 注册表、持久化根及探针白名单均无此键。显式兼容事件才在来源根建 `working_directory_change`，说明为目录切换，Input 取 `directory`、`previous`，`result` 复述目标，不从初始目录派生。[投影 4278](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4278)、[投影 647](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L647)，[写入 4443](../../../../AutoEval/src/autoeval/persistence/langfuse_traces.py#L4443)，[assembly.py 58](../../../../AutoEval/src/autoeval/bootstrap/assembly.py#L58)。

**出现位置：** 仅在有经过核实的生产方时才可能属于会话设置。APUS 现行材料只证明写入器识别该键，不证明 APUS 会写。**触发与源码：** [通用投影分支](../../../../AutoEval/src/autoeval/persistence/observation_projection.py#L4278-L4289) 接受显式事件；现行 APUS 原生注册表、持久化类型和探针转投影白名单均无此键。**处置：** 不建 APUS 正式节点。

**采集规则：** 无正式 Input、Output、Metadata。非 APUS 通用分支读取 `directory`、`previous`，另产生复述目标路径的 `result`；不把这种兼容逻辑当作 APUS 生产契约，也不把会话初始工作目录或某次工具的局部路径解释为已切换会话目录。

<a id="execution-coverage"></a>
## 源码对象、执行依赖与覆盖验收

本节检验能否把业务字段还原为对象版本和调用边。前文的字段符合只说明该项有来源并按约定投影，不代表调用身份、参数和因果关系也已齐备。

### 可定位的业务事实不一定是精准的程序执行证据

数据库记录、消息、工具结果和内存对象不是同一种东西。比如，知道某个工具返回了一个文本块，可以核对模型后来是否收到此文本；并不能据此知道工具的 JavaScript 返回对象、内部变量或策略改写前的值。本字典用下列口径标明每一层能下什么结论。

| 证据状态 | 如何判定 | 可以据此做什么 |
|---|---|---|
| 直接 | 字段从权威源的已记录值取，类型、来源和采集时点可核。 | 使用该值说明当前阶段发生的事实；仅证明该字段本身。 |
| 确定性派生 | 所需输入都存在，采用同版明确规则，结果只有一个；公式和版本可追索。 | 例如复跑收件箱的标准化变更，或在完整域 ID 可得时按已核同版规则计算任务日志身份。不能由派生身份反推日志提交。 |
| 精确关联 | 字段使用明确的来源会话、原生序号、消息或调用 ID 连接到另一条权威记录。 | 找到原值或对应业务操作；能否称为数据依赖，还要看消费该值的实际证据。链接缺一端就不算完整。 |
| 不可观测或不可核实 | 没有记录、只留下有损表现、关联冲突，或只找到静态候选但不知执行情况。 | 列出缺什么及影响；不能把“未记录”写成“未发生”，也不能用默认参数、代码路径或邻接补值。 |
| 不适用 | 有证据表明在目标执行配置中并不形成状态节点或调用边。 | 声明、独立工具或纯客户端展示只有在确定不参与被测执行时才能排除；不能只按目录名或 `expose` 排除。 |

### 精准重建需要对象版本、调用和因果三类证据

**对象版本**标识某次执行中实际读到或写出的值，而不是变量名。静态身份固定为符号清单哈希加 `sym-*`；类的属性或方法再加成员类型和键，必要时加当前定义文件、位置或重载签名。运行时身份另包含进程或会话来源、分配实例或声明作用域：模块绑定区分装载实例，属性区分静态宿主与对象实例，局部值区分调用帧。需要追踪原地修改时，把容器本体与元素路径、别名的同一引用区分开；只靠对象序列化内容无法判定身份相同。

**调用边**用一次实际调用连接零到多个上游值和零到多个下游值。一次调用可读取多个值并改多个对象，使用同一个调用身份关联这些边，不能复制成多次调用；没有状态变化的调用不伪造值变更，仍可挂在其执行阶段查看。循环、回调、重试或递归分别分配调用身份，每次修改创建新值版本，不能把后来的值覆盖在前一版本上。函数源码签名是读法，不是此次调用参数；返回、抛出、取消、部分副作用和未结算要分开。

目前 Observation 中的业务字段优先复用；补采集时应先明确缺失事实和最小出口，再评估合法记录范围。下表是**精准覆盖的证据字段设计和验收标准，不是现有 APUS 出口**。只有已有事件确实具有同等语义时才以现有字段映射；不能把执行日志整段转储进元数据，也不要求为所有内存赋值创建用户可见行。

| 证据面板与字段（类型） | 所需来源和采集口径 | desc：对重建与排查的作用 | 静态结论 |
|---|---|---|---|
| Input · `call`（调用身份记录） | 在实际进入调用时保存稳定 `call_id`、`symbol_ref`、`caller_call_id` 或可核的发起来源、可选 `receiver_ref`。源码版本、会话和调用作用域须可验证；未进入的提议另标未派发。 | 将一次真实调用与其提议、发起者和运行时实例区分；同名重试不共用身份。 | 部分：工具可按 `invocationId` 与提议区分尝试，`symbolRef` 不是通用函数版本；没有所有调用帧及父调用的记录。 |
| Input · `arguments`（有序参数记录） | 函数边界采集每个实际传入或已绑定的参数，带名称或位置、是否默认、可变参数顺序及完整值或可解引用。对象按调用时版本读取，不能用结算时对象覆盖。工具原始 JSON 文本仍按 `tool_call` 自身口径记录，不冒充内层实参。 | 解释实际参数如何改变走向，保留默认值、缺传、显式 `null`、自定义接收者和无效输入之间的差别。 | 缺采集：提议原文与准入后的业务参数不同。工具上下文、默认绑定和展开参数不能由前者恢复。 |
| Input · `read_versions`（有序版本引用数组） | 记录调用及相关分支实际读取的版本，例如 `object_ref`、`version` 和必要的读取阶段或顺序；每项必须能精确匹配一个已记录的值版本。 | 建立数据边；相同 JSON 值不代表相同版本。仅处在同一步骤或先返回不代表被读取。 | 部分：工具显式上报的同源读取会去重；可核部分记录修订，无法恢复每次读取和别名。 |
| Output · `settlement`（互斥结果记录） | 结算点记录返回值、异常或取消的实际类别、结果值或权威引用；区分语言层无返回与没有结算记录。另记可观察的原地变更，不用一个 `status` 替代完整结果。 | 区分调度成功、实际返回、校验失败、渲染、持久化及回传；输出被改写时能说明哪份值实际被下一步消费。 | 部分：工具有返回或抛错分支；值不能无损保存时只留不可用原因。取消、异常和部分副作用不能互推。 |
| Output · `writes`（有序变化数组） | 在写入生效时记录对象实例、属性或元素路径、前版本引用、后版本和实际变化；需有完整基线或可重放增量。保留同值写入与没执行写入的区别；原地修改的参数指向同一实例。 | 同一个对象分出连续值版本，直接标识由哪个调用改变；多个独立写入不靠节点编号串起来。 | 部分：待办、目标和记忆有提交版本或引用。没有所有属性路径的写前值、同值写和写入者身份。 |
| Output · `decisions`（决策记录数组） | 在决定分支、预算、重试、终止或异步回接时记录实际选项、参与条件版本、被触发的执行标识；未选路径不虚构后态。 | 用实际条件连接下一步，显示为何选择或停止；仅用于说明的派生统计不算控制边。 | 部分：部分操作记录提议与结果；面板还会漏掉 `applied`，无通用条件版本及分支触发链。 |
| Output · `ordering_evidence`（关系记录数组） | 需要记录的关系由真实调度、提交、等待或交接点提供，带起止调用身份和明确类型；源时间和展示序仍分开。 | 有源证据才画确定先后；无依赖只是可能并行，缺失任一方向的证据不能当已证明独立。实际重叠须有可靠执行起止或并发记录。 | 部分：原生派发、等待、提交可证部分偏序。并行池上限、在途数量和显示时间都不证明独立。 |

设计应用时，通用证据记录不得与已有 Input/Output 复制同一值：可从具备长期读回能力的权威记录取得时，写精确引用并定义验证方法。对二进制、凭据或其他不允许进入轨迹的数据，保存合规引用或标明不可观测；只保留摘要不能通过完整值验收。病因调查只需某类业务结果时，不为这类结果增设全量内存采集。

<a id="execution-reconstruction-contract"></a>
### 用面板证据生成执行图：先核覆盖，再接值版本与调用

**目标设计，非现行投影。** 复用各节点已保存的事实，证据随相应业务节点的 Input 或 Output 提供；没有可见节点的归入其已有业务容器或运行根的证据区，不新增同义节点。读者可以单看业务面板；用于重建的引用、记录和缺口应能独立核对，不能由 Metadata 的解释代替。

| 面板与字段（类型） | 采集和关联口径 | desc：如何判读 | 静态结论 |
|---|---|---|---|
| 运行根 Input · `execution_scope`（对象） | 固定源码或加载制品身份、`symbols_digest`、本次运行的 `run_id`、参与的来源及其初始状态切点。记录受支持的采集范围、作用域、版本和不能采集的分支；在接入后追加参与来源时，结束前须能核对每个来源的身份与范围。 | 明确“哪些定义、在哪次运行、在哪些进程和会话里”是核对对象；不能用已收到的节点反推完整分母。 | 部分：监控可报制品与会话身份，但根没有把符号摘要、参与来源与初始切点绑定成完整范围。 |
| 运行根 Input · `initial_versions`（集合） | 在第一次读取或修改前保存对象初态、来源和版本；运行中创建的对象由其真实初始化写入产生首版本。不用首次观察到的后态冒充启动初态。 | 无变化也能核对被读取的起始值；加载同一常量的两个实例或不同调用帧不共用身份。 | 缺采集：单独可回放的队列或记录不代表所有对象实例的初态，不能拿第一次后态顶替。 |
| 操作 Input · `call`、`arguments`、`read_versions` | `call` 含本次调用的稳定身份和实际解析到的函数或方法；每项参数含位置或形参名、是否实际传入、绑定来源及值或版本引用。`read_versions` 每项含调用内读取点、对象身份、版本及必要的属性路径；同一版本被读取两次时不折成一次。 | 区分缺传后使用默认值、显式 `undefined`、`null`、同值对象和同一引用；保留展开参数或解构绑定的实际结果。已有 `tool_call` 节点的 Output `arguments` 仍只证明外层提议，不能当这些字段的替代。 | 部分：只按有原始证据的调用与版本引用建立局部关系；无法由普通面板反查所有绑定。 |
| 操作 Output · `settlement`、`writes` | 结算区分返回、抛出、取消和缺失，保留独立的副作用。每项写入含 `write_id`、实际写入调用、提交点、对象身份、前后版本引用及 `initialize`、`assign`、`mutate`、`delete` 等实际操作；写入无论是否改值，发生即留证。 | 确认哪个绑定或成员真的变了。参数对象被原地修改时，Input 仍指执行前版本，Output 指同一对象的新版本；抛错后也不能抹掉已提交写入。 | 部分：提交引用可早于工具返回，后续失败不撤销已提交结果。缺失的中间版本仍不能复原。 |
| 操作 Output · `decisions`、`ordering_evidence` | 决策引用实际读取的条件值及实际选择。顺序证据引用具体执行点，例如异步派发、等待回接、互斥交接和提交，带来源和同一时钟下可比较的时点；跨时钟只用可核交接建立先后。 | 区分业务分支、数据依赖、调度先后和展示位置。`parallel` 调度标签不是独立性证明，重叠也不免除读写或控制依赖。 | 部分：必须另核读取和实际采用。展示树包含关系、待消费列表和相邻重试提示不构成充分因果证据。 |
| 运行根 Output · `execution_coverage`（对象） | 收口时列每个来源的可核区间、已结束或缺结算的执行分支、采集断档及按 `symbols.json` 身份核对的结果。以采集点覆盖、运行来源闭合和丢失检查作依据，不用最大日志序号或节点数单独判完整。 | 每个清单身份只能在有证据时判“已完整记录”“未执行或未读写”“在该运行中不适用”；其余保留“部分记录”或“不可核实”。任一必需值或关系缺证，不能标整条轨迹可精准重建。 | 未通过：`ExecutionDAG` 的 `coverage` 字段固定为 `unverifiable`；当前 v6 原件还会先被离线读取器拒绝。 |

**值和引用的核对。** 版本引用至少由 `object_ref` 与 `version` 组成；`object_ref` 必须能反查源码符号或成员、运行实例或绑定和实际路径。值记录区分实际值、语言原生空值、删除标记和不可用原因。跨进程引用、句柄和附件不能用任意字符串冒充完整值；只有引用在交付给重建者的同次证据包里可授权解析，并能校验来源、版本、类型和完整性时，才计作可恢复。不能用临时实时值、外部私有日志、摘要或未获授权的内容补齐。

| 现有字段或原生证据 | 可复用到执行图的部分 | 还不能填的字段 |
|---|---|---|
| [收件箱拼接](#event-agent-inbox-spliced)的 `target/start/removedCount/messages` 与同源队列基线 | 业务队列的初态和有序修改，可计算一次拼接前后版本。 | `mutate` 的原始实参、回参、监听器调用和进程内中间状态。 |
| [步骤准入](#event-turn-pre-step)的 `claimed`、`disposition`、`enters` 与[已配对请求视图](#model-request-panels) | 从认领到准入的分支结论；同源派发与结算回执齐全时可核该次 Harness 实际使用的逻辑输入。 | 每个监听器读了什么、如何改写；适配器实参、网络发送字节和提供方内部状态。 |
| [工具体证据](#event-tool-body-execution)的原生 `arguments/outcome/sessionReadSeqs/sessionWriteSeqs` | 在证据启用且记录可核时提供实际尝试、业务参数及部分读写；与[结果版本](#event-tool-result)分别核对。 | 全部 `exec` 参数、收不到的异常值、内部属性读取、精确进入时刻与跨工具的真实独立性。 |
| [目标](#event-goal-change)、[待办](#event-todo-write)和[任务](#event-team-task)的已提交快照 | 以状态所有者和源位置确定业务版本；具备工具执行写入引用时才接该次调用。 | 仅从快照不能反推方法、请求时版本、是否拒绝过调用，或另一个消费者已读取该版本。 |
| [记忆记录](#event-continuum-memory-record)、[写入回执](#event-continuum-memory-write-result)、[召回决定](#event-continuum-memory-recall-decision) | 以原生记录身份和修订区分存储、索引和注入；只有同源调用与实际请求输入各自可核才接相应边。 | 索引汇总不能还原内部词项写入；被选中、已保存或已注入均不能替代模型实际消费。 |

未列专例的字段按相同规则逐项判断。纯查看、计量、运维回执、样式与展示结构不因出现在字典里就承担对象写入；只有能指出运行中的读者、写者和对应版本时才进入执行图。

**接边顺序。** 先检查来源身份和证据覆盖，解析初态及所有对象版本；再按实际调用实例对齐实参、读写点和结算；最后加读、写、控制和先后关系。若执行过程中有子调用或回调，把调用的进入、读写点和结算分开，避免把整个父调用和子调用互相连成环。`contains` 只表示包含，`derives` 只表示字段来源；两者不作因果或独立性依据。遇到旧值版本缺失、同一版本出现两个写入者、结算错配、无证据的时序或环，只保留可核子图和拒绝理由，不靠排序或删边补通过。

**现有重建器不能代替这项验收。** [reconstruct_execution_dag](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L724)读取同源 Session 日志和可用请求视图，在来源版本受支持且验证通过时，支持收件箱、工具尝试、目标、待办、记忆等部分关系；[ExecutionDAG](../../../../AutoEval/src/autoeval/persistence/execution_graph.py#L448-L462)将覆盖固定为 `unverifiable`。按本节验收时，允许以源码解释符号，不允许借另一路原始日志补回面板证据包没有的运行值。本节未改重建器、采集配置或生产端。

### 从执行证据反查对象、调用和依赖

设计验收要能走通双向查询：从节点字段定位原生记录及产生者；从旧符号定位对象、相关调用和承载证据。验证时先按实际运行范围枚举应核的对象和调用，再逐项给出证据或缺口。不能从图上已有的节点反推覆盖分母。

| 要回答的问题 | 取证与校验办法 | 不足以通过的反例 |
|---|---|---|
| 哪个运行对象的哪个值改变了？ | 用源码基线和符号键定位声明；用运行实例、成员路径和版本定位值。对写入记录验证旧版本的归属、变化操作及新值，或从完整基线无损重放。仅初始化、重复写同值、原地修改、删除、不曾写入必须分别判定。 | 两个对象的 JSON 相同不能合并实例；只有最终值时无法反推中途写过什么；记录清除动作的版本不能替代被清除的旧版本。 |
| 哪次调用读取或写入了这些值？ | 同一 `call_id` 核对调用的真实进入、绑定参数版本及结算。工具层只记录了提议时不画实现函数的边；同一逻辑调用的重试、同一函数的多次进入及不同接收者各自保留身份。对象版本的写入者由状态所有者的提交记录核实。 | 同名工具、来源标签、相同参数文本都不是已定位的函数或方法；对后态和渲染文字不能反推具体修改者、前值、默认参数或内部返回。 |
| 两次变化应该怎样排布？ | 先按可证的对象版本、调用、调度等待或提交关系确定偏序；按来源保留真实时间并另外分配展示编号。只有覆盖相关读写、控制条件与共享资源，且能排除依赖时才并列为独立；真实时间有可靠起止才可判断重叠。 | 同一步的并行模式只表示可派发；日志结果按提交顺序排列不表示工具按该顺序完成。无边表示关系未知，不是已经证明可以并行。 |
| 该次调用的输入和输出是否完整可读？ | 为读者分别标明实际绑定的参数、有序可变参数及版本；返回、异常、取消与已提交副作用分别记录。值不能公开时仅保留合法且可核的权威引用，不能回查就报缺。 | 后置取消不能抹掉取消前已提交的写入；没有结算不等于返回空值；只剩摘要、计数或允许展示的文本时，不能声称已还原完整内部值。 |

例如，目标工具写入某个目标修订后，另一次读取才可能消费该版本。能验的关系应同时有：写入调用指向原生提交的证据、提交确实产生该版本的证据、读取调用指向同一原生版本的证据。显示两个相同标题的 `goal_change`、或在图上把目标操作挨着放，都不能代替这三处校验。

### 用相邻反例检查是否误画执行关系

| 验收场景 | 需要的事实与相邻反例 | 当前可确认范围 |
|---|---|---|
| 同一队列连续两次改变；容器原地修改 | 同一来源内的标准化增量加可信基线可区分队列前后版本；若只有最终列表或删了 `start`，两个不同编辑可以产生同一结果。 | [收件箱](#event-agent-inbox-spliced)可做特定业务重放；其他容器的内部写入不能类推。 |
| 一次请求读取多个上游结果 | 逐项证明模型输入和结果身份精确匹配；若删关联 ID，两个正文相同的结果会被混淆。 | [原生请求视图](#event-llm-dispatch)可核可见消息；快速生成的 `result_consumed` 关系不足以证明每条结果被消费。 |
| 同样的上游值被两个工具读取 | 需要独立性证据；同属并行池只说明调度许可，提交顺序不能排除执行重叠。 | [执行计划](#event-tool-execution-plan)能辨别排程与屏障，不证明两个工具无共享状态，也不保证实际同时运行。 |
| 分支选择 A、不走 B | 需要实际被采用的条件和选项；删除结果标签后，同一个候选池可走两个分支。 | [步骤准入](#event-turn-pre-step)、[轮次停止](#event-turn-stopping)等可说明结果所选路径；内部监听器每次判断仍不完整。 |
| 把阶段 Observation 直接当作程序执行证据 | 参考实现的 ENTRY/AGENT/STEP/LLM/TOOL 只记录阶段与产出，不含对象版本、调用实例、接收者或读写边；用它替代[对象版本、调用与因果三类证据](#精准重建需要对象版本调用和因果三类证据)，会得到看似完整、实际无法回答“哪个对象由哪个函数改成什么”的图。 | 精准执行图必须由本文件的三类证据字段支撑；缺少对象或调用身份时标缺证，不用相邻阶段节点补边。 |
| 失败后重试；请求没有原生视图 | 会话、真实派发、结算以及位置和前缀必须同次，任何一方不符或多个视图争用，不得用“同一步最后一个请求”填补。 | 已配对请求可区分多次调用；失败发生在启动前或上报缺失时，不能用近似转录当原生输入。 |
| 两个同类实例执行相同方法 | 去掉运行时接收者身份后，同 `symbol_ref` 的两次调用无法区分所属属性实例。 | 静态符号和会话身份不等于运行对象，现行日志未普遍记录该身份。 |
| 晚到的异步回调 | 来源归属和触发引用存在时归回原步；若移除 `triggerRef` 或来源冲突，不能按到达时间归给下一步。 | [执行记忆结算](#event-continuum-memory-write-result)可按其专门证据归属；不能用这一规则猜所有异步回调。 |
| 业务空值、缺失和不可用结果 | 已检查且无命中要区分未检查、保护性省略和投影丢字段；没有工具原始结果不能用渲染文本推回对象。 | 需要保留各节空值例外和错误状态；临时的、未持久的返回值仍缺证。 |

这些是字段级正反例，不是某次真实 Agent 运行、DAG 图或 Langfuse 落库验收。用已有本机记忆样本撤下一份原生请求视图后，精确消费关系从两条减为一条，且留下缺证；断言的是重建器未猜补，不是缺少视图的消息未被模型消费。

**面板重建的判定例（纸面示例，未执行）。** 假设已有完整前值，调用 A 把对象 `x` 的版本 1 改为版本 2；调用 B 的 `read_versions` 明确引用 `x` 的版本 2，并写出对象 `y` 的下一版本。图中的路径为 `x@1 → A 的写入点 → x@2 → B 的读取点 → B 的写入点 → y 的新版本`；A、B 各自的实际形参与结算都按各自调用身份查看。若另一次调用 C 与 A 的区间有可靠的重叠记录，只有 C 的读写集合、共享资源与控制关系均可核且能排除依赖时，才把 C 置于独立并行支路。下面三种材料不得得出同一张图：

- **B 只有同样的文本，没有版本引用：** 保留 `x@2` 和 B 的已知调用，不画 `x@2` 到 B 的边。用同样文本写出 `y` 的另一个执行历史无法被区分，关系标不可核实。
- **A 写入后抛错：** 保留 A 到 `x@2` 的写入以及异常结算；若 B 未得到可核实的版本输入，也不因 A 有日志就补 B 的读边。
- **C 只有相同的步骤编号，或有重叠但访问同一可变资源：** 不能认定独立。前者连重叠也没有证据，后者要按实际读写及协调关系记录。

### 按精确符号键反查字段，不以同文件或同名代替因果

以本字典固定的 `symbols.json` 逐项登记了 18,731 个顶层符号（3,336 个常量、3,091 个变量、923 个 `class`、11,381 个函数）和 10,447 个类成员（4,082 个属性、6,365 个方法），共 **29,178 项**。类成员以 `sym-xxxxx:attribute:成员名` 或 `sym-xxxxx:method:成员名` 定位，`sym-*` 只在该清单内稳定。没有按 `expose` 过滤；统计不把文件命中、同名或声明位置兑换成运行证据。

旧清单的历史重定位记录了 117 个顶层定义移位、11 个方法的提取签名变化和 18 个有多处定义或声明候选的方法；当时比较还发现 55 个新增候选。这些数值不代表现行源码。后续[冻结基线差异账](APUS/current-symbol-delta.json)单列 143 个新增候选；[冻结后的定向重查](../../../../AutoEval/.implementation/STATE.md#L1500)在 22 份变化文件中另列 23 个候选、6 项形状变化，两次候选集合不能直接相加。原清单的 76,396 条静态引用仅作为定位线索，不含写入证据，也不能以同名词命中或未命中判断某次执行是否调用。

以下六种处理结果按先后判定、各项只计一次。先用符号键查**已核字段明细**，再查**生产写入位置**；其余项按原清单和证据条件分派。这样每个旧清单项有登记结果，但仅凭登记不能算精准覆盖。

| 按此顺序查 | 常量 | 变量 | 类 | 属性 | 函数 | 方法 | 结果含义 |
|---|---:|---:|---:|---:|---:|---:|---|
| 已核字段明细命中 | 1 | 0 | 0 | 26 | 34 | 42 | 逐条看直接、派生、精确关联或缺采集说明；未写明的一律不推断可还原。 |
| 只命中生产写入位置 | 0 | 0 | 0 | 0 | 21 | 19 | 可以定位产生了哪类记录；不能从这条事件反推整个函数或方法的调用、全部实参、返回、异常和副作用。 |
| 当前源码确认是原始值常量 | 1,471 | 0 | 0 | 0 | 0 | 0 | 对 TS/TSX 按当前声明路径、行号和名字匹配独一的 `const` 原始值字面量。每次绑定初始化后不重新绑定，也不存在容器原地改写；是否初始化或读取仍须执行证据。包含插值的模板、计算式、解构和引用值不作这一判定。 |
| 其余常量、变量、类属性 | 1,864 | 3,091 | 0 | 4,056 | 0 | 0 | 按清单 JSON 数组索引或 `/索引/attributes/属性名` 精确查[源对象明细](APUS/apus_observation_source_objects.md#L2224)，沿该行关联入口查本字典字段。旧清单的“不采集”只是面板取舍；具体取值映射和读写仍未全量逐项独立核实，不作精准覆盖通过。 |
| 其余类条目 | 0 | 0 | 923 | 0 | 0 | 0 | 类条目用于定位成员。若类条目本身是运行时枚举、命名空间或可变的类绑定，仍须独立核查；不把类默认当作无状态或不适用。 |
| 其余函数和类方法 | 0 | 0 | 0 | 0 | 11,326 | 6,304 | 当前仅有静态符号、声明或参数描述；不存在可据以确认所有实际调用的字段映射，是否在特定轨迹执行仍不可核实。 |

原始值常量的正例是 [`DEFAULT_MAX_PARALLEL_TOOL_CALLS`](../../packages/core/agent-loop/src/constants.ts#L6)：`sym-08763` 的声明固定了一个数字。它并不等于某次工具池真正使用的配置值；[调度时读取的配置](../../packages/core/agent-loop/src/tool-calls.ts#L135-L143)才影响启动。反例是 [`CONFIG_REWRITE_FIELDS`](../../packages/core/agent-loop/src/agent.ts#L78)（`sym-08757`）：`const` 固定的是数组引用，不能凭 `const` 判断元素在运行中不会变。

**已核字段明细。** 下表只映射实际核过的符号、字段或缺口；没有把运行时历史写成静态类型。

| 符号或成员 | 可核实的源码读写与调用 | Observation 字段和覆盖结论 |
|---|---|---|
| `sym-08761:attribute:phase` | [`ReactLoopAgent.turn`](../../packages/core/agent-loop/src/agent.ts#L428-L525) 检查运行状态、更新 `turn`/`step`，在还需下一轮时清唤醒标记并换取消控制器。 | [轮次](#event-turn-start)、[步骤](#event-step-start)只关联已记录边界；原生 `turn`/`step` 是位置，不是完整 `phase` 版本，控制器和标志变更缺采集。 |
| `sym-08761:attribute:requestSurfaceGeneration` | [`ReactLoopAgent.step`](../../packages/core/agent-loop/src/agent.ts#L528-L563) 读它与当前提示词会话表面代次比较；请求构造后按实际表面更新。[赋值入口](../../packages/core/agent-loop/src/agent.ts#L795-L827) | [系统提示](#event-system-message)和[请求头](#event-request-header)只关联已生效记录；未捕获此次判断的前后代次，不从新提示反推出代次变化。 |
| `sym-08761:attribute:assistantAttemptCounter` | [`ReactLoopAgent.step`](../../packages/core/agent-loop/src/agent.ts#L564-L585) 递增计数并构造流尝试；实时帧有自己的身份。 | [助手尝试](#event-assistant-attempt)以来源会话、派发和结算关联；内部计数和没有持久结算的尝试不能由源事件补出。 |
| `sym-08768:method:claim`、`sym-08768:method:mutate` | [`claim` 与 `mutate`](../../packages/core/agent-loop/src/inbox.ts#L104-L114) 在步前消费下一步队列，首步另取一条下一轮消息；[`mutate`](../../packages/core/agent-loop/src/inbox.ts#L198-L247) 在提交前标准化索引和删除数，过滤无操作并校验重复 ID。 | [收件箱](#event-agent-inbox-spliced)的 `target`、`start`、`removedCount`、`inserted` 在完整源日志和初始队列上确定性恢复业务队列版本；[准入](#event-turn-pre-step)通过 `claimedMessageIds` 回查。原传 `start`、截取前 `deleteCount`、未变更返回和调用帧缺采集。 |
| `sym-08761:method:preStep` | [`preStep`](../../packages/core/agent-loop/src/agent.ts#L306-L369) 获得认领列表，再等待监听器、装配入口并记录准入结论。 | [准入](#event-turn-pre-step)部分保留消息和 `disposition`、进入或拒绝的记录，不记录每个监听器的实参、回参、改写与异常。 |
| `sym-08762:attribute:accumulator`、`sym-08762:attribute:assembler`、`sym-08762:method:push`、`sym-08762:method:settle` | [`AssistantStreamAttempt`](../../packages/core/agent-loop/src/assistant-stream.ts#L18-L122) 按到达追加分片、组装内容，结算时提交持久记录或表明中断。 | [助手回答](#event-assistant-message)和[尝试](#event-assistant-attempt)记录结算可见的正文、计时或错误；不保留每次 `push` 的完整输入、容器边写和版本序列。 |
| `sym-13097`、`sym-13098` | [`installRequestDispatchRecorder`](../../packages/session-query/session-query/src/request-dispatch.ts#L51-L198) 关联真实的派发事实和结算；[`buildRequestView`](../../packages/session-query/session-query/src/request-view.ts#L154-L199) 以该次派发锚点读取历史前缀。 | [模型请求](#event-llm-dispatch)使用 `dispatch_seq`、`settlement_seq`、`dispatch_prefix_end` 和 `request_view` 严格配对。只证明这次派发的可读业务输入，不证明这些方法的全部实际参数（包括实现上下文和流对象）及全部调用。 |
| `sym-08794`、`sym-08796`、`sym-08800` | [`executeToolCalls` 与 `runGroup`](../../packages/core/agent-loop/src/tool-calls.ts#L61-L234) 解析、按策略调度并按模型顺序提交；[`appendToolResult`](../../packages/core/agent-loop/src/tool-calls.ts#L318-L339) 保留调用源序号。 | [工具提议](#event-tool-call)的 `arguments`、[计划](#event-tool-execution-plan)的模式及成员、[工具结果](#event-tool-result)的 `content` 和调用关联可核。执行器或钩子改写后的实参、完整返回值和实际重叠未被这些字段证明。 |
| `sym-08559:attribute:pending`、`sym-08559:attribute:indexed`、`sym-08559:attribute:postings` | [`MemoryRecordIndex`](../../packages/context/continuum/src/memory-index.ts#L31-L145) 的 `enqueue` 修改待处理映射，`rebuild` 或 `rebuildPendingWithApplied` 读取记录并更新快照、词项和队列。 | [入队](#event-continuum-memory-index-queued)与[应用](#event-continuum-memory-index-rebuilt)可读队列计数、当前索引计数及特定分支报告的应用条目；计数不是各映射的版本，缺所有键值、别名及删改先后。 |
| `sym-08587:attribute:records`、`sym-08587:method:create`、`sym-08587:method:supersede`、`sym-08587:method:deactivate` | [`MemoryRecordStore`](../../packages/context/continuum/src/records.ts#L121-L170) 按身份和修订校验，写新增、取代或停用版本；取代可能原地修改两个条目。 | [记忆记录](#event-continuum-memory-record)能关联已记录的正文、修订与上一个记录标识；业务版本不是内存 Map 的逐次写入跟踪，也未覆盖失败调用和完整实参。 |
| `sym-08634:attribute:currentRevision`、`sym-08634:method:commit`、`sym-08634:method:publish` | [`TaskJournal.commit`](../../packages/context/continuum/src/task-journal.ts#L101-L164) 校验期望修订，先尝试持久化，再更新任务、受理结果和当前修订。 | [绑定](#event-continuum-task-binding)的 `journalRevision` 读当前修订；[回执](#event-continuum-task-receipt)的 `revision` 是已提交操作的部分证据。没有完整业务会话事件时须读独立账本，未持久化或失败的实参、发布过程和每个对象写入仍缺采集。 |
| `sym-08654:attribute:journalId` | [`ContinuumTasks` 构造](../../packages/context/continuum/src/task-service.ts#L73-L96) 由授权域生成账本身份；[镜像写入](../../packages/context/continuum/src/task-service.ts#L312-L336) 仅在提交后尽力追加回执。 | [绑定](#event-continuum-task-binding)的 `journalId` 是同版完整 `domainId` 下的确定性派生建议；[回执](#event-continuum-task-receipt)的 `journalId` 是直接投影建议。二者不证明账本可读、绑定后一定提交，或回执一定送达。 |
| `sym-16185:attribute:terminal_status`、`sym-16185:attribute:result`、`sym-16185:attribute:error`、`sym-16202:method:_report_run_end` | [`_report_run_end`](../../python/sdk/src/deepseek_harness/service.py#L3310-L3350) 读运行结果与错误，检查交付条件后写独立服务来源。 | [根节点](#trace-root)在 Python 上报分支从 `run/end` 取当次 `status`、`finish_reason`、`final_response` 和 `error`；结果只保留部分成员，`status` 是方法实参，不由终结事件证明每次内部状态写入。 |

### 会话与委派：源码符号能够解释哪些字段

以下只列有独立源码证据的符号。表中字段指本字典的设计；如果原生有值、当前未投影，沿用字段条目的“投影建议”，不计作已观察。“调用部分证据”只证明特定分支执行到写入点，不保证能复原一次完整调用。工厂或安装函数行用“回调”注明：观察点证明回调生命周期中的一个阶段，不能将其当成工厂或安装函数在该时刻被调用，也不能把工厂的入参当回调实参。

#### 已定位的状态值与缺口

| 精确符号 | 读写位置及可对应的字段 | 能重建到哪里 |
|---|---|---|
| `sym-08868:attribute:inheritedEventCount`（`Session` 的属性 `inheritedEventCount`） | [初始化与种子标记](../../packages/core/session/src/index.ts#L622-L645) 写入继承前缀长度；[读取](../../packages/core/session/src/index.ts#L685-L701)用它切分会话拥有的日志。可定位 [session_seed](#event-session-end-seed) 的 `boundary=inherited_cut`。 | 带 `inherited:true` 且确认是本会话自己的标记时，其 `source_session_seq` 等于继承切点；投影有 `boundary` 不表示采到了整段继承历史。普通标记、祖先标记和没有标记的旧材料，不用该式补值。 |
| `sym-08868:attribute:firstLifecycleSeq`（`Session` 的属性 `firstLifecycleSeq`） | [赋值](../../packages/core/session/src/index.ts#L629-L645)在种子 snapshot 分支取 `inheritedEventCount`，其他分支取 `firstLiveSeq`；[遥测协调器](../../packages/session/session-telemetry/src/coordinator.ts#L152)读取它作为处理起点。 | 确认是该子会话的种子 snapshot 初始化时，`inherited_cut` 标记序号与上一行同值。冷恢复可以保留原继承标记却取新的 `firstLiveSeq`；单靠标记无法还原恢复实例的起点。 |
| `sym-11908:attribute:commandSeq`（`CommandRuntime` 的属性 `commandSeq`） | [定义、生成](../../packages/interaction/commands/src/index.ts#L270)与 [递增、拼接](../../packages/interaction/commands/src/index.ts#L445-L448)。在 [command_invocation](#event-command-run)、[command_completion](#event-command-done) `commandId` 中对应 `cmd-<token>-<十进制序号>` 的尾段。 | 可在同版、精确格式且为安全整数时确定该次递增后的数；只适用于该次编号能在日志中找到的命令；不能据此认为该实例所有命令均已归档，也不能把 `session_seq` 当作命令次数。 |
| `sym-11908:attribute:instanceToken`（`CommandRuntime` 的属性 `instanceToken`） | [实例初始化](../../packages/interaction/commands/src/index.ts#L270-L272)取随机 UUID 的前 8 字符，[生成命令编号](../../packages/interaction/commands/src/index.ts#L445-L448)读取；同版完整 `commandId` 可取其中 token 段。 | 是命令 ID 中的短段，不是完整 UUID、Agent 身份或跨进程绝对唯一实例 ID，不用它补程序对象身份。 |
| `sym-12600:attribute:pendingIntents`（`PlanModeController` 的属性 `pendingIntents`） | [提交与边界处理](../../packages/plan/plan-mode/src/index.ts#L419-L454)在等待分支写入、取消或提交后删除；[plan_mode](#event-plan-mode) 的 `active` 只记录提交的目标值。 | 能核已提交布尔值。队列对象、未提交意图、提交前撤回及身份版本未序列化；不能把没有节点读成没有意图。 |
| `sym-12616:attribute:switches`（`AgentPresetRegistry` 的属性 `switches`） | [选择](../../packages/preset/agent-preset-registry/src/index.ts#L319-L335)读上一任务、注册当前等待并在完成后按身份删除；[agent_preset](#event-agent-preset-selected) 的 `agentPreset` 是重装配返回的 ID。 | 能核选定 ID，不能从该 ID 推回等待表、并发的装配请求或失败切换。 |
| `sym-11603:attribute:runtimeStates`（`GoalService` 的属性 `runtimeStates`） | [状态创建与激活更新](../../packages/goal/goal/src/index.ts#L484-L505)、[目标提交](../../packages/goal/goal/src/index.ts#L636-L656)。`goal_change.phase/goalVersion` 取持久变更，不取这个弱映射。 | 可比较目标事件的修订；激活、临时 `pendingActivation` 和同一目标的进程内重入无法用 `phase` 反推。 |
| `sym-11325:attribute:operationTails`（`MessageFeedbackService` 的属性 `operationTails`） | [反馈排队](../../packages/feedback/message-feedback/src/index.ts#L300-L309)读取、写入及释放按会话分隔的 Promise 队尾；[写入](#event-feedback-message-put)和[撤回](#event-feedback-message-delete)记的是业务变更。 | 已记录的版本可做回放，队尾、无变更调用和拒绝时的期望版本没有写入。 |
| `sym-11961:attribute:store`（`LocalJobRegistry` 的属性 `store`） | [登记写入](../../packages/jobs/jobs-local/src/index.ts#L315-L333)、[过期清理](../../packages/jobs/jobs-local/src/index.ts#L730-L741)改变作业集合；[job_settled](#event-job-settled) 以 `jobId` 和终态反映有会话所有者的结算。 | 只核已记录的终态；源码保存和淘汰过的其他作业、载荷、作业集合版本以及无所有者分支不可由它恢复。 |
| `sym-14623`（`SUBAGENT_CATALOG_VERSION`） | [声明](../../packages/subagent/subagent/src/catalog.ts#L21)常量在[写目录](../../packages/subagent/subagent/src/catalog.ts#L143-L165)时直接进入原生 `data.version`；[`subagent_catalog`](#event-subagent-catalog) 的 I/O 定义不展示版本。 | 原生日志的协议判别值可直接核，不能当目录更新次数，不能计作 Observation I/O 已覆盖。 |
| `sym-14675:attribute:steerableRuns`（`SubagentRuntime` 的属性 `steerableRuns`） | [人工和监督引导](../../packages/subagent/subagent/src/index.ts#L573-L621)及[恢复](../../packages/subagent/subagent/src/index.ts#L641-L665)按 `runId` 读映射并校验确属父方。接受的引导才写 `subagent_steer`、`supervision_steer` 的 `runId`、`text`。 | 可关联业务运行 ID 和输入文字；不证明映射当前所有成员、拒绝分支、进程内运行对象身份或注入后模型消费。 |
| `sym-09240:attribute:dispatchTails`（`TeamMailbox` 的属性 `dispatchTails`） | [按收件人排派发](../../packages/experimental/agent-team/src/mailbox.ts#L195-L210)读写队尾；[队列记录](#event-team-message-queued)和[交付记录](#event-team-message-delivered)按 `messageId/targetId` 关联。 | 原生事件可核业务收件顺序；不提供 Promise 状态、真实开始时间、并发重叠或模型是否读取。 |
| `sym-09277:attribute:inFlightCreations`（`TeamRoster` 的属性 `inFlightCreations`） | [跟踪与等待](../../packages/experimental/agent-team/src/roster.ts#L169-L185)中添加、清理和读取进行中的创建 Promise；[团队成员](#event-team-member) 的 `phase` 仅复制成员记录。 | 可见的是成员状态，不能推出创建集合、并发运行开始与结束、Promise 结果或重建内部可用槽位。 |

#### 生产调用的可核部分：会话状态

| 精确符号 | 写入或读取现场 | 对应字段与证据上限 |
|---|---|---|
| `sym-12616:method:select` | [成功重装配后写会话预设](../../packages/preset/agent-preset-registry/src/index.ts#L319-L335) | [agent_preset](#event-agent-preset-selected) Output `agentPreset` 是这次返回的预设 ID，不是定义表、被拒请求或全部能力配置。 |
| `sym-11908:method:execute` | [注册查找、命令开启和结果结算](../../packages/interaction/commands/src/index.ts#L361-L430) | [command_invocation](#event-command-run) Input `name/args/source`，Output `commandId`；结算回调写 [command_completion](#event-command-done) Output `kind/text/sourceEventSeq`。命令文本不可代表附件、原始交互或取消信号；已写调用不证明处理器已进入。 |
| `sym-11908:method:mintCommandId` | [实例段与递增序号拼合](../../packages/interaction/commands/src/index.ts#L445-L448) | [command_invocation](#event-command-run) Output `commandId` 是返回值；只有同版格式和可靠值存在才可反查上表的两段，不可据此推断所有调用均上报。 |
| `sym-11908:method:settleThrown` | [包住异常结算追加](../../packages/interaction/commands/src/index.ts#L433-L442) | [command_completion](#event-command-done) Output `kind=error/text/commandId`，不是原始异常对象、附件或调用栈；追加本身失败也不会靠重放补齐。 |
| `sym-11325:method:put` | [版本校验并写目标项](../../packages/feedback/message-feedback/src/index.ts#L167-L198) | [feedback_message_put](#event-feedback-message-put) Output `messageId/rating/note/category/version` 来自写后的 `item`；不补请求期望版本或失败尝试。 |
| `sym-11325:method:delete` | [有旧项且版本匹配才追加](../../packages/feedback/message-feedback/src/index.ts#L207-L217) | [feedback_message_delete](#event-feedback-message-delete) Output `messageId` 只定位实际撤回的项，不提供被撤掉的原值。 |
| `sym-11313`（`recordFeedback`） | [修剪后追加人工反馈](../../packages/feedback/command-feedback/src/index.ts#L58-L64) | [feedback_record](#event-feedback-record) Output `text/category` 是持久化结果；修剪前文本及空白不能反推。 |
| `sym-11603:method:commit` | [暂存激活、追加目标变更](../../packages/goal/goal/src/index.ts#L636-L656) | [goal_change](#event-goal-change) Output `operation/objective/phase/goalVersion` 等来自本次提交，而非进程内 `activation`。不能单凭此记录证明后续轮次已经开始。 |
| `sym-11677`（`appendHookInvoked`） | [写调用身份和匹配条件](../../packages/hooks/hook-protocol/src/events.ts#L75-L83) | [hook_invoked](#event-hook-invoked) Input `point/dialect/matcher`、Output `handlerId`；不包含实际命令、宿主环境与处理器参数。 |
| `sym-11678`（`appendHookResult`） | [标准化结论与裁剪 stderr 后写入](../../packages/hooks/hook-protocol/src/events.ts#L92-L104) | [hook_result](#event-hook-result) Output `handlerId/point/decision/exitCode/stderrSummary`；摘要不能恢复原 stderr，规范化后的决定不能反推处理器原始返回。 |
| `sym-11961:method:recordSettled` | [从当前作业与终态对象复制字段](../../packages/jobs/jobs-local/src/index.ts#L661-L684) | [job_settled](#event-job-settled) Output `jobId/label/kind/status/detail/finishedAt`；无所有者时没有会话事件，不是完整作业返回值。 |
| `sym-11921:method:apply` | [确定配置并记录预设选择](../../packages/interaction/permission-presets/src/index.ts#L403-L418) | [permission_preset](#event-permission-preset) Output `preset`；沙箱、审批是后续单独变更，不能用预设名替代其真实状态。 |
| `sym-11921:method:pinInitialPermission` | [只補未持久化的初始事实](../../packages/interaction/permission-presets/src/index.ts#L428-L455) | 同一 Output `preset` 可能来自默认选择或历史状态派生，事件本身不能区分所有调用入口。 |
| `sym-14642`（`appendDelegatedPolicyOverrides`） | [对子会话分别追加已设置的覆盖](../../packages/subagent/subagent/src/child-agent.ts#L267-L279) | [sandbox_mode](#event-sandbox-mode) Output `mode/source`、[permission_preset](#event-permission-preset) Output `preset`，并有独立审批记录；未出现的覆盖不代表没有继承值。 |
| `sym-12600:method:set`、`sym-12600:method:onBoundary` | [立刻提交与下一边界提交](../../packages/plan/plan-mode/src/index.ts#L419-L454) | 两个入口都能写 [plan_mode](#event-plan-mode) Output `active`；事件不区分入口，不采待处理意图的原值及实际调用实参。 |
| `sym-12768`（`setSandboxMode`） | [直接追加模式覆盖](../../packages/sandbox/sandbox-policy/src/session-mode.ts#L49-L55) | [sandbox_mode](#event-sandbox-mode) Output `mode` 来自实际入参；此入口不写 `source`。一个模式值不能证明工具已经调用该后端。 |
| `sym-12975`（`foldScheduleEvents`） | [历史投影](../../packages/schedule/schedule/src/domain.ts#L1211)、[创建会话时读旧记录并提示](../../packages/schedule/schedule/src/index.ts#L185-L199) | [schedule_change](#event-schedule-change) Output `operation/schedule/id/acceptedAt` 供读历史；这个函数读取旧事件，不是当前宿主生产者，旧任务是否派发不能从折叠调用推断。 |
| `sym-13738`（日志扩展 `apply`） | [注册的 `prepare()` 返回的 `accept` 回调记录接受水位](../../packages/session/session-log-deepseek/src/index.ts#L182-L241) | [远端 log_flush](#event-session-log-deepseek-delivery-accepted) 输出来源会话和格式作用域下的 `accepted_through_seq`，是确认回调证据，不是 `apply` 的返回值或本地存储成功。 |
| `sym-13737`（`acceptedThrough`） | [按日志世代校验并折叠接受水位](../../packages/session/session-log-deepseek/src/index.ts#L136-L174) | 可依同版规则复算 [远端 log_flush](#event-session-log-deepseek-delivery-accepted) 的 `accepted_through_seq`；当前无校验汇总不能充当该函数的确切返回。 |
| `sym-08868:method:constructor` | [初始化边界并追加可选标记](../../packages/core/session/src/index.ts#L622-L645) | [session_seed](#event-session-end-seed) Output `boundary`；不是构造参数、历史正文或 Agent 执行开始。 |
| `sym-13107:method:drainSettled` | [锁定覆盖并等待本地存储后写确认](../../packages/sdk/server/src/server.ts#L2453-L2466) | [本地 log_flush](#event-session-flushed) Output `persisted_through_seq` 是第一次屏障前固定的水位；未采第二次屏障成功及各回调状态。 |
| `sym-13980:method:rename` | [规范化手工标题后追加](../../packages/session/session-title/src/index.ts#L401-L420) | [session_title](#event-session-title) Output `title/source.kind=user`，无模型来源。旧标题和提交前未规范文本不在返回面板中。 |
| `sym-13980:method:runProvider` | [读取选定消息、接受提供方结果后写标题](../../packages/session/session-title/src/index.ts#L588-L619) | [session_title](#event-session-title) Input `messageRefs` 源自实际消息序号，Output `title/source` 是校验后的结果；不是提供方原始返回或主模型结算。 |
| `sym-13980:method:appendFallback`、`sym-13980:method:ensureFallback` | [覆盖与首次兜底两条分支](../../packages/session/session-title/src/index.ts#L787-L825) | [session_title](#event-session-title) `messageRefs/title/source.kind=fallback`；两条分支共用同形载荷，不从结果猜是首次生成还是刷新。 |
| `sym-13966`（`generateSessionTitleWithLlm`） | [记录已准备的标题模型请求](../../packages/session/session-title-llm/src/index.ts#L260-L311) | [session_title_request](#event-session-title-llm-request) Input `titleProvider/messageSeqs/route/system/messages/maxTokens`；只能确认准备记录和其值，不能与邻近标题结算强配，也未采取消信号或完整服务调用返参。 |
| `sym-14264:method:recordLoaded` | [有来源会话时尽力写加载回执](../../packages/skill/skill/src/index.ts#L584-L598) | [skill_loaded](#event-skill-loaded) Output `name/provider/source`；不证明读了文件全文或模型已消费。 |
| `sym-15468`（待办插件 `apply`） | [注册的 `execute` 回调写列表](../../packages/todo/tool-todo/src/index.ts#L190-L207) | [todo_write](#event-todo-write) Output `todos` 是归一化后的状态快照；工具返回还带计数，回调前无效实参与注册函数自身状态不能由它还原。 |
| `sym-11952:method:recordAnswered` | [有 Agent 时写最小回答回执](../../packages/interaction/user-questions/src/index.ts#L168-L177) | [user_question_answered](#event-user-question-answered) Output `answeredBy/callId`，不含答案正文、题目全文或回调结果。 |

#### 生产调用的可核部分：子代理、团队与监督

| 精确符号 | 写入或读取现场 | 对应字段与证据上限 |
|---|---|---|
| `sym-14633`（`establishCatalogChild`） | [追加一个直接子会话](../../packages/subagent/subagent/src/catalog.ts#L143-L165) | [subagent_catalog](#event-subagent-catalog) Output `childId/childCreatedAt/mode/label` 取子头和描述数据；不是目录旧值、运行开始或已选择模型。 |
| `sym-14606`（`attachDescriptorAppend`） | [注册的前置步骤回调首次进入时写描述](../../packages/subagent/subagent-in-process-driver/src/index.ts#L81-L91) | [invoke_agent_delegate](#event-subagent-descriptor) Output `mode/provider/label/persona/agentProvider/agentModel/agentReasoningEffort/toolFilter` 按存在性保存；条件拒绝不会生成此回调的确认，也不据此画运行字段写入。 |
| `sym-14645:method:materializeTracked` | [新建时的 `setup` 回调写描述与策略](../../packages/subagent/subagent/src/continuation-activation.ts#L615-L632) | 同一描述字段也可来自此新建分支；冷恢复重放旧记录，不以重复描述推断激活实例。 |
| `sym-14763`（`recordSubagentModelSelection`） | [已有原生策略时返回，否则复制列表](../../packages/subagent/tool-subagent/src/model-selection-state.ts#L93-L102) | [subagent_model_policy](#event-subagent-model-selection-policy) Input `allowedModels` 是已记录策略；不证明该次子运行收到其中任一个路由。 |
| `sym-14764`（`recordModelSelectionObservation`） | [尽力复制路由观察载荷](../../packages/subagent/tool-subagent/src/model-selection-state.ts#L112-L123) | [subagent_model_observation](#event-subagent-model-selection-observation) Input `requested`、Output `forwarded/policyConstrained/subagentId`；已转交的选择不等于收到真实模型结果。 |
| `sym-14690`（`appendRunEnd`） | [父会话写子运行终止](../../packages/subagent/subagent/src/lifecycle.ts#L195-L210) | [delegate_end](#event-subagent-run-end) Output `runId/provider/id/local/stopReason`；不含子运行完整返回或下游采用行为。 |
| `sym-14675:method:steerByParent` | [父方验证、引导受理后写记录](../../packages/subagent/subagent/src/index.ts#L573-L591) | [subagent_steer](#event-subagent-steer) Output `runId/provider/text`；只证明受理，不证明下次请求已读取。 |
| `sym-14675:method:steerFromSupervisor` | [监督引导的当前性检查与受理](../../packages/subagent/subagent/src/index.ts#L603-L622) | [supervision_steer](#event-subagent-supervision-steer) Output 再带 `source`；不会投影该方法的检测函数、观察快照或失败实参。 |
| `sym-14675:method:recoverFromSupervisor` | [核定当前运行、写意图、返回回执或记未知](../../packages/subagent/subagent/src/index.ts#L641-L665) | [恢复申请与结果](#event-subagent-supervision-recovery) 用 `id/runId` 相联；`observation/text` 是申请部分，`state/turnId` 是结算子集；预先过期可直接返回而不写意图，不能恢复原始异常与全部回执。 |
| `sym-09277:method:spawnAdmitted`、`sym-09277:method:reconcileProvisioning`、`sym-09277:method:settleProvisioning` | [创建写入](../../packages/experimental/agent-team/src/roster.ts#L246-L282)、[协调恢复写入](../../packages/experimental/agent-team/src/roster.ts#L392-L432)、[确认终态写入](../../packages/experimental/agent-team/src/roster.ts#L464-L480) | [团队成员](#event-team-member) 以 `teamId/id` 连贯比较 `phase/error`，`name/description/context/provider` 是成员快照。相同终态可能来自不同入口，不由载荷强判具体方法。 |
| `sym-09240:method:sendAdmitted`、`sym-09240:method:markDelivered` | [排队写入](../../packages/experimental/agent-team/src/mailbox.ts#L109-L146)、[校验已排队且目标一致后写交付](../../packages/experimental/agent-team/src/mailbox.ts#L285-L298) | [排队](#event-team-message-queued)和[交付](#event-team-message-delivered)以 `teamId/messageId/targetId` 配对。排队 `content` 不证明收件端业务调用、模型消费或发送者返回。 |
| `sym-09282:method:create`、`sym-09282:method:update` | [构造并检查依赖图](../../packages/experimental/agent-team/src/task-board.ts#L44-L68)、[更新并递增修订](../../packages/experimental/agent-team/src/task-board.ts#L181-L209) | [团队任务](#event-team-task) Output `id/revision/subject/description/status/ownerId/blockedBy/writeScopes` 从写入后任务快照读。缺基线时不能还原上一修订、请求期待修订或任务变化的具体来源。 |
| `sym-16040`（`createWorkflowRecorder`） | [注册成员回调、创建并结算运行](../../packages/workflow/tool-workflow/src/index.ts#L93-L150) | [工作流](#event-tool-workflow-run-start) `runId/name`，[成员开始](#event-tool-workflow-agent-start) `runId/seq/label/phase/childId`，[成员结算](#event-tool-workflow-agent-end) `runId/seq/outcome`，[运行结算](#event-tool-workflow-run-end) `runId/stopReason`。只是回调快照；不记录注册函数调用，也不补失败的写入或成员原始值。 |
| `sym-10314`（`createSystem3EntryRouter`） | [`route` 回调开启](../../packages/experimental/system3/src/entry-routing.ts#L279-L288)、[在 `finally` 记录决定](../../packages/experimental/system3/src/entry-routing.ts#L369-L386) | [评估准备](#event-system3-entry-start)与[入口决定](#event-system3-entry-decision)以 `requestId` 关联。`baseline/candidateIds/request` 和 `outcome/selected/retained/response` 是原生评估证据，不是目标执行已发生。 |
| `sym-10316`（`installGoalEntryRouting`） | [前置步骤回调中的 `record`](../../packages/experimental/system3/src/goal-entry-routing.ts#L62-L80) | [目标委派](#event-system3-goal-entry) `goalId/goalRevision/round/input` 与 `state/candidateId/childSessionId/output` 是实际分支提供的子集，不记录所有准入，也不是安装函数返回。 |
| `sym-10321`（`prepareSystem3HandoffPack`） | [返回约束文本同时写日志引用和结算](../../packages/experimental/system3/src/handoff-pack.ts#L121-L147) | [交接约束](#event-system3-handoff-pack) 只写 `constraints` 的消息 ID 与 `outcome/response`；不能用 ID 列表冒充完整返回文本。 |
| `sym-10432`（`installSystem3TaskFrame`） | [`record` 更新快照](../../packages/experimental/system3/src/task-frame.ts#L243-L250)、[`interject` 追加处置结果](../../packages/experimental/system3/src/task-frame.ts#L337-L346) | [任务框架](#event-system3-task-frame) Output `goal/items` 只覆盖主动模式快照；[插话](#event-system3-interjection) Output `decision/delivered/forwardedTo` 描述父方已处置行为，不证明子方模型已读。 |
| `sym-10289`（`installSystem3CompletionReview`） | [工具执行前审查回调写结论后继续或否决](../../packages/experimental/system3/src/completion-review.ts#L232-L252) | [完成检查](#event-system3-completion-review) `goalId/decision/unmet/goalUnmet/refused` 可说明本次判断；未否决只会移交下一处理器，不证明整个工具管线成功。 |
| `sym-10305`（`recordSystem3Decision`） | [写影子对照、检查取消并返回载荷](../../packages/experimental/system3/src/decisions.ts#L198-L215) | [监督决定](#event-system3-decision) `baseline/advice/comparison/outcome` 供比较；写日志后仍可能因取消抛出，因此早于结算的事件不能独立证明函数已返回。 |
| `sym-10293`（`runSystem3Decision`） | [`finish` 同时记录判断和实际采用条件](../../packages/experimental/system3/src/decision-kernel.ts#L169-L180) | [判断](#event-system3-judgement) Input `decision/decisionVersion/mode/request`、Output `outcome/reason/applied/response`。`applied=false` 时返回可退回预设值，事件 `outcome` 不能替代完整函数输出。 |
| `sym-10424`（`installSystem3SkillSelection`） | [前置步骤回调 `finally` 写选择与注入引用](../../packages/experimental/system3/src/skill-selection.ts#L218-L235) | [选择技能](#event-system3-skill-decision) `candidateNames/request` 与 `outcome/selected/injectionMessageId`，须与实际消息和请求配对确认消费；缺失 `selected` 不能自动解释为调用完成。 |
| `sym-10307`（`installSystem3DelegationProgress`） | [`alert` 记阈值出发的提示](../../packages/experimental/system3/src/delegation-progress.ts#L108-L136)、[`write` 复制运行快照，监听器原地更新计数](../../packages/experimental/system3/src/delegation-progress.ts#L137-L186) | [进度](#event-system3-delegation-progress) `current/completed/lastStepAt` 是已报告快照，[告警](#event-system3-delegation-alert) `kind` 不证明操作故障。两次快照间可蓄积多次变化，不从计数补实际调用顺序。 |
| `sym-10329`（`installSystem3OutputFolding`） | [工具结果回调先报告，再按模式保留或替换文本](../../packages/experimental/system3/src/output-folding.ts#L177-L200) | [输出折叠](#event-system3-output-fold) Input `tool`、Output `applied/foldedLines/savedChars` 解释是否改写；不是折叠前后全文，最终模型可见结果另查工具结果。 |
| `sym-10352`（`installSystem3ProcessSupervision`） | [`record` 回调写规则及观察处置](../../packages/experimental/system3/src/process-supervision.ts#L231-L243) | [过程提示](#event-system3-process-notice) Output `rule/subject/count/advised` 是规则判断快照，计数不提供逐次起止、跨调用依赖或模型消费。 |
| `sym-10401`（`installReflexSupervision`） | [记录阶段与行动](../../packages/experimental/system3/src/reflex-supervision.ts#L260-L273)、[证据监听先写准入事实再更新有界窗口](../../packages/experimental/system3/src/reflex-supervision.ts#L423-L435) | [自动监督](#event-system3-reflex-supervision) `id/runId/goalId/goalRevision/evidenceCount` 与 `action/state` 可核关联；[监督证据](#event-system3-reflex-evidence) `evidence` 是准入子集，指纹、窗口长度不提供原始值或完整写入时序。 |
| `sym-10388`（`installReflexRecovery`） | [`review` 回调校验后写意图，随后结算](../../packages/experimental/system3/src/reflex-recovery.ts#L124-L142) | [自动恢复](#event-system3-reflex-recovery) `id/runId/goalId/goalRevision/humanRevision/observation/reason/state` 支持核对申请与结算；`unknown` 不交代真实异常或是否已产生部分副作用。 |

这些关联只到表中列出的具体符号和字段。其他同文件状态、声明及回调既不被自动映射，也不因得不到关联而判为未参与执行。

<details>
<summary>生产写入位置：用函数或方法键回查相应 Observation</summary>

下表只列与源码写入作用域身份能够匹配的静态位置；行号指写入或构造生产事件的位置，不表示同次轨迹调用发生在该处。对同一方法出现多分支，分别保留位置。没有唯一的符号匹配时仍可从相应事件条目的生产链接查阅，不能按同文件映射。

| 符号键 | 执行位置与对应源事件 |
|---|---|
| `sym-03844:method:installAutomaticSelection` · `ApiSessionAgentController.installAutomaticSelection` | [`model/automatic-selection`](#event-model-automatic-selection) · [写入位置](../../packages/api/session-controller/src/agent.ts#L388) |
| `sym-03844:method:resetModelSelection` · `ApiSessionAgentController.resetModelSelection` | [`model/selection-reset`](#event-model-selection-reset) · [写入位置](../../packages/api/session-controller/src/agent.ts#L359) |
| `sym-03844:method:selectForNextRequest` · `ApiSessionAgentController.selectForNextRequest` | [`model/selection`](#event-model-selection) · [写入位置](../../packages/api/session-controller/src/agent.ts#L342) |
| `sym-08372` · `compactSurfaceRegion` | [`compaction/end`](#event-compaction-end) · [写入位置](../../packages/compaction/compaction-basic/src/region.ts#L302)；[`compaction/end`](#event-compaction-end) · [写入位置](../../packages/compaction/compaction-basic/src/region.ts#L313)；[`compaction/start`](#event-compaction-start) · [写入位置](../../packages/compaction/compaction-basic/src/region.ts#L271) |
| `sym-08382` · `commitCompactionBody` | [`compaction/summary`](#event-compaction-summary) · [写入位置](../../packages/compaction/compaction-basic/src/region.ts#L576)；[`user/message`](#event-user-message) · [写入位置](../../packages/compaction/compaction-basic/src/region.ts#L593) |
| `sym-08395` · `offloadOldestImages` | [`image/offload`](#event-image-offload) · [写入位置](../../packages/compaction/compaction-image-offload/src/image-offload.ts#L44) |
| `sym-08410:method:pruneSession` · `ToolResultPruner.pruneSession` | [`compaction/prune`](#event-compaction-prune) · [写入位置](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L160)；[`tool/result`](#event-tool-result) · [写入位置](../../packages/compaction/compaction-tool-result-pruner/src/index.ts#L165) |
| `sym-08566` · `appendMemoryIndexRebuiltEvent` | [`continuum/memory-index-rebuilt`](#event-continuum-memory-index-rebuilt) · [写入位置](../../packages/context/continuum/src/persistence.ts#L805) |
| `sym-08567` · `appendMemoryIndexQueuedEvent` | [`continuum/memory-index-queued`](#event-continuum-memory-index-queued) · [写入位置](../../packages/context/continuum/src/persistence.ts#L845) |
| `sym-08572` · `appendMemoryWriteCandidatesEvent` | [`continuum/memory-write-candidates`](#event-continuum-memory-write-candidates) · [写入位置](../../packages/context/continuum/src/persistence.ts#L933) |
| `sym-08573` · `appendMemoryWriteResultEvent` | [`continuum/memory-write-result`](#event-continuum-memory-write-result) · [写入位置](../../packages/context/continuum/src/persistence.ts#L954) |
| `sym-08574` · `appendMemoryWriteDecision` | [`continuum/memory-write-decision`](#event-continuum-memory-write-decision) · [写入位置](../../packages/context/continuum/src/persistence.ts#L974) |
| `sym-08575` · `appendMemoryIndexEvent` | [`continuum/memory-index`](#event-continuum-memory-index) · [写入位置](../../packages/context/continuum/src/persistence.ts#L995) |
| `sym-08576` · `appendMemoryRecordEvent` | [`continuum/memory-record`](#event-continuum-memory-record) · [写入位置](../../packages/context/continuum/src/persistence.ts#L1021) |
| `sym-08589` · `recordMemoryRecallDecision` | [`continuum/memory-recall-decision`](#event-continuum-memory-recall-decision) · [写入位置](../../packages/context/continuum/src/retrieval-events.ts#L102) |
| `sym-08590` · `recordMemoryRetrieval` | [`continuum/memory-budgeted`](#event-continuum-memory-budgeted) · [写入位置](../../packages/context/continuum/src/retrieval-events.ts#L149)；[`continuum/memory-budgeted`](#event-continuum-memory-budgeted) · [写入位置](../../packages/context/continuum/src/retrieval-events.ts#L158)；[`continuum/memory-injected`](#event-continuum-memory-injected) · [写入位置](../../packages/context/continuum/src/retrieval-events.ts#L173)；[`continuum/memory-retrieval`](#event-continuum-memory-retrieval) · [写入位置](../../packages/context/continuum/src/retrieval-events.ts#L120)；[`continuum/memory-scored`](#event-continuum-memory-scored) · [写入位置](../../packages/context/continuum/src/retrieval-events.ts#L140) |
| `sym-08654:method:appendJournalReceipt` · `ContinuumTasks` 的 `appendJournalReceipt` 方法 | [`continuum/task-receipt`](#event-continuum-task-receipt) · [写入位置](../../packages/context/continuum/src/task-service.ts#L329) |
| `sym-08654:method:assertBinding` · `ContinuumTasks` 的 `assertBinding` 方法 | [`continuum/task-binding`](#event-continuum-task-binding) · [写入位置](../../packages/context/continuum/src/task-service.ts#L320) |
| `sym-08761:method:appendCatalogResolved` · `ReactLoopAgent.appendCatalogResolved` | [`tool/catalog-resolved`](#event-tool-catalog-resolved) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L399) |
| `sym-08761:method:appendPreStep` · `ReactLoopAgent.appendPreStep` | [`turn/pre-step`](#event-turn-pre-step) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L408) |
| `sym-08761:method:appendTurnStopping` · `ReactLoopAgent.appendTurnStopping` | [`turn/stopping`](#event-turn-stopping) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L417) |
| `sym-08761:method:buildRequest` · `ReactLoopAgent.buildRequest` | [`developer/message`](#event-developer-message) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L820)；[`request/context`](#event-request-context) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L847)；[`request/header`](#event-request-header) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L795)；[`request/header`](#event-request-header) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L803)；[`request/header`](#event-request-header) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L810) |
| `sym-08761:method:step` · `ReactLoopAgent.step` | [`assistant/attempt`](#event-assistant-attempt) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L617)；[`assistant/attempt`](#event-assistant-attempt) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L625)；[`assistant/attempt`](#event-assistant-attempt) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L644)；[`assistant/message`](#event-assistant-message) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L598)；[`assistant/message`](#event-assistant-message) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L686)；[`system/message`](#event-system-message) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L555)；[`user/message`](#event-user-message) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L559) |
| `sym-08761:method:turn` · `ReactLoopAgent.turn` | [`step/end`](#event-step-end) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L476)；[`step/start`](#event-step-start) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L466)；[`turn/end`](#event-turn-end) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L512)；[`turn/start`](#event-turn-start) · [写入位置](../../packages/core/agent-loop/src/agent.ts#L440) |
| `sym-08768:method:mutate` · `ReactLoopInbox.mutate` | [`agent/inbox/spliced`](#event-agent-inbox-spliced) · [写入位置](../../packages/core/agent-loop/src/inbox.ts#L236) |
| `sym-08797` · `appendExecutionPlan` | [`tool/execution-plan`](#event-tool-execution-plan) · [写入位置](../../packages/core/agent-loop/src/tool-calls.ts#L286) |
| `sym-08799` · `appendToolCall` | [`tool/call`](#event-tool-call) · [写入位置](../../packages/core/agent-loop/src/tool-calls.ts#L314) |
| `sym-08800` · `appendToolResult` | [`tool/result`](#event-tool-result) · [写入位置](../../packages/core/agent-loop/src/tool-calls.ts#L332) |
| `sym-08868:method:constructor` · `Session.constructor` | [`session/end-seed`](#event-session-end-seed) · [写入位置](../../packages/core/session/src/index.ts#L648)；[`session/end-seed`](#event-session-end-seed) · [写入位置](../../packages/core/session/src/index.ts#L650) |
| `sym-08970:method:appendApprovalUnavailable` · `ToolRuntime.appendApprovalUnavailable` | [`approval/unavailable`](#event-approval-unavailable) · [写入位置](../../packages/core/tools/src/index.ts#L2133) |
| `sym-08970:method:appendContentRewrite` · `ToolRuntime.appendContentRewrite` | [`tool/result-rewrite`](#event-tool-result-rewrite) · [写入位置](../../packages/core/tools/src/index.ts#L2081) |
| `sym-08970:method:appendPipelineError` · `ToolRuntime.appendPipelineError` | [`tool/pipeline-error`](#event-tool-pipeline-error) · [写入位置](../../packages/core/tools/src/index.ts#L2153) |
| `sym-08970:method:appendPostExecuteRewrite` · `ToolRuntime.appendPostExecuteRewrite` | [`tool/result-rewrite`](#event-tool-result-rewrite) · [写入位置](../../packages/core/tools/src/index.ts#L2114) |
| `sym-08970:method:appendPreExecuteDecision` · `ToolRuntime.appendPreExecuteDecision` | [`tool/pre-execute-decision`](#event-tool-pre-execute-decision) · [写入位置](../../packages/core/tools/src/index.ts#L2052) |
| `sym-09212:method:record` · `TurnRecorder.record` | [`workspace/changes`](#event-workspace-changes) · [写入位置](../../packages/deliverables/workspace-changes/src/recorder.ts#L354) |
| `sym-09240:method:markDelivered` · `TeamMailbox.markDelivered` | [`team/message/delivered`](#event-team-message-delivered) · [写入位置](../../packages/experimental/agent-team/src/mailbox.ts#L291) |
| `sym-09240:method:sendAdmitted` · `TeamMailbox.sendAdmitted` | [`team/message/queued`](#event-team-message-queued) · [写入位置](../../packages/experimental/agent-team/src/mailbox.ts#L140) |
| `sym-09277:method:reconcileProvisioning` · `TeamRoster.reconcileProvisioning` | [`team/member`](#event-team-member) · [写入位置](../../packages/experimental/agent-team/src/roster.ts#L427) |
| `sym-09277:method:settleProvisioning` · `TeamRoster.settleProvisioning` | [`team/member`](#event-team-member) · [写入位置](../../packages/experimental/agent-team/src/roster.ts#L475) |
| `sym-09277:method:spawnAdmitted` · `TeamRoster.spawnAdmitted` | [`team/member`](#event-team-member) · [写入位置](../../packages/experimental/agent-team/src/roster.ts#L277) |
| `sym-09282:method:create` · `TeamTaskBoard.create` | [`team/task`](#event-team-task) · [写入位置](../../packages/experimental/agent-team/src/task-board.ts#L66) |
| `sym-09282:method:update` · `TeamTaskBoard.update` | [`team/task`](#event-team-task) · [写入位置](../../packages/experimental/agent-team/src/task-board.ts#L208) |
| `sym-09619` · `recordContinuumMemoryDecision` | [`continuum/memory-decision`](#event-continuum-memory-decision) · [写入位置](../../packages/experimental/continuum-jev/src/index.ts#L3548) |
| `sym-10305` · `recordSystem3Decision` | [`system3/decision`](#event-system3-decision) · [写入位置](../../packages/experimental/system3/src/decisions.ts#L212) |
| `sym-10321` · `prepareSystem3HandoffPack` | [`system3/handoff-pack`](#event-system3-handoff-pack) · [写入位置](../../packages/experimental/system3/src/handoff-pack.ts#L143) |
| `sym-10384` · `apply` | [`reflex/context-projection`](#event-reflex-context-projection) · [写入位置](../../packages/experimental/system3/src/reflex-context.ts#L180) |
| `sym-11313` · `recordFeedback` | [`feedback/record`](#event-feedback-record) · [写入位置](../../packages/feedback/command-feedback/src/index.ts#L60) |
| `sym-11325:method:delete` · `MessageFeedbackService.delete` | [`feedback/message-delete`](#event-feedback-message-delete) · [写入位置](../../packages/feedback/message-feedback/src/index.ts#L212) |
| `sym-11325:method:put` · `MessageFeedbackService.put` | [`feedback/message-put`](#event-feedback-message-put) · [写入位置](../../packages/feedback/message-feedback/src/index.ts#L196) |
| `sym-11603:method:commit` · `GoalService.commit` | [`goal/change`](#event-goal-change) · [写入位置](../../packages/goal/goal/src/index.ts#L643) |
| `sym-11658` · `recordRetryStarted` | [`tool/retry-started`](#event-tool-retry-started) · [写入位置](../../packages/guard/retry-policy/src/index.ts#L115) |
| `sym-11664` · `recordDeadline` | [`tool/execute-deadline`](#event-tool-execute-deadline) · [写入位置](../../packages/guard/timeout-policy/src/index.ts#L106) |
| `sym-11677` · `appendHookInvoked` | [`hook/invoked`](#event-hook-invoked) · [写入位置](../../packages/hooks/hook-protocol/src/events.ts#L76) |
| `sym-11678` · `appendHookResult` | [`hook/result`](#event-hook-result) · [写入位置](../../packages/hooks/hook-protocol/src/events.ts#L95) |
| `sym-11908:method:execute` · `CommandRuntime.execute` | [`command/run`](#event-command-run) · [写入位置](../../packages/interaction/commands/src/index.ts#L373) |
| `sym-11908:method:settleThrown` · `CommandRuntime.settleThrown` | [`command/done`](#event-command-done) · [写入位置](../../packages/interaction/commands/src/index.ts#L436) |
| `sym-11921:method:apply` · `PermissionPresetService.apply` | [`permission/preset`](#event-permission-preset) · [写入位置](../../packages/interaction/permission-presets/src/index.ts#L416) |
| `sym-11921:method:pinInitialPermission` · `PermissionPresetService.pinInitialPermission` | [`permission/preset`](#event-permission-preset) · [写入位置](../../packages/interaction/permission-presets/src/index.ts#L440)；[`permission/preset`](#event-permission-preset) · [写入位置](../../packages/interaction/permission-presets/src/index.ts#L448) |
| `sym-11937` · `setApprovalPolicy` | [`approval/policy`](#event-approval-policy) · [写入位置](../../packages/interaction/user-approval/src/index.ts#L113) |
| `sym-11938:method:request` · `ApprovalService.request` | [`approval/asked`](#event-approval-asked) · [写入位置](../../packages/interaction/user-approval/src/index.ts#L236)；[`approval/decided`](#event-approval-decided) · [写入位置](../../packages/interaction/user-approval/src/index.ts#L243) |
| `sym-11952:method:recordAnswered` · `UserQuestionService.recordAnswered` | [`user-question/answered`](#event-user-question-answered) · [写入位置](../../packages/interaction/user-questions/src/index.ts#L181) |
| `sym-11961:method:recordSettled` · `LocalJobRegistry.recordSettled` | [`job/settled`](#event-job-settled) · [写入位置](../../packages/jobs/jobs-local/src/index.ts#L696) |
| `sym-12523` · `recordProviderSelection` | [`tool/provider-selected`](#event-tool-provider-selected) · [写入位置](../../packages/lsp/lsp/src/index.ts#L186) |
| `sym-12600:method:onBoundary` · `PlanModeController.onBoundary` | [`plan/mode`](#event-plan-mode) · [写入位置](../../packages/plan/plan-mode/src/index.ts#L450) |
| `sym-12600:method:set` · `PlanModeController.set` | [`plan/mode`](#event-plan-mode) · [写入位置](../../packages/plan/plan-mode/src/index.ts#L434) |
| `sym-12616:method:select` · `AgentPresetRegistry.select` | [`agent-preset/selected`](#event-agent-preset-selected) · [写入位置](../../packages/preset/agent-preset-registry/src/index.ts#L326) |
| `sym-12768` · `setSandboxMode` | [`sandbox/mode`](#event-sandbox-mode) · [写入位置](../../packages/sandbox/sandbox-policy/src/session-mode.ts#L54) |
| `sym-13107:method:drainSettled` · `HarnessSdkJsonRpcServer.drainSettled` | [`session/flushed`](#event-session-flushed) · [写入位置](../../packages/sdk/server/src/server.ts#L2460) |
| `sym-13966` · `generateSessionTitleWithLlm` | [`session/title-llm-request`](#event-session-title-llm-request) · [写入位置](../../packages/session/session-title-llm/src/index.ts#L293) |
| `sym-13980:method:appendFallback` · `SessionTitleService.appendFallback` | [`session/title`](#event-session-title) · [写入位置](../../packages/session/session-title/src/index.ts#L790) |
| `sym-13980:method:ensureFallback` · `SessionTitleService.ensureFallback` | [`session/title`](#event-session-title) · [写入位置](../../packages/session/session-title/src/index.ts#L819) |
| `sym-13980:method:rename` · `SessionTitleService.rename` | [`session/title`](#event-session-title) · [写入位置](../../packages/session/session-title/src/index.ts#L412) |
| `sym-13980:method:runProvider` · `SessionTitleService.runProvider` | [`session/title`](#event-session-title) · [写入位置](../../packages/session/session-title/src/index.ts#L607) |
| `sym-14264:method:recordLoaded` · `SkillRegistry.recordLoaded` | [`skill/loaded`](#event-skill-loaded) · [写入位置](../../packages/skill/skill/src/index.ts#L588) |
| `sym-14633` · `establishCatalogChild` | [`subagent/catalog`](#event-subagent-catalog) · [写入位置](../../packages/subagent/subagent/src/catalog.ts#L150) |
| `sym-14642` · `appendDelegatedPolicyOverrides` | [`approval/policy`](#event-approval-policy) · [写入位置](../../packages/subagent/subagent/src/child-agent.ts#L275)；[`permission/preset`](#event-permission-preset) · [写入位置](../../packages/subagent/subagent/src/child-agent.ts#L278)；[`sandbox/mode`](#event-sandbox-mode) · [写入位置](../../packages/subagent/subagent/src/child-agent.ts#L272) |
| `sym-14675:method:recoverFromSupervisor` · `SubagentRuntime.recoverFromSupervisor` | [`subagent/supervision-recovery`](#event-subagent-supervision-recovery) · [写入位置](../../packages/subagent/subagent/src/index.ts#L654)；[`subagent/supervision-recovery`](#event-subagent-supervision-recovery) · [写入位置](../../packages/subagent/subagent/src/index.ts#L660)；[`subagent/supervision-recovery`](#event-subagent-supervision-recovery) · [写入位置](../../packages/subagent/subagent/src/index.ts#L664) |
| `sym-14675:method:steerByParent` · `SubagentRuntime.steerByParent` | [`subagent/steer`](#event-subagent-steer) · [写入位置](../../packages/subagent/subagent/src/index.ts#L589) |
| `sym-14675:method:steerFromSupervisor` · `SubagentRuntime.steerFromSupervisor` | [`subagent/supervision-steer`](#event-subagent-supervision-steer) · [写入位置](../../packages/subagent/subagent/src/index.ts#L620) |
| `sym-14690` · `appendRunEnd` | [`subagent/run-end`](#event-subagent-run-end) · [写入位置](../../packages/subagent/subagent/src/lifecycle.ts#L201) |
| `sym-14763` · `recordSubagentModelSelection` | [`subagent/model-selection-policy`](#event-subagent-model-selection-policy) · [写入位置](../../packages/subagent/tool-subagent/src/model-selection-state.ts#L99) |
| `sym-14764` · `recordModelSelectionObservation` | [`subagent/model-selection-observation`](#event-subagent-model-selection-observation) · [写入位置](../../packages/subagent/tool-subagent/src/model-selection-state.ts#L118) |
| `sym-15981` · `recordProviderSelection` | [`tool/provider-selected`](#event-tool-provider-selected) · [写入位置](../../packages/web/web/src/index.ts#L229) |

在 154 个静态生产位置中（另有 1 个独立账本位置和 1 个历史读取位置），111 个按唯一的函数或方法作用域连到本表；其余 43 个仅保留事件条目的源码入口，不自动分配符号。

</details>

<a id="acceptance-conclusion"></a>
### 验收结论：逐项有判定，不等于全部达标

字段与分支结果见[本版验收汇总](#static-observation-audit)和各入口。以下按原始交付标准判断；已有样本、旧符号清单、当前源码及运行读回四者不互相替代。

| 用户验收项 | 字典设计与既有对照依据 | 不能判通过的部分 |
|---|---|---|
| 1.1 对象值变化 | 29,178 个静态身份保持可定位；设计已区分对象实例、前后版本、原地修改和删除。 | 现有面板不提供全量版本及修改者，不能从静态定位或最后的业务快照还原所有变化。 |
| 1.2 串行与独立并行 | 字典区分真实起止、数据与控制依赖、树位置和展示顺序；只有覆盖相关读写与共享资源后才判独立。 | 现有调度记录、局部并发计数和异步结算不足以证明任一运行的全量顺序与独立性。 |
| 1.3 函数或方法及完整参数 | 设计分开提议、真实进入、完整绑定、结算和副作用；已有工具体证据只支持其中一部分。 | 不具备所有实际调用、接收者、参数和返回的完整值，也没有 Input/Output 到完整图的真实验收。 |
| 2 命名、Metadata、Input 和 Output | 基础名与动态来源、同父编号、阶段、位置、说明、输入输出和空值均有对照。 | **不通过。** 有合并阶段、错误归属、内容缺失、两面板重复及错误默认。详见[共同元数据](#common-observation-metadata)与各条验收。 |
| 3 视图位置与业务含义 | 每个入口按生产者、使用目的与相应视图位置核对。 | **部分符合。** 部分说明预告未展示的数据，工作流、交错工具等存在父级归属问题；未验实际页面。 |
| 4 字段的运行影响 | 逐行区分前提、建议、采用、提交与交付，关联项与独立证据另列。 | **部分符合。** 有的设计字段在源端没有完整证据，有的已记录而未展示；本次未实跑全部动态分支。 |

下表保留往期的证据门账，不能把往期计数当作本轮新增检查结果。

| 既有证据门 | 往期记录 | 现在的证据边界 |
|---|---|---|
| G1 版本与范围 | 记录过生产端、写入器、视图参考和旧符号清单的版本或摘要，并分列历史与重提取结果。 | 旧符号清单的提取提交仍不可核实；源码比对不能代替部署核对。 |
| G2 Observation 处置 | 旧 122 项和新增键曾逐项对账；本版核到 129 个 APUS 原生键与 4 个新版 DSH 键均有处置（后四键仅有未建模回退）。 | 锚点和回退名称不能证明动态分支已在运行中触发；待投影的设计不是现行输出。 |
| G3 源码对象覆盖 | 29,178 个旧静态身份及指针曾逐项核对。 | 这只是静态分母；对象读写、别名、字段承载和实际调用仍不完整。 |
| G4 精准重建 | 往期有本机样本上的局部子图，且全部标 `unverifiable`。 | 仍有全量版本、实参、返回和已证依赖缺口；本轮没有新增真实轨迹验收。 |
| G5 字段可读性 | 本版按原字段行与业务分支给出现行读法，另核原生顶层字段。 | 已有静态差异；复合对象不是每个可变数组元素各一次运行验证，真实读者的界面验收仍未做。 |
| G6 命名、元数据与面板 | 曾核对静态名称和部分现行分支。 | 回退名称、空面板、未接字段和真实界面读回仍须独立验收。 |
| G7 一致性与缺口 | 曾核对事件集合、页内锚点和主要跨章关联；本轮重验了当前文档的对应项。 | 未闭合的对象与调用不会被相似字段或同文件补平。 |

| 已证缺口 | 对执行还原的影响 | 关闭条件；本次不实施 |
|---|---|---|
| 来源事件不含通用对象实例、内存版本及真正的读写集合。 | 不能区分同类实例、间接原地修改、没有被调用的分支或无依赖的并行操作。 | 对确定参与的对象提供可验证的对象身份、前后版本与读写事实，至少能区分同名、别名、循环和失败前的部分写入。 |
| 业务输入输出不是所有函数的完整真实实参和回参。 | 已配对模型请求只证明逻辑请求；工具提议不证明执行器参数，持久渲染值不能还原实时结构化对象。 | 保留获准的调用边界、实际参数绑定、结果或异常、原地副作用及可长期解引用的证据；敏感和不可合法留存的数据继续按缺证报告。 |
| 源端无结算、没有派发或材料不全。 | 回执同号不表示同源；历史或最近请求的时刻不能代替本次开始；启动前失败可能无助手结算。 | 已在本机验证显式及回填结算号都不接收异源回执，计时不借用相邻请求；仍须保证源端记录完整，并核对正式链路实际加载的版本。 |
| 归组、展示顺序与程序执行顺序不同。 | 原生、展示、传输序号不能互换；工具按模型顺序提交可能遮住真正并行执行的时间。 | trace 统一分配节点序号；因果边须有精确输入、触发、提交或等待关系；实际重叠另需真正的起止证据。 |
| 派生记忆索引与传统回查丢失部分值或版本。 | 实际词项、未应用版本及模型所用正文可能不可核；已记录有效摘录窗口时可按 UTF-16 复原。 | 精确定位与 UTF-16 双边界已通过本机隔离测试。没有原生快照或跨来源记录的合法读回证据时仍须标缺，不把索引当权威。 |

本字典交付字段定义和静态证据，并引用已有本机执行样本；它不把样本子图当作完整真实轨迹。未覆盖的对象、调用、生产加载和线上读回仍按原验收要求保留。
