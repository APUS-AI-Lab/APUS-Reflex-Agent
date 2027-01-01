# APUS 轨迹 Observation 字段字典

这份字典定义 **每个轨迹节点该显示什么、从哪里取值，以及这些值能解释 Agent 执行到哪一步**。从轮次、请求和工具结果出发，可以核对模型看见的消息、请求执行的工具、收到的结果和有证据的后续分支。现有日志没有记录所有函数调用和内存写入，**不能仅凭当前 Observation 完整重建精准执行流程图**；下文把实际可取字段、投影改进和采集缺口分开。

## 查阅入口

- [共同规则](#common-observation-metadata)：如何读 Input、Output、Metadata、顺序和父节点；如何区分实录、派生和缺证。
- [运行根与收尾](#trace-root)：这次为什么启动、回答了什么；运行收尾不等于最后一条助手消息，也不等于评分。
- [轮次、消息与模型请求](#domain-model)：消息如何进入请求、请求如何配对、重试和压缩何时改变后续输入。
- [工具、审批与外部能力](#domain-tools)：工具请求、实际执行、异常、取消、外部后端与结果如何区分。
- [长期记忆与任务账本](#domain-memory)：写入、索引、召回与注入分别产生了什么事实。
- [子代理、协作与系统监督](#domain-delegation)：谁受命、跨哪个会话、是建议还是已执行、结果如何回到主轨迹。
- [会话状态与外围操作](#domain-session)：受理、用户交互、工作状态、持久化与后台结算。
- [源码对象、执行依赖与验收](#execution-coverage)：如何反查符号、确认因果，哪些证据仍不足。

### 事件范围和处置口径

APUS `30680c9636` 的注册表与持久化定义均有 **126 个原生事件键**，完整保留旧字典的 **122 个基线键**。多出的四项中，`job/registered` 产生可见受理节点；`tool/body-execution`、`continuum/history-projection` 和 `debug/history-replay` 保留为原生证据，不另建可见节点。生成定义存在不等于历史登记或远端加载已通过。旧基线中 121 个键有静态写入入口，`schedule/change` 只读历史；入口存在不等于某次评测触发。

旧 122 键审计曾按专用投影、回退、关联和汇总归类；那份计数不代表现行可见节点。按本轮同版源码枚举，126 个键中 5 个由关联规则排除；另有 `continuum/task-operation`、`exec/endpoint`、`model/automatic-selection`、`model/selection-reset` 和 `reflex/context-cache-anchor` 未获专用 `placement_for`。所处运行路径仍决定一个键会不会被送入写入器，不能把无专用投影读成不会产生回退节点。容器、同源拆分、子会话锚点、MCP 探针和服务收尾另有设计条目，不并入原生键计数。

现有 126 个键之外是否要补新 Observation，按参考实现核对后的结论是**不新增原生事件**：它们实际产生并被使用的 Observation 只有 ENTRY、AGENT、STEP、LLM、TOOL 五类，Pilot 另有豆包工作专用的 `TASK`；逐类都能在下方找到粒度不低于它的 APUS 节点，而 `TASK` 依赖豆包客户端的本地执行契约，APUS 链路没有对应来源。原生事件之外，仍缺的是精准执行图所需的字段证据，不是更多节点类型。依据见[按事件范围与参考实现核对新增项](#event-scope-new-observations)。

<a id="common-observation-metadata"></a>
## 共同规则：先区分生产事实、现有面板与设计目标

字典并列写两种读法：**现行**说明已核的写入器行为；**目标设计**说明字段应该怎样呈现。两者不一致时以条目注明的状态为准，不能把 `投影建议` 当成已上线。**缺采集**表示现有证据不能提供该事实；不填默认值、后续版本或推断值。没有来源依据的现行分支标为待核，不因它没有变更标签就当成已验证。

生产者与投影者分工明确：APUS 记录执行事实；AutoEval 按事件、严格关联和可重放规则组织观察点；DeepSeek Harness 的网页视图仅作展示与读法参考。一个持久事件可以不产生节点，也可以产生多个有独立业务含义的节点。不能因为源码里的事件叫 `log-only` 就一律丢弃：这通常表示该事实不进模型历史；是否建观察点另看本字典的处置。`llm/dispatch` 与 `llm/dispatch-settled` 明确只做配对。

### 来源版本与核验范围分开记录

| 材料 | 固定版本及限制 |
|---|---|
| APUS 生产端 | 旧事件基线是 `a2f73f42fdf80d47b5b6eabb4ce4b394911f9117` 加当时工作树。现行事件集合按 `7cd5013123` 的[注册表](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/known-event-types.ts)与[持久化定义](../../../Harness/APUS-Reflex-Agent/docs/persistence-schema.json)核对。局部字段修订核对对应源码工作树，不把历史生产行号或生成定义当成当前部署证据。 |
| AutoEval 接收与投影 | 现行对照以 `52035ef` 的[接收器](../../src/autoeval/benchmarks/event_sink.py)、[投影规则](../../src/autoeval/persistence/observation_projection.py)及[写入器](../../src/autoeval/persistence/langfuse_traces.py)为准。本次只修改字典；已核的写入器分支和待接线的设计分别标注。 |
| APUS 源对象对照 | [对象清单与反查表](APUS/apus_observation_source_objects.md) SHA-256 `f93d2c7c308a03384acead3f16d1ec0472c4abd237259d54894cc68b48dd2d78`。该文档覆盖常量、变量和类属性，不是所有函数实参、回参或运行因果的清单。它记录的是当时核对的源码版本，不能把旧对应行自动视为本轮源码或实际运行证据。 |
| DeepSeek Harness 参考视图 | 2026-12-09 从用户指定地址取回中文 README，与本地 `da0d9842537f4ce472691d53ad9467eaa5a0b0a8` 文件内容相同，SHA-256 `5bec5e38650691f678c4c92f8867a71b8545571599f3f9f1c1dd87e207e28c14`。以[同内容的固定版本](https://github.com/deepseek-ai/deepseek-harness/blob/da0d9842537f4ce472691d53ad9467eaa5a0b0a8/packages/client/ui-trajectory/README.zh.md)说明界面。 |
| 源码符号清单 | [symbols.json](../../../../Report/APUS-Reflex-Agent/Project-Investigation/resources/symbol-extraction/symbols.json) SHA-256 `361a8484c9187741d1a7decb3379e01cc55051c74e17277b7c2b57e3c51b4e04`。无可核的原始生成提交；按这份清单固定覆盖分母，源码坐标以重定位后为准。 |
| 参考采集实现（对照，不进入 APUS 字段口径） | `alibaba/loongsuite-pilot` `main@5bc8bfa697e2f87a276d81f91e59006b14f331ea`（实际锁定 `@loongsuite/otel-util-genai@0.1.0-beta.13`）；`loongsuite/dsh-plugin` `main@05db545bcc1c5250da6b4804a4a57503f31cedee`（锁定 `0.1.1`）。两者只用于核对“阶段 Observation 能做到什么、做不到什么”，不构成 APUS 采集证据，也不把它们的字段名当作本字典必填项。 |

参考实现对本字典的适用边界如下，结论均可在对应版本的源码中复核：

| 参考实现事实 | 对本字典的用途 | 不能据此推出 |
|---|---|---|
| 两者都生成 ENTRY/AGENT/STEP/LLM/TOOL 五类 Span；Pilot 另有豆包工作的 `TASK` | 说明“阶段与产出”型 Observation 的一般形态，可借其父子层级和字段命名对照本字典的位置说明 | APUS 已具备同等的阶段完整性；APUS 的工具提议、实际执行、结算和提交模型历史是不同事件，不能压成一个 TOOL 节点 |
| 内容开关默认关闭，超长正文整值替换为 `{truncated, original_characters, limit_characters}`（dsh-plugin `mapping.ts`），或整段省略（Pilot 超过 2,048 条输入消息即清空并永久省略） | 支持本字典“生产端已裁剪时标明原文不可恢复”的口径 | 本字典可以有损截断；APUS 字段仍要求保留完整原文，裁剪只能标缺证 |
| 孤儿配对被丢弃：Pilot 按 step 丢弃无响应的 `llm.request`、按 call id 丢弃无结果的 `tool.call`；dsh-plugin 在 step 结束时把未闭合 Span 标为 error | 反例对照：二者都把“没配上”当展示取舍或错误状态 | 丢弃或标错等于“证明未执行”。APUS 只有同源拒绝、取消、未获准或 `ABORTED_BEFORE_DISPATCH` 等证据才能记 `proven_not_dispatched`，否则只能标缺证 |
| Pilot 的豆包 `TASK` 显式写 `tool_observations_count` 与 `tool_observations_not_in_span` | 可迁移的写法：把“已观测 / 未观测”作为独立事实写入 Output，而不是留白 | 未观测数量为零就代表轨迹完整；只代表本次已知范围内没有更多可配对的工具记录 |
| 两者都只记录 `{message, type}` 形式的错误与 span 状态，不保存异常对象、接收者或调用栈 | 支持本字典“错误类别与业务结果分开”的写法 | 这些字段足以支撑精准执行图；对象版本、调用实例、实参绑定、返回值和读写边都不在参考实现的记录范围内 |

因此，参考实现能佐证的是**阶段 Observation 的表达方式与缺证纪律**；精准执行图所需的“对象版本、调用身份、完整参数、读写与控制边”仍须按本文件[源码对象、执行依赖与覆盖验收](#execution-coverage)一节由 APUS 自身事件提供，不能因参考实现存在同名 Span 就视为已覆盖。

<a id="event-scope-new-observations"></a>
### 现有事件之外是否需要新增 Observation

按两个参考实现的实际调用清点，它们产生且被消费的 Observation 只有 ENTRY、AGENT、STEP、LLM、TOOL 五类，Pilot 另有豆包工作专用的 `TASK`（`run_task`）。依赖包 `@loongsuite/otel-util-genai` 还提供 memory、retrieval、rerank、embedding 等构造器，但两个项目都没有调用，不构成“实际记录的 Observation”。

| 参考实现类型 | APUS 现有对应 | 是否需要新增 |
|---|---|---|
| ENTRY | 根节点与 [turn_start](#event-turn-start) | 不需要；APUS 的根已区分普通运行与评测题目，比固定 ENTRY 更具体 |
| AGENT | [turn_start](#event-turn-start)、[invoke_agent_delegate](#event-subagent-descriptor) | 不需要 |
| STEP | [step_start](#event-step-start) 与 [step_end](#event-step-end) | 不需要；APUS 另有 `pre_step`、`turn_stopping` 等入口与停止事实 |
| LLM | [assistant_attempt](#event-assistant-attempt)、[assistant_response](#event-assistant-message) | 不需要；APUS 把“尝试”和“提交给模型历史的结果”分开，粒度更细 |
| TOOL | [tool_call](#event-tool-call)、[tool_result](#event-tool-result)、[tool/body-execution](#event-tool-body-execution)、[tool/execution-plan](#event-tool-execution-plan) | 不需要；APUS 已把提议、实际进入、结算和结果提交分开 |
| `TASK`（豆包本地执行） | 无对应 | 不新增：它是豆包工作客户端侧的专有观测，APUS 运行链路没有同等的本地执行契约，补一个空壳节点只会制造无来源事实 |

由此得到的结论是：**参考实现不支持“新增原生事件”的结论**。真正缺的不是 Observation 类型，而是精准执行图所需的字段证据（对象版本、调用身份、实参绑定、返回与异常、读写与控制边）。这些缺口已按[三类证据](#精准重建需要对象版本调用和因果三类证据)和[证据面板设计](#从执行证据反查对象调用和依赖)登记为字段级设计，等待源端采集补齐；不得用新增一个同名阶段节点来冒充补齐。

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
- **树位置**描述一轮、一步或一次操作的可展开范围。写入器按层级选择父节点；已经关闭的父不再接收新节点。先写出的 `turn/pre-step` 或 `tool/catalog-resolved` 可回挂其确属的步骤；没有对应 `step/start` 不补造步骤。`pre_step` 与同次 `memory_recall` 并列，不能作为它的子节点。
- **异步归属**依赖来源与因果标识，不靠邻接。记忆写入与召回按来源会话加 `writeId` 或 `recallId`；结果消息缺 `recallId` 时，使用决策的 `resultMessageId` 与消息 `id` 精确关联。晚于原生步骤或轮次结束的 execution 写入按同来源 `triggerRef`、实际执行窗口、`writeId`、`nativeWriteDecisionRef` 核定归属；在这些成员后展示 `step_end`、`turn_end`。归属冲突、缺结算或来源还没关闭时不猜、不补成功、不提前封口。
- **节点顺序**按最终确定的展示位置分配，在同一 trace 内唯一，根为 0；原生事件 `seq`、源时间、不同来源间的接收顺序都不冒充该编号。写入器可以将撞在同一毫秒的展示时间顺延，但源时间仍原样保留。**本机已验证：**正式接收器的各来源树、原生子会话描述和缺证锚点共享当前 trace 的编号分配器；子会话的原生 `seq` 另存。跨来源编号反映投影顺序，不证明执行先后。[来源建树与描述节点](../../src/autoeval/benchmarks/event_sink.py#L518-L674)

### 普通节点共用这些元数据；有例外时由节点本节声明

| 字段（类型） | 取值与记录口径 | desc：看什么、不能据此推出什么 |
|---|---|---|
| `operation_name`（字符串） | 取稳定基础名称；派生节点取派生操作的名称，不含显示序号或容器后缀。 | 原生事件可能有多个业务分支，同一动作也可能由多种事件提供证据。用它筛选同类操作，不据此识别某一次调用。 |
| `event_key`（字符串） | 取原生 `type`；有真实来源的同源拆分节点共用。无原生单条来源的合成容器不填写。 | 回查生产端类型及其载荷；与来源会话及原生序号一起定位记录。不是业务操作名称。 |
| `session_seq`（非负整数） | 节点的 trace 级展示顺序，根为 0。拆分节点各分一个；跨增量不重编号。 | 用于逐节点审计和界面排序；同一来源事件生成多个节点时也必须区分。不表示程序内部赋值顺序。 |
| `source_session_seq`（非负整数） | 取原生事件 `seq`，仅在可以定位一条原生记录时填写。汇总不随意取首条或末条的序号当作自身。 | 同一会话内用于原日志定位；相同序号的同源拆分不是多个原生动作，不同来源会话也可有相同原生序号。 |
| `source_session_id`（字符串） | 取经接收信封确认的来源会话；无值则不从节点名称、路径或时间猜。新增设计要求普通节点可从所属来源锚点无歧义解析；当前并非每个节点都显式写入。 | 将同号事件、跨会话模型请求及父子执行分开。只表示来源，不代表某一运行时对象实例，也不替代 `session_seq`。 |
| `source_time_ms`（整数，毫秒） | 有原生 `time` 才保留原值；不从展示 `startTime` 倒推。 | 时间概览上的源时刻。工具提交顺序可能晚于执行；模型生成的真实起止应另外读流计时。 |
| `description`（中文字符串） | 采用各节点定义的一至两句正文，说明位置、目的、适用分支和字段读法。无凭据、完整请求体、动态计数或标识符转储。 | 不打开源码也能理解这一行该读成输入、决策、结算还是只读诊断，单凭说明不改变 Agent 行为。 |
| `gen_ai.operation.name`（受限字符串） | 仅按 [AGENTS.md 对照](../../AGENTS.md#三元数据撰写规范) 使用，各节明确写出适用节点；其他省略。 | 分类，不是轨迹或调用标识。不能用最相似的标准操作名冒充 APUS 的状态、审批和专有决策。 |
| `record_phase`（可选字符串） | 仅取实际投影附带的阶段标记，例如历史种子阶段；没有则省略。若同源拆分需要保留阶段，按来源传播，不从名称猜。 | 区分历史前缀与当次执行；不能让旧回复混入本次调用或成本。 |
| `owner_status`（可选枚举） | 已出现归属证据但不能核实时标 `unverifiable`，不要用当前栈替代所有者。 | 表示所在原步或归组无法确定，不等于业务失败。 |

未经严格核对的 `relations.retry_of`、`relations.result_consumed` **只可供浏览，不可作为因果边**。当前代码按相邻最近尝试或待处理结果列表建立这些关联，并不逐项验证原生请求包含相应结果。要求复原执行依赖时，应按来源会话、调用身份和原生请求输入回查。[关系写入](../../src/autoeval/persistence/langfuse_traces.py#L3641-L3701)

### 命名验收样本覆盖分支，不只检查字符串格式

| 输入条件 | 预期名称与判断 |
|---|---|
| 同一父节点同一批或跨批连续两次工具操作；下一步骤又执行一次 | 前两次是 `tool_call`、`tool_call (2)`，有子过程时在末尾加 ` (container)`；下一步骤从 `tool_call` 重新开始。基础名始终不带编号。 |
| 同一次记忆召回的精排准备、结算，及可选历史阶段缺证 | 正常为 `memory_rerank_prepare`、`memory_rerank_result`；旧记录无可识别阶段用 `memory_rerank`，不把 `(2)` 用作结算名。准入同理。 |
| 同源词法索引 `scope=full`、`scope=bounded` 或旧载荷不明 | 分别为 `memory_index_initial_snapshot`、`memory_index_apply_updates`、兼容 `memory_index_rebuilt`；每支说明计数的原义及可重建性。 |
| 同源召回有 `queryFacts`、可选 `retrievalFacts` 和 `filterFacts`，随后决策另有可选 `selectionFacts` | 有对应事实才写查询、检索、过滤、决定和选择；同一事件拆节点时复用源编号，不复用节点编号。 |
| 系统未选中 Skill；首次收到未知注入来源 | 保留固定 `select_skill` 与空结果；未知来源不能拼进基础名称。 |
| 日志上传汇总或两个同父缺描述来源 | 都用同父计数；`operation_name` 分别固定 `log_flush` 或 `session_source`。两种记录都不伪造单条原生事件编号。 |

当前[命名守卫](../../tests/persistence/test_observation_projection.py#L1666-L1689)按字面事件键选样，检查主投影且允许点和连字符，不能独立覆盖动态分支、派生、汇总及同父显示行为。本次只核对文档样本和已知分支；落地时须将新名称、合成节点与上述正反例补入相应守卫，不改本次源码与测试。

### Input、Output 与缺失不是对称的

- **Input**写本动作消费的条件、输入和已明确引用的上游结果。**Output**写本动作产生的状态、选项、结果与可追索的业务身份。需要前后对照时，保留前后不同的事实，或由一处记完整变化、另一处保留必要引用。删一侧后另一侧已能回答所有问题，就去掉重复的一侧。`tool_call` 的模型提议是该节点的产出，按项目规范只在 Output 保留完整参数。角色消息等允许只有一侧有值。
- **文本保留全量**，含正文和已记录的工具参数原文；若生产端已裁剪，明确标明原文不可恢复，不用后来的文件补回。非文本消息块统一走 [`_readable_blocks()`](../../src/autoeval/persistence/observation_projection.py#L2380)，仅保留 `type` 与可用标识 `name`、`mediaType`、`url`、`path`、`id`。模型 `messages` 是可读转录，不是工具参数的完整原生载体；经严格配对的 `request_view` 原样保留为 Input 的特例。二进制附件本体、凭据和密钥不因要求精确而写到观察点；不能合法读回完整值时按缺证处理。
- **默认省略普通空值**（空串、空对象、空列表及 `null`），保留有意义的 `0`、`false`。必须区分“已检查而没有”“源端未记录”“不适用”：业务上的空事实，只按 `_EMPTY_IS_A_FACT` 或显式协议例外保留，例如未选技能的 `selected: null`、已检查的空候选、参数 `properties: {}`。不确定不能填 `null` 冒充已查明。
- **对照字段读得懂且可回查。** 例如 `turn/pre-step` 根据同一来源、精确消息 ID 解出 `{role, content}`，不只显示一组 UUID；未匹配项不得跨会话套用同名消息。关联键、引用目标、可选性在相应节点另外说明。位置、总数和耗时不应盖过正文、判断依据或业务结果。

### 逐分支验收字段，而不是只核标题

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

### 根节点：区分普通运行与评测题目

**出现位置：** AutoEval 的外层根节点，收起或展开同次运行的轮次与从属会话。DeepSeek Harness 参考视图从会话内的轮次开始；这个根是 AutoEval 的归集单位，不是一个原生会话操作。评测按 `evaluation_id` 和 `case_id` 归集，普通运行按真实 `run_id` 归集，不合成评测身份。只有评测有独立官方评分，评分写在对应 trace 的 Score，不写进观察点面板。

**Metadata.description：** 这一根节点说明本次运行从什么任务开始、Harness 最终交付了什么。展开子树查看模型和工具的实际结算；若为评测，官方判分另看同一 trace 的 Score。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `question_id`（评测才有，字符串） | 取信封 `case_id`；没有评测坐标的普通运行不填。 | 关联评测样本与官方评分，不替代运行、会话或 trace 的身份。 |
| Input · `question`（字符串） | 取受理时信封中的本次任务原文；评测是原题，普通运行是本次指令。不从末轮消息回填。 | 解释本次执行从什么请求开始；后续哪段文本实际进入模型，另查当次请求。 |
| Output · `final_response`（字符串，可缺） | 收尾时取有效 `run/end.data.final_response` 原文；未记录不以空答、最后一条助手回复或 Score 补足。 | Harness 明确交付的最终回答，可与题干比较；不能单凭它证明成功或得分。 |
| Output · `finish_reason`（字符串，可缺） | 取 `run/end.data.finish_reason`；现行接收用 `status` 回退，设计按原义区分，无明确结束原因则省略。 | 只解释该 run 为什么停止，不把技术状态当模型结束理由。 |
| Output · `run_status`（字符串，可缺） | 投影建议：取 `run/end.data.status`，与 `finish_reason` 分列；接收中断不合成终态。 | 区分执行结果与缺结算；成功不证明官方评分或轨迹已被确认写入。 |
| Output · `error`（字符串，可缺） | 投影建议：取 `run/end.data.error` 中允许持久展示的服务错误文本；源为 `null` 时按普通空值规则省略。 | 当执行失败时说明本 run 实际上报的原因；不是模型尝试的结构化错误，也不能用缺失错误判断成功。 |
| Metadata · `session_seq`（整数） | 设计固定为 0；刷新其他字段不换根身份。 | 区分根与所有真实、派生子节点。 |
| Metadata · `session_id`、`benchmark`、`harness`、`model`（字符串，可缺） | 取确认的根来源及评测信封；`model` 是该记录可得的评测模型标识，不代替每次请求的实用路由。 | 用于会话回查和筛选对比；不表示所有工具、委派及子调用都走该模型。 |
| Metadata · `dataset_sha256`、`question_type`（字符串，可缺） | 取评测输入身份与题型；只在源端提供时填写。 | 确认可比较的数据版本和题型，不影响 Agent 内部控制。 |
| Metadata · `channel_receipts`（对象，可缺） | 接收器从信封保留 `trace_kind`、`trigger_kind`、`run_id`、`request_id`、数据版本及各来源的 `source_session_id`、`seq`、`delivery_seq`、可用的 `parent_session_id`。 | 区分普通运行和评测，说明触发方式、来源与传输顺序。各类身份不可互代；接收回执不证明生产端证据齐全。 |

[当前根面板](../../src/autoeval/persistence/langfuse_traces.py#L456-L560)还合成同义 `messages`，逐字重复 `question` 或 `final_response`，并保留覆盖审计、诊断、Judge 等 trace 级查询信息。设计只在 `messages` 有题干或回答以外的独立消息事实且来源可靠时展示相应条目；不能把合成的单条 `messages` 称为原始消息序列。覆盖统计和 Judge 身份属于评测接收与评分审计，不作为 APUS 调用状态、运行结果或源码对象的证据。

<a id="event-run-start"></a>
### `run/start` → 运行受理关联，不新增业务节点

**位置与用途：** Python SDK 在启动执行任务前把受理事实加入上报队列。它标记会话各轮次之前的运行起点；不是原生 Session 事件，也不能证明工作进程就绪、模型已派发或评测已完成。AutoEval 保留该服务记录和来源回执，不把它投影成独立节点或子会话容器。

| 关联职责与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input 关联 · `historyReplay`（布尔） | Python SDK 接收 run 后，取本次实际请求的历史导入设置；历史是否持久化、是否允许继续提问以 `debug/history-replay` 回执为准。 | 说明是否走历史处理分支，不能把请求采用这个模式解释成已经成功恢复。 |
| Output 关联 · `acceptedAt`（时间） | SDK 取 `_report_run_start` 生成的受理时刻；只有配置事件回调及事件地址才写，不从首次助手输出倒推。 | 说明何时受理并形成该条上报记录；不表示首步、首 token 或工具体已开始。 |
| Metadata 关联 · `traceKind`、`triggerKind`、服务来源与序号 | 取服务事件及上报信封；根追溯沿用 `trace_kind`、`trigger_kind` 等已校验身份。原生会话序号不用于定位服务事件。 | 区分普通运行与评测以及触发方式；运行、请求、会话、评测题和轨迹各有身份。 |

<a id="event-run-end"></a>
### `run/end` → 收尾关联，不新建业务节点

**触发与源码：** Python [`HarnessService._report_run_end`](../../../Harness/APUS-Reflex-Agent/python/sdk/src/deepseek_harness/service.py#L1840-L1879) 在有事件回调、交付未关闭且有事件地址时，以独立的 `:service` 来源上报 `status`、`finish_reason`、`final_response`、`error`，并设置 `final=true`。这些值依据运行终态，不从末次模型结算推断。[接收器](../../src/autoeval/benchmarks/event_sink.py#L597-L693) 按交付顺序处理结束报告，回填[根 Output](#trace-root)，不另建 `run/end` 节点。独立执行结果回调、官方评分、Langfuse 提交与读回各有自己的完成条件；都不能从这一条服务事件推出。

<a id="unmapped-event-fallback-observation"></a>
### 未建模事件与会话头 → 保留来源，不转储面板

`session` 头提供会话、派生与历史来源种类等身份，不生成独立业务节点。未有字段契约的事件先保留在原日志或接收记录，回查其生产和投影归属；不把整个 `data`、事件键或运行结果状态直接拼成节点名。当前通用回退确可能这样展示，属于实现差距，不作为新字典的默认规则。

<a id="domain-model"></a>
## 轮次、请求与上下文

先看队列里等待什么，再核对步骤准入让哪些消息进入，最后从原生请求视图和助手结算核对模型实际收到和返回的内容。轮次和步骤提供查阅位置；它们的父子关系不等于源码调用关系，也不能证明请求已发出。

<a id="event-agent-inbox-spliced"></a>
### `agent/inbox/spliced` → `message_added`、`message_claimed`、`message_withdrawn`

**出现位置：** 到达、替换或撤回在会话记录区；认领放在消费它的步骤入口，有据可关联时与 `pre_step` 对照。**触发与源码：** [ReactLoopInbox.mutate](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L198-L244) 提交归一化后的队列修改。无实际变化不写；有插入时展示 `message_added`，包括替换；仅移除且源码标记撤回时改用 `message_withdrawn`（当前仍称 `message_claimed`）；仅移除且非撤回是 `message_claimed`。不为一次替换伪造两条源事件。

**Metadata.description：** `message_added`：消息进入下一轮或下一步的待处理队列；同一次操作也有移除时，读移除位置与数量来识别替换。`message_claimed`：Agent 从指定队列取走待处理消息，是否通过本步准入另看 `pre_step`。`message_withdrawn`：指定队列中的消息在进入模型前被撤回，这次不是模型或步入口认领。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `target`（`next-turn` / `next-step`） | 提交时取 `data.target`。删除 Output 中对队列名的机械复述。 | 队列归属决定何时轮到这批消息；下一轮队列可开启新轮，下一步队列可延续当前轮。 |
| Input · `start`（非负整数） | 投影建议：取归一化后的 `data.start`，从零开始。 | 在该队列的哪个位置修改，而不是步骤序号；和之前的队列版本一起确定实际移除或插入在哪里。 |
| Output · `messages`（有序对象列表） | `inserted[]` 按源顺序投影 `{messageId, role, content}`；正文按可读内容块规则。无插入时不写空面板。 | 新增的待处理消息。之后能否进入请求仍由认领和准入决定；相同正文不足以判定为同一消息。 |
| Output · `removedCount`（非负整数） | 投影建议：取 `data.removedCount`，未提供只在已核实的原生归一化规则下按零用于重放；不在面板补造零。替换当前 `removed` 和固定 `note`。 | 与位置和上个队列版本合起来确定移走哪些消息；这不是一次模型调用的消息数。 |
| Output · `canceled`（布尔） | 仅 `data.outcome=canceled` 时为 `true`；删除同义 `reason`。 | 原操作丢弃了队列中的消息，而非将它们交给下一步处理；替换旧项并插入新项时也可能成立。 |

**执行依据与缺口：** `sym-08768:method:mutate` 提供业务队列修改的可重放结果；须有同来源会话初态和连续前缀才能恢复前后队列。归一化位置不是原始实参，原生记录也不证明每次实时监听的调用、返回与副作用。

<a id="event-turn-start"></a>
### `turn/start` → `turn_start`

**出现位置：** 会话记录表中的一轮；有步骤或其他子节点才展开。**触发与源码：** [ReactLoopAgent.turn](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L428-L464) 先写轮次再准备首步；合成历史可含同样的轮界，但未发起新调用。保留。

**Metadata.description：** Agent 开始处理一轮排队工作，可能还未创建任何步骤；有据时显示该轮首批准入中能回查的第一条消息，其余看子节点。`gen_ai.operation.name=invoke_agent`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `entering_message`（角色和可读内容对象） | 展示时使用同来源轮次内首个可核准入的 `enteredMessageIds`，按序取首个能回查的 `{role, content}`；缺证不按相邻消息填。 | 本轮待处理任务的入口预览；可能不是人直接发的，也不构成全请求。拒绝、取消或无可进入消息时，可以只有轮界而没有模型调用。 |

**执行依据与缺口：** `sym-08761:method:turn` 的轮次边界可见；`sym-08761:attribute:phase` 的全部更替、拒绝前的局部状态和相同轮次的并发调度不由轮界证明。

<a id="event-turn-pre-step"></a>
### `turn/pre-step` → `pre_step`

**出现位置：** 请求之前的步骤入口，与记忆召回容器同属步骤而不进召回容器；只有提议而未打开步骤时留在所属轮。**触发与源码：** [ReactLoopAgent.preStep](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L306-L368) 由 Agent 认领消息，再合并运行时上下文和监听决定；记录进入、拒绝或取消。这条日志写入失败不改变实际决定。保留。

**Metadata.description：** 本步先取到 Input 中的待处理消息，再按 Output 的准入结果决定哪些消息可用于组装请求；拒绝和取消不等于模型已调用，也不能把候选消息当作已发送输入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `claimed`（有序消息列表） | `_index_messages()` 按来源会话与 `claimedMessageIds` 解析；投影建议为每项保留 `messageId`、`role`、`content`，找不到原文保留同位置的显式缺证引用。源端确认空批须与未记录区分。 | 监听器看到的待处理队列批次，解释该步为何被唤起；候选可能被删除或被其他来源的消息补充。 |
| Output · `disposition`（`entered` / `rejected` / `cancelled`） | 取准入结算原生枚举，不从是否有模型结算反推。 | `entered` 允许按准入批组装；`rejected` 阻断；`cancelled` 停止准备。`entered` 仍可能因空批或随后的取消不派发。 |
| Output · `blocked_reason`（字符串） | 原生 `blockedReason` 真实存在时填，保留原文。 | 为什么本轮被阻断；不能把未给原因解释为任务不合法。 |
| Output · `enters`（有序可读消息或引用列表） | 按原生 `enteredMessageIds` 字面顺序取；未改正文按 `messageId` 引用 Input，新增消息解析全文，未解析只标缺证。当前把原列表下标写为 `claimedRef`，而 Input 会压缩缺证项，可能错位；投影建议改用稳定 ID 或保留槽位。 | 给出真正获准进入本步的消息顺序。并不包括所有历史输入，也不证明准入后成功派发。 |
| Output · `changed_by_listener`（对象） | 取原生 `rewrite.addedMessageIds` 与 `removedMessageIds`，分别引用本节点已有消息；若未在面板出现，读回 ID 对应正文或标缺证。删除已有正文的副本。 | 给出默认批次被如何改写，帮助解释实际准入与最初认领为什么不同；不由净变化推断哪个监听器添加或移除。 |
| Output · `rejected_messages`（投影建议，有序引用列表） | 按原生 `rejectedMessageIds` 精确引用 `claimed`；只在源字段存在时写，不从全部已认领消息猜出。 | 能定位拒绝涉及哪些原始输入；不是某次模型判断的输入。 |

**对账反例：** 原生认领顺序是 `[m1, m2]`，只有 `m2` 有可回查正文。当前 `_pre_step_claimed()` 会省掉 `m1`，而 `_pre_step_outcome()` 仍可能按原数组生成 `input.claimed[1]`；该下标已无法定位可见列表。目标设计保留 `m1` 的缺证引用，并以同源 `messageId` 关联 `m2`，不会把 `m2` 当作第一条原生认领消息。此修订不改变现行写入器。

**执行依据与缺口：** `sym-08761:method:preStep` 关联队列批次与准入；有完整 ID 和正文时可重建本步候选到准入的有序变化。监听器各自的调用、返回、临时状态和确切副作用仍不可观测。

<a id="event-step-start"></a>
### `step/start` → `step_start`

**出现位置：** 轮次内的步骤分组，包含输入组装、模型尝试与工具执行。**触发与源码：** [ReactLoopAgent.turn](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L447-L475) 通过准备且未提前结束才写开始；历史输入另有重放路径。保留，不从步骤开始推断请求已派发。

**Metadata.description：** 一次模型请求准备与可能的工具执行开始；首条准入消息有据时显示，没有新消息时查前步工具及本步请求，不据此判断上下文为空。`gen_ai.operation.name=invoke_agent`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `entering_message`（角色和可读内容对象） | 同来源和轮步精确匹配的准入 ID 中取首个可还原项，按原文投影；不使用较晚的同名消息补缺。 | 快速辨认继续执行的前提；后续步骤可能仅因前步提议或结果延续，空面板并不表示模型没收到历史。 |

**执行依据与缺口：** `sym-08761:method:step` 的外部进入点可见，但 `PreparedStep` 全值、后续有效配置及取消信号的即时状态不由边界可知。

<a id="event-step-end"></a>
### `step/end` → `step_end`

**出现位置：** 本步骤的展示结尾；有精确归属的后置结算展示在它之前。**触发与源码：** [ReactLoopAgent.turn](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L464-L475) 在执行段 `finally` 写原生结尾；恢复也可补边界。保留。

**Metadata.description：** 本步执行段走到收尾，不保证成功；展示可等待已核对归属的异步结算，原生结束时点见 `source_time_ms`，不能拿展示顺延计算耗时。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `model_calls`（非负整数） | 写入器按关联到本步的 `assistant/message` 与 `assistant/attempt` 结算计数；设计不以聚合替代各结算，建议排除导入和补写并显式限为可观察结算。 | 便于判断本步出现几次可举证的模型结算；请求流启动前失败可能不产出助手结算，零不保证没有尝试。 |
| Output · `tool_calls`（非负整数） | 数本步骤顶层 `tool/call` 提议；不把 PTC 子调用也当作顶层调用。 | 表示模型提议过的工具数量；包含取消前未派发而补写的事件，不等于工具已执行。 |
| Output · `failed_tools`（非负整数） | 现行写入器累加步内 `message.isError=true` 的 `tool/result`，计数分支不区分历史裁剪替换。目标只统计本步的实际结算，不把同一结果的替换重计，也不把缺结果当成功或失败。 | 是已观察到的失败或取消结算数，不是失败的工具体尝试数；要判断是否执行或重试，仍要查结果、调度和工具体证据。 |
| Metadata · `display_order`（可选枚举） | 写入器把已核归属的异步结算展示在结束节点之前时标 `post_step_settlement_before_end`。 | 解释界面为什么这样排列；不改变原生 `step/end` 发生时间，也不表示异步任务已在原生结束前完成。 |

**执行依据与缺口：** 此节点提供收尾顺序和可复核计数，不给 `step()` 返回值或未结算异步任务的对象版本。源序、展示顺序与因果关联需分别使用。

<a id="event-turn-stopping"></a>
### `turn/stopping` → `turn_stopping`

**出现位置：** 轮次内考虑停止的步骤之后、`turn_end` 之前；可重复。**触发与源码：** [ReactLoopAgent.turn](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L476-L489) 在已有结束候选且下一步队列空时串行调用监听器；监听期间取消可不写。保留。

**Metadata.description：** 比较停止监听器调用前和调用后的下一步队列；两份有序快照相异，说明监听器改变了下一步，`outcome` 给出这次是停止还是继续。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `nextStepBefore`（有序消息引用列表或空状态） | 取串行派发前的 `data.nextStepBefore`；源端确认空时可用 `{status: "none", count: 0}`，缺证不显示空。 | 停止判断的前提；按消息 ID 引用本来源队列。正常分支从空队列开始。 |
| Output · `nextStepAfter`（有序消息引用列表或空状态） | 取监听完成后的 `data.nextStepAfter`；空与缺失同 Input。 | 实际剩下的下一步工作，决定当轮是否继续；ID 顺序变化也可构成差异。 |
| Output · `outcome`（`continue` / `stop`） | 取原生结算，`continue` 对应派发后队列非空。 | 说明 Agent 是否准备继续一步，而不是整轮成功、已刷盘或后台工作已完成。 |
| Output · `changed`（布尔） | 仅两份有效列表都存在时逐项按序比较，保留 `false`。 | 快速说明监听期间的净效果；不把相同快照解释为从未修改过，也不能据此定位具体监听器。 |

**执行依据与缺口：** 队列快照可证明净变化、给出控制依赖；队列在两次读之间的全部版本及各监听器参数、返回值仍无记录。

<a id="event-turn-end"></a>
### `turn/end` → `turn_end`

**出现位置：** 轮次及精确归属该轮的后置结算之后，是轮次展示结尾。**触发与源码：** [ReactLoopAgent.turn](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L469-L518) 在离开循环时写结束原因；历史修复和分支补边界不能当作本次停止。保留。

**Metadata.description：** 本轮到此收尾，按 `reason` 区分正常、达到输出上限、阻断、取消和失败；真实结束时间看原生事件，缺了后置结算不能假称已完成。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `reason`（带 `kind` 的对象） | 取源端结构化原因，保留 `aborted` 的取消来源或 `error` 的错误结构；缺字段不编成功。 | 说明循环为何退出。出现输出上限后普通步骤完成不会将其覆盖；具体拒绝、取消和失败仍按真实出口解释。 |
| Output · `blocked_reason`（字符串） | 投影建议：仅原生 `reason.kind=blocked` 且 `blockedReason` 存在时取原文。 | 解释哪个准入条件阻断本轮，不等于模型拒绝回答。 |

**执行依据与缺口：** 可核对该轮离开条件；不证明新的轮次是否随后因待办出现，也不提供内部 `phase.abort`、`wakeRequested` 重置和调用返回值的完整轨迹。

<a id="event-system-message"></a>
### `system/message` → `system_prompt`

**出现位置：** 首次生效提示位于所属请求的轮首，其余更新在请求步骤内；附加提示历史未加载时只显示已知文本。**触发与源码：** [ReactLoopAgent.step](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L534-L553) 把系统提示投影提交到消息表面；新系列或不支持历史更新时可替换，支持时可追加更新。保留节点，按规范迁移当前 Output 到 Input。

**Metadata.description：** 运行时为这次请求准备的系统指令；追加、替换和清除须按该事件的表面操作判断，只有配对请求视图能确认该次实际发送的有效提示。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `content`（可读内容块列表） | 投影建议：原读取 `data.message.content` 的规则不变，从 Output 迁入 Input；正文全量，非文本按统一白名单。 | 运行时送入消息表面的身份说明、行为要求与限制，可能影响模型后续决策；不是用户问题，也不是提供方调用的原始请求。 |
| Input · `surface_op`（原生表面操作） | 投影建议：存在时从信封 `surfaceOp` 选取其判别值与要求的真实来源引用，不转储整条信封。显式清除与空占位须由原生证据区分。 | 说明此提示是累计更新还是替换生效内容，影响重建下一请求的提示版本；不能用后来快照补当时的版本。 |

**执行依据与缺口：** 可以检查记录中系统正文版本及有效引用；`SystemPromptProjection.project()` 执行时用到的程序状态、未提交分支和真实发送尚需其他证据。本节点不另写独立 Output。

<a id="event-developer-message"></a>
### `developer/message` → `developer_message`

**出现位置：** 步骤内的请求分隔与助手结果之前；与同时发生的系统提示更新相邻，不把两条源事件混为一条。**触发与源码：** [ReactLoopAgent.buildRequest](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L776-L814) 比较生效请求头及工具集合，在目录增删符合更新条件时追加该消息。保留。

**Metadata.description：** 模型请求组装时补充的开发者层指令或工具增删；新增定义按这条消息引用的请求头核对，不从当前目录补旧定义。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `content`（可读内容块列表） | 原生 `data.message.content`，按顺序投影；全量文本，工具增删块在面板仅保留允许的标识字段。 | 指令或目录增量可以改变后续有效工具与约束；工具新增并不表示已调用它。 |
| Output · `headerSeq`（整数引用） | 投影建议：只在 `data.headerSeq` 存在且指向同来源 `request/header` 时用作当时定义引用，无法核实不改指邻近快照。 | 从这个请求头找新增工具的实际定义。关联不可验证时不能证明当次工具参数或目录已经按所见生效。 |

**执行依据与缺口：** 记录的是提交到消息历史的增量，不包含工具目录比较函数的所有中间值和调用入参。是否发给模型必须核对已配对请求。

<a id="event-user-message"></a>
### `user/message` → 消息提交或上下文注入节点

**出现位置：** 轮次与请求步骤内，排在请求分隔和助手输出前；导入显示在自己的历史轮次，只有证据明确的召回正文进入同一次 `memory_recall`。**触发与源码：** [ReactLoopAgent.step](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L545-L559) 在首个尝试将准入消息提交；[commitCompactionBody](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L576-L603) 也可追加替换检查点。历史导入不是重新投递真人输入。保留各已知来源节点；未登记非用户来源改为固定 `injected_message`，来源缺失用 `message_context`（当前会归 `user_question`）。[现行兼容拆分](../../src/autoeval/persistence/observation_projection.py#L4212-L4360) 在来源判断前匹配标记，设计上只在有模板证据时拆，不能仅因引用正文里含标记就把运行时注入变成真人问题。

| 来源或分支 | 节点 | Metadata.description |
|---|---|---|
| `source.kind=user`，非已标记历史重放 | `user_question` | 这是用户提交给本轮处理的原文；是否被实际发送仍查对应模型请求。 |
| `source.kind=user`，`history_replay` | `history_user_message` | 这是重放的既有用户消息，归历史轮步；不计作本次输入或新的准入。 |
| 有据的历史和当前问题模板 | `history` | 这部分是随请求附带的历史材料，不是本轮新增的提问；保留其在原消息中的顺序。 |
| 同一模板的当前问题片段 | `user_question` | 这是同一条模板消息中单列的当前问题，和历史片段共享源消息，不是新追加了一条消息。 |
| `agent-instructions` | `agent_instructions` | 工作区指令在请求前加入，说明该项目希望模型遵守的要求；它不来自用户本轮输入。 |
| `skill-catalog` | `skill_catalog` | 请求上下文收到可用技能目录，供模型决定是否使用；列入目录不等于装载正文。 |
| `skill-invocation` | `skill_invocation` | 已载入的技能正文作为请求上下文加入；正文用于约束后续操作，不是新的用户问题。 |
| `runtime-context` | `runtime_context` | 请求准备时加入环境快照，说明工作区和当时适用的操作条件；不证明模型已经按其中规则执行。 |
| `continuum-memory` | `memory_result` | 本次召回生成的正文进入待用上下文；按决策所引用的消息身份归组，是否实际发送另查请求视图。 |
| `reflex-memory` | `reflex_memory_message` | 监督或恢复路径补入先前材料，帮助模型恢复上下文；它不是用户重说了一次。 |
| `time-context` | `time_context` | 当前日期或时间被补入请求，为按日期解释任务提供共同基准；不视为用户指令。 |
| `tmux-context` | `tmux_context` | 已记录的终端会话状态被加入请求，为后续终端操作提供背景；不是新启动命令。 |
| `session-reference` | `session_reference` | 请求引用另一段会话的材料；本条是引用内容，不代表重跑该会话。 |
| `schedule` | `scheduled_message` | 先前排定的任务到点后成为本轮消息；不应归给此刻的用户操作，也不证明宿主会新写 `schedule/change`。 |
| `webhook` | `webhook_message` | 外部通知进入待处理上下文；消息到达不代表业务已经处理。 |
| `team-message` | `team_message_received` | 其他成员发送的消息已提交到当前 Agent 的可用历史；与队列送达、接收确认和实际派发分别核对。 |
| `system3-delegation` | `delegation_instruction` | 本轮接手委派时加入执行说明，指出应处理的任务；加入说明不是委派完成。 |
| `system3-goal-delegation` | `goal_delegation_instruction` | 目标委派的执行说明成为当前上下文；它约束目标范围，但不是任务验收。 |
| `system3-prefetch` | `prefetch_context` | 预取材料进入待用上下文，以便模型参考；不能据此称已读过所有候选材料。 |
| `system3-supervision` | `supervision_advice` | 监督路径补入建议，指出可改用的执行方式；是否采纳需看后续请求和执行。 |
| `model-selection` | `model_selection_context` | 用户角色的上下文说明当时的模型选择；模型实际采用的路由须看派发和结算。 |
| `ptc-mode` | `ptc_mode_context` | 请求前加入程序化工具方式的说明，影响模型如何构造工具请求；不说明子调用已执行。 |
| `tool-registry` | `tool_registry_context` | 工具注册说明被加入上下文；模型可用的实际工具还须看本次请求工具定义。 |
| `compact-checkpoint` | `compaction_checkpoint` | 压缩生成的检查点以摘要替换旧表面；它不是新增用户输入，不删除底层原生历史。 |
| 有 `source.kind` 但未登记 | `injected_message` | 来源未得到专用说明，以 Output 的原生来源为准；不把它当真人发言。 |
| 没有可核实的来源 | `message_context` | 当前只能核对已记录的消息内容，无法判断是用户亲自输入还是框架补入。 |

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `content`（有序可读内容块） | 消息提交时的 `data.content` 及其原始块顺序。分段节点仅写自己的原始片段；模板标题、日期和提示后缀不能凭字符串猜测，也不把视图解析结果当请求原文。 | 在请求前可核对真人消息、历史或注入的实际正文。正文可能影响模型回答，却不证明已发送、注意到或采纳。 |
| Output · `messageId`（字符串） | 原生 `data.id`；历史兼容若嵌在 `data.message.id`，只能在真实存在时取。模板两片段共享同一消息 ID、源序号和事件时间，节点序号不同。 | 与收件箱、准入和其他业务事实相连。ID 表示消息实体，不是对该消息的每一次读取。 |
| Output · `source`（带种类的对象） | 现行投影直接取 `data.source`；设计保留 `kind` 及该类型有证据的业务成员，如工作区指令变更、技能身份、团队消息来源或会话引用。投影建议：筛除与业务无关的内部字段，敏感绑定不复制。 | 区分消息由谁补入、为何补入；不同来源可使模型走不同分支。缺失不填 `user`；不能把来源写入基础名称。 |

**执行依据与缺口：** 用户消息版本可按 `(来源会话, messageId, 源序号及原生替换关系)` 精确追溯；召回按 `resultMessageId` 及已证明的 `recallId` 归组，不能按邻接。消息提交、配对请求和后续模型行为是三项不同证据；本记录不包含注入创建者的完整实参或内部变化。

<a id="event-request-header"></a>
### `request/header` → `llm_config`

**出现位置：** 步骤的模型请求组装区；读取配对调用的实际输入时可核对生效配置，不从最新快照回填早期调用。**触发与源码：** [ReactLoopAgent.buildRequest](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L761-L814) 按初始、恢复、配置变化或新系列分支写请求头；稳定重复的配置不要求重写。保留。

**Metadata.description：** 请求派发前冻结当时的路由配置、适配默认值和工具定义，并标明为何写入这份快照；看到快照不等于请求已发出。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `omittedSections`（对象列表） | 取源 `[{name, reason: "empty"}]`，仅实际存在非空记录时写。 | 组装阶段因内容为空而未渲染的段落，解释为什么这份请求中没有该段；不表示原始段落未声明。 |
| Output · `header`（请求头对象） | 取 `data.header` 生效快照：`config`（提供方、模型、输出上限、温度、停止条件、推理配置等以在场字段为准）、`adapterDefaults`、`tools`。保留语义空工具参数，按协议未指定不补默认；无关凭据不写。 | 规定后续请求使用什么模型选项与工具架构；适配器默认值不是请求监听器刚作出的修改，也不能用它填入原生请求未记的值。 |
| Output · `reason`（枚举） | 取 `initial`、`resume`、`change` 或 `series`，不靠快照时间推定。 | 显示写头是初建、恢复、配置有变或新系列；解释后续准备依据哪个配置版本。 |
| Output · `startsSeries`（布尔） | 投影建议：仅原生明确为 `true` 时记录。 | 是否开启新的请求系列，与写头原因是不同判断；新系列可改变已有提示的延续方式。 |
| Output · `configRewrites`（有序对象列表） | 投影建议：取源 `field`、`before`、`after`，只保留原生记录且允许呈现的配置值；值缺失与显式 `null` 分开。 | 比较请求监听器改写前后的有效字段，说明为何派发所用路由、上限或其他选项可能不同于初始配置；不能由净差异定位单个监听器。 |

**执行依据与缺口：** `sym-08761:method:buildRequest` 能提供请求头的已提交版本和可核净改写，不能给出监听程序的全过程或提供方实际接收的完整参数。

<a id="event-request-context"></a>
### `request/context` → `prompt_assembly`

**出现位置：** 步骤中请求分隔行之前，与系统提示和工具上下文一起解释装配。**触发与源码：** [ReactLoopAgent.buildRequest](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L815-L848) 在生效路由、窗口或系统提示更新方式变化时记组装上下文，不是一请求一条。保留；合并现行重复的 `tool_instructions`、`other_sections` 与 `composition` 展示。

**Metadata.description：** 显示组装时的路由、窗口与实际纳入的提示词段落；段落名和工具目录摘要用于核对配置，不代表已派发或含完整请求正文。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `provider`、`model`（各字符串） | 组装时各取同名原生字段。 | `provider` 指选择的提供方入口，`model` 指所选模型；二者共同决定可用接口能力和适配方式。派发成功不是它们的证据内容。 |
| Output · `context_window`（正整数 token） | 取 `contextWindow`，没有原值就不估算上限。 | 组装采用的输入输出合计窗口；空间不足时解释为什么后来可能压缩或调整输入，而非已消耗的 token。 |
| Output · `composition`（按用途分组的段落名） | 从 `sections[].name` 派生：`harness` 为身份、`deployment` 为部署角色、`tool` 为工具说明、`mcp-resource-servers` 为资源说明，其余保留来源；同组保持源序。投影建议：增加原序 `sections` 仅在需按顺序核对时，以不重复全量名称的引用式组织。 | 可辨认提示从哪些部分组装；组内或组间重排可能改变呈现顺序，但分组不能当作提示词原文或原始总序。 |
| Output · `systemPromptUpdate`（`in-history`） | 投影建议：源存在才按原值写，缺失不反推确切适配器策略。 | 指该路由支持将更新写进历史；影响系统提示使用追加更新还是重建版本。 |
| Output · `toolSchemaDigest`（字符串） | 取组装时源摘要；可按对应版本的工具集合校验，不拼后来目录。 | 标识工具定义集合的版本，帮助发现同名工具参数变了；摘要不可逆，完整定义必须查原生请求或已核的头。 |

**执行依据与缺口：** 可证明部分组装结果、触发上下文，不证明每次请求都经过同一阶段或全部组装函数的输入输出。源码段名不是提示文本。

<a id="event-llm-dispatch"></a>
### `llm/dispatch` → 仅请求关联，不建节点

**出现位置：** 原生会话日志中，在请求前缀与助手结算之间；使用生成记录检查器查看对应输入。**触发与源码：** [installRequestDispatchRecorder](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L231-L250) 启用后，在可识别的主循环流式请求进入时写入；其他直接模型请求和记录失败不因此产生这条事件。**处置：** 保留日志、不生成 Input、Output 或独立元数据；不可为每次内置模型调用伪造派发。

**关联字段：** 信封 `seq` 为本次 `dispatchSeq`；`data.sessionId` 须等于上报来源，`data.turn`、`data.step`、`data.prefixEnd` 与配对材料一致；`prefixEnd` 是请求使用的已提交前缀末端，不是派发自己的序号。按[生成输入和配对](#model-request-panels)精确匹配后，在生成节点写 `dispatch_seq` 与 `dispatch_prefix_end`。

**执行依据与缺口：** `sym-13097` 是流边界记录器，`sym-13098` 是按有效前缀复建请求的函数；派发记录不保证网络已送达，也不承载 `LlmService.stream` 或适配器的全部入参、网络重试或返回值。

<a id="event-llm-dispatch-settled"></a>
### `llm/dispatch-settled` → 仅结算关联，不建节点

**出现位置：** 原生会话日志中，引用生成记录检查器所对应的结算；回执通常晚于助手结算。**触发与源码：** [installRequestDispatchRecorder 的结算分支](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L163-L198) 要求流结束且已经看到原生 `assistant/message` 或 `assistant/attempt`，才安排追加。**处置：** 保留日志，不建独立面板；没有回执不证明没有调用。

**关联字段：** `data.sessionId`、`data.dispatchSeq`、`data.settlementSeq` 是精确关联值，其中 `settlementSeq` 引用实际助手结算的信封 `seq`，绝不能取本回执自己的 `seq`。视图未携带 `settlementSeq` 时才用本关联补值；两处均有时要求一致。字段最终以相同来源和已存在的源事件校验，见[生成输入和配对](#model-request-panels)。

**执行依据与缺口：** 关联可识别结算属于哪个主循环派发；回执并不替代结算，也不产生返回正文、异常或额外的模型调用次数。

<a id="event-assistant-message"></a>
### `assistant/message` → `assistant_response`、`history_assistant_message`

**出现位置：** 步骤内模型请求分隔之后的助手输出行；导入仅进入历史轮步。**触发与源码：** [ReactLoopAgent.step](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L588-L686) 写入正常提交的助手消息，也可提交取消时已保留的非空前缀；历史构造另有合成记录。[当前投影分支](../../src/autoeval/persistence/observation_projection.py#L2973-L3013) 按 `history_replay` 区分。保留两个名称，不用 `interrupted` 改名。

**Metadata.description：** `assistant_response`：本次模型提交的内容及结束情况，部分输出仍可核对；模型返回不表示工具或本轮已结束。`gen_ai.operation.name=chat`。`history_assistant_message`：历史中已经写过的助手消息，仅按原轮步显示，不计入本次模型调用、用量或首 token 延迟；无标准操作名。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `messages`、`tools`、`request_view` 及降级标记 | 仅本次 `assistant_response`，按[生成输入和配对](#model-request-panels)；历史节点不重建新请求。 | 对照本次回复与模型收到的历史、指令及可用工具；降级转录仅供查阅。 |
| Output · `content`（可读内容块列表） | 取结算时 `data.message.content`，保留完整文本及块序；非文本只留允许的类型、来源和标识。历史节点只显示已存正文。 | 助手实际提交的正文或可识别的工具提议。工具块要按 `id` 查对应调用，不把块标识当完整参数或执行结果。 |
| Output · `usage`（计量对象） | 实时结算优先取 `data.usage`（输入、输出、可得的缓存和推理 token），缺时取该次 `stream` 用量；历史不计本次用量。 | 核对本次调用的已报告消耗；数值不是是否达到配额、成功或进入下一步的独立裁决。 |
| Output · `finish_reason`（原生结构或兼容字符串） | 实时结算依次检查历史兼容 `finishReason`、兼容对象流终值、原生流 `finish.reason`；保留原失败码与消息，不填虚拟默认成功。 | 区分正常、工具提议、达到输出上限、失败或取消等结束情况，帮助解释后续调用、恢复或停止。 |
| Output · `interrupted`（布尔） | 投影建议：仅原生 `data.interrupted=true` 时写，缺记录不伪造中断或成功。 | 前缀被保存并不等于回复完整；它仍可能成为后续历史的一部分，取消原因可由轮次结算补证。 |
| Output · `messageId`（字符串） | 投影建议：取 `data.message.id`，不复用实时流的尝试 ID。 | 用于确认是哪条助手消息进入历史；不等于一次模型调用身份。 |

**执行依据与缺口：** `sym-08761:method:step` 结算及 `sym-08762` 的助手流对象可定位。正文和结束原因与请求一一配对之后，可证明这次主循环调用的业务输入和结算；流中全部局部变量、适配器内部参数及工具原生副作用仍未记录。

<a id="event-assistant-attempt"></a>
### `assistant/attempt` → `assistant_attempt`

**出现位置：** 本步请求后的失败或未提交助手消息记录；同一步的每次尝试单独查阅。**触发与源码：** [ReactLoopAgent.step](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L577-L650) 在流已开始但未提交助手消息的结算路径保存已收到的流；流开始前就抛出的错误可能没有此事件。保留。

**Metadata.description：** 这次模型尝试结束但未提交助手消息，可查看已收到的片段、结束原因和用量；它不保证已有重试，重试安排和实际开始另有记录。`gen_ai.operation.name=chat`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `messages`、`tools`、`request_view` 及降级标记 | 同[生成输入和配对](#model-request-panels)，不得借下一尝试的配置或请求视图。 | 说明这次尝试用了什么输入；缺证不能把失败原因归到猜测的配置。 |
| Output · `stream`（有序流片段列表或空状态） | `_stream_facts` 按记录顺序解出原生流帧及压包，文本、推理片段保留全文和原序，工具块保留类型与标识。投影建议：仅确认原生空列表时用 `empty`；缺字段或无法解码不叫空。 | 能区分无输出和已收到部分可读内容。未提交的工具片段不构成执行证据；没有对应节点时，参数不能由名称补全。 |
| Output · `usage`（计量对象） | 取该次流里实际记录的用量帧，不累计其他尝试；缺失不记零。 | 已有计量但没有正文，仍可能消耗资源；不能靠是否显示正文推断。 |
| Output · `finish_reason`（结构化结算） | 取原生流结束帧 `reason`，含实际失败的 `failure.code`、`failure.message` 等；无帧不编失败原因。 | 为后续重试或停止提供原因。没有助手结算并不证明流根本没启动。 |

**执行依据与缺口：** 本条不提交一条可用的助手历史消息；运行时流 `attemptId` 不是原生结算身份。无原生派发或结算时不得由最近失败强建调用边；启动前错误需从错误或重试边界另找证据。

<a id="model-request-panels"></a>
#### 生成输入、调用配对与计时

[生产侧请求视图](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L356-L404)是在指定派发的已提交原生前缀上重建的 Harness 逻辑请求。它可用于核对请求所含消息和工具定义，不是提供方实际收到的 HTTP 请求体。读数先区分**面板配对**、**离线验收**和**执行图中的消费关系**，三者的通过条件不同。

**现行面板配对。** [写入器](../../src/autoeval/persistence/langfuse_traces.py#L1129-L1235)只在来源、派发和结算均能核对时写入 `request_view`：

1. 视图的 `sessionId`、上报来源和 `llm/dispatch.data.sessionId` 必须一致；`dispatchSeq` 必须确指该来源真实存在的 `llm/dispatch.seq`，不能借根会话或其他子会话的同号记录。
2. `settlementSeq` 优先取视图中的整数；没有该整数时，从这一派发的 `llm/dispatch-settled.data.settlementSeq` 补取。若找到回执，输入的回执须属于同一会话；视图和回执都带整数时必须一致。最终序号必须精确等于本条 `assistant/message` 或 `assistant/attempt` 的原生 `seq`，不是回执自己的序号。**视图自带可核整数时，面板可在没有独立回执的情况下配对；这不等于离线审计也接受缺回执。**
3. 视图、派发和本次助手结算的 `(turn, step)`、`prefixEnd` 必须一致。任何一端缺所需的前缀证据时不使用视图。同一调用有多份匹配视图、多个候选无法用结算区分，或同一个已用视图被再次认领时，写入器报冲突，不挑最近一份替代。

| 当前材料 | 现行生成面板 | 能否作为实际输入证据 |
|---|---|---|
| 原生视图精确配对 | 附 `request_view`，标 `request_view_status=native`，并从该视图生成可读消息和工具定义。 | 可核该次 Harness 逻辑请求；不据标签判模型调用成功或网络送达。 |
| 同一步有原生派发，或有该上报来源的视图指向该步，但本次调用配不上 | 不附 `request_view`，保留累计转录，标 `transcript_kind=writer_transcript_legacy` 和 `request_view_status=unverifiable`。 | 只能供阅读；同一步出现证据并不意味着它属于本次尝试。 |
| 同一步没有上述派发或视图 | 仍按已有消息和工具目录形成旧式转录，现行不写上述两个标记。 | **没有标记不等于 `native`。** 目标设计应明示缺少原生证据，不改变旧日志的事实。 |

**离线审计与执行图。** [离线审计](../../src/autoeval/persistence/trace_reconciliation.py#L3114-L3357)按真实派发核对唯一结算回执、助手事件、视图和导出节点；只有视图、缺回执的材料不能以面板 `native` 标记放行。G4 还要求[同版适配器、profile 与提供方语义证据](../../src/autoeval/persistence/trace_reconciliation.py#L3619-L3655)。[记忆消费重建](../../src/autoeval/persistence/memory_request_evidence.py#L64-L135)另以同源回执定位助手结算，核对召回消息已在该请求前缀提交，并检查已配对视图中的消息 ID、来源和正文与原生提交相符：缺配对时不补消费边，已配对请求不含该消息也不能从邻接或同正文补边。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `messages`（有序消息列表） | 配对时从视图取可读转录，各消息保持角色和顺序，经 `_readable_blocks()` 做文本与非文本投影；无配对时可读转录不冒充请求。 | 说明模型在这一请求可参考的消息与历史；工具调用只显示允许的身份，完整参数查视图或实际工具提议。 |
| Input · `tools`（工具定义列表） | 配对时取 `request_view.tools` 原样，保留工具描述、参数结构及有意义的空参数；无可用工具时不制造一份目录。降级目录只能作为写入器所知近似。 | 当时提供了哪些工具和参数约束；不会证明模型选择或执行了其中的工具。 |
| Input · `request_view`（原生对象） | 配对成功才从 Envelope 顶层按驼峰字段原样保留。包括 `sessionId`、`dispatchSeq`、`prefixEnd`、`turn`、`step`、`header`、`messages`、`tools`（可选）、`toolHistory`、`settlementSeq`（可选）、`projectionTypes`；正文和工具参数不摘要。 | 为核对这次逻辑请求提供精确证据；按当时原生快照还原配置、内容与工具，不拿可读面板互相反推。提供方的字节请求、鉴权和网络连接不是它的组成。 |
| Input · `transcript_kind`（固定值或省略） | 未配对且同一步有原生派发或视图时，现行写 `writer_transcript_legacy`；完全没有上述证据时现行省略，目标设计明确标注为旧式转录。 | 标明可读消息来自写入器累计的转录，不是本次请求的原生快照。 |
| Metadata · `request_view_status`（枚举或省略） | 配对成功时为 `native`；同一步有原生派发或视图却无法配对时为 `unverifiable`；旧材料没有上述证据时现行省略。 | 说明 Input 的证据等级。省略不能当作已核实；`native` 也不代表调用成功或通过 G4。 |
| Metadata · `dispatch_seq`、`settlement_seq`、`dispatch_prefix_end`（原生序号） | 三列仅在精确匹配后写，分别取源派发、源结算和派发时前缀。 | 必须分别定位派发、结算和所使用的历史末端；三者不等于 Observation `session_seq`，不能互换。 |
| Metadata · `real_request_start_time_ms`、`real_call_start_time_ms`、`real_stream_start_time_ms`、`real_stream_end_time_ms`、`real_first_token_time_ms`（时间，ms） | 写入器从可核请求或流帧取原时点；流或首 token 未记录留缺，原生时间不加展示偏移。 | 时间概览分别显示请求等待与产生输出的区间；源证据不足不声称真实耗时。纯投影不驱动执行。 |
| Metadata · `ttft_basis`、`ttft_seconds`（起点种类及秒数） | 首 token 与流起点都有记录时计算；`first_token_seconds` 是同值旧别名。计时不依赖视图是否配对：一条同源回执唯一指向本次助手结算、派发在结算前、轮步和前缀相符且派发时点不晚于首 token 时，取派发时点，标 `dispatch`。没有与本次结算关联的派发回执、同一步也没有原生派发，且有可用的装配时间时，才可用旧近似起点，标 `request_timing_status=legacy_approximate`；其余以已记录的流起点计，标 `stream_open`。 | 先看起点再比较首 token 等待。`dispatch` 计时成立不等于原生请求视图已匹配；`stream_open` 只衡量流开始到首 token，不把步骤起点或同一步其他调用的等待算进来。 |
| Metadata · `total_generation_seconds`、`total_call_seconds`、`latency_basis`、`display_time_offset_ms`（计时与显示字段） | 证据齐全时用真实流结束减流开始，或减已确认的本次调用起点；基准和排序偏移按 [写入器计时](../../src/autoeval/persistence/langfuse_traces.py#L3095-L3178) 明示。没有精确派发时，只解释为流内计时或显式标注的旧近似口径。 | 生成时长、调用等待和展示顺延是不同量；展示偏移不是真实延时，不证明外部重试或步骤并发。 |

现行写入器还将 `input_tokens_total`、`input_tokens_cached`、`input_tokens_uncached`、`output_tokens_total` 写进 Metadata。设计不在此重复计量，保留在 Output 的 `usage` 或生成节点专用用量属性中；缺失不记为零。

<a id="event-llm-retry"></a>
### `llm/retry` → `retry_scheduled`

**出现位置：** 同一请求步骤的尝试记录之间，在实际重试开始前。**触发与源码：** [重试回退的 `backoff`](../../../Harness/APUS-Reflex-Agent/packages/llm/llm-retry/src/index.ts#L149-L191) 在允许重试且信号未取消时先写计划，再等待；延迟中取消可能没有后继开始。保留。

**Metadata.description：** 失败之后安排一次重试，Output 给出触发的错误和重试身份；安排并不表示等待已完成、请求已送达或后续成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `code`、`message`、`status`（错误码、全文、可选 HTTP 状态码） | 分别取安排当时 `data.failure.code`、`.message`、`.status`，缺状态不填默认。 | `code` 是分类与判断重试资格的依据，`message` 解释可读失败，`status` 为提供方 HTTP 状态证据；选了重试不表示错误已被修复。 |
| Output · `attempt`、`of`（正整数、可选上限） | `attempt` 取原生 `retry`；它按当前步骤内的提供方和重试策略分开累计。`of` 仅在原生带 `maxRetries` 时写；不把无上限模式填成零。 | 表示该重试链第几次安排重试及其有界上限，不含首次请求，也不是本步骤已经派发的请求数。 |
| Output · `retryId`（字符串） | 投影建议：取原生 `retryId`；它识别整条重试链。与实际开始配对用 `(来源会话, turn, step, retryId, retry)`，缺一项或同键冲突则不可核。 | 准确连接某一次计划与实际开始，不用同一步最近的失败猜一条因果边；它不是派发序号。 |

**执行依据与缺口：** 本事件证明这个插件安排了重试并开始等待，不证明后续请求已经构造或派发。重试计数来自[原生计划事件折叠](../../../Harness/APUS-Reflex-Agent/packages/llm/llm-retry/src/index.ts#L123-L136)，遇 `step/start` 或 `turn/end` 清空。同一步若改变提供方或策略，不把两条计数链合并；原生 `delayMs` 是计划等待，不是实测时长。无界策略也可能直接采纳[下游恢复者返回的重试决定](../../../Harness/APUS-Reflex-Agent/packages/llm/llm-retry/src/index.ts#L194-L216)而不走本插件的等待和记录，不从两条事件的有无推断是否重试。

<a id="event-llm-retry-started"></a>
### `llm/retry-started` → `retry_started`

**出现位置：** 当前步骤的重试入口，先于下一次可见的请求或结算。**触发与源码：** [重试回退的 `backoff`](../../../Harness/APUS-Reflex-Agent/packages/llm/llm-retry/src/index.ts#L188-L191) 只有取消感知的等待成功走完才写该条；取消不会用计划冒充实际开始。保留。

**Metadata.description：** 已安排的重试等待完成，恢复分支允许下一次请求执行；请求仍可能随后取消，不能把这条记录当作提供方已收到请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `attempt`（正整数） | 原生 `data.retry`；计划序号与后续尝试不可共享一个未经验证的身份。 | 这是实际进入重试分支的序号，而非首次失败或成功结算。 |
| Output · `retryId`（字符串） | 投影建议：取该事件值；与安排事件的精确键为 `(来源会话, turn, step, retryId, retry)`，缺失或冲突不猜配。 | 把真正开始与此前某一次计划对齐；同一链有多次重试，不证明本次请求已派发。 |

**执行依据与缺口：** `backoff` 等待完成后写下 `retry_started`，然后返回重试决定。主循环[再核取消及该决定](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L635-L660)，才会回到循环准备下一次请求。要证明某次尝试已进入 Harness 模型请求边界，另查该次原生派发和结算；即使查到同一步的下一条派发，如果没有明确引用将其归到这次重试决定，也不能因相邻就画因果边。现行 `relations.retry_of` 只给助手尝试节点引用最近记录的失败节点，不核对 `retryId`、重试序号与派发身份，只供浏览。

<a id="event-model-selection"></a>
### `model/selection` → `model_selection`

**出现位置：** 会话选择记录或请求之前的设置区。**触发与源码：** [ApiSessionAgentController.selectForNextRequest](../../../Harness/APUS-Reflex-Agent/packages/api/session-controller/src/agent.ts#L320-L346) 处理手动选择并写入会话；保留节点。当前把输入字段再次组成结论文字，改为只记录一次结构化结果。

**Metadata.description：** 为后续请求选定模型路由及可选推理强度，说明当时的手动覆盖；本次实际使用须查冻结的请求和派发。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `provider`、`model`（各字符串） | 投影建议：把 `data.provider`、`data.model` 从 Input 移到 Output，删除 `result` 的同义复述。 | 提供方选择路由入口，模型名选择请求目标；安装覆盖可改变后面的模型或能力，但不说明请求已发出。 |
| Output · `reasoningEffort`（字符串，选填） | 投影建议：按原生字段名输出已选推理强度，替换 Input 和 `reasoning_effort` 两处同值；缺失不补默认。 | 可能改变受支持模型的推理预算和适配参数；并非已报告消耗或实际响应速度。 |

**执行依据与缺口：** `sym-03844:method:selectForNextRequest` 的选定路由可见；是否被后来的重置、自动选择或请求监听改写，应各查自己的原生证据。

<a id="event-model-selection-reset"></a>
### `model/selection-reset` → `model_selection_reset`

**出现位置：** 会话设置或请求准备之前的路由变更记录。**触发与源码：** [ApiSessionAgentController.resetModelSelection](../../../Harness/APUS-Reflex-Agent/packages/api/session-controller/src/agent.ts#L348-L365) 仅存在手动覆盖才解除并写入。**处置：** 将当前原始事件回退改为专门节点和稳定基础名称。

**Metadata.description：** 会话解除手动模型覆盖，并将解除时已安装的模型保留为自动选择基线；这不是回到部署默认模型。后续请求还可能重新选型或被请求准备流程改写。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `baseline`（路由对象） | 投影建议：取 `data.baseline.{provider,model,reasoningEffort?}`，不从后来调用回填。 | 解除覆盖后回到的模型与可选推理强度；能够改变后续路由判定，但此记录不代表已运行该模型。 |

**执行依据与缺口：** `sym-03844:method:resetModelSelection` 的恢复结果可见；旧覆盖值需与可信的上个路由版本关联，当前载荷不提供旧对象完整快照或内部恢复返回值。

<a id="event-model-automatic-selection"></a>
### `model/automatic-selection` → `automatic_model_selection`

**出现位置：** 会话的输入获准阶段，先于实际请求；按关联输入解释当轮模型为何改变。**触发与源码：** [ApiSessionAgentController.installAutomaticSelection](../../../Harness/APUS-Reflex-Agent/packages/api/session-controller/src/agent.ts#L367-L401) 为获准输入绑定自动路由；手动覆盖和竞争输入可使自动改选让路。**处置：** 将原始回退改为专门节点，不转储事件。

**Metadata.description：** 一次已获准的输入被绑定到自动选择的模型路由，保留原基线供对照；是否采用以该轮真正的冻结请求和派发为准。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `requestId`（字符串） | 投影建议：取原生获准输入请求身份，按实际来源查，不当作 `dispatchSeq`。 | 将选型理由的作用范围限定到指定业务输入；不是模型提供方请求编号。 |
| Input · `baseline`（路由对象） | 投影建议：保留原 `provider`、`model`、可选 `reasoningEffort`。 | 自动判定前用于对照的基线模型；读者可借此理解路由是否被改选。 |
| Output · `selection`（路由对象） | 投影建议：取原生选择的 `provider`、`model`、可选 `reasoningEffort`，不从后续输出反造。 | 当轮获准使用的自动路由，可改变本轮模型与参数；不代表下一轮也使用同一路由。 |

**执行依据与缺口：** `sym-03844:method:installAutomaticSelection` 的选型边界有可核前后路由及请求身份；动态选型器的评分、候选和内部调用返回在本事件中不可观测。

<a id="event-compaction-start"></a>
### `compaction/start` → `compaction_start`

**出现位置：** 编号轮次的压缩记录区；原生 `turn:null` 的独立压缩列在两轮之间，不借最近轮次归属。**触发与源码：** [compactSurfaceRegion](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L233-L286) 验证选区及无未结算压缩后，写开启标记再开始摘要。保留；同一触发事实不同时出现在两个面板。

**Metadata.description：** 上下文压缩通过前置检查并取得开启标记；触发原因和自动调用方说明为什么进入这条路径，不保证已生成摘要或替换历史。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `trigger`（枚举） | 取源 `pressure`、`context-overflow`、`explicit-region` 或 `manual`。当前 Output `triggerKind` 为同值分类或缺失提示；设计不再重复归类。 | 区分容量压力、错误恢复、指定范围和手动入口，说明执行为何进入压缩；是否归属当前轮次由源 `turn` 决定。 |
| Input · `autoCaller`（字符串，可选） | 来源 `agent/pre-step` 或 `agent/request-error`；词面按协议，不以 `null` 补缺。显式 `null` 的非自动事实由存在的原生字段核实。 | 区分请求前规划和请求错误恢复；缺失没有证据，不能从时间位置猜是哪一个钩子。 |
| Input · `sourceCommandId`（字符串） | 投影建议：仅实际由命令关联且原生提供时取；同来源对照命令事件。 | 指明独立压缩由哪个命令发起，不代表命令已结算。 |
| Output · `compactionId`（字符串） | 投影建议：使用开启事件生成的原生 ID；按同来源配对摘要与结束，冲突不猜。 | 确认开始的是哪一次压缩；它是生命周期身份，不是实际模型调用身份。 |

**执行依据与缺口：** `sym-08372` 的开启条件和归属可核；验证前被拒、并行占用状态、选区原始请求实参和中间稳定性测试并不全在这条日志里。

<a id="event-compaction-summary"></a>
### `compaction/summary` → `compaction_summary`

**出现位置：** 本次压缩的摘要记录，按 `compactionId` 归所属轮次或轮次间独立区。**触发与源码：** [commitCompactionBody](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L555-L605) 在摘要生成与提交前检查后记录正文和选区，再写替换消息；后续步骤仍可能失败。保留，摘要与主循环请求不借用同一配对。

**Metadata.description：** 本次压缩提出用下列摘要替换选中的历史；后续的检查点和压缩结尾分别说明替换和收尾，不能由摘要正文推断模型已看到新历史。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `provider`、`model`（各字符串） | 当前投影在 Output；投影建议改放摘要调用的有效路由输入。 | `provider` 决定用哪条生成路径，`model` 决定摘要的模型，不应误读为主循环回复的提供方或模型。 |
| Output · `summary`（有序可读内容块） | 源 `data.summary`，保留文本与块序，非文本按白名单。 | 生成的实际摘要可作为替换历史的输入；是否启动了替换或被后续请求消费需要独立证据。 |
| Output · `replacedRange`（源序号区间对象） | 取 `shadowedRange.{start,end}`，端点都包含；不是展示序号。 | 圈定摘要覆盖的会话表面区间，不能据此断言区间内每条原始事件都被替换。 |
| Output · `shadowedSeqs`（有序源引用列表） | 投影建议：取源端实际选中的表面节点序号，按同来源追索。 | 精确指向摘要覆盖的离散节点，避免把夹在中间的仅日志事件算作被覆盖。 |
| Output · `shadowedTokenCount`（非负整数，估算 token） | 取源计量事实；不替代调用用量。 | 提示哪些旧内容因被替换而释放预估预算；不是模型收费或实际扣除量。 |
| Output · `compactionId`（字符串） | 投影建议：取源码记录的压缩身份，与开始、结束做同来源精确关联。 | 让读者确认摘要属于哪次压缩；同轮相邻不等于属于同一次。 |
| Output · `rawOutput`（有序可读内容块） | 投影建议：原生实际提供且与 `summary` 不同时保留，正文不截断；完全相同只保留摘要，未记录不补造。 | 若保留，可核对模型原始结果与最终采用的摘要为何不同；它不是替换后的消息。 |
| Output · `usage`（计量对象） | 投影建议：取本次原生输入、输出及可用缓存、推理用量；缺值不记零。 | 为独立摘要生成的真实消耗提供证据，不能同估算的覆盖 token 或主模型用量合并。 |

**执行依据与缺口：** `sym-08382` 记录选区与摘要成果；须查同源替换 `user/message` 的表面操作来证明状态版本变动。原生 `llmStreamCall=true` 只说明生成路径，主循环 `llm/dispatch` 不保证覆盖摘要；完整摘要请求是缺采集，不拼主流程的 `request_view`。

<a id="event-compaction-prune"></a>
### `compaction/prune` → `compaction`

**出现位置：** 上下文处理中的快速裁剪记录；不要把它自动挂进一次语言模型摘要。**触发与源码：** [ToolResultPruner.pruneSession](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-tool-result-pruner/src/index.ts#L136-L178) 找到可裁剪的旧工具结果时，先写计量事件，再以原生 `replace` 写较短的工具结果；无候选不写。保留。

**Metadata.description：** 框架尝试缩短较早的工具结果以腾出上下文，不调用摘要模型；本条先记裁剪目标，是否完成替换查随后的同来源结果引用。`gen_ai.operation.name=compaction`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `shadowedRange`（源序号区间） | 取 `start`、`end` 的含端点区间。当前裁剪分支逐条处理结果，两个端点相同。 | 告知准备缩短的是哪条历史工具结果；不等于删除原始日志。 |
| Output · `shadowedSeqs`（源引用列表） | 投影建议：用其作为精确关联列表；当已知它与单点区间完全同义时只呈一次，不重复写两个键。 | 为后续替换的来源精确定位；需要核对结果事件的 `sourceEventSeqs` 和 `surfaceOp`，不能仅用相邻事件相认。 |
| Output · `shadowedTokenCount`（非负整数，估算 token） | 取原结果估算量；不是新结果与旧结果的净差，也不等于收费。 | 说明先前工具内容所占估算预算，实际缩短是否改变后续请求还须查看其新版本。 |

**执行依据与缺口：** `sym-08410:method:pruneSession` 的业务变更要由旧结果、计量事件、引用该旧结果的替换事件共同确认；没有替换时，计量事件不能证明修改成功。裁剪函数的内部遍历、字符比较和具体参数未单独采集。

<a id="event-compaction-end"></a>
### `compaction/end` → `compaction_end`

**出现位置：** 同次压缩的结尾；有轮号归该轮，`turn:null` 仍在轮次间。**触发与源码：** [compactSurfaceRegion](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L286-L329) 正常收尾或尝试记录失败终态；关闭报错可留下未匹配的开启记录。保留，修正当前错误缺少 `status` 时被显示为“压缩完成”的问题；原生没有 `status`。

**Metadata.description：** 这是同次压缩的收尾，原生错误存在时显示失败；上下文是否推进、是否允许重试和是否完成持久化是三件不同的事。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `compactionId`（字符串） | 投影建议：取结尾真实 ID，按同来源关联开启；结束未出现时保留未结算，不伪造输出。 | 区分哪次压缩已出现终止记录；不是摘要调用 ID。 |
| Output · `error`（字符串） | 投影建议：保留源 `error` 全文；没有该字段不将其写成空错误。 | 解释失败的提交或摘要路径；即使出现错误，先前已经成功提交的局部修改可能仍有效。 |
| Output · `generationAdvanced`（布尔） | 投影建议：原字段存在才取，保留 `false`。表示关闭时的表面替换代次是否高于恢复基线。 | 新历史是否已经推进，是溢出恢复时能否安全重试的条件之一，并不证明摘要或整次业务成功。 |
| Output · `retryDecision`（枚举） | 投影建议：原生 `not-applicable`、`preserve-error`、`retry`。已证实当前 `recovered` 由同一 `retryAuthorized` 派生，不另重复输出；旧记录若仅有 `recovered` 保留其真实值并标口径。 | 溢出且代次推进、未取消时才允许重试，否则保留原错误；这里不是重试已开始或网络已送达。 |

**执行依据与缺口：** 同一压缩身份提供开启到收尾的业务顺序；`closingObservation` 只报告净条件，源日志中的结尾不能替代其后另行发生的 `flush` 或提供方重试结算。

<a id="event-image-offload"></a>
### `image/offload` → `image_offload`

**出现位置：** 请求或压缩重试之前的上下文处理记录；不能从归组推定具体失败调用。**触发与源码：** [offloadOldestImages](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-image-offload/src/image-offload.ts#L16-L46) 选择最早的可省略图片后追加目标记录；主循环和摘要均可调用，同一载荷里没有入口名或失败请求 ID。保留。

**Metadata.description：** 指定消息中的旧图片被标记为省略；后续适配时以文字提示替代其字节，原消息和附件不删除，也不保证重试已经发生。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `targets`（目标列表） | 投影建议：取 `targets[].seq` 和 `imageIndexes[]`。在原消息的图片子序中从零计，不数非图片块，既有已省略图仍占原索引；重复附件引用按实际出现位置。 | 精确核对本次改变了哪些消息版本中的图片呈现，后续模型请求只见省略提示，不因此得到当前图片的字节。 |
| Output · `messages`、`images`（非负整数） | 现行仅显示条数与图片数，分别取目标对象数量和各列表长度之和。设计上有 `targets` 即可计算，不另列纯计数行；兼容只见计数时不声称对象级覆盖。 | 表示这次省略的规模，不代表覆盖全部历史图片、释放多少真实预算，亦不能恢复具体哪个图片被省略。 |

**执行依据与缺口：** `sym-08395` 提供可用原生目标差量；没有一一对应的失败请求身份、尝试调用参数或省略前后提供方输入字节。后续有效请求须独立配对。

<a id="event-reflex-context-cache-anchor"></a>
### `reflex/context-cache-anchor` → `context_cache_anchor`

**出现位置：** 已知请求前的上下文保护记录；历史恢复补锚归准备步骤，不强挂某个派发。**触发与源码：** [installReflexContext](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-context.ts#L207-L236) 在主循环请求进入包装器时更新首个或前移锚点，也可为有旧请求痕迹但无锚点的历史补写。**处置：** 当前是原始事件回退，设计改为专门节点；不称为缓存命中。

**Metadata.description：** 运行时保留即将用于请求的历史保护锚点，避免后续替换越过已冻结范围；该锚点既不是缓存命中，也不是模型实际收到的字节边界。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `throughSeq`（源序号） | 投影建议：取该次锚点的原生历史终点（包含该序号），以同来源定位；不改成派发的 `prefixEnd`。 | 尝试保护的历史范围末端，重放时可连同旧保护值取较大者；本条不证明原有效保护值恰好等于这次数值。 |
| Output · `snapshot`（对象，选填） | 投影建议：仅需要比较冻结所依据的任务范围时取原生 `revision` 及可授权查阅的 `topic`、有序 `constraints`；原位置能精确引用时优先引用，不复制到元数据。 | 说明记录锚时上下文已知的任务表述和限制；它是已有状态的截面，不是此操作修改了目标或承诺向模型发送。 |

**执行依据与缺口：** `sym-10385` 安装的两条路径都可以产生锚；源端没有入口判别或调用 ID 时不能从锚点正好相邻的记录判断是哪条路径。`version=1` 用于解释原生载荷，不需作为业务面板。

<a id="event-reflex-context-projection"></a>
### `reflex/context-projection` → `context_projection`

**出现位置：** 请求前的上下文处理或恢复记录，跟随有确切归属的业务步骤。**触发与源码：** [apply](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-context.ts#L164-L182) 在修订仍匹配且有可用目标时记录应用的最终范围；省略动作不提交无法降低估算的目标，恢复无此限制。保留，不补造选段模型或工具身份。

**Metadata.description：** 运行时按原消息块省略或恢复指定文本范围，保留消息身份与调用关系；没有派发证据时，不能把表面修改当作已送给模型。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `revision`（非负整数） | 投影建议：取应用前核对的原生上下文修订；事件版本号不写入本字段。 | 防止在过期上下文上应用原选段，解释为何比较时必须找到覆盖前的正确消息版本。 |
| Output · `action`（`remove` / `restore`） | 取源端实际动作，不从计量符号猜。 | 表示后续派发时该范围会减少可见内容还是恢复内容；不修改原始日志，也不表示其他缺失片段已恢复。 |
| Output · `targets`（目标列表） | 投影建议：取同来源 `seq`、从零计 `block`、应用后的完整 `hidden` 区间和估算 `tokenDelta`。每段 `start` 含、`end` 不含，按 UTF-16 码元，`firstLine`、`lastLine` 从 1 起且含端点。`hidden=[]` 确认整个目标块恢复，按有意义空值登记，不以缺失代替。`original` 是校验参考，引用原生对应块验证，不转储一份重复正文。 | 精确定位哪些块、哪些字符后来对模型可见；依赖已核目标版本，`tokenDelta` 仅为新旧估算差，不是调用费用。 |

**执行依据与缺口：** 可从原生目标引用、原文校验和应用前后可见范围恢复业务上的文本投影变化；策略选择完整请求、各目标未入选原因以及函数内部调用实参仍不可观测，不能从本事件推断恢复前后的真实请求。

<a id="domain-tools"></a>
## 工具执行、审批与外部能力

先看工具准备和模型提出的调用，再按调用身份查排程、审批和结果。程序内部发起的子调用有自己的开始与结算；网页检索的后端请求、检索汇总和返回给模型的内容也是不同事实。

<a id="event-tool-catalog-resolved"></a>
### `tool/catalog-resolved` → `tool_definitions`

**出现位置：** 步骤内的请求准备区，和生效工具目录相邻。**触发与源码：** [`ReactLoopAgent.appendCatalogResolved`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L382-L400) 在提示词组装后写准入与排除项；可早于 `step/start`，展示归到对应步骤，源序号与时间不改。**处置：** 保留；修订“已发送”措辞，准备阶段的目录不是派发凭证。

**Metadata.description：** 看框架在这一步准备让模型直接选用哪些工具，以及哪些工具因作用域或程序化工具模式没有单独列出。实际派发的完整定义看严格配对的 `request_view`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `admitted`（对象数组） | 投影建议：按 `data.admitted[]` 原顺序保留 `{name, schemaDigest}`；当前只显示名称。只有登记空目录例外后才显式保留 `[]`。 | `name` 是准备提供给模型的工具；`schemaDigest` 是当时参数定义的摘要，可对照定义版本，不能还原参数结构。同名摘要不同表示定义有差异；目录决定模型可直接选用哪些工具。 |
| Output · `withheld`（对象数组） | 取 `data.skipped[]` 的真实 `{name, reason}`，只在有排除项时显示。 | `restricted` 表示作用域不允许直接列出；`ptc-collapse` 表示合并到程序化工具入口，不等于关闭该能力。用它区分“模型没被提供”与“模型有但没选”。 |

**执行依据与缺口：** 目录是 `PromptAssembly.tools` 及工具注册表遗漏解释的投影，与组装顺序相关；不含完整 `ToolLayer.tools`／`ToolLayer.restrictions` 的对象版本，也不证明派发发生。

<a id="event-tool-call"></a>
### `tool/call` → `tool_call`

**出现位置：** 步骤 → 该次工具调用行；同一交互中的审批和结果可展开查看。**触发与源码：** [`appendToolCall`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L298-L315) 在准备调用前追加；取消后未派发的调用也会成对补写 `tool/call` 与错误结果。**处置：** 保留；有子事实时才作容器，无子事实退为叶子。

**Metadata.description：** 工具阶段显示模型请求执行的工具与参数。这个节点也可能是取消后补记的提议，须结合配对结果或排程判断是否进入工具体。`gen_ai.operation.name` 为 `execute_tool`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `name`（字符串） | 取落盘时 `data.name`；不拼入 Observation 基础名称。 | 模型指定的注册名，用于工具查找；不存在或当前不可用时，提议可能直接失败。 |
| Output · `arguments`（字符串） | 取 `data.arguments` 的完整原始文本，不重新序列化；不重复到 Input。 | 模型提交的参数文本决定候选调用如何解析。空文本在源码中解析成 `{}`、不合法 JSON 保留为字符串，但界面不把解析结果当作模型原文，也不把原文当作校验、守卫或包装后实际执行参数。 |
| Output · `callId`（字符串） | 取 `data.callId`；与来源会话及该事件原生序号一起保存。 | 关联请求中的工具提议、执行阶段与最终结果；不能拿调用编号去匹配另一会话，也不能把它当成尝试号。 |

**执行依据与缺口：** [`executeToolCalls`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L61-L113)（`sym-08794`）从工具块生成候选，再按当时注册视图准备。记录没有完整的 `ToolRunContext`、实际尝试内的实参版本或副作用，不能恢复 `ToolRuntime` 内部调用边。

<a id="event-tool-pre-execute-decision"></a>
### `tool/pre-execute-decision` → `tool_pre_execute_decision`

**出现位置：** 工具调用的展开区，审批和工具体派发之前的决定。**触发与源码：** [`ToolRuntime.appendPreExecuteDecision`](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L2033-L2053) 在执行前监听或守卫给出判定时追加；无归属 Agent 不写。**处置：** 保留，补齐来源已给出的调用身份、判定阶段和询问结论。

**Metadata.description：** 工具派发前在这里检查策略、审批和适用的守卫。`decision=allow` 是执行前监听链的决定；同条记录若有 `decidedBy=guard` 和拒绝原因，应读成守卫拦下了派发，而不是已放行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `name`（字符串） | 取 `data.name`；不复制工具参数。 | 当前要判定的工具；不同工具可能经过不同守卫，不是成功执行的工具清单。 |
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，只在同来源会话与已知调用身份下关联。 | 将此判断归到正确的工具或子调用，避免并行同名工具串线；不决定权限本身。 |
| Output · `decision`（枚举） | 取原生 `allow`、`deny`、`ask` 或 `cancel`；它记录执行前监听链的 `gate.kind`，不是工具体终态。 | `ask` 后仍需核审批结果，`allow` 后仍可能被守卫拦下，`deny` 或 `cancel` 须结合后续结果读作未派发而非工具执行失败。 |
| Output · `reason`（可选字符串） | `data.reason` 有实际内容才保留全文，不推测未记录理由。 | 执行前策略给出的判断理由；帮助解释工具为什么没继续，不能从同名工具的理由反推。 |
| Output · `decidedBy`（`pre-execute` 或 `guard`） | 投影建议：取 `data.decidedBy`，不把 `attributed:false` 解释为具体监听器身份。 | 指派发前的哪一层形成决定；改变的是判定位置，不说明是哪位应答者或哪个插件。 |
| Output · `askResolution`（可选枚举） | 投影建议：原样取 `data.askResolution`；只有原生记录获准一次、取消、拒绝、不可用或无服务时保留。 | 说明执行前的询问怎样结束；只有获准一次能通过这项审批要求，结果仍由后续派发与结算确认。 |

**执行依据与缺口：** `decision` 和 `askResolution` 提供控制分支；不含执行前监听链各次调用的完整参数、返回值或现场工具注册表版本。

<a id="event-approval-asked"></a>
### `approval/asked` → `approval_requested`

**出现位置：** 轮次中的审批检查项；能核对调用身份时挂到对应工具下。**触发与源码：** [`ApprovalService.request`](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L226-L249) 先确认轮次开启，再分配编号并追加询问，然后才作判定。**处置：** 询问条件只写 Input，不重复写 Output；审批结论由同一编号的 `approval_decided` 单独承载。

**Metadata.description：** 这次操作进入审批服务，Input 给出所问的工具、调用和理由；策略可直接拒绝，不能据此断定已弹窗或有人等待。最终结论按同一审批编号查找。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `id`（字符串） | 取追加时生成的 `data.id`；旧记录缺失则不补造。配对键为来源会话与这次审批编号。 | 区分同一工具内或多次尝试发起的询问；只作关联，不是许可。 |
| Input · `toolName`（字符串） | 取 `data.toolName`。 | 审批请求指向的工具；名字相同不代表所问动作相同，参数看原调用。 |
| Input · `callId`（可选字符串） | 请求者实际给出时取 `data.callId`。 | 指向具体工具请求；缺失时仍可凭审批编号配对结论，不能用邻近工具补。 |
| Input · `reason`（可选字符串） | 取请求者给出的 `data.reason` 全文。 | 说明为什么请求批准；不是应答者的意见或权限来源。 |

**执行依据与缺口：** 询问是编号的创建点；`ApprovalService.request` 的 Agent、取消信号及应答链状态没有在本事件保存为可回放参数。

<a id="event-approval-decided"></a>
### `approval/decided` → `approval_decided`

**出现位置：** 对应 `approval_requested` 的结算；应用到工具链是一次授权决定，不是工具最终结果。**触发与源码：** [`ApprovalService.request`／`decide`](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L235-L249) 在获得规范结论后追加；[`decide` 的策略、应答和竞态分支](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L284-L337) 决定结论路径。**处置：** 保留；适配层从询问回查的工具身份放 Input，保留原生结论，删除同义 `approvalStatus`。

**Metadata.description：** 审批结果区分允许一次、拒绝、取消和通道不可用；拒绝可由会话策略直接作出，不一定有人答复。结合 `decisionPath` 看判定是怎样产生的。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `id`（字符串） | 投影建议：从 `data.id` 取值；同来源会话且唯一匹配同号 `approval/asked` 后才解析调用。 | 指明被结算的询问；原询问缺证时保留编号，不造工具或人工答复。 |
| Input · `toolName`（可选字符串） | 投影建议：从匹配询问取 `toolName`，目前在 Output。 | 让读者无需翻找即可知道决定作用于哪个工具；并发同名调用仍按各自编号区分。 |
| Input · `callId`（可选字符串） | 投影建议：匹配询问确有 `callId` 才回填，当前在 Output。 | 连到该次工具动作，不改变允许结果，也不匹配另一来源的同号调用。 |
| Output · `outcome`（枚举） | 原样保存 `data.outcome`。 | `allowed-once` 只准这次；`rejected` 拒绝；`cancelled` 没有继续审批；`unavailable` 是不能得到可用批准。后三者均不继续受保护的操作，但原因不同。 |
| Output · `decisionPath`（可选枚举） | `data.decisionPath` 原样保留。 | `session-policy` 是策略直接定案；`answerer`、`answerer-error`、`answerer-normalized` 分别表示应答返回、抛错或返回值不合法；`delegated-default` 是链末默认；`signal-aborted` 与 `abort-race` 区分开始时已取消和等待中取消。 |
| Output · `responder`（可选枚举） | 只在原生带 `unattributed` 时写。 | 表示应答链没有提供身份，不能把它译成“真人批准”。本字段用于解释归因，不驱动派发。 |

**执行依据与缺口：** `id` 对齐请求和结算，`outcome` 给出审批控制边；应答者实例及底层回调的实参与返回值没有采集。

<a id="event-approval-unavailable"></a>
### `approval/unavailable` → `approval_unavailable`

**出现位置：** 对应工具的执行前判定区域，独立于正常审批请求／结算。**触发与源码：** [`ToolRuntime.appendApprovalUnavailable`](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L1978-L2001) 在工具要求询问但没有审批服务的降级拒绝路径写入。**处置：** 保留名称，补显式面板；当前回退字段 `reason` 不对应原生 `askReason` 或 `denyReason`。

**Metadata.description：** 工具需要批准，但当前没有审批服务，因此该工具请求被拒，不会出现同编号的人工审批结论。这与审批服务到场但返回 `unavailable` 是两条路径。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，按来源会话关联工具。 | 指明被拦下的那次工具请求，不能拿它当审批编号。 |
| Input · `toolName`（字符串） | 投影建议：取 `data.toolName`，不复制参数全文。 | 说明哪个工具触发了询问要求。 |
| Input · `askReason`（可选字符串） | 投影建议：原样保留 `data.askReason`。 | 进入询问分支的业务理由；不是没有服务的原因。 |
| Output · `degradeCause`（`no-service`） | 投影建议：原样取 `data.degradeCause`。 | 没有取得审批通道，直接走拒绝；不表示用户没有响应。 |
| Output · `finalDecision`（`deny`） | 投影建议：原样取 `data.finalDecision`。 | 工具层没有取得批准，当前动作必须停止；不是工具体返回失败。 |
| Output · `denyReason`（字符串） | 投影建议：原样取 `data.denyReason`。 | 告诉读者本分支怎样解释拒绝；与 `askReason` 不互代。 |

**执行依据与缺口：** 此路径证明需要审批的操作没有通过该门槛，不生成 `ApprovalService.request` 的调用边；无审批请求 ID 不是采集遗漏。

<a id="event-approval-policy"></a>
### `approval/policy` → `approval_policy`

**出现位置：** 会话设置或子会话准备；它不属于一次工具调用。**触发与源码：** [`setApprovalPolicy`](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L101-L117) 持久化会话覆盖；[子会话策略覆盖](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L263-L279) 可注明委派来源。**处置：** 保留；只写实际设置，去掉由输入可完全复述的 Output `result`。

**Metadata.description：** 记录会话设置的审批覆盖：`ask` 才进入询问途径，`never` 会拒绝需要询问的请求；缺少覆盖记录时，不能从字典反推部署默认值。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `policy`（`ask` 或 `never`） | 取设置时 `data.policy`，依来源会话与源序维护最近已生效记录。 | 为接下来的审批设定分支；`never` 并不删除审批日志，`ask` 不保证有应答者。 |
| Input · `source`（可选枚举） | 原生 `data.source` 为 `delegation` 时原样写；不补来源。 | 标明覆盖来自委派而非当前会话的显式操作；覆盖仍只作用于其来源会话。 |

**执行依据与缺口：** 可回看会话覆盖的版本；`effectivePolicy` 的运行配置默认值和读取时点若无明示证据，不得据相邻事件补造。

<a id="event-tool-execution-plan"></a>
### `tool/execution-plan` → `tool_batch`

**出现位置：** 步骤下、相关工具行外层的排程分组；DeepSeek 视图没有同名原生行。**触发与源码：** [`runGroup`／`appendExecutionPlan`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L237-L295) 在组收尾、知道后续项有没有重新分类后追加；没有记录价值的空组不写。**处置：** 保留；展示可以把计划移到成员前，当前重排也会使用延后项及邻近事件，设计仅允许已核实启动的成员归组。

**Metadata.description：** 一组工具的实际排程方式：`parallel` 允许派发交叠，`exclusive` 形成排他屏障；末尾重新判为排他的项属于延后，不是本组启动。排程和展示次序均不是实测并发时刻。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `scheduleMode`（`parallel` 或 `exclusive`） | 取组结算时的 `data.scheduleMode`。 | 说明本组按并发池还是排他屏障调度；不表示池中每个工具实际同时启动。 |
| Output · `parallelGroup`（可选整数） | 投影建议：取 `data.parallelGroup`，限定在同来源的本步骤；非跨步 ID。 | 将此回复内的并发池分开；用于读取排程，不代替各调用的原始开始或完成时间。 |
| Output · `exclusiveBarrier`（可选布尔） | 投影建议：源端出现才保留，现行排他组写 `true`。 | 该组的排他工具是前后派发之间的屏障；字段未记录不能据此推断允许交叠。 |
| Output · `calls`（对象数组） | 投影建议：顺序保留 `data.calls[]` 的 `callId`、`name`、`exactParallel`、`reclassifiedTo`；并行组的尾项若改判排他，标为延后，不放进已启动成员。 | `callId` 和 `name` 指向请求；`exactParallel` 与 `reclassifiedTo` 说明实际排程类别。名单不能证明工具体已进入，取消后只补写的调用也可能不在名单。 |

**执行依据与缺口：** [`runGroup`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L116-L234)（`sym-08796`）在并发时仍按模型顺序提交结果；排程边能约束允许何时启动，不能证明两操作无数据依赖，也不提供私有槽位的逐次变化。

<a id="event-tool-ptc-dispatch-start"></a>
### `tool/ptc-dispatch-start` → `tool_ptc_dispatch`

**出现位置：** 程序化工具（PTC）的父调用下，显示程序内部发起的子调用。**触发与源码：** [`createRunCodeTool` 中的 `binding.start`](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/ptc.ts#L608-L640) 在调度器选中子调用后、准备与权限判断前追加。只入队或启动前放弃，不补开始。**处置：** 保留；修订为显式根、父、子身份归组，当前按层级展示不等于精确配对。

**Metadata.description：** 程序提交的子调用开始准备，展开可查结构化参数及其后结算。它不是模型发起的新顶层工具调用，也不证明子工具体已获准执行。`gen_ai.operation.name` 为 `execute_tool`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `name`（字符串） | 投影建议：从当前 Output 移到 Input，值取 `data.name`。 | 程序请求的子工具名；注册表用它定位工具与权限规则，不是父工具名。 |
| Input · `arguments`（结构化值） | 投影建议：按 `data.arguments` 保存日志用独立 JSON 解析副本；需要证明无参数时，`{}` 须登记为有效值例外。 | 说明子程序向调度器提交的实参，避免被接收侧原地修改影响记录；不是模型原始字符串，也不证明包装和校验后最终传入工具体的值。 |
| Input · `rootCallId`（字符串） | 投影建议：取 `data.rootCallId`，限同一来源会话。 | 关联最外层工具调用，隔离不同程序发出的同名子工具。 |
| Input · `parentCallId`（字符串） | 投影建议：取 `data.parentCallId`。 | 指立即发起这次子调用的程序调用，不能全部挂回顶层工具。 |
| Input · `subCallId`（字符串） | 投影建议：从当前 Output 移入 Input；同会话按 `{rootCallId,parentCallId,subCallId}` 核对唯一开始和结算。 | 区分同一程序、同一工具的重复调用；与尝试序号无关。 |
| Input · `submissionIndex`（可选整数） | 投影建议：原生存在时取 `data.submissionIndex`。 | 表明程序内提交顺序；实际派发、完成、日志追加不能按该序号推算。 |

**执行依据与缺口：** 此起点只证明调度准备。若要确认子工具体进入，必须按原生提议序号和根、父、子身份与[工具体记录](#event-tool-body-execution)配对；某些实现会先追加子提议再记录父工具体的进入，不能靠两行先后排除这种归属。没有工具体证据时保留缺口，不从准备参数和派发副本倒推实际参数或耗时。

<a id="event-tool-ptc-dispatch"></a>
### `tool/ptc-dispatch` → `ptc_dispatch_result`

**出现位置：** 对应程序子调用的结算行；缺匹配起点时在已知父调用内单独展示结果，不闭合邻近子调用。**触发与源码：** [`createRunCodeTool` 中的 `binding.settle`](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/ptc.ts#L563-L605) 先把值或错误送给沙箱程序，再整理并追加日志副本。**处置：** 保留。AutoEval 已在 Output 保留原生提供的父子身份、可读日志正文和失败详情；这些字段提供配对证据，但当前树写入器尚未保证并行或交错子调用按三个调用标识精确挂载。

**Metadata.description：** 这是程序子调用结算时写下的日志副本。内容可能因转存只剩预览和定位符；不能把它当成程序实际返回值、顶层模型输入或父工具最终结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `arguments`（可选结构化值） | 投影建议：仅匹配不到开始记录时，保留本事件实有的 `data.arguments`，标明未知起点；已有开始时不再重复。 | 让孤立结算仍能解释被提交的参数；不能由它倒造开始时刻或实际执行体的实参。 |
| Output · `name`（字符串） | 取 `data.name`，不从父工具名推断。 | 说明哪个子工具产生了这份结算；单次子调用失败不等于程序失败。 |
| Output · `rootCallId`（字符串） | 有值时取原生 `data.rootCallId`，定位时限定来源会话。 | 找到承载本次子调用的顶层工具。 |
| Output · `parentCallId`（字符串） | 有值时取原生 `data.parentCallId`。 | 指出直接接收子调用结果的程序调用。 |
| Output · `subCallId`（字符串） | 取 `data.subCallId`，连同根、父身份精确匹配开始。 | 将结果归到相应的重复或并行子调用，不靠相邻位置推断。 |
| Output · `isError`（布尔） | 取 `data.isError`，显式保留 `false`。 | 结果在程序侧走错误或成功值分支；父程序可自行捕获错误并继续。 |
| Output · `content`（可读块数组） | 取 `data.content` 的日志副本；文本保留已记录原文，非文本按统一白名单；不拼接已经省略的内容。 | 用于在历史中查看子调用的结果样貌。程序接收的是执行返回值或错误文本，不一定等于这里的日志内容。 |
| Output · `error`（可选对象） | 只在 `data.isError=true` 且确有内容时取 `data.error` 的 `name`、`code`、`reason`，不带其他字段。 | 解释子程序收到错误的大类及原因，不能凭该对象恢复程序收到的完整异常或其处理分支。 |

**执行依据与缺口：** 多个子调用的日志可能因副本整理而晚于程序实际收值；`submissionIndex` 和并发计数不是逐对因果证明。本事件不保存成功的 `result.value`，现有内容副本不足以逆推出完整返回。

<a id="event-tool-body-execution"></a>
### `tool/body-execution` → 仅执行关联，不建可见节点

**位置与用途：** 对应工具行或 PTC 子调用，供独立重建器核对一次实际工具尝试，不新增同级节点。APUS 只在启用 `recordBodyEvidence`、拥有同源提议且真正调用工具体时记录。

| 关联职责与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input 关联 · `arguments`（值证据） | 工具体执行入口使用准入后冻结的参数快照；不从模型的 `tool/call.arguments` 或结果文本反推。 | 说明工具实际收到的值，可核对提议与实参；不代表工具内部实参绑定、默认值或所有成员读取都已记录。 |
| Output 关联 · `phase`、`outcome`（阶段与值证据） | 进入时为 `entered`；结算时记录 `returned` 或 `threw`。可无损记录的返回保留值（包括真实 `null`）；异常或不可保存值按实际可用证据记录，不把后置结果替换当成原始返回。 | 区分正常返回、抛错和缺证；对模型实际可见的结果仍查 `tool/result`。 |
| Input / Output 关联 · `sessionReadSeqs`、`sessionWriteSeqs`（可选同源序号列表） | 工具体结算时保存实际报告的原生读取／提交引用；同一个值不复制到两侧。同步写入可以早于 `entered` 记录，但不能早于对应提议。 | 读取引用可标识开放轮次或目标版本；提交引用可核查目标或待办写入。工具后来抛错不抹掉已提交的副作用，字段缺失不等于没有读写。 |
| Metadata 关联 · `proposalSeq`、`callId`、`invocationId`、`receiverId`、`symbolRef`（关联身份） | 用同源提议和实际尝试身份配对，PTC 子调用再核 `rootCallId`、`parentCallId`；`receiverId` 标识运行时工具定义，`symbolRef` 是注册来源与工具名。 | 区分同一提议下的多次尝试，不冒充源码 `sym-*` 或对象实例全覆盖。只保留原生定位，不分配 Observation 展示编号。 |

详见[工具体调用证据合同](APUS/tool-body-evidence.md)。本地已验证部分实参与原始返回、目标和待办引用；实际加载版本及全量采集仍未验收。

<a id="event-tool-execute-deadline"></a>
### `tool/execute-deadline` → `tool_deadline`

**出现位置：** 对应调用的限时判定；与最终的 `tool_result` 区别。**触发与源码：** [`timeout-policy` 的 `tools/execute` 包装](../../../Harness/APUS-Reflex-Agent/packages/guard/timeout-policy/src/index.ts#L104-L147) 只为声明了 `timeoutMs` 的工具计时，收到下游结果后且有 Agent 才追加；下游直接抛出时没有这一结算。**处置：** 保留，纠正现行以“有错误码”判断到期的错误。

**Metadata.description：** `expired` 说明本层计时器是否真的到期并替换结果；有错误码不等于到期。`elapsed_ms` 计到本层收到结果，可能包含取消后等待工具退出的时间。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 投影建议：取原生 `data.callId`，一次调用下多条限时事实按各自原生序号保留。 | 将判定连接到该工具，不把不同尝试或嵌套包装的结果合并。 |
| Input · `timeoutMs`（整数，毫秒） | 投影建议：仅已安装限时并取得该事件时保留实际判定阈值；不用部署默认值回填。 | 本次真正启用的边界，与 `elapsed_ms` 一起解释到期；不是独立发布未使用的调参值。 |
| Output · `expired`（布尔） | 投影建议：按原生 `data.selfTimerWon` 派生；不再以 `finalErrorCode` 是否非空判断。 | `true` 表示本层计时器使包装器以超时结果替换下游返回；`false` 不排除其他失败或上游中止。 |
| Output · `abortSource`（枚举） | 投影建议：只保留用于区分业务结果的 `none`、`self-timer` 或 `upstream`，不附信号句柄。 | 区分未取消、本层计时器和上游取消；对上游是用户取消、外层限时等，不作进一步猜测。 |
| Output · `error`（可选字符串） | 原生 `data.finalErrorCode` 为字符串时保留原值。 | 当前包装层返回的结构化代码；没有代码既可能是成功，也可能是没有编码的失败，判断最终结果须看配对输出。 |
| Output · `elapsed_ms`（毫秒整数） | 取 `data.elapsedMs`，历史浮点兼容记录按现行显示取整。 | 这是限时判定需要的收尾耗时，不是工具体的独占执行时间。 |

**执行依据与缺口：** 有限时因果分支与包装层输出证据；没有独立的计时器起停时刻、信号状态各版本或工具体的完整实参及返回。

<a id="event-tool-retry-started"></a>
### `tool/retry-started` → `tool_retry_started`

**出现位置：** 对应调用的重试时间线上，不另建同级工具调用。**触发与源码：** [`retry-policy` 的 `tools/execute` 包装](../../../Harness/APUS-Reflex-Agent/packages/guard/retry-policy/src/index.ts#L127-L154) 检查工具声明、前一结果、尝试限额与取消，在退避后重新校验取消，通过才写入，然后再次执行。**处置：** 保留；将前次错误作为触发输入，不把已开始写成已成功。

**Metadata.description：** 前次失败后，重试策略结束退避并准备再次进入执行链；`attempt=2` 是第一次重试。`priorErrorCode` 用于回看前次失败，本条不证明下一次工具体已经进入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，按同来源和尝试身份配对。 | 指出是在重试哪次工具调用，不产生新的顶层调用 ID。 |
| Input · `toolName`（字符串） | 投影建议：取 `data.toolName`。 | 读者可直接辨认重试对象；不重复保存原始工具参数。 |
| Input · `priorErrorCode`（可选字符串） | 投影建议：从现有 Output 移入 Input，有字符串才显示；原生 `null` 是上次失败无可用结构化代码，不是成功。 | 上次失败的分类是本次重试的原因证据；缺码时不以配置或日志位置猜出错误。 |
| Output · `attempt`（正整数） | 取 `data.attempt`，包装器在再次调用下游执行链之前写入。 | 包含首试，`2` 是第一次重试；不是工具体尝试身份 `invocationId`，也不是同父显示编号。 |
| Output · `maxAttempts`（正整数） | 取原生 `data.maxAttempts`，只呈现本次包装器使用的上限。 | 包含首试的预算；即使还有额度，成功、取消或派发前中止也可能结束重试，不表示工具体必然执行这么多次。 |

**执行依据与缺口：** 包装器先收到上次下游结果，再按失败、取消和预算决定是否重试。`priorErrorCode=null` 只表示该错误没有结构化代码；失败本身仍可能符合重试条件。`tool/retry-started` 能说明包装器到了再调用下游的节点，不能证明下一次工具体已经进入；实际进入和结算须看[工具体原生证据](#event-tool-body-execution)。`callId` 按来源和提议核对，不把 `attempt` 与 `invocationId` 按序号直接配对，也不把 `backoffMs` 当实测等待。

<a id="event-tool-pipeline-error"></a>
### `tool/pipeline-error` → `tool_pipeline_error`

**出现位置：** 对应调用的工具流水线错误细节，可以先于最终结果。**触发与源码：** [`ToolRuntime.appendPipelineError`](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L2002-L2029) 记录处理阶段抛出的错误被归入工具失败结果；无归属 Agent 不写。**处置：** 保留；补已有调用身份，不把管线失败等同于工具体业务失败。

**Metadata.description：** `stage` 说明失败发生在准备、审批、守卫、执行包装或结果处理的哪个阶段。最终工具结果独立记录，本节点不能替代它。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，同来源精确关联。 | 指向遇到管线异常的调用；不把同一步的其他调用算成失败。 |
| Input · `rootCallId`（字符串） | 投影建议：仅需区分子调用世系时显示 `data.rootCallId`；与 `callId` 相同不再复述。 | 帮助查到嵌套调用的最外层工具，不改变失败归属。 |
| Input · `name`（字符串） | 投影建议：取 `data.name`。 | 说明哪种工具的处理链失败；工具名不是抛错方。 |
| Output · `stage`（枚举） | 原样取 `data.stage`。 | `pre-execute`、`approval`、`guard`、`execute-wrapper`、`projectContent`、`post-execute`、`materialize`、`finalizeContent` 区分拒绝前置与处理结果时出错。该阶段会把流水线转入错误结果。 |
| Output · `error`（对象） | 取 `data.error` 的 `name`、`message`、可选 `code`，保留消息全文。 | 说明如何失败；错误本身不能证明工具尚未运行，也不能归因到特定监听器。 |
| Output · `thrower`（枚举） | 投影建议：源端确实提供时保留 `data.thrower` 的阶段责任类别，不写实例标识。 | 区分守卫、审批服务、工具定义、监听器及注册表；用于归因，不驱动新的流程，也不能确定具体抛错实例。 |

**执行依据与缺口：** `normalizedToIsError` 是该事件的原生固定条件，不另作运行时可变字段。结算可能在失败后另写，不把阶段错误当作该调用或所有尝试的全部输出。

<a id="event-tool-result-rewrite"></a>
### `tool/result-rewrite` → `tool_result_rewrite`

**出现位置：** 工具调用的结果加工区。**触发与源码：** [`ToolRuntime.appendContentRewrite`／`appendPostExecuteRewrite`](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L1928-L1977) 记录处理器替换内容或规范值；只记录发生变化的阶段，不记录未改变的调用。**处置：** 保留，补调用身份，不承诺存在多阶段数组或前后正文。

**Metadata.description：** 查看哪一段处理替换了工具结果：可能替换展示内容，也可能先替换规范值再渲染。记录替换不等于两份文本逐字不同，也不证明工具执行成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `name`（字符串） | 取 `data.name`。 | 被改写结果所属工具；不表示是哪位监听器改写。 |
| Output · `callId`（字符串） | 投影建议：取 `data.callId`，同来源精确配对。 | 找到受改写影响的实际调用及最终结果。 |
| Output · `rootCallId`（字符串） | 投影建议：嵌套调用且区别于 `callId` 时保留 `data.rootCallId`。 | 将结果改写放回最外层程序执行，与实际被改写的子调用仍是不同层。 |
| Output · `stage`（枚举） | 取原生单值 `projectContent`、`post-execute` 或 `finalizeContent`。 | 标明投影、执行后处理或内容定稿阶段；同一次调用多次改写分别读，不以一个值概括全链。 |
| Output · `replacedField`（`content` 或 `value`） | 取 `data.replacedField`；不由最终文本猜测。 | `content` 表示替换结果展示内容；`value` 表示替换规范结果值并重新渲染，后续返回路径可能不同。 |

**执行依据与缺口：** 报告了哪一类结果变化的控制点，但没有原值、新值或改写器运行时身份；`attributed:false` 不能补成具体函数名。

<a id="event-tool-result"></a>
### `tool/result` → `tool_result`

**出现位置：** 目标设计把真实结算放在对应工具行下，把裁剪替换留在压缩上下文，不当成新的工具执行。**生产与现状：** [`appendToolResult`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L319-L339) 按模型调用顺序追加最终结果；[`pruneSession`](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-tool-result-pruner/src/index.ts#L145-L176) 也写 `tool/result`，但只替换历史内容。现行 [`placement_for()`](../../src/autoeval/persistence/observation_projection.py#L3071-L3084) 未按 `surfaceOp` 区分，两者均使用 `tool_result` 与关闭父节点的规则；下表的区分是目标设计，不是现行输出已经实现的保证。

**Metadata.description（实际结算）：** 工具历史收到了这次调用的结算内容与失败标记；它不是工具体内部的原始返回。只有同源提议引用匹配时才能确认对应调用。

**Metadata.description（历史替换，待投影）：** 压缩裁剪替换了历史中已有的工具结果内容，不表示工具重新执行、再次结算或改变了此前请求收到的内容。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `content`（可读块数组） | 从 `data.message.content` 提取，保留已落盘文本全文；非文本只保留类型和允许的来源标识。 | 展示结算或历史替换后框架保留给模型的内容；是否被某次请求实际消费仍要核对请求快照。 |
| Output · `isError`（可选布尔） | 保存原生 `data.message.isError`，不以错误对象代替；缺失不自动填 `false`。 | 说明该结果是否标为失败；可决定后续模型收到错误消息还是普通内容，但不能证明业务副作用是否已发生。 |
| Output · `toolCallId`（字符串） | 取 `data.message.toolCallId`；旧形状只有 `message.source.callId` 时保留为兼容值。同来源、同 ID 并核对可得的原生来源序号。 | 将结算连到确切工具提议，避免乱序完成时串到同名工具。 |
| Output · `error`（可选对象） | 从原生 `data.error` 取存在的 `name`、`code`、`reason`，兼容旧记录确有 `message` 时保留；不得生成缺失错误详情。 | `ABORTED_BEFORE_DISPATCH` 表示工具体未派发；`ABORTED` 不应与它合并，也不证明有任一具体副作用。 |
| Output · `call_event_seq`（可选整数） | 目标设计：仅实际追加结算从同源 `sourceEventSeqs` 中校验唯一的 `tool/call.seq`，并核对 `callId` 一致。 | 确认结算引用哪一份提议；有冲突不按栈顶、同名或最后一次调用补。 |
| Output · 历史替换的被替换结果引用（目标设计） | `surfaceOp.op=replace` 且范围与同源 `sourceEventSeqs` 相符时，引用相应旧 `tool/result.seq`；多次裁剪可逐级回查，不把引用当 `call_event_seq`。 | 区分原始结算与后续改写；旧记录缺失或引用冲突时，只显示可核内容并标缺，不关闭旧工具节点。 |

**执行依据与缺口：** 实际结算的 `sourceEventSeqs` 指向工具提议，裁剪替换的引用指向被替换的历史结果。当前[工具体校验器](../../src/autoeval/persistence/execution_graph.py#L333-L352)对可解析调用身份的 `tool/result` 统一要求该引用属于更早提议，未给历史替换单列分支；替换记录因此可能被拒为提议引用不匹配。本轮仅记录差距，不改变校验规则。展示出来的 `content` 不是实时工具体原始返回，也不保留全部私有 `meta` 或内部副作用。

**证明后续消费：** 用[本次请求的原生视图](#model-request-panels)核对同源工具消息是否实际进入请求，并在派发所用历史前缀上核对生效的结果版本和内容。裁剪保留原消息身份但可改内容，所以仅匹配 `toolCallId` 或消息 ID 仍不够。现行 [`relations.result_consumed`](../../src/autoeval/persistence/langfuse_traces.py#L3667-L3677)用待处理结果列表填展示关联，不验证该次请求输入；不能据此画消费边。

<a id="event-spill-spilled"></a>
### `spill/spilled` → `tool_output_spill`

**出现位置：** 工具结算或程序化子调用的结果细节。**触发与源码：** [`spill-policy.bound`](../../../Harness/APUS-Reflex-Agent/packages/spill/spill-policy/src/index.ts#L99-L158) 在可保留的内容超过预算、完整文本已保存且能构建有界副本时才追加；存储或副本生成失败维持内联，不以此事件补报成功。**处置：** 保留，补已有大小和调用关联，不重新复制工具正文。

**Metadata.description：** 工具结果超过内联预算后转存文本，当前记录保留有界副本和取回线索。`result` 与 `dispatch` 指不同副本，不表示程序或模型都收到完整原文。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 投影建议：取 `data.callId`，与同源调用及副本种类关联。 | 指出哪次工具产生了被转存内容；不把子调用结果拿去补父调用正文。 |
| Output · `toolName`（字符串） | 取 `data.toolName`。 | 标明产生内容的工具，便于查结果来源，不改变转存分支。 |
| Output · `label`（`result` 或 `dispatch`） | 从 `data.label` 原样取；不按父节点猜。 | `result` 指工具结果副本，`dispatch` 指子调用相关副本；后者不保证等于子程序收到的规范值。 |
| Output · `locator`（字符串） | 保存 `data.locator` 可授权展示的定位符，不展开存储访问凭据。 | 供获准读者找回存储的文本；非本地路径保证，也不证明将来仍可读取。 |
| Output · `omitted_bytes`（整数，字节） | 映射 `data.omittedBytes`，UTF-8 原文本字节。 | 被有界副本省去的原始文本量，不是存储全文大小；说明模型为何只看到部分内容。 |
| Output · `spilledBytes`（整数，字节） | 投影建议：原样取后端返回的 `data.spilledBytes`。 | 已转存文本的存储大小，与内联省去的字节不是同一统计口径。 |
| Output · `omittedImages`（整数） | 投影建议：从 `data.omittedImages` 取，按副本实际省去的图片计数。 | 说明文本以外是否也省去了图片；定位文本不等于找回二进制图片。 |

**执行依据与缺口：** 能证明本次产生了替代副本；日志不保存舍弃的逐块版本、完整程序返回值或存储系统内部状态。只有原生定位符成功读回才能把转存文本作为可追踪值使用。

<a id="event-deliverables-presented"></a>
### `deliverables/presented` → `deliverables_presented`

**出现位置：** 轮次结果区；能对上调用时关联到呈现工具。**触发与源码：** [`tool-present` 的工具结果监听器](../../../Harness/APUS-Reflex-Agent/packages/deliverables/tool-present/src/index.ts#L84-L109) 在开放轮次内、文件检查完成且最终结果未标错时追加清单。**处置：** 保留；同源调用身份补入关联字段，不复制文件全文。

**Metadata.description：** 这轮向用户列出了哪些交付文件。清单不证明用户已打开、文件此后不变或交付已验收。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `callId`（字符串） | 投影建议：取 `data.callId`，同源查回对应呈现调用。 | 说明哪一次成功的呈现触发它；不代替 Session 身份或展示序号。 |
| Output · `files`（对象数组） | 取实际追加的 `data.files[]`，保留 `path` 与实有 `description`，不补无记载的文件。 | `path` 指向向用户展示的文件；`description` 是关联说明而非内容摘要或验收意见。只解释用户会看到什么，不改模型的执行分支。 |

**执行依据与缺口：** 可证明呈现动作与该工具结算的关系，不保存文件版本、写入调用、完整内容或用户后续操作。

<a id="event-workspace-changes"></a>
### `workspace/changes` → `workspace_changes`（有有效清单时）

**出现位置：** 轮次结果区的工作区变更摘要，与交付清单分开。**触发与源码：** [`TurnRecorder.record`](../../../Harness/APUS-Reflex-Agent/packages/deliverables/workspace-changes/src/recorder.ts#L332-L368) 最多向持久事件放轮次，文件明细另由宿主保存，释放后不可读；首次无变化可不写。**处置：** 有可核实明细时保留；仅有轮次标记时原样留日志，不创建空 I/O 观察点，也不补成无变化。

**Metadata.description：** 本轮宿主观察到的工作区文件变更；只显示有来源的清单，不替代交付物列表或整个工作区审计。若只有持久化标记，历史文件清单不可据此恢复。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `files`（路径数组） | 当前只能从收到的扩展 `data.files` 投影路径。设计要求按来源会话和原生序号核对录制器快照；没有可靠读回入口或来源不唯一时不填。若确能证实空快照为清空旧摘要，须登记空值例外，不能拿缺失补空。 | 列出宿主实际记录的文件变更；只用于检查这轮可见的工作区变化。记录本身不会令文件再改动，也不能证明所有路径都被检查。 |

**执行依据与缺口：** 原生 `turn` 只定位，不能恢复清单。要还原具体文件状态变化，需要同一宿主 Session、事件原序号关联的快照及其覆盖范围；路径不能推导前后内容、写入调用或依赖。

<a id="event-exec-endpoint"></a>
### `exec/endpoint` → `declare_execution_endpoint`（设计名）

**出现位置：** 来源会话中的执行环境准备区，位于对应消息投递前。DeepSeek Harness 参考视图没有同名行；这是 APUS 补充的环境声明，不挂入后续某个工具调用。**生产与现状：** [`HarnessSdkJsonRpcServer.promptActive`](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/server.ts#L875-L907) 在调用方显式提供 `execEndpoint` 时先写声明、再调用 `followup`。现行写入器用原始键 `exec/endpoint` 回退，Input 为原载荷，缺专用说明；下表是目标设计，尚未接线。

**Metadata.description：** 用户消息进入会话前，服务收到并记录了这次提交指定的执行环境。远程文件与子进程操作可能读取所属会话的最新声明；这里不证明哪个工具实际选用了它，也不证明端点连通。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `endpoint`（可选字符串） | 取 `data.endpoint` 的获准展示标识，不公开凭据、认证查询参数或未授权地址。无安全可显示值时省略，原值仅按源日志权限访问。 | 说明这次提交声明的执行环境。远程文件和子进程提供方查找所属会话的最新非空声明；找不到时使用各自配置。新声明可能改变后续工具访问的工作区或执行服务，但本节点不是实际选路结果。 |
| Input · `requestId`（可选字符串） | 取 `data.requestId`；生产端在追加时填的是即将投递的 `message.id`。用同一来源会话和完全相同的消息 ID 回查；未提交、异源或错配时保留原生标识，不附消息正文。 | 定位哪条提交附带了这次声明。它不是 JSON-RPC、评测或工具调用编号，也不限定声明只对这条消息有效。 |
| Output · 无 | 此事件只记录声明，不产生连通性、工具选路或执行结果；这些事实另查实际工具记录。 | 没有 Output 不等于工具失败或成功。 |

**设计反例：** 未提供端点不产生此事件，不为部署默认值伪造声明；有声明而消息尚未提交时，不把声明写成消息已投递。若获准标识和消息 ID 均不可展示，只保留源记录，不生成空节点。

**执行依据与缺口：** [文件提供方](../../../Harness/APUS-Reflex-Agent/packages/fs/fs-remote/src/index.ts#L74-L88)与[子进程提供方](../../../Harness/APUS-Reflex-Agent/packages/subprocess/subprocess-remote/src/index.ts#L110-L126)的源码证明查找规则；要连到某次实际工具调用，还需证明该次读取的是哪个声明版本。不能因日志相邻就补一条实际选路或连通的边。

<a id="event-tool-provider-selected"></a>
### `tool/provider-selected` → `tool_provider_selected`

**出现位置：** 能关联时在工具调用下的选路细节，不能关联时与步骤内外部能力记录并列。**触发与源码：** [网页能力的 `recordProviderSelection`](../../../Harness/APUS-Reflex-Agent/packages/web/web/src/index.ts#L214-L238) 与[语言服务同名入口](../../../Harness/APUS-Reflex-Agent/packages/lsp/lsp/src/index.ts#L170-L198) 记录选中的实现及本次结果。**处置：** 保留一个共享名字，以能力字段区分；将运行结果与选路原因分开。

**Metadata.description：** `capability` 说明要使用网页搜索、网页抓取还是语言服务，`selectionMode` 说明选路规则。`provider` 是选到的后端，`outcome` 才区分这次调用是结束还是因异常失败。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `capability`（枚举） | 取 `data.capability` 的 `web-search`、`web-fetch` 或 `lsp`。 | 指明调用使用哪类能力；不同能力从各自注册的后端选路。 |
| Input · `callId`（可选字符串） | 源端实际携带时取 `data.callId`；不凭相邻事件补号。 | 把选路和实际工具绑定；没号时只能解释这项能力，不能归因到特定工具。 |
| Input · `selectionMode`（枚举） | 取原生 `configured`、`auto-single` 或 `extension-route`。 | 表示显式配置、只有一个可用提供方或按扩展名路由；不同模式会让后端候选不同。 |
| Input · `operation`（可选字符串） | 投影建议：原生存在时原样取 `data.operation`。 | 指明语言服务等能力内实际选择的操作，不用工具名代替。 |
| Output · `provider`（字符串） | 由 `data.providerId` 映射。 | 这次能力操作选中的实际提供方；不凭选中认定响应成功。 |
| Output · `outcome`（`completed` 或 `failed`） | 投影建议：直接保留原生结论，代替可以由其他字段复述的 `result`。 | 区分提供方完成调用还是抛出错误；完成不表示模型已消费响应。 |
| Output · `language`（可选字符串） | `data.languageId` 存在时映射。 | 显示语言服务路由识别的语言；不是最终回答的语言。 |
| Output · `fallback_candidates`（可选数组） | 源端提供 `data.fallbackChain` 时按记录顺序保存；空数组若用于证实已计算而无后续候选，须登记例外，不改成候选总数断言。 | 表示回退候选链，不是逐个后端已被尝试的凭证。 |

**执行依据与缺口：** 选择模式与结果可约束选路分支；不包含候选提供方的完整实例状态、响应、配置或逐次回退调用边。

<a id="event-web-deepseek-search-llm-request"></a>
### `web/deepseek-search-llm-request` → `web_search_request`

**出现位置：** 网页检索工具展开后的提供方请求；不与主循环 `assistant_response` 配对。**触发与源码：** [提供方 `recordRequest`](../../../Harness/APUS-Reflex-Agent/packages/web/web-search-deepseek/src/provider.ts#L233-L257) 在协议请求尝试前调用，[插件回调](../../../Harness/APUS-Reflex-Agent/packages/web/web-search-deepseek/src/index.ts#L130-L135) 只在可归属发起 Agent 时落盘。**处置：** 保留；现行把 `chat` 标在本节点，设计按标准对照表仅给 `web_search` 标 `chat`，本节点不填。

**Metadata.description：** 网页检索提供方向模型服务尝试发送的请求。一次检索可能尝试多个协议，只从本行确认尝试内容，不能得知后端是否收到或返回了什么。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `body`（协议对象） | 保留 `data.body` 实有快照；[Messages 或 Responses 请求原形](../../../Harness/APUS-Reflex-Agent/packages/web/web-search-deepseek/src/protocol.ts#L68-L124)不统一改写；记录不含认证请求头，不从认证配置补值。 | `model` 指检索请求模型；`messages` 或 `input` 携带实际查询；`tools` 限定所用搜索能力；`max_tokens` 或 `max_output_tokens` 限定此请求的输出。字段按原协议读，不能把它当主循环模型输入。 |
| Input · `callId`（可选字符串） | 投影建议：从 `data.callId` 取，按同源搜索工具关联。 | 将此尝试归到某次检索，不将一次工具调用下的多个协议请求合并。 |
| Input · `apiVersion`（字符串） | 投影建议：取 `data.apiVersion` 实值，不据它猜具体请求形状；原生只记录配置版本。 | 说明构造请求所用的配置版本标识，不保证该值随所有协议一并发出。 |
| Input · `endpoint`（字符串） | 投影建议：只保留 `data.endpoint` 获准查看的协议路径或端点标识；不暴露凭据。 | 区分本次尝试的目的端与协议，不等于对方受理。 |

**执行依据与缺口：** 按原事件序号分开多次尝试；没有该尝试对应的响应、实测网络确认或精确完成时刻，不把工具整体搜索结果倒填为这个协议请求的输出。

<a id="event-web-search-route"></a>
### `web/search-route` → `web_search`

**出现位置：** 网页检索工具的搜索汇总；查询原文看调用，返回给模型的来源正文看结果。**触发与源码：** [`applyWebSearchTool.execute` 的 `record`](../../../Harness/APUS-Reflex-Agent/packages/web/tool-web/src/search.ts#L442-L493) 在查询汇合成功或捕获失败时追加；无归属发起者时可能缺记录。**处置：** 保留；删除由字段可复述的成功说明，纠正 `truncated:false` 不能证明“全部交给模型”。

**Metadata.description：** 查看一次网页检索的完成或失败，以及成功时合并后的来源数量和上限影响。失败不等于没有搜到结果，成功也不证明后续模型请求已经读取这些来源。`gen_ai.operation.name` 按规范为 `chat`（当前未写，属投影建议）。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（可选字符串） | 取源端 `data.callId`，用同源精确匹配工具；缺失不猜配。 | 知道哪一次搜索产生此汇总，不复制原查询或工具输出。 |
| Input · `selectionMode`（可选枚举） | 仅兼容源事件带 `data.selectionMode` 时写；正式 APUS 写入未提供该值时看显式关联的选路节点。 | 解释这次搜索采用的后端选择方式，不能从已返回的后端反推。 |
| Output · `provider`（可选字符串） | 取已有 `data.providerId`。 | 说明检索所用后端；没有报告时不拿配置默认值补。 |
| Output · `queries`（非负整数） | 取 `data.queryCount`；失败时也只读已登记的查询数量，不称每条都已发出。 | 表明这一工具请求需要查询几项，不是并发峰值。 |
| Output · `outcome`（可选枚举） | 投影建议：原样保留 `data.outcome`；旧记录缺失时不补 `completed`。 | `failed` 说明检索未执行完，`completed` 说明检索结算，不等于下游结果被接受。 |
| Output · `sources`（可选非负整数） | 取非失败分支有证的 `data.sourceCount`；明确完成且为零时保留 `0`。失败的占位零不显示。 | 是多查询按 URL 合并并按上限保留后的来源数；成功零来源与失败区分。 |
| Output · `truncated`（可选布尔） | 投影建议：使用非失败分支实有的 `data.truncated`，取代当前夸大含义的 `note`；不显示失败路径占位 `false`。 | `true` 说明来源受上限截断；`false` 只说明本次未报告截断。模型是否已读完要查对应请求。 |
| Output · `failure`（可选字符串） | 失败时取 `data.failure` 的已允许展示原文，旧形状有实际 `error` 才兼容；不得补通用出错文字当源证据。 | 提供失败理由，不能仅凭失败消息断定后端从未执行部分查询。 |

**执行依据与缺口：** 有检索整体结算与调用关联；无每条查询的完整请求—响应配对、来源去重状态版本或后续模型读取证据。

<a id="event-mcp-connection"></a>
### `mcp/connection` → `mcp_connection`（探针）

**出现位置：** 轨迹起始的会话外能力准备，不放到某轮工具下；DeepSeek 视图没有对应轮内记录。**触发与源码：** [连接服务](../../../Harness/APUS-Reflex-Agent/packages/mcp/mcp-client/src/connection.ts#L268-L306) 报告失败或放弃，[握手成功分支](../../../Harness/APUS-Reflex-Agent/packages/mcp/mcp-client/src/connection.ts#L425-L450) 报告就绪；[探针监听](../../probes/apus-trajectory-probe/src/listeners.ts#L337-L355) 挂到最先出现的会话，[接入层](../../src/autoeval/bootstrap/assembly.py#L58-L94) 限白名单投影并避开已出现的原生同键。**处置：** 保留探针节点；不是 APUS 原生 Session 事件，不造 `source_session_seq`。

**Metadata.description：** 这是会话之外的 MCP 连接结果。握手就绪表示服务器可开始提供能力，不表示该会话注册或调用了任何具体工具。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `serverName`（字符串） | 取探针转入的连接实例配置名，不记录认证或启动参数。 | 指明哪台已配置服务器；同名探针的多个尝试按各自源记录区分。 |
| Input · `transport`（枚举） | 取 `stdio` 或 `streamable-http`。 | 表示沟通方式，影响握手与错误来源；不是网络连通性证明。 |
| Input · `attempt`（非负整数） | 取插件报告的连续失败计数；就绪时 `0` 是实有值。 | 表示连接恢复前的失败进度，不是工具调用或模型尝试编号。 |
| Input · `maxAttempts`（整数） | 取插件报告的连接尝试上限，与当前 `attempt` 一起读。 | 说明何时继续尝试或在政策上限停止；不替代实际终止状态。 |
| Output · `status`（枚举） | 原样保留 `ready`、`failed`、`gave-up`。 | 分别表示握手完成、一次失败或不再重试，影响 MCP 能力能否提供给后续工具目录。 |
| Output · `error`（可选字符串） | 仅记录插件产生的不含凭据的失败文字。 | 解释为什么此次连接失败或放弃，不用作工具执行错误。 |
| Output · `serverInfo`（可选字符串） | 取就绪报告的服务端名称和版本字符串。 | 帮助核对握手对象，与输入侧的本地配置名不一定相同。 |
| Output · `protocolVersion`（可选字符串） | 取就绪报告的协商版本。 | 说明握手实际采用的协议版本，不保证某个工具已成功加载。 |

**执行依据与缺口：** 探针时间是收录到的插件信号时间，不能用来补会话内部事件序号；没有连接对象的完整运行实例状态或对某次 Agent 工具执行的直接因果证据。

<a id="event-ptc-settled-overlap"></a>
### `ptc/settled-overlap` → `ptc_settled_overlap`（兼容）

**出现位置：** 可核对归属时在程序工具调用内，作为结算重叠的附注；不是兼容层创建的实际结算。**触发与源码：** 仅证实 [AutoEval 投影规则](../../src/autoeval/persistence/observation_projection.py#L4143-L4152) 能接收此键，没有证实 APUS 正式会话上报。**处置：** 兼容条件保留，不计作 APUS 已观察；字段缺证时删除无依据的“没有重叠”结论。

**Metadata.description：** 如果来源明确报告哪个子调用在结算时与其他调用仍有交叠，可沿调用标识检查。它不提供成对起止或数据依赖，不能独立证明具体两段工具体何时同时运行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 来料存在时取 `data.callId`，在同源且已知实例下核对。 | 被描述结算的调用身份；不按相邻 PTC 行猜。 |
| Output · `overlappingCallIds`（可选字符串数组） | 投影建议：从兼容 Input 中移到 Output，保存可用成员标识；未提供不补空；显式空作为确证无重叠时先登记例外。 | 是兼容来源报告的交叠对象；不能由并发池大小、近似时间或显示树反推。 |

**执行依据与缺口：** 未确认 APUS 生产者；仅为来料条件契约。现行 Output 生成的计数说明不能补全配对事实。

<a id="event-tool-catalog-exposed"></a>
### `tool/catalog-exposed` → `tool_catalog_exposed`（兼容）

**出现位置：** 步骤请求准备区，区别于准入目录；需要派发佐证才可称模型实际收到。**触发与源码：** 仅证实 [AutoEval 投影规则](../../src/autoeval/persistence/observation_projection.py#L4093-L4104) 能接收；未证实 APUS 正式会话产生。**处置：** 兼容条件保留；两表数量差不直接归因为策略拒绝。

**Metadata.description：** 如果兼容来源分别报告准入和暴露两个名单，可以比较差异。只有配对的派发快照能确认该次模型请求携带的定义，名单差异本身不证明原因。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `admitted`（可选数组） | 取兼容来料中已验证身份的 `data.admitted`，保留名单实值，不复述到 Output。 | 候选准入范围，用于与实际暴露名单比较，不能假定字段出现即表示已发出。 |
| Output · `exposed`（可选数组） | 投影建议：从兼容 Input 移入 Output，按来料实际保留顺序和标识；缺失不补空。 | 来源认定暴露的名单，变化可能改变可选工具；不自行解释差异是拦截、模式合并还是别的原因。 |

**执行依据与缺口：** 未确认 APUS 生产者，类型成员不得超出已验证兼容值；不能拿它覆盖原生请求的实际工具列表。

<a id="event-tool-result-attribution"></a>
### `tool/result-attribution` → `tool_result_attribution`（兼容）

**出现位置：** 已知工具调用的结果关联辅助行。**触发与源码：** 仅证实 [AutoEval 投影规则](../../src/autoeval/persistence/observation_projection.py#L4105-L4115) 能接收同名来料；未证实 APUS 正式会话产生。**处置：** 兼容条件保留；不生成复述工具名的 Output。

**Metadata.description：** 兼容来源标注结果所归属的工具提议；这项标注不是工具结果，也不能覆盖原生 `sourceEventSeqs` 与工具提议不一致的证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `callId`（字符串） | 取已接收来料的 `data.callId`，限同来源会话唯一匹配。 | 指出标注属于哪次调用；并行同名调用仍可区分。 |
| Input · `toolName`（可选字符串） | 来料实际含值才取 `data.toolName`。 | 帮助读者辨认被标注的工具；不等同于调用身份或实际返回值。 |

**执行依据与缺口：** 未确认 APUS 生产者；标注只是供核对的关联，不能重建因果或代替成功／失败信息。

<a id="domain-memory"></a>
## 长期记忆：区分写入、索引、召回和任务账本

记忆进入权威记录、加入词法索引、被一次召回选中、随请求发给模型，是四个不同事实。下面的容器组织一次操作，子节点给出证据；没有子节点不建空容器。任务记忆的独立账本不是长期记忆索引，也不是业务会话日志。

<a id="observation-memory-create"></a>
### `memory_create`：一次写入的合成容器

**出现位置：** 轮次 → 原触发步骤 → 记忆写入展开区；步骤未确认时保留在可证祖先下，不借当前步骤补归属。**归属与现状：** 正式接收路径分别维护来源状态；[写入器](../../src/autoeval/persistence/langfuse_traces.py#L2774-L2912)在来源自己的状态内按 `writeId` 聚合，`create_memory` 是叶子，取代和停用不是创建。无自带 `writeId` 的索引优先由同源 `indexEventRefs` 精确认领；相冲突的身份不覆盖。现行另可用[紧邻创建记录](../../src/autoeval/persistence/langfuse_traces.py#L1539-L1555)推定无 `writeId` 的冷启动 `full` 报告归属；这种展示兼容不能用作精准依赖证据。其他入口若混合多个来源，也不得把单独的 `writeId` 作为跨会话身份。

**Metadata.description：** 这里汇集一次长期记忆写入从候选到结算的证据；准入、记忆记录保存和索引登记由不同子节点报告，不能相互替代。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `purpose`（字符串） | 合成时取分组说明，不写原始事件正文；现行 `phase` 固定为“记忆操作”，因与容器本身重合，设计不另保留。 | 说明展开区承载一次写入的各阶段。它是展示说明，不是 APUS 执行信号；容器无独立 Output。 |
| Metadata · `owner_turn`、`owner_step`（整数） | 仅解析出原归属步骤时取该步骤的轮次和步号；不能用显示所在步骤倒填。 | 跨批次查看晚到结算时核对原步骤，不控制写入。 |
| Metadata · `record_phase`（字符串） | 仅首个分组成员实际带投影阶段时记录；不是源端写入状态。 | 区分回放与当次投影阶段，不说明写入是否成功。 |

容器自己的 `session_seq` 与合成名称按通用规则产生；它没有自身的 `event_key`、`source_session_seq` 或 `source_time_ms`，这些种类和时刻从成员读取。三条自动路径分别是：**用户消息**按已提交真人消息直接创建，未经准入判定，可以登记无标签的 L1 条目；**压缩**从覆盖窗口取被替换的真人消息后判断保留和标签；**执行**扫描已结束步骤中的执行事实，可能在步骤甚至轮次结束事件之后结算。另有显式创建、取代或停用，不能把这些操作默认归入任一自动路径。[生产路径](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L387-L454) · [压缩](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L501-L619) · [执行](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L643-L918) · [用户消息](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L944-L1032)

**执行依据与缺口：** 执行写入的 `triggerRef` 必须指向同来源的真实 `step/end`；执行窗口的 `stepStartSeq`、`stepEndSeq` 应成对属于该步，`nativeWriteDecisionRef` 必须指向同来源的真实写入判断，相互冲突时不猜归属。若证据成立，将晚到的成员放回原步骤、显示在该步骤结尾之前，但保留来源事件时间及序号；未收到结算不补成功。容器证明一组业务事实有共同身份，不证明子节点按展示时间同步执行。[步骤归属与引用核对](../../src/autoeval/persistence/langfuse_traces.py#L1368-L1534)

<a id="event-continuum-history-projection"></a>
### `continuum/history-projection` → 请求关联记录，不新增可见节点

**位置与用途：** Continuum 启用 active 历史选择时，在主循环冻结请求前记录保留的消息；SDK 用同源派发的有效前缀恢复请求。该记录不改写历史会话，不等于供应端已经收到请求。AutoEval 保留该原生关联记录，不建专用展示节点，也不分配展示序号。

- **Input 关联：** `historyRetainTokens` 是选择普通历史消息的预算，不是整次请求的 token 数。选择器另行保留当前轮真人消息、system／developer 消息、与当前目标同时匹配 `goalId` 和 `revision` 的目标消息、最新召回，以及包含任务段的最新运行时上下文。
- **Output 关联：** `retainedMessageIds` 是本次保留的有序消息身份，`retainedCount`、`omittedCount` 分别统计保留和省略。配对成功后，读者通过模型调用的原生 `request_view.messages` 查看实际消息，不另建一条只有 ID 和计数的节点。
- **Metadata 关联：** 原生来源会话、序号、轮步和事件类型用于查找该次历史选择；正式配对仍以派发、结算和前缀为准。缺记录时不能把裁剪前的历史假称为实际输入。

<a id="event-debug-history-replay"></a>
### `debug/history-replay` → 历史重放回执，不新增可见节点

**位置与用途：** SDK 在历史重放结束后追加回执、刷新并读回，供同一会话恢复这次重放。它发生在后续提问之前，不是参考视图中的模型请求、助手回复或评分行。AutoEval 保留原生事实，不建立节点或分配展示序号。

| 关联职责与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input 关联 · `replayId`、`fingerprint`（字符串） | SDK 取已受理重放标识与规范化请求指纹，不复制历史正文；恢复时在同一会话日志按标识查找并核指纹。 | 同标识同参数可读回原回执；不同指纹或重复回执不能当成同一次成功操作。 |
| Output 关联 · `receipt.historyMode`、`receipt.sourcePersistence`、`receipt.indexPersistence`（枚举） | SDK 按实际历史处理方式和源记录、索引更新的持久证据生成，保留待应用、不可核实和不适用。 | 原生历史与 Continuum 接纳是不同路径；源记录落盘不等于派生索引可用。 |
| Output 关联 · `receipt.replayedMessages`、`receipt.replayedTurns`（非负整数） | 消息数取获准重放的历史列表长度；轮次数取重放过程中记录的原生轮次起点。 | 分开说明导入了几条消息、形成了几轮原生历史；不当成模型调用次数。 |
| Output 关联 · `receipt.admittedRecords`、`receipt.deduplicatedRecords`、`receipt.rejectedCandidates`、`receipt.failedCandidates`（非负整数） | 按实际候选去向分别统计接纳、已存在、拒绝与失败，不把已存在写成再次创建。 | 用于解释历史如何转成记忆；没有某类结果不意味着相关输入不存在。 |
| Output 关联 · `receipt.uncoveredSources`（非负整数） | 统计缺少用户消息或执行准入检查证据的不同来源事件。 | 大于 0 表示不能宣称已检查全部来源；不以缺覆盖数量推断缺了多少正文。 |
| Output 关联 · `receipt.canPrompt`（布尔） | SDK 根据持久化、候选失败、来源检查及写入证据生成。明确为 `false` 时不得按可继续处理。 | `true` 只表示允许另发请求，不证明请求已派发、已返回或官方评分有效。 |
| Metadata 关联 · `version`、原生来源会话与序号 | 取回执版本及原生信封；以本次重放所属会话校验 `receipt.sessionId`。 | 用于核对兼容和回查；没有单独的 `operation_name`、展示顺序或 GenAI 操作名。 |

<a id="event-continuum-memory-write-candidates"></a>
### `continuum/memory-write-candidates` → `memory_write_candidates`

**出现位置：** 轮次 → 触发步骤 → `memory_create` → 候选准备。**触发与源码：** [压缩候选](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L518-L555)、[执行候选](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L668-L701)、[用户消息候选](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L944-L1006) 在各自触发路径准备候选或报告跳过、准备失败时写入。**处置：** 保留；与结算按 `writeId` 关联，准备不是创建。

**Metadata.description：** 这次写入先说明从哪个消息、压缩范围或执行步骤取材，再逐项展示实际准备、排除或尚未检查的来源；候选形成不表示已经写入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `writeCandidates`（对象：`writeId`、`origin`、`triggerRef?`、`window?`） | 准备回执的写入 ID、触发路径、源事件定位及读取窗口；执行窗口使用步骤起止源序号，用户消息窗口以 `messageSeq` 锚定，压缩窗口以被替换范围锚定。`triggerRef` 含源会话、原生序号和事件类型。 | 这些字段给候选扫描划定边界，决定这次可以使用哪些文本；区分同一步的多次写入，不用后来版本补材料。 |
| Output · `writeCandidates`（对象：`status`、`reason?`、`candidates`、`exclusions`、`unexaminedSourceRefs?`、`coverage`） | `status`、`reason` 现行在 Input，设计移到 Output。排除项记录逐项来源与原因，未检查来源单列，`coverage` 指明扫描及清单完整度。候选各带 `candidateId`、`sourceRefs`、`normalization`；从可验证来源按声明的连接符、去空白和 UTF-16 长度恢复 `content`，`sourceContent` 只保留有别于候选的源全文，`contentStatus` 记录全文、仅源前缀、源不可解析或无文本。 | 两个面板都使用 `writeCandidates` 路径，但其成员互斥：Input 保存触发取材的前提，Output 保存准备结果。`candidates_ready` 只表示候选可交后续处理；`skipped` 和 `failed` 区分主动不准备与准备失败。正文是准入或直接创建的工作材料；失去原始片段时不能靠长度补正文，未检查也不等于已拒绝。 |

**执行依据与缺口：** 候选版本由同源 `writeId`、`candidateId` 和正文引用关联；[候选正文恢复](../../src/autoeval/persistence/observation_projection.py#L1768-L1850)只恢复版本规则及源事件足以确定的文本，不恢复扫描内部调用、临时变量或未读取的来源。

<a id="event-continuum-memory-admission"></a>
### `continuum/memory-admission` → `memory_admission_prepare`、`memory_admission_result`

**出现位置：** `memory_create` → 候选准备之后、单条创建之前；`phase=prepared` 和 `phase=settled` 分别命名，阶段无证的旧记录为 `memory_admission`。**触发与源码：** [ContinuumJevPlugin 的压缩和执行入口](../../../Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L433-L486) 各自提交批次并写准备、结算或失败回执；`user-message` 不做这一步。**处置：** 保留固定阶段；同一阶段重复才按显示规则编号。

**Metadata.description（准备）：** 压缩准入检查被替换的用户消息，执行准入检查已结束步骤的事实；本节点只说明判定请求已准备，不证明已经发给判定服务，直接保存用户消息的路径不走此阶段。

**Metadata.description（结算）：** 压缩或执行准入在此报告实际判定、基线回退或未判定；`judgementStatus` 决定如何读名单，名单不证明已经创建记录，直接保存用户消息的路径不走此阶段。

**Metadata.description（`memory_admission` 兼容）：** 这条旧记录缺少阶段依据，只说明实有的压缩或执行准入候选、请求及结论，不推断已派发或已结算。直接保存用户消息的路径不执行准入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `origin`、`mode`（枚举） | 模式取原生 `mode=active/off/shadow`。执行准入的回执带 `origin=execution`；现行压缩准入没有向判别器传入 `subject`，因此回执不直接带 `origin=compaction`。目标投影只在同源 `writeId` 精确匹配到已核实的压缩触发或候选窗口时补路径；不按措辞、先后或缺字段猜测。 | 路径决定判的是历史用户消息还是执行事实；模式控制采用判定、仅观察或保持基线。 |
| Input · `candidateIds`、`batchIndex`、`batchSize`、`batchTotal`（有序标识列表、可选整数） | 取本批原生候选顺序、零基批序、本批候选数及整次候选数。候选正文关联同次写入的 `writeCandidates.candidates`，不复制进名单。 | 保留判定范围与分批边界；批次名称不含编号值，分批并不等于独立写入。 |
| Input · `request`（对象或 `null`） | 准备节点保留 [判定请求](../../../Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L722-L764)的实际已记录结构；现行结算也可能复制请求，设计只在没有可配对准备节点时保留结算原生附带的请求。`null` 表示源端明确未构造；缺字段不写，空 `state` 以无状态表达。 | 请求给判定器提供任务和候选材料；构造和派发不是同一事实。 |
| Input · `preparedSeq`（整数） | 投影建议：只在结算有该字段且指向同来源、同写入／批次的准备事件时保留该关联；找不到不按相邻猜配。 | 不是本节点序号；可定位实际被结算的准备请求。 |
| Output · `requestStatus`、`judgementStatus`（枚举） | 准备：`prepared`、`awaiting_settlement`。结算按 [准入状态分类](../../src/autoeval/persistence/observation_projection.py#L1676-L1702)区分 `judged`、`fallback`、`not_judged`、`unverifiable`；不得把准备回执中的占位榜单显示为结果。 | 只有 `judged` 的名单可读成真实判定；回退保留基线，未判定和缺证不构成批准或拒绝。 |
| Output · `outcome`、`reason`、`failure`、`response`（枚举、字符串、对象） | 结算时按实际字段保留决策来源、原因、失败说明与已记录的原生业务判定响应；不在 Metadata 保存请求或响应。 | 解释后续采用 Jev、回退基线还是未得结果；失败分支不必有响应。 |
| Output · `admittedIds`、`admittedTags`（有序标识列表、平行标签数组） | 结算实际提供时记录；标签按同序候选绑定，不把无标签误写为没有结果。明确空名单以 `admissionSummary` 对应结论表达；准备不显示。 | 真正判定后名单外候选可以判为未准入；回退名单只是继续尝试的候选。标签影响 L1 条目，不等同于记录保存。 |
| Output · `admissionSummary`、`notAdmittedCandidates`（对象、列表） | 派生：逐项关联本批 `candidateIds` 与结算 `admittedIds`；`judged` 写准入条数 `count` 和名单外被判未通过项，未判定写 `notJudgedCount` 及各项状态；不把未判定项计为拒绝。 | 读者可区分判过却未保留、基线保留但未经判定、未尝试或不可核实。 |

**执行依据与缺口：** [实际准入函数](../../../Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L722-L797)的业务输入和响应在源端提供时可追溯；`writeId` 跨节点，`preparedSeq` 只关联准备回执。未确认底层服务实参、客户端重试和各次调用身份；创建结果另看本容器的 `create_memory` 和 `memory_write_result`。

<a id="event-continuum-memory-record"></a>
### `continuum/memory-record` → `create_memory`、`memory_supersede`、`memory_deactivate`

**出现位置：** 单条创建是 `memory_create` 中的叶子；取代和停用留在触发操作的原位置，不塞进创建容器。**触发与源码：** [Continuum 记录操作](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L426-L445)更新内存存储；[创建尝试](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L469-L514)随后将快照追加到会话。若创建已改内存而追加失败，**不会回滚该内存写入**；结算记 `storeStatus=created`、`appendStatus=rejected`、`indexStatus=not_attempted`，不产生本条记录节点。**处置：** 合法 `operation` 枚举映射到三种固定名称；现行对未知值用动态后缀，设计不猜操作，也不把未知值冒充创建。`gen_ai.operation.name=create_memory` 只给创建叶子，取代、停用不复用该标准名。

**Metadata.description（创建）：** 这条记忆已经被记录系统接收；记录正文和修订号可用于找回准确版本，索引排队和检索可见性要另看同次写入的索引证据。

**Metadata.description（取代）：** 这条修订后的记忆取代指定的旧记录，`previous` 指出旧版本；用于判断后续召回应依哪个版本，而不是在原文上静默覆盖。

**Metadata.description（停用）：** 这条记录被标为不再参与后续召回；停用不等于删除历史正文，旧版本仍可用于核对此前的请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `recordId`（字符串）、`previous`（对象，非创建路径） | 投影建议：以 `record.id` 定位本次记录；`previous` 现行在 Output，设计移入 Input，用 `id/revision/status/sourceRefs` 记录实际旧态。早期事件可缺旧态。 | `previous` 是被取代或停用的旧状态，不是本次写入结果。两份身份相同不能推出修订相同，找不到旧版本不能把新版本倒填成旧态。 |
| Output · `record`（对象） | 现行把 `record` 放 Input；设计把变更后的 `revision`、`kind`、`scope`、完整 `content`、`sourceRefs`、`status`、可选 `supersedes` 放结果快照，`id` 只在一个面板显示并用稳定引用关联。 | `scope` 限定可检索范围，`kind` 标记材料类别，`content` 是实际保存正文；修订和状态决定后续用哪条记录。边界是记录已接受，不证明会话日志已 flush。 |
| Output · `operation`（枚举）、`invalidatesReads`（可选真值） | 从事件保留实际操作；投影建议保留显式 `invalidatesReads=true`，缺失不推定没有作废。 | 操作区分初建、替代和停用；作废标记解释某个进行中的读为什么不能继续使用旧版本。 |
| Output · `attemptId`（可选字符串） | 投影建议：创建归属真实尝试时取源字段，按同一 `writeId` 与结算逐尝试项匹配；历史无值不补。 | 一次写入可尝试多个候选，`attemptId` 区分本条记录来自哪个尝试，不替代记录身份。 |

**执行依据与缺口：** [记录存储](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/records.ts#L64-L136)的可观察值版本以同来源、记录 ID、`revision` 和日志位置为键，取代可以跨记录 ID 引用前驱。`createAttempt` 与对应调用的实际内部额外参数、异常对象、内存状态回滚不能从最终接受记录反推。

<a id="event-continuum-memory-index"></a>
### `continuum/memory-index` → `memory_index`

**出现位置：** 有确切写入来源时在同一 `memory_create` 展开区，和单条记录、词法索引、结算并列。**触发与源码：** [appendMemoryIndexEvent](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L899-L918) 在相应路径追加一条 L1 标签及原文引用；用户消息可以无判定而写无标签条目，没有 L1 的路径也可以已保存记录。**处置：** 保留，不用 L1 条目关闭整次写入。

**Metadata.description：** 写入阶段登记该记忆的 L1 检索条目；标签和来源引用用于区分有标签、无标签及标签来路，这条记录不能替代词法索引应用或召回证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `admission`（可选对象） | 取原生 `source`（`compaction` 或 `user-message`）及 `tagSource`（`reflex`、`fallback-untagged`、`unjudged`）。执行写入路径的 L1 条目不传这个对象，不能把缺失当成旧记录遗漏，也不能填为未经判定。 | 区分标签来自实际判定、失败后无标签回退，还是根本没有判定；不把缺少该字段等同没有索引。 |
| Output · `operation`（固定 `add`）、`entry_id`（字符串）、`scope`（字符串） | `entry_id` 取 `entry.id`，`scope` 为投影建议，取 `entry.scope`。 | 说明写入的是哪条可按范围查询的索引登记；不是一次独立记忆创建或原文副本。 |
| Output · `tags`（字符串列表）或 `tagging`（对象） | 非空原标签按序保留，明确空列表用 `tagging.status=untagged` 表达；已记录标签来路由 Input 的 `admission.tagSource` 承载。现行可能无证默认 `unjudged`，设计不替历史载荷猜来路。 | 标签供匹配使用，无标签和缺证分开；标签列表空不证明全文数据也无。 |
| Output · `source`（对象） | `entry.source` 的 `sessionId` 和 `eventSeq` 原样定位源事件，不复写文本；若发布链未含该源日志，只保留未解析引用。 | 从这条检索登记找到原始材料；不是结果消息，也不是索引已经进入哪一次模型请求的证明。 |

**执行依据与缺口：** L1 的 `entry_id`、同源 `writeId`／`attemptId` 可关联保存尝试和后续结算；没有记录词法索引的前后状态或实际命中过程，不从 L1 条目推断两者。

<a id="event-continuum-memory-index-queued"></a>
### `continuum/memory-index-queued` → `memory_index_queued`

**出现位置：** `memory_create` → 单条记录产生后的词法索引更新队列。**触发与源码：** [ContinuumMemoryController.observe](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/policy.ts#L186-L209) 在有来源 Session 的情况下，先把已提交快照放进队列再写此记录；有界应用另写。**处置：** 保留，删除重复的固定动作文案和重复计数结论，不删除真实入队结果。

**Metadata.description：** 记忆快照已排入词法索引更新队列；`pendingRecords` 是入队后、应用前的积压，入队不说明已经可以按新版本检索。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `recordId`、`revision`（字符串、可选整数） | 直接取被入队的记录 ID；`revision` 为投影建议，仅从源字段读取。归组另用 `writeId`，不要用同名节点的序号替代。 | 指出索引将要处理的快照版本；同一记录更新多次时只靠 ID 不能区分。 |
| Output · `pendingRecords`（整数） | 取 `enqueue` 之后、本轮 `rebuildPendingWithApplied(1)` 之前的 `pendingCount()`；保留真实 `0`，源缺失不写。 | 能说明此刻还欠多少快照应用，不代表应用成功，也不是记忆总条数。 |

**执行依据与缺口：** 真实入队证据来自 `MemoryRecordIndex.enqueue` 后的回执；不携带队列中其余记录版本，也不能凭总数确定先应用的是本条还是较早的快照。

<a id="event-continuum-memory-index-rebuilt"></a>
### `continuum/memory-index-rebuilt` → `memory_index_initial_snapshot`、`memory_index_apply_updates`

**出现位置：** `memory_create` → 词法索引阶段；没有可核写入归属的事实留在可证层级。**触发与源码：** [ContinuumMemoryController.observe](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/policy.ts#L186-L210)只在首次取得可写 Session 时报告构造时的 `full` 快照，`bounded` 来自当次有界应用。**处置：** 保留两名称；不可识别的旧 `scope` 保留兼容名 `memory_index_rebuilt` 并明示范围不可核实，不补初建或应用过程。

**Metadata.description（初始化快照）：** 这里只报告初始化时建好的派生词法索引，其可随时丢弃重建、不是权威数据。`indexedRecords` 是索引收录记录总数，`pendingRecords > 0` 才表明还有更新等待应用、检索可能落后于记录日志，两数不等本身不代表滞后。

**Metadata.description（应用更新）：** 这里报告排队更新如何反映到可随时丢弃重建的派生词法索引，索引不是权威数据。`indexedRecords` 是当前收录总数；`pendingRecords > 0` 表示仍有更新等待应用、检索可能落后于记录日志，不能用两数之差推断滞后。

**Metadata.description（`memory_index_rebuilt` 兼容）：** 这是可丢弃重建的派生词法索引报告，不是记录的权威数据；旧记录缺少可识别范围，不能区分初建或应用。`indexedRecords` 是收录总数，只有 `pendingRecords > 0` 表示还有更新待应用，不能用两数之差判断滞后。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `scope`（枚举） | 从 `data.scope` 读取 `full` 或 `bounded`。固定 `action` 与节点名及说明重复，设计不另留。 | 前者报告构造时已有的索引快照，后者应用入队更新；报告时刻不是初次建索引的时刻。 |
| Output · `indexedRecords`、`pendingRecords`、`consumed`（整数） | 取对应快照或应用结束时的索引总数和积压数；`consumed` 仅在源实际提供时写，当前有界路径传 `1`，不从它推断应用了哪条；`full` 不补 `0`。 | 总数和队列积压是不同量。有界应用改变后续词法查询可见的数据，未应用的快照仍可能暂时缺席。 |
| Output · `appliedRecords`（对象列表）或 `updateApplication`（对象） | 源提供非空时，逐条保留 `recordId`、`revision`、可得 `terms`。`full` 明确带空应用列表时，用 `not_applicable` 和 `initial-full-snapshot` 表达没有应用阶段；历史未提供不填。 | 词条影响后续倒排检索；逐版本事实优先于计数。初始重建不等于应用了零条已排队快照。 |

**执行依据与缺口：** [词法索引实现](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/memory-index.ts#L31-L111)的可查应用事实以 `(recordId, revision)` 关联队列；无自身 `writeId` 时由同源写入结果的索引引用关联。本节点不保存全部倒排表、创建快照时的完整参数和方法返回；`startedAt`／`endedAt` 不作专用元数据，未知不能用展示顺序反算。

<a id="event-continuum-memory-write-decision"></a>
### `continuum/memory-write-decision` → `memory_write_decision`

**出现位置：** 触发的已结束步骤 → `memory_create` → 执行写入判断。**触发与源码：** [ContinuumService.admitStepFacts](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L704-L779)提交结束步骤的长期记忆处置；普通用户消息和压缩不补此回执。**处置：** 保留且不复制候选输入；用结算的 `nativeWriteDecisionRef` 精确认领。

**Metadata.description：** 步骤的执行内容进入长期记忆判断后，在这里显示是否接收、跳过或失败及原因；“没有新事实”是一次真实结论，并非步骤没执行或漏记。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `writeDecision`（对象：`outcome`、`reason`、`writtenRecords?`） | 从决策回执取 `admitted/skipped/failed`、具体原因及源端记录的接受条数。步骤坐标由树和源引用说明，候选清单见同次写入准备节点。 | 无作用域、无准入者、无新事实、取消和失败分别解释为何不写；`admitted` 说明此步骤有接受的记录，不保证 L1 或词法索引已经应用。 |

**执行依据与缺口：** 可比较原步骤和结论、区分取消与未产生事实；精确逐候选去向和索引证据必须看写入结算，不能从 `writtenRecords` 反推。

<a id="event-continuum-memory-write-result"></a>
### `continuum/memory-write-result` → `memory_write_result`

**出现位置：** `memory_create` → 一次触发的收尾。**触发与源码：** [appendMemoryWriteResultEvent](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L858-L876) 在自动写入路径结算时写，含未尝试、逐项拒绝和部分失败；缺结算时不补成功。**处置：** 保留；匹配原触发步骤而非晚到时所在的步骤。

**Metadata.description：** 写入收尾逐候选说明接受、拒绝、重复、未尝试或部分失败；记录保存、L1 登记和派生词法索引分别核对，准入名单与索引回执都不是整批成功结论。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `writeResult`（对象：`writeId`、`origin`、`triggerRef?`） | 从源结算回执保留实际写入身份、触发路径和同来源触发引用，不带结算清单。 | 限定本节点覆盖哪一次候选准备和写入；此处的路径决定哪些过程本来适用。 |
| Output · `writeResult.attemptStatus`、`candidateResults`、`attemptResults`（枚举、列表） | 有非空且有效 `attemptResults` 时是 `attempted`。**投影建议：**仅源明确空列表时才写 `not_attempted`；现行把缺字段也写为未尝试，旧载荷不足以下此结论。候选项保留 `candidateId/status/reason` 及可用的目标记录或尝试关联；尝试项分别保留 `storeStatus`（存储是否创建）、`appendStatus`（会话是否接纳）、`indexStatus`（是否观察到词法索引处理）和 `l1Status`（L1 条目的结果）。例如存储已创建而日志追加被拒绝时，归为部分失败，不记为持久记录或索引已应用。`rejectedCandidates` 若作为界面索引从状态筛出，不当第二份业务事实。 | 解释具体候选为何没有变成可召回的记录；没有尝试、被拒绝、已有记录和尝试失败是不同分支。 |
| Output · `writeResult.recordEventRefs`、`indexEventRefs`、`nativeWriteDecisionRef`（引用列表、可选引用） | 原样保留；按同一来源和原序号查类型。解析记录需核对 ID／版本，索引引用核对真实事件类型及已有 `writeId`，判断引用不得被多次认领。 | 把候选与保存、索引、判断三类事实连起来；引用不等于已找到，更不证明实时状态。 |
| Output · `writeResult.records`、`storage`、`l1Index`、`lexicalIndex`（派生对象或列表） | [写入器按原生引用回查](../../src/autoeval/persistence/observation_projection.py#L1977-L2198)：分别取当时记录正文、状态和修订；记录的原生 Session 日志位置；L1 的条目、标签和来源；词法索引的排队、应用及对应词条。明确区分无证据项 `none` 与引用不可解 `unresolved`；源声称已添加而缺相符事件标冲突。 | 区分“已有记忆”“已有标签索引”和“某版本已进入可丢弃词法索引”；不把有记录日志当成已刷新或已发给模型。 |
| Output · `writeResult.reportedCounts`、`partialFailures`、`missingEvidence`（源计数对象、原因列表） | 计数来自源判决，不拿可解析清单重算；存在实际尝试时才报告部分失败，缺证逐项保留。 | 解释为何本次写入后可用的新记忆少于候选；计数不能代替逐项状态，缺证不是失败或零写入。 |

**执行依据与缺口：** `writeId`、`attemptId` 和版本化日志引用可串起真实的业务状态变化，但无法还原内部参数绑定、异常栈和未产生事件的执行次数；同批多个候选也不能单凭顺序断言互相依赖。

<a id="observation-memory-recall"></a>
### `memory_recall`：一次预步召回的合成容器

**出现位置：** 轮次 → 对应步骤 → 模型请求之前的召回展开区；拒绝或取消的提议没有 `step/start` 时留在所属轮次，绝不挂到前一步。**触发与源码：** [写入器](../../src/autoeval/persistence/langfuse_traces.py#L2813-L2912) 按 `(来源会话, recallId)` 跨批次归组，独立于 `memory_create`。召回结果 [用户角色消息](#event-user-message) 本身没有 `recallId` 时，按同来源决策的 `resultMessageId` 精确匹配消息 `id`；无法确认不猜。`pre_step` 是步骤的准入节点，与此容器并列，不是召回的成员。

**Metadata.description：** 模型请求准备期间，框架检查能否从长期记忆补充本步上下文；展开可分别查看查询、候选取舍与结果，实际发给模型的内容仍须核对配对的请求视图。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `purpose`（字符串） | 合成时取召回用途，不写 `phase` 固定套语；无独立 Output。 | 指出本次操作是在生成前查找可复用上下文，不表示本步一定执行或召回成功。 |
| Metadata · `gen_ai.operation.name`（固定 `search_memory`） | 只在容器生成时设置，成员不复写标准操作名。 | 表示整次记忆检索，不把一次操作中各阶段计成多次检索；不影响检索。 |
| Metadata · `record_phase`（字符串） | 首个分组成员实际有投影阶段时记录；无值省略。 | 区分记录所处的投影阶段而非 LLM 已读状态，不影响召回。 |

**执行依据与缺口：** 合成容器无自身源事件。真实召回 ID 缺失时，历史分组不能充当精准依赖证据；树的父子关系不证明数据依赖，选中或生成召回消息也不等于派发成功。

<a id="event-continuum-memory-retrieval"></a>
### `continuum/memory-retrieval` → `memory_query`、`memory_retrieval`、`memory_filter`

**出现位置：** `memory_recall` → 查什么、查到什么、哪些内容本步已有，共用一个源事件。**触发与源码：** [recordMemoryRetrieval（`sym-08590`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L75-L97) 记录预步读取；只有源带 `retrievalFacts` 或 `filterFacts` 才分别拆相应节点。**处置：** 保留条件拆分，独立 `session_seq`、同源 `source_session_seq` 和时间；派生节点不照抄父节点 `record_phase`。现行 `memory_query` 可能带两类结果，设计显式禁止，阶段状态、路线和覆盖只归结果侧不在两面板重复。

**Metadata.description（查什么）：** 这里显示组成召回查询时实际查看的消息或目标，以及最终采用的文本；授权读取范围和检索结果不在本节点。

**Metadata.description（查到什么）：** 这里显示授权范围内参与检索的记录版本、实际搜索路线和交给后续处理的候选；被预筛或预算排除的记录不会因出现在日志里而进入请求。

**Metadata.description（去重复）：** 这里把每项候选与本步传入消息比较；本步已经完整包含其正文时将它排除，命中原消息可从排除项找回。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| `memory_query` Input · `queryFacts`（对象） | 来自 `data.queryFacts`：`status/queryText/origin/sourceLocation`，实际检查的 `requestMessages/surfaceMessages/goalObjective`，`lookupPolicy/sourceChecks/selectedSource/lengthUtf16`。消息保留 ID、角色、来源、当时抽取的文本；无文本与缺消息分开。文本全量按原始值，`lengthUtf16` 不是字节数。 | [composeRecallQueryRecord（`sym-08542`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L470-L554)按优先次序决定查什么；换查询来源或正文会改变匹配范围和排序。已采纳查询只在本 Input，不另造相同 Output。 |
| `memory_query` Input · 旧 `query`、`queryOrigin`、`queryChars`、`queryTruncated`（可选文本、枚举、整数、布尔） | 无分段事实时，投影建议读源摘要而不是默认把查询充作产出；`query` 仅为已记录片段，`queryChars` 是原 UTF-16 长度，兼容常量 `querySource=latest-user-message` 不能覆盖真实 `queryOrigin`。 | 让历史记录能说明实际保留的搜索文本及其限制；被截断时不冒充精确查询。 |
| `memory_retrieval` Input · `retrievalFacts`（对象） | `retrievalPolicy` 取实际匹配规则、候选池（词法或全部）、候选数量限制、单摘录及总字节限制、排序规则；`participants` 含已记录的记录版本及可解析的源日志引用。现行原生参与项包含 `score` 和 `matchedTerms`。目标只在结果侧保留这些评分事实；当前 Output 尚未呈现它们。候选 `candidates` 不重复作检索的输入。 | 解释为什么某授权记录参加、被预筛或只在全池模式被保留；将搜索范围和限制视作前提，不把实现返回当作输入。 |
| `memory_retrieval` Output · `retrievalResult`（对象） | `status/routes` 保留实际路线、索引方式和授权范围；`excluded` 记录预筛或预算等原因，`handoff` 记录交接版本；投影建议在结果侧汇入 `candidates` 的分数和摘录起止、参与记录的 `score/matchedTerms`（与词法打分节点共用来源，不在同节点 Input 复写）。已定位原生位置的现行引用含 `recordSessionId`、`recordEventSeq`、`recordId` 和 `revision`；要核对会话、检索前的事件位置、记录身份与修订，任一不符都不能改用另一条正文。只有历史或没有原生位置的引用才可能仅含 ID 和修订；同会话快照可供兼容展示，但不能据此生成精准读取边。按 UTF-16 代码单元解释两个边界；区间无效时标 `excerptStatus=unresolved`。保留 `coverage` 的 `complete/missingEvidence`。 | 这是搜索产生的候选池，不是采纳名单；匹配、限制和去重都可能令观测方向不同。时点或版本缺证时，不使用同 ID 的后来正文。 |
| `memory_filter` Input · `filterFacts`（对象） | `comparisonScope`、排序候选的记录版本和输入位次、`comparisonMessages` 的消息 ID/角色/来源/按可读块白名单保留的内容、`comparisonRule`。规则取文本块、换行连接和去首尾空白，以区分大小写的全文子串匹配。 | [alreadyPresentIn（`sym-08543`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L562-L580)比较本步消息与整条记忆，不是摘要相似度；比较范围改变会改变去重结果。 |
| `memory_filter` Output · `filterResult`（对象） | `kept` 带输入／输出排名，`excluded` 带原因与 `matchedMessageId`，另有 `status/coverage`；源有 `alreadyPresentCount` 时派生 `alreadyPresentStatus`，区分确认为零和缺失；投影建议不保留现行 `alreadyPresentStatus.records` 对 `excluded` 的重复副本。不把过滤结果复写在查询节点。 | 给后续选择的是去重后候选；通过被命中的实际消息可以解释为什么某条明明已检出却没有被注入。 |

**执行依据与缺口：** [retrieveMemoryWorkingSetWithReport（`sym-08596`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval.ts#L155-L230)的可见输入是查询、规则和部分/完整的版本参照；经匹配、摘录和限制产出交接候选，随后才去重。此节点不提供每次评分函数的调用身份、运行对象快照，以及源已省略的候选详情；缺一项时不能称作完整执行图。

<a id="event-continuum-memory-scored"></a>
### `continuum/memory-scored` → `memory_scored`

**出现位置：** `memory_recall` → 粗召的词法打分补充。**触发与源码：** [recordMemoryRetrieval（`sym-08590`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L98-L105)在排名非空时产生；空排名不能靠无节点证明，追加失败也可能没有记录。**处置：** 保留，现行只显示计数和召回 ID，设计补投影已记录的分项。

**Metadata.description：** 粗召用查询词匹配记录，为候选给出词法排序和命中词；这里的分数不是模型概率，列出的候选也不等于最终注入名单。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `candidates`（有序对象列表） | 投影建议：逐项保留源排名的 `id/score/matchedTerms`；不扩大源端限量，用 `recallId` 与同次粗召的版本参照关联。 | `score` 是词法匹配强弱，`matchedTerms` 解释命中材料，排名会影响有候选或字节上限时谁先获得额度。 |
| Output · `matchedRecords`、`listedRecords`、`omittedRecords`（整数） | 分别取源完整正分数、实际排名摘要长度及 `max(matchedRecords - listedRecords, 0)`；`all` 可能列入零分候选，差值只能按这个公式读，不叫精确漏展示数量。 | 完整正分数量与摘要条数不同，不能凭数量认定哪条被排除、补出缺项或评价模型置信度。 |
| Output · `recallId`（字符串） | 只取源非空召回标识；不在 Metadata 写业务组号。 | 区分同一步多次召回，回看用，不改变排序。 |

**执行依据与缺口：** 排名和命中词不替代每次评分函数的实际调用身份或完整入参；摘要之外的候选没有逐项证据时不得补齐。

<a id="event-continuum-memory-budgeted"></a>
### `continuum/memory-budgeted` → `memory_recall_budget`、`memory_selection_budget`

**出现位置：** 同一次 `memory_recall` 的展开区；按来源会话和 `recallId` 归属，不用相邻顺序认领。**生产与现状：** [`recordMemoryRetrieval`](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L107-L123) 在粗召或选择后有实际排除项时，各写一条记录。当前两个阶段都投影为 `memory_budget`，不显示阶段、逐项排除或字节数；下表是待接线的目标设计。事件缺失不证明没有应用预算。

**Metadata.description（`memory_recall_budget`）：** 粗召的候选或字节限制排除了记录；这里的 `dropped` 是未交给下一阶段的候选，不是选择器投票拒绝。

**Metadata.description（`memory_selection_budget`）：** 应用选择顺序后，实际渲染预算继续排除候选；查看 `dropped` 就知道哪些建议项未进入本次工作集，不代表请求已经发出。

**Metadata.description（`memory_budget` 兼容）：** 旧记录无法确认裁剪阶段，只解释实际报告的排除，不能把它归到粗召或选择之后。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `stage`（可选枚举） | 从追加时的 `data.stage` 取 `recall` 或 `selection`，分别选择两个固定名称。缺失或不识别时保留兼容名称 `memory_budget`，省略该枚举，不按展示位置推断。 | 前者决定哪些记录能交给后续处理，后者决定已选择的记录中哪些能渲染；两阶段即便丢弃数相同，对后续的影响也不同。 |
| Output · `dropped`（可选有序列表） | 逐项取本事件的 `id`、`reason`，保留顺序，不用完整候选池或另一阶段的名单补项。 | 说明具体哪条记录因候选上限、总字节或摘录预算被排除，区分裁剪与未命中。 |
| Output · `bytes`（可选非负整数，UTF-8 字节） | 粗召取 `report.bytes`；选择后取 `injection.workingSet.bytes`，均为该阶段产出的工作集大小。只在源有可靠数值时写，保留真实零。 | 表示裁剪后渲染材料的大小，含格式包装；不是预算上限、被丢弃材料的大小、token 数或实际请求大小。 |
| Output · `droppedRecords`、`listedRecords`、`omittedRecords`（可选整数）、`recallId`（可选字符串） | 总数取 `data.droppedRecords`；有列表时 `listedRecords` 取已报告项数；两数齐全且总数不小于列表数时才写差值。粗召简表可截断，选择后按源端实际列表。仅在源有值时保留召回身份。 | 解释排除清单是否完整；缺少列表不能读成零，差值不能复原被省略的 ID。召回身份只供归属，不改变预算。 |

**设计反例：** 两阶段各排除一条时仍用不同基础名，不靠 `(2)` 区分；总数为 `70`、已报告列表为 `64` 条时只确认省略 `6` 条；缺列表或总数少于列表数时不输出一个看似有效的差值。找不到同源召回身份时不挂到相邻召回。

**执行依据与缺口：** 逐项原因可以证明哪些记录被该阶段挡住；没有未报告的名单及预算函数每次实参，也不能把该结果直接画成模型已消费的边。

<a id="event-continuum-memory-decision"></a>
### `continuum/memory-decision` → `memory_rerank_prepare`、`memory_rerank_result`

**出现位置：** `memory_recall` → 词法候选形成后的精排；不把选择器建议和实际采用合为一事。**触发与源码：** [selectContinuumMemory（`sym-09610`）](../../../Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L600-L708)为候选构造判定请求、按模式选择或回退，由 [recordContinuumMemoryDecision](../../../Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L854-L867)追加；无可识别 `evaluation.phase` 的旧载荷用 `memory_rerank`。**处置：** 保留固定阶段，不把准备节点的占位榜单作结论。

**Metadata.description（准备）：** 词法检索之后，选择器为候选排序准备判定请求；请求内容说明候选如何被提问，不能证明已派发或收到结论。

**Metadata.description（结算）：** 精排结束后显示建议排序、未评分项及实际返回名单；影子模式的建议不一定生效，真实选择和注入另看同次召回。

**Metadata.description（`memory_rerank` 兼容）：** 旧记录缺少精排阶段证据；只显示实有的请求和结果，不推断处于准备还是结算。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `request`（对象或 `null`） | 取 `evaluation.request` 的实际判定输入；配对准备存在时只在准备节点显示，旧结算找不到准备且实有请求时保留。`null` 是源明确未准备，不等于省略；空状态用明确状态说明。 | 为每个候选构造的判定材料；请求是准备内容，不证明发出，缺失时不能把组成规则当作实参。 |
| Input · `mode`、`baselineIds`、`evaluation.preparedSeq`（枚举、列表、可选整数） | 投影建议：模式和实际基线名单是前提，保留其顺序；结算可用 `preparedSeq` 精确关联同源同次召回的准备事件，不能使用邻接。 | 区分关闭、只观察和启用；基线排序说明发生回退时会采用的候选。引用不冒充底层服务调用 ID。 |
| Output · `requestStatus`、`judgementStatus`（准备阶段枚举） | 从 `phase=prepared` 派生 `prepared`、`awaiting_settlement`。不重复展示由标题和阶段已表达的固定文案。 | 确认此时只准备，还没有可采用的判定。 |
| Output · `outcome`、`selectedIds`、`failure`（枚举、排序标识列表、字符串） | 仅结算或有实值的阶段未知旧记录；取源的结论来源、返回顺序及失败，准备不读占位值。 | `jev/baseline/off/unknown` 说明如何得出选择器返回名单；影子模式保留基线，不能把建议排序理解为已注入。 |
| Output · `evaluation`（结算对象） | 保留有源据的 `strategy/rankedIds/unscoredIds/reason/routing/policy/limits/questionBindings/response`；请求本体和已作为 Input 的关联不复写，源明确提供请求可另以状态说明是否存在。`questionBindings` 按 `key/candidateId` 和路由／相关性阶段的实际关联记录，不按名单索引猜评分归属。 | `rankedIds` 可能含全部候选，`unscoredIds` 保留基线位置；标签路由、预算、失效或外部失败决定建议是否可用。看实际采用必须再核选择结果。 |

**执行依据与缺口：** 该调用的可见业务参数是本次已记录的请求，回执能证明返回或回退；不记录所有外部路由阶段的实际调用 ID、框架内部实参与异常或副作用，不能单靠精排节点恢复它们。

<a id="event-continuum-memory-injected"></a>
### `continuum/memory-injected` → `memory_injected`

**出现位置：** `memory_recall` → 工作集渲染后，位于选择建议与实际结果消息的检查链。**触发与源码：** [recordMemoryRetrieval（`sym-08590`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L113-L134)只在有注入工作集时报告；没有集合不追加此事件，其他召回结果仍可能有效。**处置：** 保留；改正“已经发给模型”的过强表述，实际派发以请求视图为准。

**Metadata.description：** 召回已生成准备补入上下文的工作集；这里显示记录顺序、可追溯版本和渲染大小，原记录正文不等同于模型实际收到的摘录。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `records`（有序对象列表） | 按 `injectedIds` 的原顺序逐项列 `recordId`；以事件序号为截止点、只从同来源日志回查 `kind/scope/revision/content`。查不到标 `content.status=unresolved`，不以空正文或新版本代替；若源有选择器 outcome，可得 `selectionReason`，`sourceRefs` 中的 `recallId` 是操作关联而非记忆正文出处。 | 说明选定的各条材料以及何种路径决定排序；不同版本内容可改变后续上下文。逐项 `content` 来自记录快照，不保证等于渲染摘录。 |
| Output · `injectedRecords`、`listedRecords`、`omittedRecords`（整数） | 原生总数、已列有效项数、二者非负差；原生 ID 上限 64，不能用编号补齐。 | 区分实际工作集大小和资料可见范围，允许读出还缺多少项，但不能说明哪些缺项。 |
| Output · `renderedBytes`（整数） | 取原生 `bytes`，完整工作集含标题、记录头和分隔符的 UTF-8 字节数。 | 说明实际占用的上下文预算，不等同于正文字符数或 token，也不说明请求已发。 |

**执行依据与缺口：** [renderMemoryWorkingSet（`sym-08597`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval.ts#L254-L265)产生的正文需以同次召回结果消息和配对原生请求核实。若引用、摘录边界或请求视图不齐，不得把渲染文本或请求消费关系写成已核实。

<a id="event-continuum-memory-recall-decision"></a>
### `continuum/memory-recall-decision` → `recall_decision`，有选择事实时另建 `memory_select`

**出现位置：** `memory_recall` → 判断回执及有条件出现的实际选择。**触发与源码：** [召回上下文的回执](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L606-L653)不要求详细检索成功；旧载荷或没有实际选择的分支不建 `memory_select`。**处置：** 同事件条件拆分，分别编号、共用源序号和毫秒时间；现行可能在两个节点同写 `selectionPolicy`，设计仅保留在执行实际选择的 `memory_select`。

**Metadata.description（判断）：** 请求准备时，记录本次召回是采用、跳过还是失败，以及原因；`resultMessageId` 若有，指向同次召回生成的消息，不代表模型已经收到它。

**Metadata.description（选择）：** 有真实选择过程时，按采用的规则显示候选如何重排、排除并保留；`appliedOrder` 是应用后的顺序，`selected` 是预算裁剪后的名单，两者不同。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| `recall_decision` Input · `queryFacts`（可选对象） | 仅在源回执实际带查询依据时保留，结构与 `memory_query.queryFacts` 相同；检索已经记录该字段的路径不重复，不从相邻查询补值。旧载荷可保留原生 `querySource/queryOrigin`，顶层旧 `queryText` 只有真实存在才取。 | 解释没有检索节点时使用了什么查询前提。没有查询与记录中找不到查询，不同。 |
| `recall_decision` Output · `decisionOutcome`（对象） | 取 `outcome/reason` 和源实际提供的 `activeRecords/candidateRecords/injectedRecords/alreadyPresentRecords/resultMessageId`；明确区分未执行读取和读取后零候选。 | 区分暂无查询、库为空、未命中、选择后空、无控制器、取消、过期和真实失败等路径；注入结论能链接到结果消息而不是宣布派发完成。 |
| `memory_select` Input · `selectionPolicy`（对象） | 从 `selectionFacts` 只取实际 `selectionPath/maxTotalBytes/topKApplied`；无独立最终 Top-K 的此版本才报告 `false`，未知旧载荷不默认。 | 三条路线区分带选择器的控制器、无选择器的控制器和直读存储；实际字节限制决定后续保留条目，`false` 不等于没有其他限制。 |
| `memory_select` Output · `selectionFacts`（对象） | 只在选择事实对象出现时写：`eligible` 带候选版本、顺序、分数及摘录边界；`selectorResult` 保留选择器原回执，`appliedOrder/duplicateSelections/invalidSelections/selected/excluded/appliedSource/renderedBytes/coverage` 保留实际应用证据。`selectionPolicy` 已在 Input，不复写；`actualSelectedCount` 不替代列表。 | 重复提议取原位置，越界 ID 忽略，不产生新对象；`selected` 决定工作集，`appliedSource` 区分实际使用的是建议、基线还是关闭模式。覆盖缺失时不补未记录的删选事实。 |

**执行依据与缺口：** 回执与消息只靠同来源 `resultMessageId=message.id` 精确联系，不按到达顺序匹配。可建立选取条件到消息生成的业务关联；没有请求视图时，不能证明该消息在某次模型调用完整入参中，亦不能据准备序号恢复选择器全部内部调用。

<a id="event-continuum-task-binding"></a>
### `continuum/task-binding` → `task_binding`

**出现位置：** 会话与任务记忆接入位置；不是记忆召回或准入展开区的默认子节点。**触发与源码：** [ContinuumTasks.assertBinding（`sym-08654:method:assertBinding`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L304-L324)首次建立授权绑定时写；恢复到已有绑定时校验，任务要求退役依据改变则拒绝沿用旧会话。**处置：** 保留并补充可复算的日志身份，不靠相邻回执反填。

**Metadata.description：** 会话接入任务记忆时，核定绑定的任务、工作区和账本修订；这里说明会话可在哪个任务范围继续，不能代替后续提交回执。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `taskId`、`workspace`（字符串） | 取首次写下的实际任务身份与宿主规范化工作区，不取晚到回执代替。发布侧不得额外复制主体身份。 | 任务与工作区共同约束该会话可接触的任务范围，不代表此刻已经提交任务修改。 |
| Output · `retirementDigest`、`retirementBasis`（字符串、可选证据列表） | 摘要原样取源；依据清单为投影建议，保留原生已记录的退役条目身份与原因字段，不从摘要反算正文。 | 已退役要求的依据变化会阻断沿用旧会话，避免旧历史或压缩摘要继续施加该要求。 |
| Output · `journalRevision`（可选整数） | 取首次绑定时账本的 `revision`，旧记录没有则省略。 | 它是账本修订，不是业务日志序号，也不代表一次提交。 |
| Output · `journalId`（可选字符串，派生） | 投影建议：只在同版确定 [初始化规则](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L79-L96) 且有完整原 `domainId` 时计算原字符串 UTF-8 的 SHA-256 小写十六进制；不规范化、不删改、不显示原主体 ID；条件未满足时缺证。 | 可与同任务、同工作区的账本回执核对身份；同哈希不独自证明不同部署共享同一物理账本，更不能反推已有提交。 |

**执行依据与缺口：** `ContinuumTasks.journalId`（`sym-08654:attribute:journalId`）可在上述前提下确定；绑定并不记录授权校验过程的调用实例、全部实参和返回。

<a id="event-continuum-task-operation"></a>
### `continuum/task-operation`：只保留独立账本记录，不建业务 Observation

**出现位置：** 无业务轨迹节点；写在独立任务账本，而不是业务 Session，回看同任务的已镜像事实看 [`task_receipt`](#event-continuum-task-receipt)。**触发与源码：** [TaskJournal.persist（`sym-08634:method:persist`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-journal.ts#L151-L167)追加 `init` 或 `commit`，flush 后按同序号读回核对，再推进日志序号；不确定的写入令账本进入需恢复状态。**处置：** 不建节点。通用写入器收到裸事件会整段回退，不是正式设计；禁止把 `identity`、完整请求和账本事件当作业务面板转储。

**执行依据与缺口：** 独立账本 `init` 记录 `identity`；`commit` 记录 `request/digest/receipt`。这些字段不由普通业务轨迹获取，账本内命令的实际入参、前后快照及准确事件序号仍缺证；即使业务会话有镜像回执也不能反填原命令。

<a id="event-continuum-task-receipt"></a>
### `continuum/task-receipt` → `task_receipt`

**出现位置：** 业务会话的任务记忆提交摘要，与任务绑定同处会话上下文但不是绑定结果。**触发与源码：** [ContinuumTasks.appendJournalReceipt（`sym-08654:method:appendJournalReceipt`）](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L326-L336)在账本提交后尽力写镜像；写镜像失败不撤销业务提交。**处置：** 保留，`journalId` 补投影不改生产源码；回执缺失不能证明未提交。

**Metadata.description：** 这条业务会话记录镜像了一次已经发布的任务账本修订；用任务、请求和账本身份核对归属，账本本身保存权威提交事实。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `taskId`（字符串）、`requestId`（字符串） | 直接取原生提交回执。 | `taskId` 是提交对象，`requestId` 标识幂等请求。相同请求回看不能当成两次新修订，不把业务会话事件 ID 当任务请求 ID。 |
| Output · `revision`（整数） | 按任务域账本回执的实际修订号记录，不换成业务 `source_session_seq`。 | 是该操作发布的任务版本；再读或再修改遇到版本变化时应以账本当前状态为准。 |
| Output · `journalId`（字符串） | 投影建议：直接读取 `data.journalId`，不使用后来绑定值覆盖；`version` 是负载协议版本，不当作业务修订。 | 把不同任务域中的同名任务、相同修订号分开；读回账本仍须核部署与授权，身份本身不触发提交。 |

**执行依据与缺口：** [TaskJournal 提交流程](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-journal.ts#L105-L148)先持久化再发布；有正确回执可确定发布结果及版本，不记录原命令全文、不记录发布函数的完整输入，未知的提交不能用计数、邻接或归属身份补造。

<a id="domain-delegation"></a>
## 委派、团队、工作流与执行监督

这些节点区分谁决定委派、哪个子会话实际运行、结果如何结算。建议、受理、入队和执行成功分别取各自的原生记录；父子显示关系不证明调用或数据依赖。DeepSeek 参考视图可展开所属工具和子调用，System3、团队邮箱及任务板是 APUS 扩展，不宣称参考视图有对应专用行。

<a id="event-subagent-catalog"></a>
### `subagent/catalog` → `subagent_catalog`

**出现位置：** 父会话委派相关明细；会话级初始化可在轮次外。**触发与源码：** [establishCatalogChild](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/catalog.ts#L150) 在父会话登记直接子会话。**处置：** 保留名称；现行按 `subagents` 列表投影，但 APUS 原生事件是单条登记，改用下列字段。

**Metadata.description：** 父会话登记一个直接子会话供后续识别或恢复；这是单条登记，不是模型可调用的完整候选列表。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `childId`（字符串） | 投影建议：登记时取 `data.childId`，连到同根的该子会话。 | 目录所指的直接子会话；同一标签的不同子会话不能合并。 |
| Output · `childCreatedAt`（时间戳） | 投影建议：保存 `data.childCreatedAt`，单位毫秒；不是本条登记时间。 | 子会话创建时刻，便于识别目录成员的历史；不能据此判断本次启动了执行。 |
| Output · `mode`（枚举） | 投影建议：取 `continuable`、`one-shot` 或来源实际报告的 `unknown`。 | 目录所知的生命周期模式；可继续模式是恢复候选，不代表已被恢复；`unknown` 不猜默认值。 |
| Output · `label`（字符串，可省略） | 投影建议：原生携带时保留标签，不从相邻记录补。 | 父会话给子会话的显示名；不充当选中身份或父子边。 |

**执行依据与缺口：** 证明该父会话记录了该成员；没有目录前值、内部索引或当前完整候选池，不把单条事件画成模型选择。

<a id="event-subagent-descriptor"></a>
### `subagent/descriptor` → `invoke_agent_delegate`

**出现位置：** 经来源包络确认的父会话下，作为子会话的展开入口；子会话内部按它自己的轮次和步骤查看。**触发与源码：** [子代理首步描述写入](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent-in-process-driver/src/index.ts#L87)、[可继续子会话的激活装配](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/continuation-activation.ts#L627)在子会话写描述。**处置：** 保留容器；[正式接收路径](../../src/autoeval/benchmarks/event_sink.py#L625-L658)将原生描述整份放 Output，设计改为字段白名单，保留真实来源关系。

**Metadata.description：** 打开原生确认为子会话的委派执行；作用方式和运行提供方看本节点，实际模型请求、工具和结算看展开后的子记录。标准操作 `gen_ai.operation.name=invoke_agent`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `session_id`（字符串） | 接收子会话包络时取其来源 Session，不用父会话或 `runId` 替代。 | 展开目标的身份；路由到这个会话的历史，而不是同名的另一次运行。 |
| Output · `mode`（枚举） | 取 `data.mode`，区分 `one-shot`、`continuable`。 | 一次性或可继续生命周期，决定能否沿这个子会话继续执行。 |
| Output · `provider`（字符串） | 取 `data.provider`，不是配置的 LLM 供应商。 | 承接委派的子代理运行提供方；影响后续由哪类驱动执行。 |
| Output · `label`（字符串，可省略） | 正式接收路径原生已有 `label`，普通投影的 `name` 不作为替代。 | 用户识别子会话的标签；运行身份仍由来源会话和关联记录确认。 |
| Output · `persona`（字符串，可省略） | 仅可继续记录实际携带时保留原文。 | 可继续会话的角色说明；恢复装配可用它还原角色约束，不代表每次请求均已发送这份文字。 |
| Output · `agentProvider`（字符串，可省略） | 可继续会话描述原生携带时保留。 | 恢复组装的模型供应商；与执行子代理的 `provider` 区分，真正调用仍看已配对请求。 |
| Output · `agentModel`（字符串，可省略） | 可继续会话描述原生携带时保留。 | 恢复组装的模型名称；它能影响后续选择，不证实历史某次调用。 |
| Output · `agentReasoningEffort`（字符串，可省略） | 可继续会话描述原生携带时保留。 | 恢复组装的推理级别；只有请求采用时才影响相应模型处理选项。 |
| Output · `toolFilter`（对象，可省略） | 可继续会话描述携带时取 `allow`、`deny` 规则及其顺序，不补默认清单。 | 恢复时允许或禁止的工具范围；实际派发目录另看该步解析结果。 |

**执行依据与缺口：** 来源序号取子会话描述原生序号；正式路径以独立的 `source_session_seq` 保存原生序号，以 trace 内唯一的 `session_seq` 保存节点号。父子定位共用[来源字段](#child-source-metadata)；不能推断委派指令全文、执行者内部参数或本次已成功启动。

<a id="event-session-source"></a>
### 子会话来源降级 → `session_source`

**出现位置：** 明确父会话下；父关系未知时挂在根的独立分支，而非某次委派下。**触发与源码：** [EventSink 的来源收口](../../src/autoeval/benchmarks/event_sink.py#L659-L674)在必须投影且仍无原生描述时建合成容器。**处置：** 保留降级节点；写稳定 `operation_name` 和 trace 内唯一 `session_seq`，并纳入同父重复计数。不填标准调用操作或伪造原生事件序号。

**Metadata.description：** 这个会话有可见记录，但没有可核实的原生子会话描述；仅按已知来源关系归档，不据此判断曾发生委派。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `session_id`（字符串） | 强制收口时取实际来源会话标识。 | 界定下方记录的所属会话；不会改变 APUS 执行。 |
| Output · `descriptor`（字面值 `unknown`） | 只在无原生描述的分支给出，不合成描述对象。 | 明示入口动作尚不可证；不能把结果为空解释为没有发生委派。 |

<a id="child-source-metadata"></a>
#### 子会话的共用定位字段

| Metadata 字段（类型） | 来源、采集时点与记录口径 | desc：视图用法与判断边界 |
|---|---|---|
| `source_session_id`（字符串） | 取来源包络确认的子会话标识；Input 引用同一身份，不能由 `runId` 推出。 | 标识展开后记录实际属于哪个来源。 |
| `root_session_id`（字符串） | 取该评测 trace 归集的根会话。 | 标识整条轨迹的会话根，不等价于子会话的直接父级。 |
| `parent_session_id`（可选字符串） | 只在包络给了声明时记录；不能解析时仍不凭树位置补值。 | 定位包络声称的直接父来源，不证明委派调用或时间先后。 |
| `parent_relationship`（`declared` 或 `unknown`） | 取接收器依据声明与来源树确认的显示归属；缺失或归属未明时为 `unknown`。 | 判断是否可沿已知父来源回查；`declared` 不证明目标 Agent 已执行。 |

**执行依据与缺口：** 可确认来源归属，不能确认委派者、参数、实例调度关系。补齐原生描述或明确关系证据才能升级解释。

<a id="event-subagent-model-selection-policy"></a>
### `subagent/model-selection-policy` → `subagent_model_policy`

**出现位置：** 父会话工具委派的选模准备明细。**触发与源码：** [recordSubagentModelSelection](../../../Harness/APUS-Reflex-Agent/packages/subagent/tool-subagent/src/model-selection-state.ts#L99)记录允许模型。**处置：** 保留 `allowedModels`；取消重复的列表文字与计数结果。

**Metadata.description：** 子代理请求选模前，列出策略允许的模型；这是约束集合，实际转发的模型参数看选模结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `allowedModels`（对象数组） | 取 `data.allowedModels[]`，逐项保留 `provider`、`model`；若明确允许集合为空才按空值例外表达，不代填默认模型。 | 模型路由的允许名单；超出名单的请求受策略约束。此数组不证明其中任一项被选中。 |

**执行依据与缺口：** 保留决策输入的候选约束；没有本次子运行标识，不以相邻事件绑定到某个子会话。

<a id="event-subagent-model-selection-observation"></a>
### `subagent/model-selection-observation` → `subagent_model_observation`

**出现位置：** 父会话工具委派阶段的选模结果。**触发与源码：** [recordModelSelectionObservation](../../../Harness/APUS-Reflex-Agent/packages/subagent/tool-subagent/src/model-selection-state.ts#L118)记录请求与约束后转发设置。**处置：** 保留名称。现行写入器读顶层 `provider`、`model`、`reason`，而此 APUS 事件的设置在 `requested` 与 `forwarded` 内；不能把由缺字段拼出的结果文案当实际路由。目标字段如下，待接线。

**Metadata.description：** 委派前核对请求的模型设置与最终转发设置；受策略约束不等于已用这些设置调用模型。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `requested`（对象，可省略） | 投影建议：取 `data.requested` 的 `provider`、`model`、`reasoning_effort`，按实际传入项保留。 | 调用方对模型的要求；供策略解析，省略某项不应写成模型拒绝。 |
| Output · `forwarded`（对象，可省略） | 投影建议：取 `data.forwarded` 的 `provider`、`model`、`reasoningEffort`、`maxTokens`、`subagentDepth`；与请求不是同一对象。 | 将交给子代理装配的设置；影响模型、输出限制或委派深度，未写转发值时不以请求值填补。 |
| Output · `policyConstrained`（布尔） | 投影建议：保留原生真假。 | 表示是否受选模策略约束；与转发值结合核对策略改变了什么。 |
| Output · `subagentId`（字符串） | 投影建议：保留原生子代理身份，不充当运行标识。 | 指向这次准备的子代理；没有子会话及请求配对时，不能据此断言调用已发生。 |

**执行依据与缺口：** 可比较请求和转发这一领域边界，缺实际派发号与内部选模调用身份，不能重建算法或具体模型调用。

<a id="event-subagent-run-end"></a>
### `subagent/run-end` → `delegate_end`

**出现位置：** 委派关联的结束明细；以实际来源和运行身份归组。**触发与源码：** [appendRunEnd](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/lifecycle.ts#L201)写最终停机原因。**处置：** 保留名称和 `stopReason`；不用旧投影的 `lastAssistantMessage` 填补原生未报的正文。

**Metadata.description：** 这次子代理运行已到终止点；查看 `stopReason` 判定完成、取消或失败，回复正文另查实际消息。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `stopReason`（枚举） | 结算取 `completed`、`aborted`、`error`、`max-tokens`、`refusal`，保留原词。 | 子运行如何结束；父执行可据此选择收用结果、报告失败或继续处理，但事件不证明父会话采取了某个分支。 |
| Output · `runId`（字符串） | 投影建议：保留原生运行号，作用域为这条委派链。 | 区分同一个子代理的不同运行，供进度、控制与终止回查。 |
| Output · `id`（字符串） | 投影建议：取原生生命周期 `data.id`，不改称会话 ID。 | 识别被结算的子代理，与 `runId` 区分同一代理的各次运行。 |
| Output · `provider`（字符串） | 投影建议：取执行提供方，不能拿 LLM 供应商值补写。 | 告诉读者哪个驱动报告了终止；不会改变已结束的运行。 |
| Output · `local`（布尔） | 投影建议：保留源端报告的本地标记。 | 用于判断这条结算来自本地还是其他执行路径，不据此推断进程或机器身份。 |

**执行依据与缺口：** 有子运行终态和稳定运行关联；无完整结果值与父方消费证据，不能推断任务达成或工具已全部成功。

<a id="event-subagent-steer"></a>
### `subagent/steer` → `subagent_steer`

**出现位置：** 父会话委派执行中的人工转向明细，对应参考视图的中途引导语义。**触发与源码：** [SubagentRuntime.steerByParent](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L573-L590)校验父会话、等待运行驱动接受后才写入；拒绝或接收前取消不写接受记录。**处置：** 保留，补充关联身份。

**Metadata.description：** 运行驱动已接受发送给子代理的人工引导；这是接收回执，不代表指令已进入子模型请求或产生进展。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `text`（字符串） | 取接受后保存的原生完整正文。 | 被接受的引导内容，可能改变子代理后续任务方向；是否实际进入模型仍须核对请求。 |
| Output · `runId`（字符串） | 投影建议：取被引导的原生运行号。 | 只关联到这一子运行，不向同一标签的别次运行归因。 |
| Output · `provider`（字符串） | 投影建议：保留承接引导的运行驱动。 | 指出接受方；不是生成回复的模型供应商，也不替代执行证据。 |

**执行依据与缺口：** 证明驱动返回接受且父会话追加了记录；不包含内部 `run.steer` 参数全量、子侧消息或执行结果。

<a id="event-subagent-supervision-steer"></a>
### `subagent/supervision-steer` → `supervision_steer`

**出现位置：** 父会话委派执行中，自主监督引导明细。**触发与源码：** [SubagentRuntime.steerFromSupervisor](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L603-L621)检查父会话、人工修订和原生线程/轮次仍相同，等驱动接受再写。**处置：** 由含混的 `supervision` 改为固定名称；不同于人工 `subagent_steer` 和中断恢复。

**Metadata.description：** 执行期间，子运行接受了监督者的引导；记录的是自主干预而非用户命令，是否产生进展看后续记录。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `text`（字符串） | 驱动接受后取原生完整文本。 | 本次监督提出并获接受的行动建议，可能改变后续任务；不等于所建议动作已完成。 |
| Output · `runId`（字符串） | 投影建议：取真实受控子运行。 | 将建议归到这次运行；旧运行的回执不承接新运行。 |
| Output · `provider`（字符串） | 投影建议：取接受建议的原生运行驱动。 | 驱动接受了建议，不代表供应商模型已生成回复。 |
| Output · `source`（枚举） | 投影建议：按原生取 `reflex-supervision`。 | 区分自主监督和人类输入；据此不把文本标成用户原话。 |

**执行依据与缺口：** 父会话证明控制请求受理；内存中的人工修订前后值、调度和模型读取未纳入此事件。

<a id="event-subagent-supervision-recovery"></a>
### `subagent/supervision-recovery` → `supervision_recovery_prepare`、`supervision_recovery_result`

**出现位置：** 委派执行监督下；与协调层 [reflex_recovery](#event-system3-reflex-recovery) 分开。**触发与源码：** [SubagentRuntime.recoverFromSupervisor](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L641-L665)检查运行和人工修订仍有效后写 `intent`；驱动返回后写回执，抛错时写 `unknown` 后继续抛错；开始前判过期可无该层记录。**处置：** 原名 `supervision` 改为固定准备和结果名，按 `state` 分支，不依赖出现顺序。

**Metadata.description：** 准备节点显示监督者拟恢复哪个原生轮次及依据；结果节点显示驱动报告的结局，`continued` 不是进展证明，`unknown` 不声明成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `id`（字符串） | 投影建议：两阶段取原生恢复意图 ID，连同来源会话、`runId` 精确配对。 | 恢复尝试身份；区分同一运行的第二次恢复，不能凭邻接匹配。 |
| Input · `runId`（字符串） | 投影建议：两阶段取同一个原生子运行号。 | 指定要恢复的运行；不与供应商线程号混用。 |
| Input · `provider`（字符串） | 投影建议：准备取原生提供方；结果凭配对查，不重复显示。 | 决定调用哪个驱动的恢复接口，不代表模型回复已恢复。 |
| Input · `observation`（对象） | 投影建议：仅准备取 `threadId`、`turnId`、`waiting`、`lastActivityAt`（毫秒）、`retryCount`、`activeSideEffects`。 | 恢复作决定时看到的线程与轮次以及活动、等待、重试和未结副作用；若证据变旧，不能继续对新状态下同一指令。 |
| Input · `text`（字符串） | 投影建议：准备取原始续接文本；结果不重放同份。 | 仅在条件仍成立时交给驱动继续，准备本身不证明发送。 |
| Output · `state`（枚举） | 结果节点取原生 `completed`、`continued`、`stale`、`unknown`；`intent` 只作准备名称分支。 | 表明驱动报告的恢复状态；`stale` 需停止原动作，`unknown` 不推定未执行。 |
| Output · `turnId`（字符串，可省略） | 投影建议：结果仅在驱动返回轮次号时保留。 | 用于核对恢复后采用哪个原生轮次；不以先前观测轮次顶替。 |

**执行依据与缺口：** 同恢复 ID 串起意图和回执；没有调用时信号、实时重检的值版本或完整错误，不能确定中断和续接的每一次内部变化。

<a id="event-team-member"></a>
### `team/member` → `invoke_agent_team_member`

**出现位置：** 团队操作所在会话的成员准备/就绪明细；不能仅按成员名归到子会话。**触发与源码：** [TeamRoster.spawnAdmitted、reconcileProvisioning 和 settleProvisioning](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L277-L475)分别登记准备、核对待准备和终态。**处置：** 保留，现有状态等字段之外补真实成员身份；不把准备或失败写成已加入。

**Metadata.description：** 团队成员的装配状态改变；`phase` 区分准备中、已激活和失败，名称相同的成员按各自身份查阅。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `teamId`（字符串） | 投影建议：取原生队伍 ID。 | 界定名册和邮件的归属，不同团队的成员不合并。 |
| Output · `id`（字符串） | 投影建议：取 `data.member.id`。 | 成员身份；与同团队任务负责人与邮箱目标关联，不当作子会话 ID。 |
| Output · `name`（字符串） | 取当前成员名称。 | 名册和协作工具所识别的显示名；稳定配对用 `id`。 |
| Output · `description`（字符串） | 取 `data.member.description` 原文。 | 成员职责说明；用于选择协作对象，不证明该成员已执行相应任务。 |
| Output · `context`（枚举） | 投影建议：取 `data.member.context` 的 `fork` 或 `fresh`。 | 区分以既有上下文分支还是新上下文装配成员；实际继承内容另求原生证据。 |
| Output · `provider`（字符串） | 投影建议：取成员的运行提供方。 | 指定执行驱动，不等于选中的 LLM。 |
| Output · `phase`（枚举） | 取 `data.member.phase`：`provisioning`、`active`、`failed`。 | 准备中的成员不能当作已可工作；已激活允许进入后续协作，失败应看对应错误。 |
| Output · `error`（字符串，可省略） | 仅有源端说明时保留原文。 | 告诉读者成员为何未能就绪；不能以缺错误证明执行了任务。 |

**执行依据与缺口：** `(teamId, id)` 关联阶段快照，源序展示登记先后；不包含装配方法实参、内部前态和激活后工作结果。

<a id="event-team-message-queued"></a>
### `team/message/queued` → `team_message_queued`

**出现位置：** 团队邮箱发送侧的操作明细；与后续投递记录关联，不归为用户消息。**触发与源码：** [TeamMailbox.sendAdmitted](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L140)先记录入队再尝试投递。**处置：** 保留。

**Metadata.description：** 团队消息已经进入邮箱，尚不能据此说目标成员已收到；按同一团队和消息号核对投递与后续请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `teamId`（字符串） | 投影建议：取事件顶层 `data.teamId` 作为邮箱范围。 | 同队的关联键，限制查找消息及目标成员的范围。 |
| Output · `messageId`（字符串） | 取 `data.message.id`，不使用宿主事件顺序号。 | 入队消息身份；后续投递必须指到这条消息。 |
| Output · `senderId`（字符串） | 取 `data.message.senderId`。 | 区分同一显示名的发送成员，帮助核对消息来源。 |
| Output · `senderName`（字符串） | 取入队时 `data.message.senderName`，不以后来名称回填。 | 告诉读者当时由谁发出；身份仍以 `senderId` 为准。 |
| Output · `targetId`（字符串） | 取 `data.message.targetId`。 | 决定邮箱尝试投给哪个目标成员；不是送达回执。 |
| Output · `content`（可读块数组） | 取 `data.message.content`，文本全量，非文本只留类型及标识。 | 入队正文，成员实际收到后才能用它走下一步；不是用户发言。 |
| Output · `deliveryStatus`（字面值） | 由此持久事件确定 `queued-not-yet-delivered`；不跟随未来状态回写。 | 表示入队这一步未证明已送达，不是否定以后送达。 |

**执行依据与缺口：** 队列新增与后续投递可按 `(teamId, messageId, targetId)` 串接；收件方何时读取或纳入模型请求须另证。

<a id="event-team-message-delivered"></a>
### `team/message/delivered` → `team_message_delivered`

**出现位置：** 发送侧团队邮箱的投递结算；接收方的 `team_message_received` 是另一条会话记录。**触发与源码：** [TeamMailbox.markDelivered](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L291)记录这个目标的投递状态。**处置：** 保留；修正现行读取 `memberId` 的不匹配，原生字段是 `targetId`。

**Metadata.description：** 邮箱确认该消息对目标成员完成投递；查入队记录读正文，查接收侧请求确认它是否成为模型输入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `teamId`（字符串） | 投影建议：从旧 Input 移至 Output，取 `data.teamId`。 | 投递回执所属邮箱，不跨团队匹配消息。 |
| Output · `messageId`（字符串） | 投影建议：从旧 Input 移至 Output，取投递结算引用的消息号。 | 准确连接入队与投递；不复刻正文。 |
| Output · `targetId`（字符串） | 投影建议：直接取 `data.targetId`，不以 `memberId=None` 生成说明。 | 显示该条回执对应的成员；只有相同目标的入队与投递才能连边。 |

**执行依据与缺口：** 证明邮箱认可送达这一步；没有接收侧模型读取的调用证据，不能直接连到下一次模型回答。

<a id="event-team-task"></a>
### `team/task` → `invoke_agent_team_task`

**出现位置：** 团队任务板的创建或更新明细。**生产与现状：** [TeamTaskBoard.create、update](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/task-board.ts#L66-L208)持久化 `{version, teamId, task}` 的完整任务快照。现行写入器的 Input 为空，Output 只显示 `subject`、`status`、`description`；下表其余字段属于已有源数据、待补投影。**处置：** 保留；补任务身份、修订、依赖与责任范围，避免同名任务合并。

**Metadata.description：** 团队任务板保存了一版任务状态；按任务和修订号检查责任、依赖及授权范围如何改变，状态不替代实际工作证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `teamId`（字符串） | 待投影：取 `data.teamId`。现行输入尚未呈现。 | 界定任务板、成员和任务依赖的身份空间；不能拿会话或任务 ID 代替。 |
| Output · `taskId`（字符串） | 待投影：取 `data.task.id`；原生快照字段名是 `id`。 | 任务身份；与 `teamId` 合起来区分同名任务。现行只显示主题、状态和说明。 |
| Output · `revision`（整数） | 待投影：取 `data.task.revision`，保留源值。 | 单任务版本；据此并排比较连续修改，不拿节点序号当作任务修订。 |
| Output · `subject`（字符串） | 取 `data.task.subject`，现行已显示。 | 显示任务要处理的事项，便于在人读轨迹中区分多个任务。 |
| Output · `description`（字符串） | 取 `data.task.description`，现行已显示。 | 任务执行要求；派发可引用这版，不由后来文案反推旧要求。 |
| Output · `status`（枚举） | 取 `data.task.status`：`pending`、`in_progress`、`completed`、`deleted`，现行已显示。 | 任务板状态；影响负责人可否承接及下游能否继续，`completed` 不证明工具运行详情。 |
| Output · `ownerId`（字符串，可省略） | 待投影：取 `data.task.ownerId`（原生类型为会话 ID），按同一团队成员核对。 | 任务责任归属，不能拿观察记录的会话或作者充当负责人。 |
| Output · `blockedBy`（任务 ID 数组） | 待投影：取 `data.task.blockedBy`，按同队任务解引用主题或修订；源端明确空值时才保留为空依赖事实。 | 阻塞关系决定任务能否推进；不把日志先后当作任务依赖。 |
| Output · `writeScopes`（字符串数组） | 待投影：取 `data.task.writeScopes` 实际列表。 | 说明任务板给负责人的可写范围，不等同每次工具执行已获有效权限。 |

**执行依据与缺口：** `(teamId, id, revision)` 可恢复任务版本及声明过的依赖；现行字段表只读 `status`、`taskId`，且原生快照没有顶层 `taskId`，因此标题字段名虽已目标化，任务身份和修订仍未真正落地。缺上一版完整快照或更新方法的原始请求参数时，编码为缺证，不从新快照逆推。

<a id="event-tool-workflow-run-start"></a>
### `tool-workflow/run-start` → `invoke_workflow`

**出现位置：** 工具相关操作下的一次工作流容器。**触发与源码：** [createWorkflowRecorder.start](../../../Harness/APUS-Reflex-Agent/packages/workflow/tool-workflow/src/index.ts#L140)写工作流起点。**处置：** 保留；成员起止只按同源 `runId` 归组。

**Metadata.description：** 一次工具工作流开始，展开后可逐个核对成员及整体结算；开始记录本身不证明任何成员成功。标准操作 `gen_ai.operation.name=invoke_workflow`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `name`（字符串） | 取 `data.name`，保留工作流显示名，不拼入节点基础名称。 | 说明开始执行哪类工作流，不是某个成员名称。 |
| Output · `runId`（字符串） | 投影建议：取工作流运行号并限定来源作用域。 | 开启本次运行的关联链；同名工作流重复执行按此分开。 |

**执行依据与缺口：** 唯一运行号区分开始及后续成员；没有完整工作流调用输入，不靠开始记录证明预定或实际的成员顺序。

<a id="event-tool-workflow-agent-start"></a>
### `tool-workflow/agent-start` → `workflow_member`

**出现位置：** `invoke_workflow` 展开区的成员起点。**触发与源码：** [createWorkflowRecorder 的成员启动监听](../../../Harness/APUS-Reflex-Agent/packages/workflow/tool-workflow/src/index.ts#L125)记录框架报告的成员、阶段及子会话。**处置：** 保留，补 `runId` 配对。

**Metadata.description：** 工作流启动一名成员；成员编号用来配对结算，子会话用于查看成员实际执行，不把两种身份互换。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `runId`（字符串） | 投影建议：取事件的工作流运行号。 | 决定所属工作流；不能仅用成员顺序号跨工作流配对。 |
| Output · `seq`（整数） | 取 `data.seq`，它是该运行内部的成员编号，不是事件信封序号。 | 让同一次工作流内的不同成员及其结算一一对应。 |
| Output · `label`（字符串） | 取成员开始时的显示名。 | 在展开区识别该成员的工作；不等于独立的运行身份。 |
| Output · `phase`（字符串，可省略） | 原生报告时取工作流内阶段。 | 说明这名成员在哪个阶段执行，不能单凭阶段推断成员间的数据依赖。 |
| Output · `childId`（字符串） | 取已报告的子会话标识。 | 把成员明细和对应子轨迹连接，不能用它取代工作流运行号。 |

**执行依据与缺口：** `(来源会话, runId, seq)` 连接成员开始、结算；无成员调用完整参数和任务分派的数据依赖。

<a id="event-tool-workflow-agent-end"></a>
### `tool-workflow/agent-end` → `workflow_member_end`

**出现位置：** 同次工作流展开区内的成员结算。**触发与源码：** [createWorkflowRecorder 的成员结算监听](../../../Harness/APUS-Reflex-Agent/packages/workflow/tool-workflow/src/index.ts#L135)写成员结局。**处置：** 保留并补 `runId`；不关闭整次工作流。

**Metadata.description：** 工作流中的一名成员已结算；它的结果不等于整次工作流结论，成员正文另查子会话。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `runId`（字符串） | 投影建议：取同一工作流原生运行号。 | 限定成员结算的归属。 |
| Output · `seq`（整数） | 取成员编号，使用同源的 `(runId, seq)` 回查启动。 | 精确确认第几个成员结算；不能把展示顺序当成该编号。 |
| Output · `outcome`（枚举） | 保留结算的 `completed`、`failed`、`cancelled`。 | 成员执行的终态，影响工作流如何处理剩余成员；不能凭它判定已向主模型提交结果。 |

**执行依据与缺口：** 能关联一次成员终止，不能恢复方法返回值或工作流随后决策所读的结果对象。

<a id="event-tool-workflow-run-end"></a>
### `tool-workflow/run-end` → `workflow_end`

**出现位置：** 对应 `invoke_workflow` 容器内的整体结算，结算后关闭容器。**触发与源码：** [createWorkflowRecorder.finish](../../../Harness/APUS-Reflex-Agent/packages/workflow/tool-workflow/src/index.ts#L146)写工作流停止原因。**处置：** 保留，拟按 `runId` 核实归组再关闭，不能随邻接位置闭合别的工作流。

**Metadata.description：** 此节点结算整次工作流，而非单个成员；停止原因说明整体状态，真正返回给模型的正文看相关工具结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `runId`（字符串） | 投影建议：保留原生运行号，与同源开始记录核对。 | 指出哪一次工作流结束，防止多个工作流交错时误关。 |
| Output · `stopReason`（枚举） | 取 `completed`、`cancelled`、`error`。 | 说明总体为何停止；不等价于某一成员状态，也不提供完整工具返回值。 |

**执行依据与缺口：** 确认工作流生命周期边界；成员结果汇聚所用参数及输出内容不在此事件。

<a id="event-system3-entry-start"></a>
### `system3/entry-start` → `entry_routing_prepare`

**出现位置：** 用户请求的入口，在该请求选择执行者之前；可先于轮次，不能挪到邻近的旧步骤。**触发与源码：** [createSystem3EntryRouter.route](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/entry-routing.ts#L243-L304)在前置判别开启并解析判别路由后写开始记录，输入审查及真正的请求仍在其后。**处置：** 将与结果混用的 `entry_routing` 改为固定准备名。

**Metadata.description：** 系统开始为本次输入选择执行路线；此时尚未必准备好判别请求，是否实际获得答复看入口结果。标准操作 `gen_ai.operation.name=plan`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `requestId`（字符串） | 投影建议：取事件的用户请求号；和同源入口结果原样匹配。 | 标识由哪次输入触发路线选择；它不是判别服务发出请求的证明，也不拿相邻的用户文本补入。 |

**执行依据与缺口：** 证明已开始评估入口，不能证明判别服务已被调用，也没有已解析的候选、完整输入、应答和最终路线。

<a id="event-system3-entry-decision"></a>
### `system3/entry-decision` → `entry_routing_result`

**出现位置：** 本次输入的入口选路结果；候选采用委派时，实际起跑另查后续工具或子会话。**触发与源码：** [createSystem3EntryRouter.route](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/entry-routing.ts#L344-L385)在 `finally` 写结果，覆盖跳过、隐私准入拒绝、低置信和服务错误；未建立候选时不伪造。**处置：** 将现行共用的 `entry_routing` 改为固定结果名；它与准备节点同属一次选路，两个阶段沿用 `plan` 分类，不计为两次选路。候选与请求进入 Input，真正的决策进入 Output，不用翻译串重复状态。

**Metadata.description：** 入口评估已返回选路结果；直换模型看 `selected`，委派建议看 `candidate.delegate`，退回既有路线看 `retained`，均不代表模型或子任务已执行。标准操作 `gen_ai.operation.name=plan`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `requestId`（字符串） | 投影建议：从旧 Output 移入 Input；按来源匹配入口准备记录。 | 锁定触发本次路线评估的输入；不是模型派发号。 |
| Input · `baseline`（对象） | 投影建议：读取 `provider`、`model` 和已记录的 `reasoningEffort`。 | 判别没有改变路线时的基础选择；用于判断换模或委派后仍保留哪个模型。 |
| Input · `candidateIds`（字符串数组） | 投影建议：从旧 Output 移入 Input；保留来源报告的候选列表，不推断全目录；如无候选，须按可区别于缺失的口径表达。 | 表示进入评估的路线身份；实际选项的说明可对照请求的选项，不能把全部已安装能力视作可选。 |
| Input · `avoided`（对象数组，可省略） | 投影建议：从旧 Output 移入 Input；保存 `id`、可选 `label`、`reason`，仅源端报告时写。 | 因首 token 慢、输出慢或错误而避开的路线；用于解释为何历史选择本次没有被采用。 |
| Input · `routeId`（字符串） | 投影建议：取本次判别通道的原生身份。 | 区分入口判别服务；与候选路线及模型供应商分别解读。 |
| Input · `executionDomain`（枚举） | 投影建议：保存原生 `local`／`network`。 | 说明判别走本地还是网络，影响隐私策略能否允许。 |
| Input · `dataClasses`（枚举数组） | 投影建议：取 `public`、`workspace`、`sensitive`、`secret` 分类标签；不采集秘密值。 | 与判别通道一起限制允许提交的数据；存在标签不证明数据已离开本地。 |
| Input · `request`（对象，可省略） | 投影建议：结算回填实际准备的判别 `questions`、`state` 及可用 `effort`、`providerId`、`model`；原生 `null` 由未准备状态表达，不回填输入全文或凭据。 | 说明判别器拿到的问题与状态。存在快照只证明准备过，网络接收另证。 |
| Output · `outcome`（枚举） | 取原生包含 `selected`、`abstain`、`low-confidence`、`privacy-denied`、`no-candidates` 等结果码，不将传输、取消或坏返回合为拒答。 | 说明为何继续原路线、保留旧选择、改换模型或给出委派建议。 |
| Output · `candidate`（对象，可省略） | 取结算给出的 `id`、可选 `label` 与 `delegate`；只保留原生确有的委派描述。 | 选到的路线；`delegate` 表示它要求走子代理工具，不是已经调用。 |
| Output · `selected`（对象，可省略） | 取 `provider`、`model` 和已报 `reasoningEffort`。 | 非委派的直接选模设置；与实际模型请求仍须按本次输入核对。 |
| Output · `retained`（对象，可省略） | 取旧 `requestId` 及保留的 `selection`（供应商、模型、可选推理级别）。 | 未选新路线时若保留旧模型，说明旧选择继续生效；并不回放旧请求。 |
| Output · `response`（对象，可省略） | 投影建议：取真实判别答复 `answers`、`model`、可选 `usage`，不根据本地候选造答案。 | 展示判别答案与置信度来源，可据此解释弃权或低置信；不是用户任务的回答。 |

**执行依据与缺口：** 同源 `requestId` 只能连接入口准备和结算；未带本地路由对象各次写入、真实模型发出指令或调用参数绑定，不能完整反演 `route`。

<a id="event-system3-goal-entry"></a>
### `system3/goal-entry` → `goal_entry_prepare`、`goal_entry_start`、`goal_entry_result`

**出现位置：** 根会话的目标轮次，在步骤准入前等待委派的阶段；不并入普通入口选模。**触发与源码：** [installGoalEntryRouting](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/goal-entry-routing.ts#L59-L148)仅对当前激活且可运行的目标版本处理；有人类待处理输入或处于子会话时不照常开启新委派。它先写 `reserved`，获子会话身份后写 `started`，再按原生结果或中断写结算；恢复时发现旧委派无活跃所有者会记录 `interrupted` 并阻断，而非重跑。**处置：** `goal_entry` 分为固定准备、启动和结果；保留原状态的差异，不按父节点出现序号挑阶段。

**Metadata.description：** 准备节点说明当前目标打算交给谁，启动节点确认取得子会话，结果节点解释放弃、结束、失败或中断；子输出是否实际进入主请求看目标委派消息及请求视图。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `goalId`（字符串） | 投影建议：每阶段取原生目标身份。 | 确认由哪个目标驱动委派，不能与子任务或调用号互用。 |
| Input · `goalRevision`（整数） | 投影建议：保留事件触发时的目标版本。 | 目标条件变化后应走新版本，旧结果不能冒充对新要求的验证。 |
| Input · `round`（整数） | 投影建议：取原生目标轮次，不是会话 `turn`。 | 区分同目标在不同轮的任务；和目标版本及来源共同描述归属。 |
| Input · `input`（字符串，可省略） | 投影建议：只在准备阶段记录保存的实际委派输入；无值不补目标正文。 | 准备交给子代理的要求，不证明子代理已执行此文本。 |
| Output · `state`（枚举） | 投影建议：保留 `abstained`、`reserved`、`started`、`completed`、`failed`、`interrupted`；按源值决定阶段名称。 | 委派生命周期；开始前放弃与已开始失败不是同一条路径。 |
| Output · `candidateId`（字符串，可省略） | 投影建议：仅在准备或无准备记录而直接结算时取已选对象，不重复呈现同次已有的值。 | 确认哪条路线获委派；没有候选不表示某子代理被拒绝。 |
| Output · `provider`（字符串，可省略） | 投影建议：和 `candidateId` 同阶段取已知驱动。 | 表示由哪个运行方承接，不能当作其模型名称。 |
| Output · `childSessionId`（字符串，可省略） | 投影建议：启动后取原生回执身份；缺启动或回执时不按名称推定。 | 指向可核对的子会话执行。若结算已有启动关联，引用该关联而不另造子会话。 |
| Output · `reason`（字符串，可省略） | 结果阶段取原生停止原因或诊断。 | 区分没有候选、执行失败、取消、被新要求取代或已终止；异常状态不能声明已完成目标。 |
| Output · `output`（字符串，可省略） | 投影建议：结果阶段保留持久化的序列化子结果原文，不从下一条消息倒填。 | 子运行交回的输出；主模型是否读取、目标是否满足要分别核查。 |

**执行依据与缺口：** 可见目标版本取用与运行状态提交；原生未给每次尝试的独立调用号、注册参数全量或各阶段读写对象版本，不能仅凭 `(goalId, goalRevision, round)` 假定并发或重复尝试是同一次。

<a id="event-system3-handoff-pack"></a>
### `system3/handoff-pack` → `handoff_pack`

**出现位置：** 委派准备链，早于子任务接收。**触发与源码：** [prepareSystem3HandoffPack](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/handoff-pack.ts#L91-L148)按历史与判别结果整理约束，返回或失败后写回执。**处置：** 保留；分开判别所读的信息和实际准备的转交材料。

**Metadata.description：** 委派前整理要带给子任务的既有要求；`packed` 仅表示交接材料已备妥，是否交给子代理需检查启动及实际输入。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `requestId`（字符串） | 投影建议：将当前 Output 中的关联号移到 Input；同源回查触发委派的请求。 | 界定交接材料属于哪次输入，不当作子会话身份。 |
| Input · `request`（对象，可省略） | 投影建议：从结算载荷读取已准备的 `state`、`questions` 及可选 `effort`、`providerId`、`model`；原生未准备不得合成。 | 这些是判别器评估哪些约束需移交时所用的信息；不是子会话实际请求。 |
| Output · `constraints`（有序消息 ID 数组） | 取原生 `data.constraints`，它只保存 `message.id`。用所属来源会话和精确消息 ID 解析获准显示的正文；缺正文仅保留引用并标缺，不从任务摘要或判别器响应补写。 | 说明哪些既有要求被选入交接包。找到原文不等于证实子代理后来实际收到或采用；空包也不证明任务本来无约束。 |
| Output · `outcome`（枚举） | 取 `packed`、`no-history`、`none` 或原生失败类别。 | 决定是否有包可供后续使用；隐私拒绝与判别器选不出内容分开看。 |
| Output · `response`（对象，可省略） | 投影建议：取确有的 `answers`、`model`、可选 `usage`。 | 显示判别器返回的依据，不能取代最后转交的 `constraints`。 |

**执行依据与缺口：** 显示准备输入和可交付约束；缺子模型实际消费关系，原生未记录完整交接函数实参与内部选项版本。

<a id="event-system3-interjection"></a>
### `system3/interjection` → `interjection`

**出现位置：** 运行中的根会话，接到新用户插话后的中途引导判定。**触发与源码：** [installSystem3TaskFrame.interject](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/task-frame.ts#L316-L351)处理正在运行且排入下一轮的真人输入；主动模式可移动到当前任务，成功后才尝试转发给可引导的子运行。**处置：** 保留，补区分判定、队列移动和子运行接收。

**Metadata.description：** 本步判断新插话要调整当前任务还是留待后续；`delivered` 只说明已移进引导队列，转发对象另看 `forwardedTo`。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `messageId`（字符串） | 投影建议：以当前会话原生身份定位同一输入，可回查正文；无匹配不得指向邻近消息。 | 被判别的用户插话，提供决定转向的具体对象。 |
| Output · `decision`（枚举） | 取原生 `steer` 或 `keep`。 | `steer` 表示该输入应加入当前任务，`keep` 表示不移动；它是判定而非送达。 |
| Output · `delivered`（布尔） | 投影建议：取队列操作是否成功的原生值，保留 `false`。 | 为真表示输入已被移动；为假可因影子、未判引导或队列更新失败，不单凭布尔归因。 |
| Output · `forwardedTo`（字符串，可省略） | 投影建议：仅成功转发时取运行驱动名。 | 说明哪个驱动确认接受转发，不是子会话 ID；实际转发文本和运行号见子代理引导节点。 |

**执行依据与缺口：** 同源 `messageId` 可以把判定连到队列动作；无队列前后完整版本和模型读取时点，不能用此事件替代 `agent/inbox/spliced` 或原生请求。

<a id="event-system3-task-frame"></a>
### `system3/task-frame` → `task_frame`

**出现位置：** 根会话任务状态明细，关联新输入录用或正式目标变更。**触发与源码：** [installSystem3TaskFrame.record](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/task-frame.ts#L238-L254)更新任务快照；只在主动模式持久化，影子模式保留内存版本。**处置：** 将动态回退 `task-frame` 改为稳定蛇形基础名；保留用户/目标来源。

**Metadata.description：** 主动监督更新了当前任务和已纳入的补充要求；只记录这里真实保存的版本，不根据缺节点判断影子状态未变化。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `goal`（对象） | 取 `data.goal.text` 原生字段及原生 `goalId` 或 `messageId`；如源端构造范围有限，不以原始文件补全文。 | 当前要执行的任务及来源，决定后续插话是补充还是另起任务。 |
| Output · `items`（对象数组） | 投影建议：取已纳入快照的有序 `messageId`、`text`；按输出快照记录，源端空值确有移除意义才登记保留例外。 | 已累计的要求、纠正或条件，不是所有曾收到的消息；其内容决定后续判定用哪版任务。 |

**执行依据与缺口：** 可用原生任务身份和来源事件序号比较已持久化快照；影子内存版本和建立条目的每次调用参数不可还原。

<a id="event-system3-completion-review"></a>
### `system3/completion-review` → `completion_review`

**出现位置：** 请求完成目标的工具预执行检查，不是整个会话结算。**触发与源码：** [installSystem3CompletionReview](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/completion-review.ts#L197-L249)评估目标是否满足；主动模式对过期判断或未完成结论可在拒绝额度内拒绝当前完成请求。**处置：** 保留；拟增加实际拒绝和未满足答复，不用结论一个词推断是否拦截。

**Metadata.description：** 目标完成请求在执行前接受审查；`decision` 是判定，`refused` 才说明是否拒绝本次完成请求，二者不能互代。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `goalId`（字符串） | 投影建议：取审查时的目标身份；原生不带修订，不从当前可变目标反填。 | 指向被审查目标，不证明该目标版本仍有效。 |
| Output · `decision`（枚举） | 取 `complete`、`incomplete` 或 `unsure`。 | 给出审查结果，但是否放行要看实际拒绝字段。 |
| Output · `unmet`（有序消息 ID 数组） | 取原生 `data.unmet`；它保存未满足要求的 `messageId`，不是要求文本。按同源任务帧 `items[].messageId` 核对并回查原消息，未找到时只保留缺证引用。 | 让读者定位哪些要求被判未满足；不能用 ID 当要求正文，也不能只凭该列表证明后续工作已安排。 |
| Output · `goalUnmet`（布尔） | 投影建议：取目标本身是否被认为未满足的原生布尔。 | 区分目标本身与单条要求未满足；用于解释不完整结论，不单独证明拦截。 |
| Output · `refused`（布尔） | 投影建议：保留实际拒绝标志，必须保留 `false`。 | 为真说明这次完成工具动作被拒绝；为假不保证目标确实满足，可能处于影子模式、额度已耗或没有形成未完成结论。 |

**执行依据与缺口：** 证明完成工具能否通过这一层。原生未提供工具 `callId`、内部拒绝额度的前后值和该审查所用完整目标快照，不能假定邻近工具就是审查对象。

<a id="event-system3-decision"></a>
### `system3/decision` → `supervisor_decision`

**出现位置：** 目标执行监督的影子对照明细。**触发与源码：** [recordSystem3Decision](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/decisions.ts#L145-L212)记录判别请求及和确定性检查的对照；本源事件 `mode` 固定 `shadow`，建议不生效。**处置：** 保留；补机制相反的两套结论，不能把 `advice` 显示为已执行动作。

**Metadata.description：** 监督器在影子模式比较模型建议与确定性检查；这条比较不改变 Agent 的实际执行，结合两套结论可以看出分歧。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `goalRevision`（字符串） | 投影建议：保留原生目标版本标识，不强转成数值轮次。 | 界定建议依附的目标版本，后续目标变化不替换这一版。 |
| Input · `id`（字符串） | 投影建议：取原生监督判别身份。 | 区分重复评估；与客户端请求号、目标 ID 分开。 |
| Input · `request`（对象） | 投影建议：取原生准备好的判别状态和问题及可选通道设置，按准许范围记录。 | 判别器评估时使用的事实；它不是主模型输入，也不保证远端已接收。 |
| Input · `evidenceRefs`（引用数组） | 投影建议：保留明确引用，按来源与目标版本解析证据，未找到的标缺证。 | 显示建议依据；无引用对应的材料不能当作已核对证据。 |
| Input · `routeId`（字符串） | 投影建议：取原生监督判别路线。 | 区分判别通道，不等价于主模型路线。 |
| Input · `executionDomain`（枚举） | 投影建议：取 `local` 或 `network`。 | 同数据类别限定可交给判别器的范围，不是网络成功凭证。 |
| Input · `dataClasses`（枚举数组） | 投影建议：取原生分类标签，不记录标签所指凭据或秘密值。 | 解释通道可能受隐私策略限制，不表示敏感值已送出。 |
| Output · `outcome`（对象） | 取原生 `kind=ok` 与答复，或 `kind=unknown` 的错误 `code` 和可选 `status`。 | 区分确有模型建议的结果和服务不可用、隐私拒绝、传输问题；未知不等于建议继续。 |
| Output · `advice`（枚举） | 投影建议：取 `retry`、`unknown`、`candidate_done`、`continue`、`escalate`。 | 表示模型认为应采取哪一步；`candidate_done` 只是候选，绝不向后连成已结束。 |
| Output · `baseline`（对象） | 投影建议：保留 `accepted`、`action`、`reason`、`missingChecks`、`missingEvidenceRefs` 的原生值。 | 确定性检查给出的动作与证据缺口，可比较为何不应接受模型建议。 |
| Output · `comparison`（对象） | 投影建议：取 `agrees`、`divergence`，不再次复制 `baselineAction`、`modelAction`。 | 说明双方是否一致及为何分歧；不会单独触发重试、升级或停机。 |

**执行依据与缺口：** 能比较两套已记录判别结果，但该节点不产生执行分支；无完整检查函数参数、同一内存对象的变化版本或已应用命令。

<a id="event-system3-judgement"></a>
### `system3/judgement` → `judgement`

**出现位置：** 对应监督操作的判定结果明细。**触发与源码：** [runSystem3Decision](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/decision-kernel.ts#L146-L179)在正常应答或预计的回退分支记录判定；上游取消或未预计异常可直接传播，不写这一回执。**处置：** 保留，补 `applied`、模式和请求结果区分，不将 `outcome` 一律视作实际采用。

**Metadata.description：** 监督判定已结算；只有主动模式下得到可用判定才应用，`applied=false` 时执行方收到该问题的回退值而非本次判别意见。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `decision`（字符串） | 投影建议：从现行 Output 移入 Input，保留原生问题标识。 | 表示在判断什么；同名问题值不能当作一次调用的唯一标记。 |
| Input · `decisionVersion`（整数） | 投影建议：取规则定义的版本。 | 选定如何解释问题和回退语义，避免用新版规则解释旧判定。 |
| Input · `mode`（枚举） | 投影建议：保留 `active`、`shadow`、`off`。 | 规定判别是否能产生实际影响；影子模式评价仍可见，但不能改变执行。 |
| Input · `request`（对象，可省略） | 投影建议：结算时读取已准备 `questions`、`state` 及实际可用通道设置；无请求就不合成。 | 显示测试所问与判定所依据的前提；没有该值时不推断网络调用。 |
| Output · `outcome`（字符串） | 取 `data.outcome`，用 `decision` 及版本解释；它可能只是未应用的建议或回退。 | 读者可查本次判定方向，必须结合 `applied` 判断其是否真的改变后续执行。 |
| Output · `reason`（枚举） | 取 `off`、`deadline`、`timeout`、`transport`、`invalid-response`、`judged`、`unsure` 等原生原因。 | 区分关闭、系统故障和判别本身无法确定；它们不能用一个失败状态替代。 |
| Output · `applied`（布尔） | 投影建议：保留原生返回的真假。 | 为真表示返回判别意见；为假表示调用方收到规则回退，不能把建议画成已执行边。 |
| Output · `response`（对象，可省略） | 投影建议：保留实际 `answers`、`model`、可选 `usage`。 | 展示判别返回本身，和调用方最终收到的回退/判定分开。 |

**执行依据与缺口：** 可恢复当前判别是否应用，原生未在所有情形写明实际返回的回退值和被调用包装器的独立调用号；缺时只按同版源码的确定规则求得，不默认等同 `outcome`。

<a id="event-system3-skill-decision"></a>
### `system3/skill-decision` → `select_skill`

**出现位置：** 步骤准入中的 Skill 推荐，在拟注入说明进入请求之前。**触发与源码：** [installSystem3SkillSelection](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/skill-selection.ts#L209-L233)复核候选仍可用及正文不超限制，结算时写请求、候选、判定和拟注入身份。**处置：** 保留；`selected: null` 与空候选池是明示事实，不能用节点改名代替。

**Metadata.description：** 步骤入口检查 Skill 候选及意图判别；未选中看 `selected: null`，选中也只证明拟注入，须用消息号核对是否提交并进入请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `candidateNames`（字符串数组） | 取源端实际候选；空数组使用已登记保留例外，不以空值替代未记录。 | 给出可被选择的 Skill；没有候选与判别弃权是不同情形。 |
| Input · `request`（对象，可省略） | 保留源端准备的 `questions`、`state` 与可选 `effort`、`providerId`、`model`；`null` 不写为伪请求。 | 说明判别器准备评估什么，出现该快照不等于网络完成。 |
| Input · `userRequestReference`（对象） | 来源 `requestId` 可核且非空时保留其值，否则按现行明确 `status: not_recorded`；这是用户输入关联。 | 区分用户的哪次输入触发选技，不把这个号当作判别服务调用号。 |
| Output · `outcome`（字符串） | 保留原生结果码，包括候选不完整、无候选、旧候选和取消等分支；说明不另写重复 `result`。 | 解释本步为何没有添加 Skill，或为何准备添加；意图结果可独立存在。 |
| Output · `selected`（字符串或 `null`） | 选中时取原生名；可信事件且候选已有记录、未选者写 `null`，缺资料不推断。 | 指出准备采用的 Skill；未选中不是节点丢失，选中也不证明正文已进入模型。 |
| Output · `intent`（枚举，可省略） | 有原生意图答复时取 `action`、`conversation`、`creation`、`research`、`retrieval`、`uncertain`。 | 判别器给出的请求类型，可影响推荐方向；没有选中 Skill 仍可能已判出意图。 |
| Output · `response`（对象，可省略） | 取实际返回的 `answers`、`model`、可选 `usage`。 | 模型如何答复意图或 Skill 问题，不能据此认定教程已使用。 |
| Output · `requestStatus`（枚举，可省略） | 复用确定规则：存在 `response` 对象为 `response_recorded`；仅 `request` 对象为 `request_recorded`；原生 `request=null` 为 `not_prepared`。 | 区分准备、收到应答和根本未准备；缺状态不保证未调用。 |
| Output · `injectionMessageId`（字符串，可省略） | 保留拟添加的消息 ID，源端未产生时不填。 | 精确核对真正写入的 `skill_invocation` 用户角色消息；只有后续匹配请求包含它才说明已生效。 |
| Output · `injectionStatus`（字面值，可省略） | 依 `injectionMessageId` 存在确定 `proposed`，不根据候选名称推断。 | 表明这是拟注入，不是成功提交或被模型使用。 |

**执行依据与缺口：** 能表示候选、意图、选择和拟注入之间的领域关系；缺实际消息或配对请求时，不证明影响了模型输入，也不重建选技内部各次方法调用。

<a id="event-system3-delegation-progress"></a>
### `system3/delegation-progress` → `delegation_progress`

**出现位置：** 父会话委派运行的时间概览明细。**生产与现状：** [installSystem3DelegationProgress.write](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/delegation-progress.ts#L137-L185)在开始、受间隔限制的活动更新和结束时写快照，原生载荷包含 `runId`、`provider`、`state`、`elapsedMs`、`completed`、`current`、`lastStepAt`、`note`、`steerable`。现行写入器通过通用 System3 映射生成 `delegation_progress`，但输入和输出都为空；下表待投影。**处置：** 保留，追加实际进展字段；不把一次快照当完整活动流水。

**Metadata.description：** 父会话记录了一次子运行进度；`current` 和分类累计数只反映写入时已报告的活动，不能替代工具细节或最终结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `runId`（字符串） | 待投影：取原生 `data.runId`，按来源精确关联。 | 指定被观察运行，不用临近模型请求猜归属。 |
| Input · `provider`（字符串） | 待投影：取报告进度的运行驱动 `data.provider`。 | 用于区分执行路径，不说明当前活动的模型供应商。 |
| Output · `state`（枚举） | 待投影：取 `data.state`：`running`，或根源报告的 `aborted`、`completed`、`error`、`max-tokens`、`refusal`。 | 区分仍在运行与已停止；该字段报告进度，不触发恢复。 |
| Output · `elapsedMs`、`startedAt`（毫秒整数） | 待投影：分别取原生快照中的相对运行时刻和起始绝对值。 | `elapsedMs` 是快照写出时距启动的时间，可用于理解进度节奏；它不是模型或工具耗时，也不将 `startedAt` 当作本节点展示时间。 |
| Output · `current`（枚举，可省略） | 待投影：只取报告的当前活动类别，如 `reasoning`、`tool`、`command`；原生无值时不用空类别补。 | 说明取样时子代理在做哪类事；不证明所有并发动作都属于这一类。 |
| Output · `completed`（分类计数对象，可省略） | 待投影：取 `command`、`file-change`、`message`、`other`、`reasoning`、`tool`、`web-search` 的原生累计值，不补未报类别。 | 汇总自运行启动以来的完成活动；用于读进度而非恢复各动作顺序，动作正文查子轨迹。 |
| Output · `lastStepAt`（相对毫秒数，可省略） | 待投影：取原生 `lastStepAt`，它是距启动最近一次活动的毫秒数（可能为 0）；原生 `null` 表示尚未观测到。 | 按子运行起点解释多久曾有进展，不当作 UTC 时间。可与告警核对，但不能仅凭差值判定故障。 |
| Output · `note`（字符串，可省略） | 待投影：原生记录且非空时保留活动提示原文。 | 补充可见进展；它可以来自前一次活动，不能覆盖状态或时间证据。 |
| Output · `steerable`（布尔，可省略） | 待投影：仅源端报告时保留原生真假。 | 提示该运行是否支持引导；仍须通过当前运行状态和授权校验，不能据此推断引导获接受。 |

**执行依据与缺口：** 现行通用 System3 分支只给名称和说明，所有上述字段均未落到面板；文档中的“待投影”与实际空面板一致。可比较同次运行的快照，活动可能在采样间隔内合并，不还原每次调用、真实并行或副作用。

<a id="event-system3-delegation-alert"></a>
### `system3/delegation-alert` → `delegation_alert`

**出现位置：** 父会话委派运行的监控明细。**触发与源码：** [installSystem3DelegationProgress.watch](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/delegation-progress.ts#L117-L135)在启用监控且达到启动、停滞或时长条件时追加告警。**处置：** 保留名称；现行通用出口没有这些专用字段，补充告警类别及判定依据，不能把告警当故障定论。

**Metadata.description：** 子运行达到配置的观察阈值；区分还没看到活动、已有活动后暂时无进展和累计运行过久，告警不会自行中断子运行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `runId`（字符串） | 投影建议：取告警指向的实际子运行号。 | 限定被监控的运行；一次告警不改变别的运行。 |
| Input · `provider`（字符串） | 投影建议：取源端运行驱动。 | 标识哪类子运行被监控，不决定告警类别。 |
| Input · `lastStepAt`（相对毫秒数，可省略） | 投影建议：取截至告警最近一次活动距运行开始的原生毫秒值；原生 `null` 明示还没有观测到活动，不用 0 替代。 | 有活动时间才会按停滞判定；无活动时走启动告警条件。 |
| Output · `kind`（枚举） | 投影建议：取 `starting`、`stalled`、`overtime`。 | 说明触发的是启动等待、活动间隔还是总时长；不是目标失败或网络故障的证据。 |

**执行依据与缺口：** 证明监控走了哪个告警分支。实际总耗时用 `elapsedMs` 影响原生判定；面板不单列纯耗时，保留在原日志以核对确切计时。事件不包含配置阈值历史、干预或观测后的动作。

<a id="event-system3-output-fold"></a>
### `system3/output-fold` → `output_fold`

**出现位置：** 工具体完成后、结果交回模型前的改写明细。**触发与源码：** [installSystem3OutputFolding](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/output-folding.ts#L183-L201)仅在符合折叠条件并产生折叠方案时写记录；影子模式仅估算，主动模式把已折叠文字返回给后续处理。**处置：** 保留；拟增加有业务含义的实际改写判定。

**Metadata.description：** 工具结果满足文本折叠条件；`applied` 区分仅估算与实际改写，最终回给模型的正文看工具结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `tool`（字符串） | 投影建议：取原生工具注册名，不写进节点名。 | 说明哪种工具结果被检查；工具名不能唯一标识一次调用。 |
| Output · `applied`（布尔） | 投影建议：保留原生真假。 | 为真则此插件返回折叠结果，为假则留原结果；最终是否收到其他改写另核。 |
| Output · `foldedLines`（整数） | 投影建议：在改写事实旁保存被折叠行数，不独立成节点。 | 说明本方案影响多少行；`applied=false` 时是预计影响。 |
| Output · `savedChars`（整数） | 投影建议：保存原生计算出的字符减少量，不换算 token。 | 描述改写规模，不能从该数字还原省略文本。 |

**执行依据与缺口：** 有替换决定，无前后文本、`callId` 和函数中间值；缺确切调用身份时不按同名工具就近配对，使用实际结果只能证明对应阶段可见的版本。

<a id="event-system3-process-notice"></a>
### `system3/process-notice` → `process_notice`

**出现位置：** 轮次执行监督中发现规则命中的明细。**触发与源码：** [installSystem3ProcessSupervision.record](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/process-supervision.ts#L155-L212)记录累计失败、重复错误、未推进或缺验证等触发；同一轮同规则及其去重键不重复触发。**处置：** 保留，补规则、对象和是否提出提醒；不用一个计数冒充根因。

**Metadata.description：** 执行监督命中一条流程规则；`advised` 说明系统是否提出提醒，提醒是否真正进入模型请求仍需查注入消息与请求视图。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `rule`（枚举） | 投影建议：取 `delegate-failures`、`failed-attempts`、`missing-evidence`、`no-progress`、`repeated-error`。 | 解释哪种运行事实使规则命中，帮助判断为何可能提示补验证、停止重复或核对委派。 |
| Output · `subject`（字符串，可省略） | 投影建议：仅源端报告的关联工具或规则对象非空时取值。 | 说明告警针对哪项，不能用相邻工具填补。 |
| Output · `count`（整数） | 投影建议：取触发时与 `rule` 配对的计量，不作为通用错误数。 | 解释系统为何此时达成该规则判定，不替代原生失败调用或工具结果。 |
| Output · `advised`（布尔） | 投影建议：保留真假；用实际监督注入消息核对是否提交。 | 为真表示该逻辑准备或提出了提醒，为假只有发现记录；均不表明模型采取了建议动作。 |

**执行依据与缺口：** 确认规则检测分支和建议标记；未记录内部计数更新序列、输入匹配全文或下一次请求消费关系。

<a id="event-system3-reflex-evidence"></a>
### `system3/reflex-evidence` → `reflex_evidence`

**出现位置：** 父会话对目标委派的监督证据明细。**触发与源码：** [installReflexSupervision 的证据监听](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-supervision.ts#L423-L435)只在子运行与当前目标仍有效时写入，把获准证据放入监督窗口。**处置：** 保留，补原生证据实体；不用指纹冒充原始操作。

**Metadata.description：** 监督器接收一条可用于判断进展的子运行证据；指纹可对比操作或结果是否相同，不能还原原文或证明目标已达成。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `goalId`（字符串） | 投影建议：取证据入窗口时所关联的原生目标 ID。 | 限定证据服务于哪个目标，不跨目标复用。 |
| Input · `goalRevision`（整数） | 投影建议：取证据被接纳时的目标版本。 | 目标改变后，旧证据不能直接证明新要求满足。 |
| Output · `evidence`（对象） | 投影建议：取原生 `id`、`runId`、`turnId`、`provider`、`kind`、`operation`、`operationDigest`、可选 `resultDigest` 及 `outcome`；只有原生准入 `semantic` 时记录其 `actions`、`truncated` 等实际报告字段，不补被舍弃的语义。 | 这是被接纳的操作、结果指纹及证据身份；监督可根据重复失败或新验证调整建议。没有可回查原值时，指纹只提供比对能力。 |
| Metadata · `observedAt`（时间戳） | 投影建议：取 `data.observedAt`（毫秒），区分监督采集时刻和信封追加时间。 | 标示何时观察到材料，用于理解监督时间线；不提供执行起止或直接因果。 |

**执行依据与缺口：** 原生证据 ID 可关联审计对象；只留下获准描述和指纹，不能以它补全命令实参、返回值或全部副作用。

<a id="event-system3-reflex-recovery"></a>
### `system3/reflex-recovery` → `reflex_recovery_prepare`、`reflex_recovery_result`

**出现位置：** 父会话的目标监督恢复链；协调层持久化准备与回执，原生驱动层另看 [supervision_recovery](#event-subagent-supervision-recovery)。**触发与源码：** [installReflexRecovery.review](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-recovery.ts#L111-L141)要求目标、人工输入与观测仍有效，且原生没有待处理副作用等阻止条件；写 `intent` 后才请求调用驱动；抛错落 `unknown`。**处置：** 将 `reflex_recovery` 拆为固定准备与结果；补消息中可读的触发与角色证据。

**Metadata.description：** 准备节点说明拟恢复的运行、目标和观测依据；结果节点给出原生驱动报告的结局，不把触及超时阈值解释成网络故障或授权变更。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `id`（字符串） | 投影建议：两阶段保存同一恢复 ID；同源、同运行和同 ID 可与驱动回执核对。 | 区分每次恢复尝试，不以回执相邻判断归属。 |
| Input · `runId`（字符串） | 投影建议：关联被评估的原生子运行。 | 保证恢复指向当时的运行，非模型派发身份。 |
| Input · `goalId`（字符串） | 投影建议：准备节点取本次恢复所依附的目标。 | 只有同一目标才可能继续；结果优先引用准备记录。 |
| Input · `goalRevision`（整数） | 投影建议：准备保留当时目标修订。 | 新的目标修订使原恢复请求失效，不误作用于替换后的目标。 |
| Input · `humanRevision`（整数） | 投影建议：准备保留校验用的人工输入修订。 | 人类输入改变后旧恢复可能过期，不能让自治恢复覆盖新指令。 |
| Input · `observation`（对象） | 投影建议：准备取原生线程与轮次 `threadId`、`turnId`、活动时间 `lastActivityAt`（毫秒）、`retryCount`、`waiting`、`activeSideEffects`。 | 是恢复审查时的状态快照；活动、等待或副作用仍在会使原条件不成立。 |
| Input · `reason`（枚举） | 投影建议：准备取 `native-inactivity-budget` 或 `retry-budget`。 | 表示因原生无活动或重试达到预算而审查，不说明故障的现实根因。 |
| Output · `state`（枚举） | 投影建议：按原生值分辨 `intent` 与结算；只在结果面板写 `continued`、`completed`、`stale`、`unknown`。 | 区分尝试已继续、已结束、过期及不可核实；继续或受理不等于任务有进展。 |

**执行依据与缺口：** 证实协调层满足审查分支并记录意图或结果；实际中断、续接、副作用和实时校验值仍以驱动回执和后续证据为准。若结果无准备节点，保留原生关联并标缺证，不从别次修订补齐。

<a id="event-system3-reflex-supervision"></a>
### `system3/reflex-supervision` → `reflex_supervision_prepare`、`reflex_supervision_result`、`reflex_supervision_feedback`

**出现位置：** 父会话介入委派运行的监督链，区别于中断恢复。**生产与现状：** [installReflexSupervision.record 与 review](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-supervision.ts#L266-L371)每次都追加单条快照，含 `version`、`id`、`goalId`、`goalRevision`、`runId`、`state`、`action`、`evidenceCount`，不区分准备与结算字段。现行写入器经通用 System3 映射只生成 `reflex_supervision`，输入和输出为空；下表的目标名称和字段待接线。**处置：** 将原 `reflex_supervision` 按意图、操作结果和后续反馈区分；反馈只在同源同 `runId`、同 `id` 的已有受理可证时单列，否则保留报告状态并标阶段缺证，不凭邻接判断。

**Metadata.description：** 准备节点说明拟采取的监督动作，结果节点说明是否受理或不再适用；反馈节点检查已有建议之后的证据，`accepted` 本身不表明改进。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `id`（字符串） | 投影建议：取原生建议身份；以来源、`runId`、`id` 关联各阶段。 | 区分同一运行上的独立干预，对照后续反馈对应哪条建议。 |
| Input · `runId`（字符串） | 投影建议：取受监督运行身份。 | 只对这次运行施加或回查建议。 |
| Input · `goalId`（字符串） | 投影建议：第一条可核的记录取 `goalId`，后续引用。 | 说明判断为什么服务于这个目标，不替代任务指令。 |
| Input · `goalRevision`（整数） | 投影建议：从相同原生快照取修订，不使用当前目标回填。 | 指明采用哪一版目标要求；新修订可使建议判为过期。 |
| Input · `evidenceCount`（整数） | 投影建议：记录本次评估所报告的证据累计数，仅在与报告阶段及可回查证据一起阅读时保留。 | 表示观察累积规模，可核对反馈前是否有新证据；不能由计数恢复具体证据或窗口内容。 |
| Output · `action`（枚举） | 投影建议：保存源端 `diagnose`、`narrow`、`observe`、`realign`、`verify`，后续同次不复制。 | 所选监督方式；`observe` 与发出实质引导不同，选中动作不表示已执行。 |
| Output · `state`（枚举） | 待投影：保留原生 `intent`、`accepted`、`limit`、`stale`、`unknown`，及与同一 `id` 反馈相关的 `improved`、`unchanged`、`inconclusive`。 | 区分拟采取的意图、本次已接收、受额度限制、条件失效、结果无法判定和后续观察；`unknown` 或 `inconclusive` 不能写成失败、成功或确定无变化。 |

**执行依据与缺口：** 可关联同建议的意图、接受与后续反馈；事件未记录证据快照的全部读取、建议生成完整参数或模型使用情况，不能把反馈归结为单一建议的因果效果。

<a id="domain-session"></a>
## 会话设置、用户交互与后台收尾

<a id="event-agent-preset-selected"></a>
### `agent-preset/selected` → `agent_preset`

**出现位置：** 来源会话的设置记录，早于该会话首轮；不是首条模型请求。**触发与源码：** [AgentPresetRegistry.select](../../../Harness/APUS-Reflex-Agent/packages/preset/agent-preset-registry/src/index.ts#L313-L334) 拒绝已开轮的会话，空白会话重新装配成功后追加选中身份。**处置：** 保留；把当前 Input 的选中标识移至 Output，去掉重复的 `result` 文案。

**Metadata.description：** 会话首轮前改用了这个 Agent 预设；预设标识说明随后采用的装配来源，当次请求的实际提示、目录与模型仍以其记录为准。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `agentPreset`（字符串） | **投影建议：** 取重新装配完成后追加的 `data.agentPreset`，不以会话创建头或父会话当前值替代。 | 选中的预设身份；改变它可使下一轮使用不同插件组与默认设置。恢复、分支按生效选择读；子会话独立选定时不以父会话近期选择覆盖。它不说明某一项插件或具体请求已开始。 |

**执行依据与缺口：** `sym-12616` 的 `select` 从期望预设到实际返回标识；有事件即取得这次已提交的身份，不能从标识复原 `recompose` 的完整输入、插件实例及后续配置读取。

<a id="event-command-run"></a>
### `command/run` → `command_invocation`

**出现位置：** 来源会话中发起斜杠命令的位置；轮次内贴近当前动作，轮次外单独显示。**触发与源码：** [CommandRuntime.execute](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L360-L392) 解析并查到命令、确认未取消后，在附件准入和调用处理器之前写入；无法解析、未注册或预先取消不产生这条边界。**处置：** 保留，去掉重复命令名的 `result`。

**Metadata.description：** 这里显示用户发起了哪个斜杠命令及已允许记录的参数；命令进入记录不表示处理器已经运行，结算按命令编号查找。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `name`（字符串） | 解析后、调用前取 `data.name`。 | 注册处理器的查找键；换命令名会选择另一处理器。它不是工具调用名或模型角色。 |
| Input · `args`（字符串，可缺） | 取 `data.args` 参数原文，不重新编码；处理器设 `recordInput=false` 时源端有意不写。 | 处理器接收的文字指令，可改变命令的操作对象；字段缺失不能推出没有参数或参数为空。 |
| Input · `source`（对象） | 调用建立时取 `data.source`；原生键 `kind` 的值为 `user`。 | 标识命令由用户交互入口提交。只区分命令入口，不把随后由处理器产生的内容误认成用户聊天消息。 |
| Output · `commandId`（字符串） | **投影建议：** 取本次分配并写入的 `data.commandId`，按来源会话配对。 | 命令生命周期标识。相同命令文字可以多次提交，此键区分各次结算；编号本身不改变处理过程。 |

**执行依据与缺口：** `sym-11908` 的 `execute` 提供已解析调用入口；事件未采集被禁记的输入、获准附件、接收 Agent 对象或取消信号，也不证明处理器真正进入。[调用实际入参](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L389-L430)

<a id="event-command-done"></a>
### `command/done` → `command_completion`

**出现位置：** 同来源会话中斜杠命令的结算点，通常晚于 `command_invocation`；不把邻近模型输出当成命令结果。**触发与源码：** [CommandRuntime.execute 的 settle 与 settleThrown](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L379-L442) 写入正常结算、附件拒绝或异常记录；异常分支若追加失败，仍按原异常返回。**处置：** 保留；用原生枚举代替前端生成的 `result` 文案。

**Metadata.description：** 这是命令处理结论。`error` 也可能在附件准入时发生；缺结算只表示未取得记录，不能自动判为成功或失败。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `commandId`（字符串） | **投影建议：** 取结算的 `data.commandId`，仅与相同来源会话的对应命令匹配。 | 标识办完的是哪一次命令。它不改变结果；配对缺失时独立显示结论，不补发起内容。 |
| Output · `kind`（`success` 或 `error`） | **投影建议：** 保留 `data.kind` 原值；现行将其映为 `result` 文案。 | 区分命令完成与失败，可解释为什么界面接纳结果或展示错误；不是工具、当前轮次或评测的终态。 |
| Output · `text`（字符串，可缺） | 取处理器结算或异常分支写入的 `data.text` 原文。 | 命令反馈或失败原因，能解释调用拒绝；除非有另一个明确的注入事件，否则文字不进入主循环请求。 |
| Output · `sourceEventSeq`（非负整数，可缺） | **投影建议：** 仅成功且源事件给出时照录，验证同来源对应记录；缺失不按时间补配。 | 有些命令从一条已记录的事实返回结论，它让读者查对应证据；不是此命令的结束序号，也未标明其完整副作用。 |

**执行依据与缺口：** `sym-11908` 的 `execute`、`settleThrown` 可定位不同失败边界；`commandId` 可建立开始到已记录结算的联系，不能仅从 `error` 断定调用未进入处理器，或恢复它的全部异常与副作用。

<a id="event-feedback-message-delete"></a>
### `feedback/message-delete` → `feedback_message_delete`

**出现位置：** 来源会话的消息反馈记录，关联已评价的消息；不是消息删除。**触发与源码：** [MessageFeedbackService.delete](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L201-L220) 检查记录和期望版本，只有确实撤回现存反馈才追加；原本没有反馈不写。冷会话可从持久句柄写入，不保证正在评测的实时事件串包含它。**处置：** 保留；将 `messageId` 放在 Output，去掉重复的 `result` 文案。

**Metadata.description：** 用户撤回的是指定消息上的反馈，不是那条消息；原回答与评测分数不因本记录改写。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `messageId`（字符串） | **投影建议：** 取撤回登记后的 `data.messageId`；用事件来源会话限定消息身份，`data.sessionId` 只用于核对归属。 | 标识撤回作用的消息。在反馈视图可用它取消相应评价显示；不触发主循环或重新生成。 |

**执行依据与缺口：** `sym-11325` 的 `delete` 记录有变更的删除边界；回执未保存被删反馈、期望版本或拒绝调用，不能还原删除前的值。

<a id="event-feedback-message-put"></a>
### `feedback/message-put` → `feedback_message_put`

**出现位置：** 来源会话的消息反馈检查区；与实际回答相关，但不是助手生成。**触发与源码：** [MessageFeedbackService.put](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L172-L199) 在期望版本核对通过后写入新反馈；同值不重写。在线和冷会话使用不同写入路径，不以一条通知证明上传成功。**处置：** 保留，补投影反馈对象与版本。

**Metadata.description：** 这里保存对指定消息的新反馈或修订；它属于用户评价，不是基准判分，也不会改写模型回答。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `messageId`（字符串） | **投影建议：** 取提交记录 `data.item.messageId`；以来源会话限定关联。 | 评价归属的消息；不同 ID 对应不同反馈对象，不按最近回答推定。 |
| Output · `rating`（`positive` 或 `negative`） | 取提交的 `data.item.rating` 原值。 | 人的评价方向，改变反馈显示，不改变已生成回答或任务分数。 |
| Output · `note`（字符串，可缺） | 取 `data.item.note` 原文；省略不等于无人反馈。 | 人补充的具体原因，帮助读者理解评价为何产生；本事件不把意见重新发送给模型。 |
| Output · `category`（字符串枚举，可缺） | 取 `data.item.category`；保留协议枚举，例如 `task-result`、`instruction-following`。 | 用户选择的反馈主题，用于按问题分类，不作为模型置信度或正式错误码。 |
| Output · `version`（字符串） | **投影建议：** 取 `data.item.version`，保存提交的版本标识，不将其解释为递增数字。 | 反馈并发更新所用的版本；区分同一消息的不同修订，后续更新可能因版本不符而被拒。 |

**执行依据与缺口：** `sym-11325` 的 `put` 产出已记录版本；字段可对照同一消息的有序提交，无法复原被拒请求或并发调用的真实先后。

<a id="event-feedback-record"></a>
### `feedback/record` → `feedback_record`

**出现位置：** 来源会话的整体反馈，不挂到某个回答或工具结果下。**触发与源码：** [recordFeedback](../../../Harness/APUS-Reflex-Agent/packages/feedback/command-feedback/src/index.ts#L51-L81) 写入用户提交的会话反馈；外部观测链与它分开。**处置：** 有有效正文或分类时保留；两者均无可展示值时只留源日志，不建空面板。

**Metadata.description：** 这条记录是会话级反馈，按正文和分类查看；它不代表模型成绩、某条消息评价或反馈上报成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `text`（字符串，可缺） | 取追加时存在的 `data.text` 原文；不从命令或聊天记录补正文。 | 用户想反馈的具体问题，供人工回查，反馈记录本身不驱动下一轮。 |
| Output · `category`（字符串枚举，可缺） | 取 `data.category`；未指定不推断类别。 | 对会话体验的主题分类，不代表程序已检测出相应故障。 |

**执行依据与缺口：** `sym-11313` 的 `recordFeedback` 可定位反馈写入；事件不证明外部反馈出口处理成功，也未记录传输状态或全部调用输入。

<a id="event-goal-change"></a>
### `goal/change` → `goal_change`

**出现位置：** 来源会话的目标状态记录。参考视图没有独立目标变更行；APUS 在会话活动区显示，不把它当成当前步骤的结算。**生产与现状：** [`GoalService.commit`](../../../Harness/APUS-Reflex-Agent/packages/goal/goal/src/index.ts#L636-L656) 追加目标快照或清除记录后发布通知。现行 Output 保留 `operation`、`objective`、`phase`、可选 `blockedReason`；清除分支只写 `cleared: true`。下表中版本、轮次预算和结构化清除身份属于已有源数据、待补投影。

**Metadata.description：** 会话在这里提交一次目标变更：非清除分支可读提交后的目标修订和轮次预算，清除分支可读清除记录的身份。目标完成、清除或暂停都不表示本轮模型已经结算或外部验收已经通过。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · 无 | 原生事件是已提交的后态或清除记录，不含促成变更的完整呼叫参数。 | 不把后态或清除身份复制到 Input 当作触发值。 |
| Output · `operation`（枚举） | 提交时取 `data.operation`：`create`、`edit`、`pause`、`resume`、`complete`、`block`、`clear`。 | 区分创建、修改、继续、暂停、完成、受阻或清除；不由操作名推断后续调用已经发生。 |
| Output · `objective`、`phase`、`blockedReason`（非清除分支，后者可缺） | 取实际提交的 `data.goal.objective`、`phase`、可用的 `blockedReason`；正文原样，不补默认值。 | 目标文本是后续推进依据，只有满足其他运行条件的活跃状态才可能自动推进；受阻原因说明尚待解决的问题。 |
| Output · `goalVersion`（可选对象，非清除分支） | 待投影：取同一 `data.goal` 的 `id`、`revision` 组成 `{id, revision}`。源记录未提供可靠身份时省略，不按主旨或行号猜。 | 标识本次提交后的目标修订。修订未变时仍可能有新的已接纳轮次；要定位完整状态版本还要核对原生位置及轮次证据。 |
| Output · `roundsStarted`、`maxGoalRounds`（可选整数，非清除分支） | 待投影：分别取 `data.roundsStarted` 和 `data.goal.maxGoalRounds`；保留真实已启动轮次 `0`，不读现行部署默认值填历史。 | 对比已启动轮次和当时上限，解释后续还有没有轮次额度；不是工具次数或已完成轮次数。 |
| Output · `cleared`（可选对象，清除分支） | 待投影：取原生 `data.cleared` 的 `{id, revision}`。[`GoalService.clear`](../../../Harness/APUS-Reflex-Agent/packages/goal/goal/src/index.ts#L440-L457) 用旧目标 ID 和旧修订加一形成清除记录；该 `revision` **不是被清除快照的修订号**。缺原生身份时不造 `id` 或 `revision`。 | 说明哪个目标已被撤出当前状态，并标识清除动作留下的版本；不表明目标已完成。 |

**设计反例：** 清除旧修订 `6` 时，若源 `cleared.revision=7`，Output 保留 `7`，不写成旧目标版本；清除分支不带 `goalVersion` 或空目标。两个同正文目标不得合并；源缺轮次值不能补零。

**执行依据与缺口：** 后态和清除记录可按来源会话、目标 ID、修订及原生日志位置定位。旧态、实际写入者、触发参数、进程内激活状态和后续执行需要各自证据，不从后态快照反推。

<a id="event-hook-invoked"></a>
### `hook/invoked` → `hook_invoked`

**出现位置：** 来源轮次中相应处理环节的钩子调用行；不是每次都位于工具之前。**触发与源码：** [appendHookInvoked](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/events.ts#L70-L83) 为轮次内实际进入的处理器追加记录；会话开始钩子走上下文注入而不在轮次外造此事件。**处置：** 保留；使用原生 `handlerId`、`point`、`matcher`，替换只认 `hookName` 和 `event` 的不适用映射与重复文案。

**Metadata.description：** 这里显示哪个处理器在轮次的哪个环节被调用；调用只是取得处理意见的前提，不表示目标动作已被改写或拒绝。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `point`（字符串） | **投影建议：** 取 `data.point` 原生钩子点，例如 `PreToolUse`；不填同名扩展 `event`。 | 触发点决定处理器可影响的动作边界，例如在工具执行前介入；不是工具调用或处理结论使用的名称。 |
| Input · `dialect`（`claude-code` 或 `codex`） | 取开始事件的 `data.dialect`。 | 所用桥接协议，影响输出的解析方式。不能据此推断主模型的提供方。 |
| Input · `matcher`（字符串，可缺） | **投影建议：** 只取源端记录的 `data.matcher`；未提供时不造匹配表达式。 | 调用组的匹配条件，解释为何这次启用该组处理器；没有记录不等于发现完整的匹配或拒绝清单。 |
| Output · `handlerId`（字符串） | **投影建议：** 取 `data.handlerId`；同一来源会话内以轮次、`point`、`handlerId` 配对。 | 本次调用与结果共用的身份，可区分同一钩子点的多次启动，不代表处理成功。 |

**执行依据与缺口：** `sym-11677` 证明调用边界和匹配组；没有完整请求、执行输入或环境。配对按[原生钩子约束](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/invariant.ts#L20-L80)，不能凭相邻位置猜测。

<a id="event-hook-result"></a>
### `hook/result` → `hook_result`

**出现位置：** 同轮次钩子处理器的结算行。**触发与源码：** [appendHookResult](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/events.ts#L85-L104) 将桥接层解析结果落为一条持久摘要；按同来源、轮次、钩子点和处理器联结开始记录。**处置：** 保留；原生没有旧文所列的 `stopReason`，按原生结论与可得诊断设计。纯运行耗时不在 I/O 单列。

**Metadata.description：** 这里显示单个处理器返回的决定及可得错误诊断；最终是否拦截、改写或允许动作，另看聚合后的步骤、轮次或工具结果。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `handlerId`（字符串） | **投影建议：** 取结算的 `data.handlerId`，与 `point` 一起保留。 | 标识有结果的是哪一次处理器调用；无法唯一配对时仍保留结论，不宣称有开始节点。 |
| Output · `point`（字符串） | **投影建议：** 取结算的 `data.point`，不从展示父节点猜。 | 指出这次意见作用在哪个处理阶段；同一决定在不同钩子点不一定产生相同后效。 |
| Output · `decision`（字符串） | 取 `data.decision` 原值；源端优先记录解析意见，否则由 `continue=false` 得出 `stop`，再回退为 `pass`。 | 一个处理器的处置意见，例如建议停止；与同批其他决定合并后才可能改变执行方向，`pass` 不等于目标操作已成功。 |
| Output · `exitCode`（整数，可缺） | **投影建议：** 有 `data.exitCode` 才照录，包括 `0`。 | 子进程实际留下的退出码，辅助区分处理器自身执行错误和正常返回拒绝；不能替代处理意见。 |
| Output · `stderrSummary`（字符串，可缺） | **投影建议：** 原样保存 `data.stderrSummary`，它在源端已去首尾空白并按上限截取；投影不再截断，也不称为完整标准错误。 | 帮助读者理解钩子执行诊断，但不能重建完整输出或作为是否阻断的唯一依据。 |

**执行依据与缺口：** `sym-11678` 的 `appendHookResult` 提供持久结论，不包含完整 `HookOutput`、实际改写数据或最终决策。`durationMs` 留在日志，不能用本点的展示起止补造执行耗时。

<a id="event-job-settled"></a>
### `job/settled` → `job_settled`

**出现位置：** 后台作业所归属的会话，通常不在启动工具的执行区间内；可晚于该工具结果。**触发与源码：** [LocalJobRegistry.settle 与 recordSettled](../../../Harness/APUS-Reflex-Agent/packages/jobs/jobs-local/src/index.ts#L611-L680) 提交首个终态、释放等待者，再向归属会话尽力追加；无归属会话不写，晚到的生产方结果不覆盖首个终态。**处置：** 保留，仅写 Output。

**Metadata.description：** 这里显示后台作业的第一个终态。用作业 ID 确认归属，不能因命令文字相同或日志相邻就把它归给某次工具调用。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `jobId`（字符串） | **投影建议：** 取 `data.jobId`；只有启动证据带同一来源和同一作业 ID 才连线。 | 标识实际终止的后台作业。多个同名作业可分别结算；此字段不等于工具的 `callId`。 |
| Output · `label`（字符串） | 取结算快照 `data.label`。 | 供读者认出作业做什么，不用标签充当作业身份。 |
| Output · `kind`（字符串） | 取结算快照 `data.kind`，不改为固定的作业类型列表。 | 区分不同后台能力的处理类别，解释读者应找何种启动和读结果方式。 |
| Output · `status`（`completed`、`failed` 或 `killed`） | 只取 `settle` 写入的首个终态；不把声明类型中的 `running` 或 `stopping` 当合法结算。 | 说明正常办完、失败或被终止；发出停止请求仍可能因生产方先返回而得到完成或失败。本节点不证明模型已消费结果。 |
| Output · `detail`（字符串，可缺） | 取源端已组装的 `data.detail`，包括终止分支确有记录的原因；不拼原始 stderr、退出码或内部 `cause`。 | 说明结算细节和失败缘由，不代替实际作业输出。 |
| Output · `finishedAt`（Unix 毫秒整数） | **投影建议：** 取 `data.finishedAt`，与记录追加时间、展示顺序分开。 | 标定作业终态发生时间，不能独立决定异步任务之间的因果先后。 |

**执行依据与缺口：** `sym-11961` 的 `settle`、`recordSettled` 提供一次首终态提交；记录不包含作业对象的所有修改、完整结果值、启动函数参数或等待者后续运行顺序。

<a id="event-permission-preset"></a>
### `permission/preset` → `permission_preset`

**出现位置：** 会话权限设置；与工具准入、审批和沙箱记录分开。**触发与源码：** [PermissionPresetService.apply、pinInitialPermission](../../../Harness/APUS-Reflex-Agent/packages/interaction/permission-presets/src/index.ts#L392-L455) 在切换身份、首次设值或恢复时补记；[委派覆盖](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L267-L281) 也可追加。**处置：** 保留，将已记录的身份放入 Output，删除重复的 `result`。

**Metadata.description：** 会话记录了这个权限预设。预设的身份和各项策略分别提交；某次工具是否获准，仍看当时的沙箱、审批和执行记录。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `preset`（字符串） | **投影建议：** 取 `data.preset` 的实际生效或补记身份，不换成界面标签，不从键名生成沙箱和审批设定。 | 预设决定接下来尝试应用哪组策略；身份变化可能导致不同的审批或沙箱行为，但不证明各项调整均已完成。 |

**执行依据与缺口：** `sym-11921` 的 `apply`、`pinInitialPermission` 与 `sym-14642` 提供预设身份来源；事件不携带发起人、作用中的策略全集或精确请求关联，不能推断都是用户点击切换。

<a id="event-plan-mode"></a>
### `plan/mode` → `plan_mode`

**出现位置：** 来源会话的计划引导模式切换；开轮时可显示在下一次获准的请求准备前。**触发与源码：** [PlanModeController.set、onBoundary](../../../Harness/APUS-Reflex-Agent/packages/plan/plan-mode/src/index.ts#L403-L454) 在轮次外立即提交，在开轮期间等下一次接受的预步；相同状态不另写。**处置：** 保留；将提交布尔值移到 Output，删除“不执行任何工具”文案。

**Metadata.description：** 这次切换会改变后续请求的计划引导提示；`false` 表示退出，不是没记录。模式本身不改工具目录、沙箱或审批替代规则。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `active`（布尔） | **投影建议：** 取提交后的 `data.active`；显式保留 `false`，不能用待处理意图补值。 | 持久的已提交计划引导状态；开启时请求组装可附加计划提示，关闭则回到默认模式。它不证明任何工具被拒或已执行。 |

**执行依据与缺口：** `sym-12600` 的 `set`、`onBoundary` 可定位提交边界；内存中待处理、抵消的切换不写事件，不能从此节点还原这些过程或切换发起人。

<a id="event-sandbox-mode"></a>
### `sandbox/mode` → `sandbox_mode`

**出现位置：** 来源会话的沙箱覆盖设置；对子会话展示它自己的委派覆盖。**触发与源码：** [setSandboxMode](../../../Harness/APUS-Reflex-Agent/packages/sandbox/sandbox-policy/src/session-mode.ts#L24-L55) 更新会话覆盖；[appendDelegatedPolicyOverrides](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L267-L281) 也可写委派来源。**处置：** 保留，将已提交覆盖及来源移至 Output；删除同值文案和“可写任意路径”的过度承诺。

**Metadata.description：** 这里显示会话记录的沙箱覆盖模式；标注委派时，它由委派侧指定。某次工具实际采用的权限仍要看该次执行证据。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `mode`（`read-only`、`workspace-write` 或 `danger-full-access`） | **投影建议：** 取 `data.mode` 原值，不从当前部署默认值填补。 | 是后续沙箱策略解析的会话覆盖。不同模式可改变执行的读写约束，但不能据此保证任意路径、网络或进程访问权限。 |
| Output · `source`（`delegation`，可缺） | **投影建议：** 只有原生确有 `data.source=delegation` 时写。 | 表示覆盖由委派路径指定；不自动证明父子使用相同模式。缺失不证明本会话用户亲自授权。 |

**执行依据与缺口：** `sym-12768` 和 `sym-14642` 可定位覆盖版本，事件不含最终策略解析出的目录、调用授权条件或有效后端。

<a id="event-schedule-change"></a>
### `schedule/change` → `schedule_change`（仅历史）

**出现位置：** 以旧会话日志回放时的会话活动记录；不是现行宿主排程里一次新建、修改或执行。**触发与源码：** 旧格式由 [foldScheduleEvents](../../../Harness/APUS-Reflex-Agent/packages/schedule/schedule/src/domain.ts#L1211) 读取；[会话加载监听器](../../../Harness/APUS-Reflex-Agent/packages/schedule/schedule/src/index.ts#L188-L205) 检查并警告活动的旧提醒，不自动迁移或运行；现行任务有独立宿主存储，实际注入另看 [schedule 投递](../../../Harness/APUS-Reflex-Agent/packages/schedule/schedule/src/runtime.ts#L112-L131)。**处置：** 历史保留；去掉现行只认识旧扩展枚举的 `result` 和原生没有的 `label`。

**Metadata.description：** 这是一条旧会话的提醒记录：发生了创建、删除或接受历史投递。它不说明今天的宿主任务是否仍活跃，也不代表模型已经执行。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `operation`（`create`、`delete` 或 `dispatch`） | **投影建议：** 取旧版 `data.operation` 原值，从当前 Input 迁移。 | 说明旧提醒的变化种类；接受历史投递不等于产生模型步骤或结束运行。 |
| Output · `schedule`（对象，创建分支） | **投影建议：** 原样保留 `data.schedule` 的 `id`、`kind`、`scheduledAt`、`prompt` 和可选 `title`；`afterSeconds` 只取 `after`，`everySeconds` 只取 `every`。 | 建立旧任务的已保存版本。规则和计划时刻决定当时何时尝试提醒，正文是准备投递的请求；不能用现代规则或主机时间补齐旧记录。 |
| Output · `id`（字符串，删除或接受投递分支） | **投影建议：** 取旧记录 `data.id`，按同一来源会话关联其创建时的 `schedule.id`。 | 指明哪个旧任务被删除或接受投递，不等同于现行宿主全局任务 ID。 |
| Output · `acceptedAt`（原生日期时间字符串，可缺） | **投影建议：** 只在原生 `dispatch` 明确提供时照录，不拿事件时钟替代。 | 固定间隔旧分支折叠最近到期项的时刻；不是投递确认号，也不是模型运行时刻。 |

**执行依据与缺口：** 旧的已持久事件可折叠旧提醒版本；现行代码只读此键。对新运行，真实 `user/message` 中的 `source.kind=schedule` 只说明交付了什么，不补造此节点或主机调度决定。

<a id="event-session-log-deepseek-delivery-accepted"></a>
### `session-log-deepseek/delivery-accepted` → `log_flush`（远端接受汇总）

**出现位置：** 轨迹根下的日志上传检查，显示一组远端接受记录，不给每次回执各建节点。**触发与源码：** 启用日志扩展时，[accept](../../../Harness/APUS-Reflex-Agent/packages/session/session-log-deepseek/src/index.ts#L182-L241) 在端点接受上传后追加确认；不出现时不能认定本地日志未写。**处置：** 保留汇总。AutoEval 本地实现已使用 `operation_name=log_flush` 和同父计数，展示位置跟随节点编号。当前仍按所收集的回执计算最大值与区间，未按会话和格式版本校验；不能将其按下表的新设计解释。设计将 `Metadata.count`、单纯回执数和容易误读的 `grew_to_seq` 区间移出契约。

**Metadata.description：** 这里显示指定会话、指定格式的远端上传确认水位；这不是本地落盘，也不表示中间每个序号都有独立回执或任何评测已通过。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `scope`（对象） | **投影建议：** 从实际验过的 `data.sessionId`、`data.sessionFormatVersion` 生成 `{sessionId, sessionFormatVersion}`；后者缺失按源端的 `0` 口径，仅在可核对当前会话头版本时参与聚合。用来源会话、格式版本分别累积，拒绝跨来源或继承格式混算。 | 解释合计覆盖的是哪个日志世代；不会把另一会话的较大水位误作这里的完成事实。 |
| Output · `accepted_through_seq`（非负整数） | 取有效 `data.throughSeq` 的最大值，含该序号；**投影建议：** 依[acceptedThrough](../../../Harness/APUS-Reflex-Agent/packages/session/session-log-deepseek/src/index.ts#L136-L174) 核对非负安全整数、回执序号严格在其后、会话与格式匹配后再取。没有可核实水位不造值。 | 端点已接受到哪里，源端后来从此水位后的日志组成上传前缀；它不证明已本地持久化或有进程外耗时证据。 |
| Metadata · `last_receipt_time_ms`（整数，可缺） | 取汇总所见最后一条带有效源时间的回执原始毫秒值，不写成该汇总的单条 `source_time_ms`。 | 便于回查确认时间；不参与界面排序或估算上传耗时。 |
| Metadata · `source_receipt_seqs`（整数列表） | **投影建议：** 只列本汇总实际采用的同来源确认事件序号，按原生顺序记录。共用 `event_key`，汇总有自己的 `session_seq`；不把最后一个回执冒充单一 `source_session_seq` 或 `source_time_ms`。 | 指向形成水位的确认事件，便于区分可核对的聚合结果和不可核实的旧实现；不参与 Agent 决策。 |

**执行依据与缺口：** `sym-13737` 的 `acceptedThrough` 折叠格式世代内的接受水位；[现行聚合](../../src/autoeval/persistence/langfuse_traces.py#L3428-L3463) 不足以证明同版同会话，也没有上传尝试的完整参数、结果和未获确认的尝试链。

<a id="event-session-end-seed"></a>
### `session/end-seed` → `session_seed`

**出现位置：** 来源会话的历史继承或恢复分界；不是新用户轮次。**触发与源码：** [Session 构造](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L614-L646) 校验并纳入历史，给新建的历史子会话留下带标记的切点；其他带种子的恢复或重放路径视末尾是否已有边界追加普通标记。**处置：** 保留，将说明改为已确认的边界类型，删除“无标记即空历史”。

**Metadata.description：** 这条记录标明种子历史在何处结束；`inherited_cut` 指带标记的继承切点，`seed_boundary` 只说明存在普通边界，不声明历史为空。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `boundary`（`inherited_cut` 或 `seed_boundary`） | **投影建议：** 仅由此已存在事件确定：`data.inherited=true` 写 `inherited_cut`，原生键不存在写 `seed_boundary`；不制造没有事件的边界。 | 读者可区分继承切点与普通种子边界，不把恢复出来的内容当成这次新执行，也不凭它补父会话身份。 |

**执行依据与缺口：** `sym-08868` 的 `constructor` 可定位 `firstLiveSeq` 和继承切点计算；事件只作已提交边界，不保存构造函数的所有入参、种子模式、整段前缀和父会话运行时状态。

<a id="event-session-flushed"></a>
### `session/flushed` → `log_flush`（本地持久化）

**出现位置：** 归属会话末段的持久化检查；不按事件到达时间挂进已结束的模型步骤。**触发与源码：** [HarnessSdkJsonRpcServer.drainSettled](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/server.ts#L694-L751) 等待派发和记忆结算，固定覆盖序号，首次存储屏障返回参与成功且覆盖非负后才追加；再执行存储屏障保存确认事件本身。**处置：** 保留。与远端汇总同基础名，用 `event_key` 和说明区分，而非以同层编号区分语义。

**Metadata.description：** SDK 等待结算后执行本地存储屏障。`persisted_through_seq` 是这次确认涵盖的最后一条事件，不是远端接受水位、确认记录自身的序号或整条评测完成。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `persisted_through_seq`（非负整数） | 取第一次屏障前固定的 `data.throughSeq`，包含该序号；以 `data.sessionId` 核对来源，不把等待时新增事件或回执自身纳入。 | SDK 报告的本地持久覆盖位置；判断日志重启可回放范围时至少先核对这个水位。已收到回执不等于确认记录本身经第二次屏障已写妥，也不能证明底层所有部署均有实际写入者。 |

**执行依据与缺口：** `sym-13107` 的 `drainSettled` 已留下第一道屏障的报告边界，不包含实际磁盘读回、第二道屏障的独立结果或内部等待器版本。源码中 `true` 表示有回调完成，真实写入仍取决于部署中该会话的存储参与方。

<a id="event-session-title"></a>
### `session/title` → `session_title`

**出现位置：** 来源会话标题的提交记录，独立于主回答。**触发与源码：** [用户改名](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L401-L419)、[当前提供方的结果获采纳](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L587-L620) 或[回退标题写入](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L781-L825) 均可提交；过时或不合格的建议不当作已生效标题。**处置：** 保留；已有 `messageRefs` 解析建议严格限定同来源、较早的已验证用户消息。

**Metadata.description：** 这里显示会话实际采用的标题和来源。来源可为人工改名、内置回退或标题提供方；与相邻辅助请求不一定是同一次操作。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `messageRefs`（有序对象列表，可缺） | 有非空 `data.messageSeqs` 时按顺序投影。每项含 `sourceSeq`；可定位时含实际 `messageId`、`role`、`sourceKind` 和经过消息块规则的 `text`。**投影建议：** 验证同源、较早且符合标题服务的用户消息选择，不把任意一条序号相同的事件当输入；无法解析留 `status: unresolved`。 | 标明提交标题关联的消息内容，读者不用仅靠 ID 猜测。这是标题采用依据，不是辅助模型收到的逐字输入；人工改名没有源消息引用时不提供。 |
| Output · `title`（字符串） | 取提交后的 `data.title`，保留已接纳文本，不用原始模型返回或现行标题回填过去。 | 生效的会话显示名称；改变导航列表和历史辨认，不改变主模型已见的消息。 |
| Output · `source`（按 `kind` 区分的对象） | 原样保留 `data.source.kind`：`user`、`fallback` 或 `provider`；后者另取同对象的 `provider` 和可选 `model`（`provider`、`model`）。 | 解释标题如何产生；标题提供方与实际用的模型路由是两层信息，不能从提供方名推断主回答的模型。 |

**执行依据与缺口：** `sym-13980` 的 `rename`、`runProvider`、`appendFallback`、`ensureFallback` 都能改变当前标题；字段可重建已提交标题版本，不能判定哪个辅助请求产出当前值，因为原生未给唯一请求配对键。

<a id="event-session-title-llm-request"></a>
### `session/title-llm-request` → `session_title_request`

**出现位置：** 会话级标题辅助请求，不是主回答的 Step，也不计入主调用请求视图。**生产与现状：** [generateSessionTitleWithLlm](../../../Harness/APUS-Reflex-Agent/packages/session/session-title-llm/src/index.ts#L260-L305) 检查输入与路由、组装参数后先追加请求记录，再查取消和读取流。原生 `data` 有 `titleProvider`、`messageSeqs`、`route`、`system`、`messages`、`maxTokens`，没有 `body`；现行写入器读 `body`，因此 Input 为空，Output 只有固定的“仅记录请求”说明。**处置：** 保留；目标字段如下，取消或流读取失败可能没有标题，仍不能据此推断派发或返回。

**Metadata.description：** 这是生成会话标题时组装的辅助请求，不是已发出或已返回的确认。标题实际提交另看 `session_title`；未提交也可能是取消、返回无效或建议过时。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Input · `titleProvider`（字符串） | 待投影：取组装时的 `data.titleProvider`。 | 选择标题生成逻辑的注册身份，不等于请求选中的模型提供方；不同标题提供方可选不同来源消息。 |
| Input · `messageSeqs`（整数列表） | 待投影：按 `data.messageSeqs` 的输入顺序保留已选择消息的同源引用，与 `messages` 共同显示，不再另取原消息副本。 | 说明合成的标题请求由哪些已保存消息组成；这些序号不是辅助模型输入正文、展示次序或请求 ID。 |
| Input · `route`（`{provider, model}`） | 待投影：两项均取 `data.route`；不回填主循环路由，且只有实据才设置调用结束或用量。 | 实际组装请求选择的辅助模型路由，决定请求送往哪个模型实现；它不保证路由已响应。 |
| Input · `system`（字符串） | 待投影：取辅助请求 `data.system` 原文，不替换为主循环系统提示。 | 标题生成用的独立约束，改变输出格式与文字选择，不改变任务回答的提示词。 |
| Input · `messages`（有序消息列表） | 待投影：按 `data.messages` 原顺序采集 `role`、`content`；正文为构造的标题上下文，文本全量，非文本只保留允许的类型与标识。 | 是标题模型准备收到的内容，与原始用户消息引用的粒度不同；不可把合成消息误记为用户发起的新轮次。 |
| Input · `maxTokens`（正整数） | 待投影：取已绑定至本次辅助请求的 `data.maxTokens`；不填部署默认或把它写为实际消耗。 | 这次生成的输出上界，解释允许产生的长度范围；它不证明已经产生任何 token。 |

**执行依据与缺口：** 现行读取的 `body` 不是该事件的原生字段，六个原生字段尚未呈现。`sym-13966` 提供日志中的 `GenerateOptions` 可序列化子集；没有完整调用输入（如取消信号）、逐字原始返回或与标题提交的一对一关联，不得补首 token 时间或推断耗时。

<a id="event-skill-loaded"></a>
### `skill/loaded` → `skill_loaded`

**出现位置：** 来源会话获取技能定义的检查点；与技能候选目录、选择及发给模型的注入分开。**触发与源码：** [SkillRegistry.get 与 recordLoaded](../../../Harness/APUS-Reflex-Agent/packages/skill/skill/src/index.ts#L548-L598) 检索并校验成功、可定位查询会话时尽力追加；未命中、名称不一致或无来源会话不见此回执。**处置：** 保留；更正当前“已加入本次请求”的说明，并把同属返回定义的字段归到 Output。

**Metadata.description：** 来源会话已经取得并校验一份技能定义；实际正文是否进了后续请求，要核对对应工具结果、注入消息或已配对请求。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `name`（字符串） | 取验证后追加的 `data.name`，不使用未命中的请求名。 | 返回定义的实际注册名，帮助读者定位后续用途；加载不等于系统已选它行动或模型已读正文。 |
| Output · `provider`（字符串） | **投影建议：** 从 Input 迁移，取已校验的 `data.provider`。 | 返回该技能定义的提供者；同名技能可能来自不同候选层。提供者名不是模型提供者。 |
| Output · `source`（字符串） | **投影建议：** 从 Input 迁移，取已校验的 `data.source` 原始发现来源。 | 指出这份技能在哪一层被发现，便于解释具体来源覆盖；它不是聊天消息的 `source` 对象。 |

**执行依据与缺口：** `sym-14264` 的 `get`、`recordLoaded` 留下定义身份，不保存完整查找选项、技能正文或缓存状态变化；`cached` 只表示目录发现缓存，不是正文是否从缓存返回，`loadedAt` 单独不代表调用时长。

<a id="event-todo-write"></a>
### `todo/write` → `todo_write`

**出现位置：** 所属轮次或会话中的待办状态更新，不等同于工具调用完成。**触发与源码：** [待办工具处理器](../../../Harness/APUS-Reflex-Agent/packages/todo/tool-todo/src/index.ts#L193-L208) 规范化、校验参数并确认有归属会话后，提交完整替换列表。**处置：** 保留；从现行 Input 迁至 Output，去掉仅复述数量的 `result`，为 `todos: []` 登记业务空值。

**Metadata.description：** 这里显示一次提交后的完整待办清单。空列表是主动清空，缺字段不是；待办项标为完成也不是对工具或任务的独立验收。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `todos`（有序对象列表） | **投影建议：** 取提交后的 `data.todos`；逐项保留正文 `content` 和 `status`（`pending`、`in_progress` 或 `completed`），不改序，不当作增量；空数组需在 `_EMPTY_IS_A_FACT` 登记后保留。 | 是会话待办对象的新版本；任务文字与进展能解释读者看到的计划变化，不强制模型下一次执行特定工具。`[]` 替换为无待办，字段缺失不产生可确认版本。 |

**执行依据与缺口：** 处理器使用 `sym-15466`（`toTodoList`）规范化输入并写后态；原生没有 `callId`、未记录规范化前完整调用对象或宿主视图的每次临时重置，不能把相邻工具行当作精确因果边。

<a id="event-user-question-answered"></a>
### `user-question/answered` → `user_question_answered`

**出现位置：** 来源轮次内的人机问答回执；在有已知调用身份时关联相应工具，不替代工具结果。**触发与源码：** [UserQuestionService.ask 与 recordAnswered](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-questions/src/index.ts#L134-L177) 取得答复后尽力记录；无 Agent 的询问无会话回执，取消或拒绝分支也不补答复。**处置：** 保留；APUS 原生不提供 `answer` 或 `answers[]`，去掉将 DSH 或同名扩展载荷当 APUS 正文的说明。

**Metadata.description：** 问答服务已收到答复；`unattributed` 表示没有可核实的应答者身份，不表示答复为空。能按调用关联到结果时，去相应工具行看答复。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `answeredBy`（`unattributed`） | 照录原生 `data.answeredBy`；不根据 UI、最近消息或工具名猜身份。 | 说明回执的归因限制；它不代表模型或任何特定用户已读取答复。 |
| Output · `callId`（字符串，可缺） | **投影建议：** 源端携带才取 `data.callId`，仅关联该来源会话中确切的调用与结果，不复制答复。 | 说明这次答复归属的工具调用，读者可检查继续执行所依据的内容；没有关联时不能从回执重建答案。 |

**执行依据与缺口：** `sym-11952` 的 `ask` 实际返回答复对象，`recordAnswered` 只追加最小回执。仅有此节点不能恢复原问题、返回值、应答者或模型是否实际消费。

<a id="event-job-registered"></a>
### `job/registered` → `job_registered`

**出现位置：** 有明确归属的会话中，作业登记成功后的受理节点。**触发与源码：** [本地作业注册表](../../../Harness/APUS-Reflex-Agent/packages/jobs/jobs-local/src/index.ts#L315-L333) 提交到注册表并发布原有实时通知后，尝试向所属会话追加可忽略的 `job/registered`。启动器抛错或没有所属 Agent 时不追加。探针采集仍只用于审计，不重复投影。**处置：** 在原有 122 个键之外新增一个原生键，复用现有 `job_registered` 投影；仅本机验证，未核实部署。

**Metadata.description：** 后台作业已由注册表受理；用来源会话和 `jobId` 对照结算。受理并不说明底层任务已启动、已经完成或成功。

| 面板与字段（类型） | 来源、采集时点与记录口径 | desc：源码作用、视图读法与轨迹影响 |
|---|---|---|
| Output · `jobId`（字符串） | 取注册表分配的原生标识；用其所属来源会话限定。 | 关联这个受理事实与同一作业的结算；不是触发工具的调用号。 |
| Output · `owner`（字符串） | 取已确认的所属 Agent 标识，不从相邻会话猜测。 | 说明作业受哪个 Agent 管理；不证明哪次模型调用触发了作业。 |
| Output · `kind`、`label`（字符串） | 取注册提交时的作业种类和生产者标签，不复制到 Input。 | 用于区分等待中的作业，不显示合成的进度或结果。 |

**执行依据与缺口：** 记录追加是观察行为，不改变作业结果。Session 不接受重入追加时可能只有后续结算，没有受理日志；不可用结算倒推出此前发生的受理记录。

<a id="event-working-directory-change"></a>
### `working-directory/change` → `working_directory_change`（通用投影预留）

**出现位置：** 仅在有经过核实的生产方时才可能属于会话设置。APUS 现行材料只证明写入器识别该键，不证明 APUS 会写。**触发与源码：** [通用投影分支](../../src/autoeval/persistence/observation_projection.py#L3991-L4001) 接受显式事件；现行 APUS 原生注册表、持久化类型和探针转投影白名单均无此键。**处置：** 不建 APUS 正式节点。

**采集规则：** 无正式 Input、Output、Metadata。非 APUS 通用分支读取 `directory`、`previous`，另产生复述目标路径的 `result`；不把这种兼容逻辑当作 APUS 生产契约，也不把会话初始工作目录或某次工具的局部路径解释为已切换会话目录。

<a id="execution-coverage"></a>
## 源码对象、执行依赖与覆盖验收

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

| 证据面板与字段（类型） | 所需来源和采集口径 | desc：对重建与排查的作用 |
|---|---|---|
| Input · `call`（调用身份记录） | 在实际进入调用时保存稳定 `call_id`、`symbol_ref`、`caller_call_id` 或可核的发起来源、可选 `receiver_ref`。源码版本、会话和调用作用域须可验证；未进入的提议另标未派发。 | 将一次真实调用与其提议、发起者和运行时实例区分；同名重试不共用身份。 |
| Input · `arguments`（有序参数记录） | 函数边界采集每个实际传入或已绑定的参数，带名称或位置、是否默认、可变参数顺序及完整值或可解引用。对象按调用时版本读取，不能用结算时对象覆盖。工具原始 JSON 文本仍按 `tool_call` 自身口径记录，不冒充内层实参。 | 解释实际参数如何改变走向，保留默认值、缺传、显式 `null`、自定义接收者和无效输入之间的差别。 |
| Input · `read_versions`（有序版本引用数组） | 记录调用及相关分支实际读取的版本，例如 `object_ref`、`version` 和必要的读取阶段或顺序；每项必须能精确匹配一个已记录的值版本。 | 建立数据边；相同 JSON 值不代表相同版本。仅处在同一步骤或先返回不代表被读取。 |
| Output · `settlement`（互斥结果记录） | 结算点记录返回值、异常或取消的实际类别、结果值或权威引用；区分语言层无返回与没有结算记录。另记可观察的原地变更，不用一个 `status` 替代完整结果。 | 区分调度成功、实际返回、校验失败、渲染、持久化及回传；输出被改写时能说明哪份值实际被下一步消费。 |
| Output · `writes`（有序变化数组） | 在写入生效时记录对象实例、属性或元素路径、前版本引用、后版本和实际变化；需有完整基线或可重放增量。保留同值写入与没执行写入的区别；原地修改的参数指向同一实例。 | 同一个对象分出连续值版本，直接标识由哪个调用改变；多个独立写入不靠节点编号串起来。 |
| Output · `decisions`（决策记录数组） | 在决定分支、预算、重试、终止或异步回接时记录实际选项、参与条件版本、被触发的执行标识；未选路径不虚构后态。 | 用实际条件连接下一步，显示为何选择或停止；仅用于说明的派生统计不算控制边。 |
| Output · `ordering_evidence`（关系记录数组） | 需要记录的关系由真实调度、提交、等待或交接点提供，带起止调用身份和明确类型；源时间和展示序仍分开。 | 有源证据才画确定先后；无依赖只是可能并行，缺失任一方向的证据不能当已证明独立。实际重叠须有可靠执行起止或并发记录。 |

设计应用时，通用证据记录不得与已有 Input/Output 复制同一值：可从具备长期读回能力的权威记录取得时，写精确引用并定义验证方法。对二进制、凭据或其他不允许进入轨迹的数据，保存合规引用或标明不可观测；只保留摘要不能通过完整值验收。病因调查只需某类业务结果时，不为这类结果增设全量内存采集。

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
| 一次请求读取多个上游结果 | 逐项证明模型输入和结果身份精确匹配；若删关联 ID，两个正文相同的结果会被混淆。 | [原生请求视图](#event-llm-dispatch)可核可见消息；快速生成的 `relations.result_consumed` 不足以证明每条结果被消费。 |
| 同样的上游值被两个工具读取 | 需要独立性证据；同属并行池只说明调度许可，提交顺序不能排除执行重叠。 | [执行计划](#event-tool-execution-plan)能辨别排程与屏障，不证明两个工具无共享状态，也不保证实际同时运行。 |
| 分支选择 A、不走 B | 需要实际被采用的条件和选项；删除结果标签后，同一个候选池可走两个分支。 | [步骤准入](#event-turn-pre-step)、[轮次停止](#event-turn-stopping)等可说明结果所选路径；内部监听器每次判断仍不完整。 |
| 把阶段 Observation 直接当作程序执行证据 | 参考实现的 ENTRY/AGENT/STEP/LLM/TOOL 只记录阶段与产出，不含对象版本、调用实例、接收者或读写边；用它替代[对象版本、调用与因果三类证据](#精准重建需要对象版本调用和因果三类证据)，会得到看似完整、实际无法回答“哪个对象由哪个函数改成什么”的图。 | 精准执行图必须由本文件的三类证据字段支撑；缺少对象或调用身份时标缺证，不用相邻阶段节点补边。 |
| 失败后重试；请求没有原生视图 | 会话、真实派发、结算以及位置和前缀必须同次，任何一方不符或多个视图争用，不得用“同一步最后一个请求”填补。 | 已配对请求可区分多次调用；失败发生在启动前或上报缺失时，不能用近似转录当原生输入。 |
| 两个同类实例执行相同方法 | 去掉运行时接收者身份后，同 `symbol_ref` 的两次调用无法区分所属属性实例。 | 静态符号和会话身份不等于运行对象，现行日志未普遍记录该身份。 |
| 晚到的异步回调 | 来源归属和触发引用存在时归回原步；若移除 `triggerRef` 或来源冲突，不能按到达时间归给下一步。 | [执行记忆结算](#event-continuum-memory-write-result)可按其专门证据归属；不能用这一规则猜所有异步回调。 |
| 业务空值、缺失和不可用结果 | 已检查且无命中要区分未检查、保护性省略和投影丢字段；没有工具原始结果不能用渲染文本推回对象。 | 需要保留各节空值例外和错误状态；临时的、未持久的返回值仍缺证。 |

这些是字段级正反例，不是某次真实 Agent 运行、DAG 图或 Langfuse 落库验收。用已有本机记忆样本撤下一份原生请求视图后，精确消费关系从两条减为一条，且留下缺证；断言的是重建器未猜补，不是缺少视图的消息未被模型消费。

### 按精确符号键反查字段，不以同文件或同名代替因果

以本字典固定的 `symbols.json` 逐项登记了 18,731 个顶层符号（3,336 个常量、3,091 个变量、923 个 `class`、11,381 个函数）和 10,447 个类成员（4,082 个属性、6,365 个方法），共 **29,178 项**。类成员以 `sym-xxxxx:attribute:成员名` 或 `sym-xxxxx:method:成员名` 定位，`sym-*` 只在该清单内稳定。没有按 `expose` 过滤；统计不把文件命中、同名或声明位置兑换成运行证据。

旧清单的历史重定位记录了 117 个顶层定义移位、11 个方法的提取签名变化和 18 个有多处定义或声明候选的方法；当时比较还发现 55 个新增候选。这些数值不代表现行源码。后续[冻结基线差异账](APUS/current-symbol-delta.json)单列 143 个新增候选；[冻结后的定向重查](../../.implementation/STATE.md#L1500)在 22 份变化文件中另列 23 个候选、6 项形状变化，两次候选集合不能直接相加。原清单的 76,396 条静态引用仅作为定位线索，不含写入证据，也不能以同名词命中或未命中判断某次执行是否调用。

以下六种处理结果按先后判定、各项只计一次。先用符号键查**已核字段明细**，再查**生产写入位置**；其余项按原清单和证据条件分派。这样每个旧清单项有登记结果，但仅凭登记不能算精准覆盖。

| 按此顺序查 | 常量 | 变量 | 类 | 属性 | 函数 | 方法 | 结果含义 |
|---|---:|---:|---:|---:|---:|---:|---|
| 已核字段明细命中 | 1 | 0 | 0 | 26 | 34 | 42 | 逐条看直接、派生、精确关联或缺采集说明；未写明的一律不推断可还原。 |
| 只命中生产写入位置 | 0 | 0 | 0 | 0 | 21 | 19 | 可以定位产生了哪类记录；不能从这条事件反推整个函数或方法的调用、全部实参、返回、异常和副作用。 |
| 当前源码确认是原始值常量 | 1,471 | 0 | 0 | 0 | 0 | 0 | 对 TS/TSX 按当前声明路径、行号和名字匹配独一的 `const` 原始值字面量。每次绑定初始化后不重新绑定，也不存在容器原地改写；是否初始化或读取仍须执行证据。包含插值的模板、计算式、解构和引用值不作这一判定。 |
| 其余常量、变量、类属性 | 1,864 | 3,091 | 0 | 4,056 | 0 | 0 | 按清单 JSON 数组索引或 `/索引/attributes/属性名` 精确查[源对象明细](APUS/apus_observation_source_objects.md#L2224)，沿该行关联入口查本字典字段。旧清单的“不采集”只是面板取舍；具体取值映射和读写仍未全量逐项独立核实，不作精准覆盖通过。 |
| 其余类条目 | 0 | 0 | 923 | 0 | 0 | 0 | 类条目用于定位成员。若类条目本身是运行时枚举、命名空间或可变的类绑定，仍须独立核查；不把类默认当作无状态或不适用。 |
| 其余函数和类方法 | 0 | 0 | 0 | 0 | 11,326 | 6,304 | 当前仅有静态符号、声明或参数描述；不存在可据以确认所有实际调用的字段映射，是否在特定轨迹执行仍不可核实。 |

原始值常量的正例是 [`DEFAULT_MAX_PARALLEL_TOOL_CALLS`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/constants.ts#L6)：`sym-08763` 的声明固定了一个数字。它并不等于某次工具池真正使用的配置值；[调度时读取的配置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L135-L143)才影响启动。反例是 [`CONFIG_REWRITE_FIELDS`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L78)（`sym-08757`）：`const` 固定的是数组引用，不能凭 `const` 判断元素在运行中不会变。

**已核字段明细。** 下表只映射实际核过的符号、字段或缺口；没有把运行时历史写成静态类型。

| 符号或成员 | 可核实的源码读写与调用 | Observation 字段和覆盖结论 |
|---|---|---|
| `sym-08761:attribute:phase` | [`ReactLoopAgent.turn`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L428-L525) 检查运行状态、更新 `turn`/`step`，在还需下一轮时清唤醒标记并换取消控制器。 | [轮次](#event-turn-start)、[步骤](#event-step-start)只关联已记录边界；原生 `turn`/`step` 是位置，不是完整 `phase` 版本，控制器和标志变更缺采集。 |
| `sym-08761:attribute:requestSurfaceGeneration` | [`ReactLoopAgent.step`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L528-L563) 读它与当前提示词会话表面代次比较；请求构造后按实际表面更新。[赋值入口](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L798-L815) | [系统提示](#event-system-message)和[请求头](#event-request-header)只关联已生效记录；未捕获此次判断的前后代次，不从新提示反推出代次变化。 |
| `sym-08761:attribute:assistantAttemptCounter` | [`ReactLoopAgent.step`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L564-L585) 递增计数并构造流尝试；实时帧有自己的身份。 | [助手尝试](#event-assistant-attempt)以来源会话、派发和结算关联；内部计数和没有持久结算的尝试不能由源事件补出。 |
| `sym-08768:method:claim`、`sym-08768:method:mutate` | [`claim` 与 `mutate`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L104-L114) 在步前消费下一步队列，首步另取一条下一轮消息；[`mutate`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L198-L247) 在提交前标准化索引和删除数，过滤无操作并校验重复 ID。 | [收件箱](#event-agent-inbox-spliced)的 `target`、`start`、`removedCount`、`inserted` 在完整源日志和初始队列上确定性恢复业务队列版本；[准入](#event-turn-pre-step)通过 `claimedMessageIds` 回查。原传 `start`、截取前 `deleteCount`、未变更返回和调用帧缺采集。 |
| `sym-08761:method:preStep` | [`preStep`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L306-L369) 获得认领列表，再等待监听器、装配入口并记录准入结论。 | [准入](#event-turn-pre-step)部分保留消息和 `disposition`、进入或拒绝的记录，不记录每个监听器的实参、回参、改写与异常。 |
| `sym-08762:attribute:accumulator`、`sym-08762:attribute:assembler`、`sym-08762:method:push`、`sym-08762:method:settle` | [`AssistantStreamAttempt`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/assistant-stream.ts#L18-L122) 按到达追加分片、组装内容，结算时提交持久记录或表明中断。 | [助手回答](#event-assistant-message)和[尝试](#event-assistant-attempt)记录结算可见的正文、计时或错误；不保留每次 `push` 的完整输入、容器边写和版本序列。 |
| `sym-13097`、`sym-13098` | [`installRequestDispatchRecorder`](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L145-L269) 关联真实的派发事实和结算；[`buildRequestView`](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/request-view.ts#L355) 以该次派发锚点读取历史前缀。 | [模型请求](#event-llm-dispatch)使用 `dispatch_seq`、`settlement_seq`、`dispatch_prefix_end` 和 `request_view` 严格配对。只证明这次派发的可读业务输入，不证明这些方法的全部实际参数（包括实现上下文和流对象）及全部调用。 |
| `sym-08794`、`sym-08796`、`sym-08800` | [`executeToolCalls` 与 `runGroup`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L61-L234) 解析、按策略调度并按模型顺序提交；[`appendToolResult`](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L318-L339) 保留调用源序号。 | [工具提议](#event-tool-call)的 `arguments`、[计划](#event-tool-execution-plan)的模式及成员、[工具结果](#event-tool-result)的 `content` 和调用关联可核。执行器或钩子改写后的实参、完整返回值和实际重叠未被这些字段证明。 |
| `sym-08559:attribute:pending`、`sym-08559:attribute:indexed`、`sym-08559:attribute:postings` | [`MemoryRecordIndex`](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/memory-index.ts#L31-L145) 的 `enqueue` 修改待处理映射，`rebuild` 或 `rebuildPendingWithApplied` 读取记录并更新快照、词项和队列。 | [入队](#event-continuum-memory-index-queued)与[应用](#event-continuum-memory-index-rebuilt)可读队列计数、当前索引计数及特定分支报告的应用条目；计数不是各映射的版本，缺所有键值、别名及删改先后。 |
| `sym-08587:attribute:records`、`sym-08587:method:create`、`sym-08587:method:supersede`、`sym-08587:method:deactivate` | [`MemoryRecordStore`](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/records.ts#L64-L149) 按身份和修订校验，写新增、取代或停用版本；取代可能原地修改两个条目。 | [记忆记录](#event-continuum-memory-record)能关联已记录的正文、修订与上一个记录标识；业务版本不是内存 Map 的逐次写入跟踪，也未覆盖失败调用和完整实参。 |
| `sym-08634:attribute:currentRevision`、`sym-08634:method:commit`、`sym-08634:method:publish` | [`TaskJournal.commit`](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-journal.ts#L101-L164) 校验期望修订，先尝试持久化，再更新任务、受理结果和当前修订。 | [绑定](#event-continuum-task-binding)的 `journalRevision` 读当前修订；[回执](#event-continuum-task-receipt)的 `revision` 是已提交操作的部分证据。没有完整业务会话事件时须读独立账本，未持久化或失败的实参、发布过程和每个对象写入仍缺采集。 |
| `sym-08654:attribute:journalId` | [`ContinuumTasks` 构造](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L73-L96) 由授权域生成账本身份；[镜像写入](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L312-L336) 仅在提交后尽力追加回执。 | [绑定](#event-continuum-task-binding)的 `journalId` 是同版完整 `domainId` 下的确定性派生建议；[回执](#event-continuum-task-receipt)的 `journalId` 是直接投影建议。二者不证明账本可读、绑定后一定提交，或回执一定送达。 |
| `sym-16185:attribute:terminal_status`、`sym-16185:attribute:result`、`sym-16185:attribute:error`、`sym-16202:method:_report_run_end` | [`_report_run_end`](../../../Harness/APUS-Reflex-Agent/python/sdk/src/deepseek_harness/service.py#L1605-L1643) 读运行结果与错误，检查交付条件后写独立服务来源。 | [根节点](#trace-root)从 `run/end` 取当次 `status`、`finish_reason`、`final_response` 和 `error`；结果只保留部分成员，`status` 是方法实参，不由终结事件证明每次内部状态写入。 |

### 会话与委派：源码符号能够解释哪些字段

以下只列有独立源码证据的符号。表中字段指本字典的设计；如果原生有值、当前未投影，沿用字段条目的“投影建议”，不计作已观察。“调用部分证据”只证明特定分支执行到写入点，不保证能复原一次完整调用。工厂或安装函数行用“回调”注明：观察点证明回调生命周期中的一个阶段，不能将其当成工厂或安装函数在该时刻被调用，也不能把工厂的入参当回调实参。

#### 已定位的状态值与缺口

| 精确符号 | 读写位置及可对应的字段 | 能重建到哪里 |
|---|---|---|
| `sym-08868:attribute:inheritedEventCount`（`Session.inheritedEventCount`） | [初始化与种子标记](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L622-L645) 写入继承前缀长度；[读取](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L685-L701)用它切分会话拥有的日志。可定位 [session_seed](#event-session-end-seed) 的 `boundary=inherited_cut`。 | 带 `inherited:true` 且确认是本会话自己的标记时，其 `source_session_seq` 等于继承切点；投影有 `boundary` 不表示采到了整段继承历史。普通标记、祖先标记和没有标记的旧材料，不用该式补值。 |
| `sym-08868:attribute:firstLifecycleSeq`（`Session.firstLifecycleSeq`） | [赋值](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L629-L645)在种子 snapshot 分支取 `inheritedEventCount`，其他分支取 `firstLiveSeq`；[遥测协调器](../../../Harness/APUS-Reflex-Agent/packages/session/session-telemetry/src/coordinator.ts#L152)读取它作为处理起点。 | 确认是该子会话的种子 snapshot 初始化时，`inherited_cut` 标记序号与上一行同值。冷恢复可以保留原继承标记却取新的 `firstLiveSeq`；单靠标记无法还原恢复实例的起点。 |
| `sym-11908:attribute:commandSeq`（`CommandRuntime.commandSeq`） | [定义、生成](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L270)与 [递增、拼接](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L445-L448)。在 [command_invocation](#event-command-run)、[command_completion](#event-command-done) `commandId` 中对应 `cmd-<token>-<十进制序号>` 的尾段。 | 可在同版、精确格式且为安全整数时确定该次递增后的数；只适用于该次编号能在日志中找到的命令；不能据此认为该实例所有命令均已归档，也不能把 `session_seq` 当作命令次数。 |
| `sym-11908:attribute:instanceToken`（`CommandRuntime.instanceToken`） | [实例初始化](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L270-L272)取随机 UUID 的前 8 字符，[生成命令编号](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L445-L448)读取；同版完整 `commandId` 可取其中 token 段。 | 是命令 ID 中的短段，不是完整 UUID、Agent 身份或跨进程绝对唯一实例 ID，不用它补程序对象身份。 |
| `sym-12600:attribute:pendingIntents`（`PlanModeController.pendingIntents`） | [提交与边界处理](../../../Harness/APUS-Reflex-Agent/packages/plan/plan-mode/src/index.ts#L419-L454)在等待分支写入、取消或提交后删除；[plan_mode](#event-plan-mode) 的 `active` 只记录提交的目标值。 | 能核已提交布尔值。队列对象、未提交意图、提交前撤回及身份版本未序列化；不能把没有节点读成没有意图。 |
| `sym-12616:attribute:switches`（`AgentPresetRegistry.switches`） | [选择](../../../Harness/APUS-Reflex-Agent/packages/preset/agent-preset-registry/src/index.ts#L319-L335)读上一任务、注册当前等待并在完成后按身份删除；[agent_preset](#event-agent-preset-selected) 的 `agentPreset` 是重装配返回的 ID。 | 能核选定 ID，不能从该 ID 推回等待表、并发的装配请求或失败切换。 |
| `sym-11603:attribute:runtimeStates`（`GoalService.runtimeStates`） | [状态创建与激活更新](../../../Harness/APUS-Reflex-Agent/packages/goal/goal/src/index.ts#L484-L505)、[目标提交](../../../Harness/APUS-Reflex-Agent/packages/goal/goal/src/index.ts#L609-L618)。`goal_change.phase/goalVersion` 取持久变更，不取这个弱映射。 | 可比较目标事件的修订；激活、临时 `pendingActivation` 和同一目标的进程内重入无法用 `phase` 反推。 |
| `sym-11325:attribute:operationTails`（`MessageFeedbackService.operationTails`） | [反馈排队](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L300-L309)读取、写入及释放按会话分隔的 Promise 队尾；[写入](#event-feedback-message-put)和[撤回](#event-feedback-message-delete)记的是业务变更。 | 已记录的版本可做回放，队尾、无变更调用和拒绝时的期望版本没有写入。 |
| `sym-11961:attribute:store`（`LocalJobRegistry.store`） | [登记写入](../../../Harness/APUS-Reflex-Agent/packages/jobs/jobs-local/src/index.ts#L302-L318)、[过期清理](../../../Harness/APUS-Reflex-Agent/packages/jobs/jobs-local/src/index.ts#L700-L710)改变作业集合；[job_settled](#event-job-settled) 以 `jobId` 和终态反映有会话所有者的结算。 | 只核已记录的终态；源码保存和淘汰过的其他作业、载荷、作业集合版本以及无所有者分支不可由它恢复。 |
| `sym-14623`（`SUBAGENT_CATALOG_VERSION`） | [声明](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/catalog.ts#L21)常量在[写目录](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/catalog.ts#L143-L165)时直接进入原生 `data.version`；[`subagent_catalog`](#event-subagent-catalog) 的 I/O 定义不展示版本。 | 原生日志的协议判别值可直接核，不能当目录更新次数，不能计作 Observation I/O 已覆盖。 |
| `sym-14675:attribute:steerableRuns`（`SubagentRuntime.steerableRuns`） | [人工和监督引导](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L573-L621)及[恢复](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L641-L665)按 `runId` 读映射并校验确属父方。接受的引导才写 `subagent_steer`、`supervision_steer` 的 `runId`、`text`。 | 可关联业务运行 ID 和输入文字；不证明映射当前所有成员、拒绝分支、进程内运行对象身份或注入后模型消费。 |
| `sym-09240:attribute:dispatchTails`（`TeamMailbox.dispatchTails`） | [按收件人排派发](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L195-L210)读写队尾；[队列记录](#event-team-message-queued)和[交付记录](#event-team-message-delivered)按 `messageId/targetId` 关联。 | 原生事件可核业务收件顺序；不提供 Promise 状态、真实开始时间、并发重叠或模型是否读取。 |
| `sym-09277:attribute:inFlightCreations`（`TeamRoster.inFlightCreations`） | [跟踪与等待](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L169-L185)中添加、清理和读取进行中的创建 Promise；[团队成员](#event-team-member) 的 `phase` 仅复制成员记录。 | 可见的是成员状态，不能推出创建集合、并发运行开始与结束、Promise 结果或重建内部可用槽位。 |

#### 生产调用的可核部分：会话状态

| 精确符号 | 写入或读取现场 | 对应字段与证据上限 |
|---|---|---|
| `sym-12616:method:select` | [成功重装配后写会话预设](../../../Harness/APUS-Reflex-Agent/packages/preset/agent-preset-registry/src/index.ts#L319-L335) | [agent_preset](#event-agent-preset-selected) Output `agentPreset` 是这次返回的预设 ID，不是定义表、被拒请求或全部能力配置。 |
| `sym-11908:method:execute` | [注册查找、命令开启和结果结算](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L361-L430) | [command_invocation](#event-command-run) Input `name/args/source`，Output `commandId`；结算回调写 [command_completion](#event-command-done) Output `kind/text/sourceEventSeq`。命令文本不可代表附件、原始交互或取消信号；已写调用不证明处理器已进入。 |
| `sym-11908:method:mintCommandId` | [实例段与递增序号拼合](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L445-L448) | [command_invocation](#event-command-run) Output `commandId` 是返回值；只有同版格式和可靠值存在才可反查上表的两段，不可据此推断所有调用均上报。 |
| `sym-11908:method:settleThrown` | [包住异常结算追加](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L433-L442) | [command_completion](#event-command-done) Output `kind=error/text/commandId`，不是原始异常对象、附件或调用栈；追加本身失败也不会靠重放补齐。 |
| `sym-11325:method:put` | [版本校验并写目标项](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L167-L198) | [feedback_message_put](#event-feedback-message-put) Output `messageId/rating/note/category/version` 来自写后的 `item`；不补请求期望版本或失败尝试。 |
| `sym-11325:method:delete` | [有旧项且版本匹配才追加](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L207-L217) | [feedback_message_delete](#event-feedback-message-delete) Output `messageId` 只定位实际撤回的项，不提供被撤掉的原值。 |
| `sym-11313`（`recordFeedback`） | [修剪后追加人工反馈](../../../Harness/APUS-Reflex-Agent/packages/feedback/command-feedback/src/index.ts#L58-L64) | [feedback_record](#event-feedback-record) Output `text/category` 是持久化结果；修剪前文本及空白不能反推。 |
| `sym-11603:method:commit` | [暂存激活、追加目标变更](../../../Harness/APUS-Reflex-Agent/packages/goal/goal/src/index.ts#L609-L618) | [goal_change](#event-goal-change) Output `operation/objective/phase/goalVersion` 等来自本次提交，而非进程内 `activation`。不能单凭此记录证明后续轮次已经开始。 |
| `sym-11677`（`appendHookInvoked`） | [写调用身份和匹配条件](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/events.ts#L75-L83) | [hook_invoked](#event-hook-invoked) Input `point/dialect/matcher`、Output `handlerId`；不包含实际命令、宿主环境与处理器参数。 |
| `sym-11678`（`appendHookResult`） | [标准化结论与裁剪 stderr 后写入](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/events.ts#L92-L104) | [hook_result](#event-hook-result) Output `handlerId/point/decision/exitCode/stderrSummary`；摘要不能恢复原 stderr，规范化后的决定不能反推处理器原始返回。 |
| `sym-11961:method:recordSettled` | [从当前作业与终态对象复制字段](../../../Harness/APUS-Reflex-Agent/packages/jobs/jobs-local/src/index.ts#L661-L684) | [job_settled](#event-job-settled) Output `jobId/label/kind/status/detail/finishedAt`；无所有者时没有会话事件，不是完整作业返回值。 |
| `sym-11921:method:apply` | [确定配置并记录预设选择](../../../Harness/APUS-Reflex-Agent/packages/interaction/permission-presets/src/index.ts#L403-L418) | [permission_preset](#event-permission-preset) Output `preset`；沙箱、审批是后续单独变更，不能用预设名替代其真实状态。 |
| `sym-11921:method:pinInitialPermission` | [只補未持久化的初始事实](../../../Harness/APUS-Reflex-Agent/packages/interaction/permission-presets/src/index.ts#L428-L455) | 同一 Output `preset` 可能来自默认选择或历史状态派生，事件本身不能区分所有调用入口。 |
| `sym-14642`（`appendDelegatedPolicyOverrides`） | [对子会话分别追加已设置的覆盖](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L267-L279) | [sandbox_mode](#event-sandbox-mode) Output `mode/source`、[permission_preset](#event-permission-preset) Output `preset`，并有独立审批记录；未出现的覆盖不代表没有继承值。 |
| `sym-12600:method:set`、`sym-12600:method:onBoundary` | [立刻提交与下一边界提交](../../../Harness/APUS-Reflex-Agent/packages/plan/plan-mode/src/index.ts#L419-L454) | 两个入口都能写 [plan_mode](#event-plan-mode) Output `active`；事件不区分入口，不采待处理意图的原值及实际调用实参。 |
| `sym-12768`（`setSandboxMode`） | [直接追加模式覆盖](../../../Harness/APUS-Reflex-Agent/packages/sandbox/sandbox-policy/src/session-mode.ts#L49-L55) | [sandbox_mode](#event-sandbox-mode) Output `mode` 来自实际入参；此入口不写 `source`。一个模式值不能证明工具已经调用该后端。 |
| `sym-12975`（`foldScheduleEvents`） | [历史投影](../../../Harness/APUS-Reflex-Agent/packages/schedule/schedule/src/domain.ts#L1211)、[创建会话时读旧记录并提示](../../../Harness/APUS-Reflex-Agent/packages/schedule/schedule/src/index.ts#L185-L199) | [schedule_change](#event-schedule-change) Output `operation/schedule/id/acceptedAt` 供读历史；这个函数读取旧事件，不是当前宿主生产者，旧任务是否派发不能从折叠调用推断。 |
| `sym-13738`（日志扩展 `apply`） | [注册的 `prepare.accept` 回调记录接受水位](../../../Harness/APUS-Reflex-Agent/packages/session/session-log-deepseek/src/index.ts#L182-L241) | [远端 log_flush](#event-session-log-deepseek-delivery-accepted) 输出来源会话和格式作用域下的 `accepted_through_seq`，是确认回调证据，不是 `apply` 的返回值或本地存储成功。 |
| `sym-13737`（`acceptedThrough`） | [按日志世代校验并折叠接受水位](../../../Harness/APUS-Reflex-Agent/packages/session/session-log-deepseek/src/index.ts#L136-L174) | 可依同版规则复算 [远端 log_flush](#event-session-log-deepseek-delivery-accepted) 的 `accepted_through_seq`；当前无校验汇总不能充当该函数的确切返回。 |
| `sym-08868:method:constructor` | [初始化边界并追加可选标记](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L622-L645) | [session_seed](#event-session-end-seed) Output `boundary`；不是构造参数、历史正文或 Agent 执行开始。 |
| `sym-13107:method:drainSettled` | [锁定覆盖并等待本地存储后写确认](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/server.ts#L725-L743) | [本地 log_flush](#event-session-flushed) Output `persisted_through_seq` 是第一次屏障前固定的水位；未采第二次屏障成功及各回调状态。 |
| `sym-13980:method:rename` | [规范化手工标题后追加](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L401-L420) | [session_title](#event-session-title) Output `title/source.kind=user`，无模型来源。旧标题和提交前未规范文本不在返回面板中。 |
| `sym-13980:method:runProvider` | [读取选定消息、接受提供方结果后写标题](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L588-L619) | [session_title](#event-session-title) Input `messageRefs` 源自实际消息序号，Output `title/source` 是校验后的结果；不是提供方原始返回或主模型结算。 |
| `sym-13980:method:appendFallback`、`sym-13980:method:ensureFallback` | [覆盖与首次兜底两条分支](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L787-L825) | [session_title](#event-session-title) `messageRefs/title/source.kind=fallback`；两条分支共用同形载荷，不从结果猜是首次生成还是刷新。 |
| `sym-13966`（`generateSessionTitleWithLlm`） | [记录已准备的标题模型请求](../../../Harness/APUS-Reflex-Agent/packages/session/session-title-llm/src/index.ts#L260-L311) | [session_title_request](#event-session-title-llm-request) Input `titleProvider/messageSeqs/route/system/messages/maxTokens`；只能确认准备记录和其值，不能与邻近标题结算强配，也未采取消信号或完整服务调用返参。 |
| `sym-14264:method:recordLoaded` | [有来源会话时尽力写加载回执](../../../Harness/APUS-Reflex-Agent/packages/skill/skill/src/index.ts#L584-L598) | [skill_loaded](#event-skill-loaded) Output `name/provider/source`；不证明读了文件全文或模型已消费。 |
| `sym-15468`（待办插件 `apply`） | [注册的 `execute` 回调写列表](../../../Harness/APUS-Reflex-Agent/packages/todo/tool-todo/src/index.ts#L190-L207) | [todo_write](#event-todo-write) Output `todos` 是归一化后的状态快照；工具返回还带计数，回调前无效实参与注册函数自身状态不能由它还原。 |
| `sym-11952:method:recordAnswered` | [有 Agent 时写最小回答回执](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-questions/src/index.ts#L168-L177) | [user_question_answered](#event-user-question-answered) Output `answeredBy/callId`，不含答案正文、题目全文或回调结果。 |

#### 生产调用的可核部分：子代理、团队与监督

| 精确符号 | 写入或读取现场 | 对应字段与证据上限 |
|---|---|---|
| `sym-14633`（`establishCatalogChild`） | [追加一个直接子会话](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/catalog.ts#L143-L165) | [subagent_catalog](#event-subagent-catalog) Output `childId/childCreatedAt/mode/label` 取子头和描述数据；不是目录旧值、运行开始或已选择模型。 |
| `sym-14606`（`attachDescriptorAppend`） | [注册的前置步骤回调首次进入时写描述](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent-in-process-driver/src/index.ts#L81-L91) | [invoke_agent_delegate](#event-subagent-descriptor) Output `mode/provider/label/persona/agentProvider/agentModel/agentReasoningEffort/toolFilter` 按存在性保存；条件拒绝不会生成此回调的确认，也不据此画运行字段写入。 |
| `sym-14645:method:materializeTracked` | [新建时的 `setup` 回调写描述与策略](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/continuation-activation.ts#L615-L632) | 同一描述字段也可来自此新建分支；冷恢复重放旧记录，不以重复描述推断激活实例。 |
| `sym-14763`（`recordSubagentModelSelection`） | [已有原生策略时返回，否则复制列表](../../../Harness/APUS-Reflex-Agent/packages/subagent/tool-subagent/src/model-selection-state.ts#L93-L102) | [subagent_model_policy](#event-subagent-model-selection-policy) Input `allowedModels` 是已记录策略；不证明该次子运行收到其中任一个路由。 |
| `sym-14764`（`recordModelSelectionObservation`） | [尽力复制路由观察载荷](../../../Harness/APUS-Reflex-Agent/packages/subagent/tool-subagent/src/model-selection-state.ts#L112-L123) | [subagent_model_observation](#event-subagent-model-selection-observation) Input `requested`、Output `forwarded/policyConstrained/subagentId`；已转交的选择不等于收到真实模型结果。 |
| `sym-14690`（`appendRunEnd`） | [父会话写子运行终止](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/lifecycle.ts#L195-L210) | [delegate_end](#event-subagent-run-end) Output `runId/provider/id/local/stopReason`；不含子运行完整返回或下游采用行为。 |
| `sym-14675:method:steerByParent` | [父方验证、引导受理后写记录](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L573-L591) | [subagent_steer](#event-subagent-steer) Output `runId/provider/text`；只证明受理，不证明下次请求已读取。 |
| `sym-14675:method:steerFromSupervisor` | [监督引导的当前性检查与受理](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L603-L622) | [supervision_steer](#event-subagent-supervision-steer) Output 再带 `source`；不会投影该方法的检测函数、观察快照或失败实参。 |
| `sym-14675:method:recoverFromSupervisor` | [核定当前运行、写意图、返回回执或记未知](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L641-L665) | [恢复申请与结果](#event-subagent-supervision-recovery) 用 `id/runId` 相联；`observation/text` 是申请部分，`state/turnId` 是结算子集；预先过期可直接返回而不写意图，不能恢复原始异常与全部回执。 |
| `sym-09277:method:spawnAdmitted`、`sym-09277:method:reconcileProvisioning`、`sym-09277:method:settleProvisioning` | [创建写入](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L246-L282)、[协调恢复写入](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L392-L432)、[确认终态写入](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L464-L480) | [团队成员](#event-team-member) 以 `teamId/id` 连贯比较 `phase/error`，`name/description/context/provider` 是成员快照。相同终态可能来自不同入口，不由载荷强判具体方法。 |
| `sym-09240:method:sendAdmitted`、`sym-09240:method:markDelivered` | [排队写入](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L109-L146)、[校验已排队且目标一致后写交付](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L285-L298) | [排队](#event-team-message-queued)和[交付](#event-team-message-delivered)以 `teamId/messageId/targetId` 配对。排队 `content` 不证明收件端业务调用、模型消费或发送者返回。 |
| `sym-09282:method:create`、`sym-09282:method:update` | [构造并检查依赖图](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/task-board.ts#L44-L68)、[更新并递增修订](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/task-board.ts#L181-L209) | [团队任务](#event-team-task) Output `id/revision/subject/description/status/ownerId/blockedBy/writeScopes` 从写入后任务快照读。缺基线时不能还原上一修订、请求期待修订或任务变化的具体来源。 |
| `sym-16040`（`createWorkflowRecorder`） | [注册成员回调、创建并结算运行](../../../Harness/APUS-Reflex-Agent/packages/workflow/tool-workflow/src/index.ts#L93-L150) | [工作流](#event-tool-workflow-run-start) `runId/name`，[成员开始](#event-tool-workflow-agent-start) `runId/seq/label/phase/childId`，[成员结算](#event-tool-workflow-agent-end) `runId/seq/outcome`，[运行结算](#event-tool-workflow-run-end) `runId/stopReason`。只是回调快照；不记录注册函数调用，也不补失败的写入或成员原始值。 |
| `sym-10314`（`createSystem3EntryRouter`） | [`route` 回调开启](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/entry-routing.ts#L279-L288)、[在 `finally` 记录决定](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/entry-routing.ts#L369-L386) | [评估准备](#event-system3-entry-start)与[入口决定](#event-system3-entry-decision)以 `requestId` 关联。`baseline/candidateIds/request` 和 `outcome/selected/retained/response` 是原生评估证据，不是目标执行已发生。 |
| `sym-10316`（`installGoalEntryRouting`） | [前置步骤回调中的 `record`](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/goal-entry-routing.ts#L62-L80) | [目标委派](#event-system3-goal-entry) `goalId/goalRevision/round/input` 与 `state/candidateId/childSessionId/output` 是实际分支提供的子集，不记录所有准入，也不是安装函数返回。 |
| `sym-10321`（`prepareSystem3HandoffPack`） | [返回约束文本同时写日志引用和结算](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/handoff-pack.ts#L121-L147) | [交接约束](#event-system3-handoff-pack) 只写 `constraints` 的消息 ID 与 `outcome/response`；不能用 ID 列表冒充完整返回文本。 |
| `sym-10432`（`installSystem3TaskFrame`） | [`record` 更新快照](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/task-frame.ts#L243-L250)、[`interject` 追加处置结果](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/task-frame.ts#L337-L346) | [任务框架](#event-system3-task-frame) Output `goal/items` 只覆盖主动模式快照；[插话](#event-system3-interjection) Output `decision/delivered/forwardedTo` 描述父方已处置行为，不证明子方模型已读。 |
| `sym-10289`（`installSystem3CompletionReview`） | [工具执行前审查回调写结论后继续或否决](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/completion-review.ts#L232-L252) | [完成检查](#event-system3-completion-review) `goalId/decision/unmet/goalUnmet/refused` 可说明本次判断；未否决只会移交下一处理器，不证明整个工具管线成功。 |
| `sym-10305`（`recordSystem3Decision`） | [写影子对照、检查取消并返回载荷](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/decisions.ts#L198-L215) | [监督决定](#event-system3-decision) `baseline/advice/comparison/outcome` 供比较；写日志后仍可能因取消抛出，因此早于结算的事件不能独立证明函数已返回。 |
| `sym-10293`（`runSystem3Decision`） | [`finish` 同时记录判断和实际采用条件](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/decision-kernel.ts#L169-L180) | [判断](#event-system3-judgement) Input `decision/decisionVersion/mode/request`、Output `outcome/reason/applied/response`。`applied=false` 时返回可退回预设值，事件 `outcome` 不能替代完整函数输出。 |
| `sym-10424`（`installSystem3SkillSelection`） | [前置步骤回调 `finally` 写选择与注入引用](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/skill-selection.ts#L218-L235) | [选择技能](#event-system3-skill-decision) `candidateNames/request` 与 `outcome/selected/injectionMessageId`，须与实际消息和请求配对确认消费；缺失 `selected` 不能自动解释为调用完成。 |
| `sym-10307`（`installSystem3DelegationProgress`） | [`alert` 记阈值出发的提示](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/delegation-progress.ts#L108-L136)、[`write` 复制运行快照，监听器原地更新计数](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/delegation-progress.ts#L137-L186) | [进度](#event-system3-delegation-progress) `current/completed/lastStepAt` 是已报告快照，[告警](#event-system3-delegation-alert) `kind` 不证明操作故障。两次快照间可蓄积多次变化，不从计数补实际调用顺序。 |
| `sym-10329`（`installSystem3OutputFolding`） | [工具结果回调先报告，再按模式保留或替换文本](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/output-folding.ts#L177-L200) | [输出折叠](#event-system3-output-fold) Input `tool`、Output `applied/foldedLines/savedChars` 解释是否改写；不是折叠前后全文，最终模型可见结果另查工具结果。 |
| `sym-10352`（`installSystem3ProcessSupervision`） | [`record` 回调写规则及观察处置](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/process-supervision.ts#L155-L174) | [过程提示](#event-system3-process-notice) Output `rule/subject/count/advised` 是规则判断快照，计数不提供逐次起止、跨调用依赖或模型消费。 |
| `sym-10401`（`installReflexSupervision`） | [记录阶段与行动](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-supervision.ts#L260-L273)、[证据监听先写准入事实再更新有界窗口](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-supervision.ts#L423-L435) | [自动监督](#event-system3-reflex-supervision) `id/runId/goalId/goalRevision/evidenceCount` 与 `action/state` 可核关联；[监督证据](#event-system3-reflex-evidence) `evidence` 是准入子集，指纹、窗口长度不提供原始值或完整写入时序。 |
| `sym-10388`（`installReflexRecovery`） | [`review` 回调校验后写意图，随后结算](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-recovery.ts#L124-L142) | [自动恢复](#event-system3-reflex-recovery) `id/runId/goalId/goalRevision/humanRevision/observation/reason/state` 支持核对申请与结算；`unknown` 不交代真实异常或是否已产生部分副作用。 |

这些关联只到表中列出的具体符号和字段。其他同文件状态、声明及回调既不被自动映射，也不因得不到关联而判为未参与执行。

<details>
<summary>生产写入位置：用函数或方法键回查相应 Observation</summary>

下表只列与源码写入作用域身份能够匹配的静态位置；行号指写入或构造生产事件的位置，不表示同次轨迹调用发生在该处。对同一方法出现多分支，分别保留位置。没有唯一的符号匹配时仍可从相应事件条目的生产链接查阅，不能按同文件映射。

| 符号键 | 执行位置与对应源事件 |
|---|---|
| `sym-03844:method:installAutomaticSelection` · `ApiSessionAgentController.installAutomaticSelection` | [`model/automatic-selection`](#event-model-automatic-selection) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/api/session-controller/src/agent.ts#L388) |
| `sym-03844:method:resetModelSelection` · `ApiSessionAgentController.resetModelSelection` | [`model/selection-reset`](#event-model-selection-reset) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/api/session-controller/src/agent.ts#L359) |
| `sym-03844:method:selectForNextRequest` · `ApiSessionAgentController.selectForNextRequest` | [`model/selection`](#event-model-selection) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/api/session-controller/src/agent.ts#L342) |
| `sym-08372` · `compactSurfaceRegion` | [`compaction/end`](#event-compaction-end) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L302)；[`compaction/end`](#event-compaction-end) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L313)；[`compaction/start`](#event-compaction-start) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L271) |
| `sym-08382` · `commitCompactionBody` | [`compaction/summary`](#event-compaction-summary) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L576)；[`user/message`](#event-user-message) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-basic/src/region.ts#L591) |
| `sym-08395` · `offloadOldestImages` | [`image/offload`](#event-image-offload) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-image-offload/src/image-offload.ts#L44) |
| `sym-08410:method:pruneSession` · `ToolResultPruner.pruneSession` | [`compaction/prune`](#event-compaction-prune) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-tool-result-pruner/src/index.ts#L160)；[`tool/result`](#event-tool-result) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/compaction/compaction-tool-result-pruner/src/index.ts#L165) |
| `sym-08566` · `appendMemoryIndexRebuiltEvent` | [`continuum/memory-index-rebuilt`](#event-continuum-memory-index-rebuilt) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L715) |
| `sym-08567` · `appendMemoryIndexQueuedEvent` | [`continuum/memory-index-queued`](#event-continuum-memory-index-queued) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L755) |
| `sym-08572` · `appendMemoryWriteCandidatesEvent` | [`continuum/memory-write-candidates`](#event-continuum-memory-write-candidates) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L843) |
| `sym-08573` · `appendMemoryWriteResultEvent` | [`continuum/memory-write-result`](#event-continuum-memory-write-result) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L864) |
| `sym-08574` · `appendMemoryWriteDecision` | [`continuum/memory-write-decision`](#event-continuum-memory-write-decision) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L884) |
| `sym-08575` · `appendMemoryIndexEvent` | [`continuum/memory-index`](#event-continuum-memory-index) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L905) |
| `sym-08576` · `appendMemoryRecordEvent` | [`continuum/memory-record`](#event-continuum-memory-record) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L931) |
| `sym-08589` · `recordMemoryRecallDecision` | [`continuum/memory-recall-decision`](#event-continuum-memory-recall-decision) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L62) |
| `sym-08590` · `recordMemoryRetrieval` | [`continuum/memory-budgeted`](#event-continuum-memory-budgeted) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L108)；[`continuum/memory-budgeted`](#event-continuum-memory-budgeted) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L117)；[`continuum/memory-injected`](#event-continuum-memory-injected) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L132)；[`continuum/memory-retrieval`](#event-continuum-memory-retrieval) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L79)；[`continuum/memory-scored`](#event-continuum-memory-scored) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/retrieval-events.ts#L99) |
| `sym-08654:method:appendJournalReceipt` · `ContinuumTasks.appendJournalReceipt` | [`continuum/task-receipt`](#event-continuum-task-receipt) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L329) |
| `sym-08654:method:assertBinding` · `ContinuumTasks.assertBinding` | [`continuum/task-binding`](#event-continuum-task-binding) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/context/continuum/src/task-service.ts#L320) |
| `sym-08761:method:appendCatalogResolved` · `ReactLoopAgent.appendCatalogResolved` | [`tool/catalog-resolved`](#event-tool-catalog-resolved) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L397) |
| `sym-08761:method:appendPreStep` · `ReactLoopAgent.appendPreStep` | [`turn/pre-step`](#event-turn-pre-step) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L406) |
| `sym-08761:method:appendTurnStopping` · `ReactLoopAgent.appendTurnStopping` | [`turn/stopping`](#event-turn-stopping) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L415) |
| `sym-08761:method:buildRequest` · `ReactLoopAgent.buildRequest` | [`developer/message`](#event-developer-message) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L806)；[`request/context`](#event-request-context) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L833)；[`request/header`](#event-request-header) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L781)；[`request/header`](#event-request-header) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L789)；[`request/header`](#event-request-header) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L796) |
| `sym-08761:method:step` · `ReactLoopAgent.step` | [`assistant/attempt`](#event-assistant-attempt) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L613)；[`assistant/attempt`](#event-assistant-attempt) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L621)；[`assistant/attempt`](#event-assistant-attempt) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L640)；[`assistant/message`](#event-assistant-message) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L594)；[`assistant/message`](#event-assistant-message) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L672)；[`system/message`](#event-system-message) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L552)；[`user/message`](#event-user-message) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L556) |
| `sym-08761:method:turn` · `ReactLoopAgent.turn` | [`step/end`](#event-step-end) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L474)；[`step/start`](#event-step-start) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L464)；[`turn/end`](#event-turn-end) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L510)；[`turn/start`](#event-turn-start) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/agent.ts#L438) |
| `sym-08768:method:mutate` · `ReactLoopInbox.mutate` | [`agent/inbox/spliced`](#event-agent-inbox-spliced) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/inbox.ts#L236) |
| `sym-08797` · `appendExecutionPlan` | [`tool/execution-plan`](#event-tool-execution-plan) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L285) |
| `sym-08799` · `appendToolCall` | [`tool/call`](#event-tool-call) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L313) |
| `sym-08800` · `appendToolResult` | [`tool/result`](#event-tool-result) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/agent-loop/src/tool-calls.ts#L331) |
| `sym-08868:method:constructor` · `Session.constructor` | [`session/end-seed`](#event-session-end-seed) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L643)；[`session/end-seed`](#event-session-end-seed) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/session/src/index.ts#L645) |
| `sym-08970:method:appendApprovalUnavailable` · `ToolRuntime.appendApprovalUnavailable` | [`approval/unavailable`](#event-approval-unavailable) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L1991) |
| `sym-08970:method:appendContentRewrite` · `ToolRuntime.appendContentRewrite` | [`tool/result-rewrite`](#event-tool-result-rewrite) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L1939) |
| `sym-08970:method:appendPipelineError` · `ToolRuntime.appendPipelineError` | [`tool/pipeline-error`](#event-tool-pipeline-error) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L2011) |
| `sym-08970:method:appendPostExecuteRewrite` · `ToolRuntime.appendPostExecuteRewrite` | [`tool/result-rewrite`](#event-tool-result-rewrite) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L1972) |
| `sym-08970:method:appendPreExecuteDecision` · `ToolRuntime.appendPreExecuteDecision` | [`tool/pre-execute-decision`](#event-tool-pre-execute-decision) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/core/tools/src/index.ts#L1910) |
| `sym-09212:method:record` · `TurnRecorder.record` | [`workspace/changes`](#event-workspace-changes) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/deliverables/workspace-changes/src/recorder.ts#L354) |
| `sym-09240:method:markDelivered` · `TeamMailbox.markDelivered` | [`team/message/delivered`](#event-team-message-delivered) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L291) |
| `sym-09240:method:sendAdmitted` · `TeamMailbox.sendAdmitted` | [`team/message/queued`](#event-team-message-queued) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/mailbox.ts#L140) |
| `sym-09277:method:reconcileProvisioning` · `TeamRoster.reconcileProvisioning` | [`team/member`](#event-team-member) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L427) |
| `sym-09277:method:settleProvisioning` · `TeamRoster.settleProvisioning` | [`team/member`](#event-team-member) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L475) |
| `sym-09277:method:spawnAdmitted` · `TeamRoster.spawnAdmitted` | [`team/member`](#event-team-member) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/roster.ts#L277) |
| `sym-09282:method:create` · `TeamTaskBoard.create` | [`team/task`](#event-team-task) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/task-board.ts#L66) |
| `sym-09282:method:update` · `TeamTaskBoard.update` | [`team/task`](#event-team-task) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/agent-team/src/task-board.ts#L208) |
| `sym-09619` · `recordContinuumMemoryDecision` | [`continuum/memory-decision`](#event-continuum-memory-decision) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L856) |
| `sym-10305` · `recordSystem3Decision` | [`system3/decision`](#event-system3-decision) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/decisions.ts#L212) |
| `sym-10321` · `prepareSystem3HandoffPack` | [`system3/handoff-pack`](#event-system3-handoff-pack) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/handoff-pack.ts#L143) |
| `sym-10384` · `apply` | [`reflex/context-projection`](#event-reflex-context-projection) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/experimental/system3/src/reflex-context.ts#L180) |
| `sym-11313` · `recordFeedback` | [`feedback/record`](#event-feedback-record) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/feedback/command-feedback/src/index.ts#L60) |
| `sym-11325:method:delete` · `MessageFeedbackService.delete` | [`feedback/message-delete`](#event-feedback-message-delete) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L212) |
| `sym-11325:method:put` · `MessageFeedbackService.put` | [`feedback/message-put`](#event-feedback-message-put) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/feedback/message-feedback/src/index.ts#L196) |
| `sym-11603:method:commit` · `GoalService.commit` | [`goal/change`](#event-goal-change) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/goal/goal/src/index.ts#L613) |
| `sym-11658` · `recordRetryStarted` | [`tool/retry-started`](#event-tool-retry-started) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/guard/retry-policy/src/index.ts#L115) |
| `sym-11664` · `recordDeadline` | [`tool/execute-deadline`](#event-tool-execute-deadline) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/guard/timeout-policy/src/index.ts#L106) |
| `sym-11677` · `appendHookInvoked` | [`hook/invoked`](#event-hook-invoked) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/events.ts#L76) |
| `sym-11678` · `appendHookResult` | [`hook/result`](#event-hook-result) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/hooks/hook-protocol/src/events.ts#L95) |
| `sym-11908:method:execute` · `CommandRuntime.execute` | [`command/run`](#event-command-run) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L373) |
| `sym-11908:method:settleThrown` · `CommandRuntime.settleThrown` | [`command/done`](#event-command-done) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/commands/src/index.ts#L436) |
| `sym-11921:method:apply` · `PermissionPresetService.apply` | [`permission/preset`](#event-permission-preset) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/permission-presets/src/index.ts#L416) |
| `sym-11921:method:pinInitialPermission` · `PermissionPresetService.pinInitialPermission` | [`permission/preset`](#event-permission-preset) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/permission-presets/src/index.ts#L440)；[`permission/preset`](#event-permission-preset) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/permission-presets/src/index.ts#L448) |
| `sym-11937` · `setApprovalPolicy` | [`approval/policy`](#event-approval-policy) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L113) |
| `sym-11938:method:request` · `ApprovalService.request` | [`approval/asked`](#event-approval-asked) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L236)；[`approval/decided`](#event-approval-decided) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-approval/src/index.ts#L243) |
| `sym-11952:method:recordAnswered` · `UserQuestionService.recordAnswered` | [`user-question/answered`](#event-user-question-answered) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/interaction/user-questions/src/index.ts#L171) |
| `sym-11961:method:recordSettled` · `LocalJobRegistry.recordSettled` | [`job/settled`](#event-job-settled) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/jobs/jobs-local/src/index.ts#L666) |
| `sym-12523` · `recordProviderSelection` | [`tool/provider-selected`](#event-tool-provider-selected) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/lsp/lsp/src/index.ts#L186) |
| `sym-12600:method:onBoundary` · `PlanModeController.onBoundary` | [`plan/mode`](#event-plan-mode) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/plan/plan-mode/src/index.ts#L450) |
| `sym-12600:method:set` · `PlanModeController.set` | [`plan/mode`](#event-plan-mode) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/plan/plan-mode/src/index.ts#L434) |
| `sym-12616:method:select` · `AgentPresetRegistry.select` | [`agent-preset/selected`](#event-agent-preset-selected) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/preset/agent-preset-registry/src/index.ts#L326) |
| `sym-12768` · `setSandboxMode` | [`sandbox/mode`](#event-sandbox-mode) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/sandbox/sandbox-policy/src/session-mode.ts#L54) |
| `sym-13107:method:drainSettled` · `HarnessSdkJsonRpcServer.drainSettled` | [`session/flushed`](#event-session-flushed) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/sdk/server/src/server.ts#L737) |
| `sym-13966` · `generateSessionTitleWithLlm` | [`session/title-llm-request`](#event-session-title-llm-request) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/session/session-title-llm/src/index.ts#L293) |
| `sym-13980:method:appendFallback` · `SessionTitleService.appendFallback` | [`session/title`](#event-session-title) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L790) |
| `sym-13980:method:ensureFallback` · `SessionTitleService.ensureFallback` | [`session/title`](#event-session-title) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L819) |
| `sym-13980:method:rename` · `SessionTitleService.rename` | [`session/title`](#event-session-title) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L412) |
| `sym-13980:method:runProvider` · `SessionTitleService.runProvider` | [`session/title`](#event-session-title) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/session/session-title/src/index.ts#L607) |
| `sym-14264:method:recordLoaded` · `SkillRegistry.recordLoaded` | [`skill/loaded`](#event-skill-loaded) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/skill/skill/src/index.ts#L588) |
| `sym-14633` · `establishCatalogChild` | [`subagent/catalog`](#event-subagent-catalog) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/catalog.ts#L150) |
| `sym-14642` · `appendDelegatedPolicyOverrides` | [`approval/policy`](#event-approval-policy) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L275)；[`permission/preset`](#event-permission-preset) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L278)；[`sandbox/mode`](#event-sandbox-mode) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/child-agent.ts#L272) |
| `sym-14675:method:recoverFromSupervisor` · `SubagentRuntime.recoverFromSupervisor` | [`subagent/supervision-recovery`](#event-subagent-supervision-recovery) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L654)；[`subagent/supervision-recovery`](#event-subagent-supervision-recovery) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L660)；[`subagent/supervision-recovery`](#event-subagent-supervision-recovery) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L664) |
| `sym-14675:method:steerByParent` · `SubagentRuntime.steerByParent` | [`subagent/steer`](#event-subagent-steer) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L589) |
| `sym-14675:method:steerFromSupervisor` · `SubagentRuntime.steerFromSupervisor` | [`subagent/supervision-steer`](#event-subagent-supervision-steer) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/index.ts#L620) |
| `sym-14690` · `appendRunEnd` | [`subagent/run-end`](#event-subagent-run-end) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/subagent/src/lifecycle.ts#L201) |
| `sym-14763` · `recordSubagentModelSelection` | [`subagent/model-selection-policy`](#event-subagent-model-selection-policy) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/tool-subagent/src/model-selection-state.ts#L99) |
| `sym-14764` · `recordModelSelectionObservation` | [`subagent/model-selection-observation`](#event-subagent-model-selection-observation) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/subagent/tool-subagent/src/model-selection-state.ts#L118) |
| `sym-15981` · `recordProviderSelection` | [`tool/provider-selected`](#event-tool-provider-selected) · [写入位置](../../../Harness/APUS-Reflex-Agent/packages/web/web/src/index.ts#L227) |

在 154 个静态生产位置中（另有 1 个独立账本位置和 1 个历史读取位置），111 个按唯一的函数或方法作用域连到本表；其余 43 个仅保留事件条目的源码入口，不自动分配符号。

</details>

### 验收结果：事件有完整处置，不等于执行事实已采全

| 验收项 | 本次结果 | 仍缺的证据或动作 |
|---|---|---|
| G1 版本与范围 | 已记录生产端、写入器、视图参考和旧符号清单的版本或摘要，并分列历史及定向重提取结果。 | 旧符号清单的提取提交不可核实；源码比对不能代替部署核对。 |
| G2 Observation 处置 | 旧 122 项及现行新增 4 项逐项对账；四个现行新增键只有作业受理形成可见节点，其余保留关联或恢复证据。 | 原生事件处置和字典锚点齐全不证明所有动态分支都在运行中触发；待投影的设计不是现行输出。 |
| G3 源码对象覆盖 | 29,178 项旧身份和指针逐项核对；静态差异另列。字段到实际读写的核验只对已列明细及已有证据成立。 | 其余对象的读写、别名、字段承载和实际调用仍未逐项闭合，不能因已登记把它们记为通过或不适用。 |
| G4 精准重建 | **未通过整体运行验收。** 从已有本机原生日志可离线核对两次记忆请求消费、一组 PTC 父子归属及目标／待办读写；三个子图均标 `unverifiable`，未宣称全量。 | 仍缺通用实例与成员身份、完整写入版本、实参绑定、返回／异常、实际读写依赖和已证独立关系；这些不能由面板说明补出。 |
| G5 字段可读性 | 128 个可见说明条目均有位置、元数据说明和字段表，共 550 行字段说明；对已核差错逐项修正了来源、时点、字段读法、缺值与后继影响。 | 这是全量结构核查加定向语义核查，**不是 550 行逐字段全分支语义／运行验收**。 |
| G6 命名、元数据与面板 | 写入器中静态可提取的 103 个固定名称均有字典说明；核过分支的现行输出、目标字段和设计反例分列。 | 执行端点回退、两阶段预算共名、目标状态身份等仍待投影；未覆盖分支及真实界面读回不能从名称数或离线样本推断。 |
| G7 一致性与缺口 | 事件集合、页内锚点、相对引用及主要跨章关联已核对；同源分支和无生产证据的场景有处置。 | 未闭合的对象与调用在 G3、G4 保留，不以相似字段或同文件自动补齐。 |

| 已证缺口 | 对执行还原的影响 | 关闭条件；本次不实施 |
|---|---|---|
| 来源事件不含通用对象实例、内存版本及真正的读写集合。 | 不能区分同类实例、间接原地修改、没有被调用的分支或无依赖的并行操作。 | 对确定参与的对象提供可验证的对象身份、前后版本与读写事实，至少能区分同名、别名、循环和失败前的部分写入。 |
| 业务输入输出不是所有函数的完整真实实参和回参。 | 已配对模型请求只证明逻辑请求；工具提议不证明执行器参数，持久渲染值不能还原实时结构化对象。 | 保留获准的调用边界、实际参数绑定、结果或异常、原地副作用及可长期解引用的证据；敏感和不可合法留存的数据继续按缺证报告。 |
| 源端无结算、没有派发或材料不全。 | 回执同号不表示同源；历史或最近请求的时刻不能代替本次开始；启动前失败可能无助手结算。 | 已在本机验证显式及回填结算号都不接收异源回执，计时不借用相邻请求；仍须保证源端记录完整，并核对正式链路实际加载的版本。 |
| 归组、展示顺序与程序执行顺序不同。 | 原生、展示、传输序号不能互换；工具按模型顺序提交可能遮住真正并行执行的时间。 | trace 统一分配节点序号；因果边须有精确输入、触发、提交或等待关系；实际重叠另需真正的起止证据。 |
| 派生记忆索引与传统回查丢失部分值或版本。 | 实际词项、未应用版本及模型所用正文可能不可核；已记录有效摘录窗口时可按 UTF-16 复原。 | 精确定位与 UTF-16 双边界已通过本机隔离测试。没有原生快照或跨来源记录的合法读回证据时仍须标缺，不把索引当权威。 |

本字典交付字段定义和静态证据，并引用已有本机执行样本；它不把样本子图当作完整真实轨迹。未覆盖的对象、调用、生产加载和线上读回仍按原验收要求保留。
