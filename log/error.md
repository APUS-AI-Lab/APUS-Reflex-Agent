# TerminalBench 33 条轨迹：缺陷与功能差距

本文校对 `autoeval-terminalbench-20261126` 的 33 条 TerminalBench 轨迹，回答两个问题：当前实现有哪些可定位的缺陷或观测误读；在不修改功能、不增加功能，只正确且较完全开启“无限记忆”和“即时决策”后，哪些差距仍会保留。

核心结论是：**Continuum 记忆已经在实际写入、选择和注入，主要问题不是完全未开启，而是重复召回、历史累积和任务状态不一致；真实 Jev 模型服务是即时决策生效的必要条件，但即使服务、配置和触发点全部就绪，现有功能也不能补齐外部资源、单次输出控制和领域正确性验收。**

## 一、证据范围与判断口径

### 1. 轨迹和源码不是同一版本证据

轨迹来自 [Langfuse 用户 `autoeval-terminalbench-20261126`](http://43.156.206.110:8150/project/autoeval-project/users/autoeval-terminalbench-20261126)，源时间为 2026-11-18 至 2026-11-23。通过只读 `/api/public/v2/observations` 分页取得 33 个不同 trace、case 和 Session，共 46,952 个 observation、41,810 条源事件。观察 ID、trace 归属、`session_seq` 唯一性和连续性均通过检查；分析按 `session_seq` 排序，不按 API 返回顺序排列。

当前源码基线为 `421694ea6a9b1bd7df301320620b283d8665a9b5`，日期基线为 2026-11-25，工作分支为 `main`。轨迹 metadata 没有 APUS 构建 SHA，因此本文只做了历史日志与当前源码的对照，不能声称轨迹运行时就是该提交，也不能把每个历史行为直接归责于当前代码。所有当前源码引用均以该提交的工作树为准。

15 个请求的 `request_view_status` 为 `unverifiable`，这些请求的完整原生上下文未获独立核实。

### 2. 结果分母保留缺分，不把链路故障一律写成 0

| 轨迹结束状态 | 数量 | 官方 `resolved=true` | 官方 `resolved=false` | 缺有效分数 |
|---|---:|---:|---:|---:|
| `completed` | 23 | 4 | 17 | 2 |
| `error` | 5 | 0 | 2 | 3 |
| `max-tokens` | 4 | 0 | 4 | 0 |
| `cancelled` | 1 | 0 | 1 | 0 |
| **合计** | **33** | **4** | **24** | **5** |

缺分的 5 条是 02、04、06、09、19，不能记成 0 分。官方未通过也不能反推出唯一技术原因；每条的直接证据和未知项见第六部分。

### 3. 四层结论分别表述

- **直接观察**：轨迹中实际发生的事件、工具结果、模型结束状态和官方分数。
- **当前源码事实**：在上述提交中仍能读到的判断顺序、调用关系、配置默认值和回退条件。
- **配置级反事实**：假设真实服务、配置和输入条件满足后，现有功能有合理机会产生的局部效果；不是实测结果。
- **未知**：官方隐藏检查项、Provider 身份、未记录的外部原因和未做同版重放的部分。

## 二、真实 Jev 是即时决策生效的必要条件

“即时决策”不是单纯的配置开关。入口路由、技能选择、任务卡、Reflex、完成审查以及 Continuum 的 Jev 准入和选择，要产生真实决策效果，至少需要：

1. 真实 Jev Provider 已挂载，并被当前路由配置引用；
2. 隐私策略、远端数据类别、凭据、网络和服务健康状态允许实际调用；
3. 服务返回合法、已完成的判断；
4. 模块为 `active`，且判断不是 `unsure`，结果才应用。判断逻辑见 [decision-kernel.ts](../packages/experimental/system3/src/decision-kernel.ts) 和 [completion-review.ts](../packages/experimental/system3/src/completion-review.ts)。

未挂载、调用失败、超时或弃权时，各模块可以按自身规则拒绝加载、弃权或回退；这些状态都不能称为“即时决策已生效”。输出折叠、重复次数计数等确定性处理即使可以独立运行，也不能证明真实 Jev 服务已经连接。

本批 1,686 个记忆准入结果在投影中均为 `outcome=jev`、`reason=judged`、`judgementStatus=judged`、`phase=settled`。这些字段证明相应路径产生了判断记录，但不能仅凭字段独立核实真实 Provider 的模型身份、部署版本和健康状态。是否满足真实服务验收，还需部署配置和实际调用证据。

### 本次能力上限采用的配置

在真实 Jev 服务已经满足上述条件的前提下，反事实采用：

- Continuum：`enabled=true`、`mode=active`、`admission=user-message`、`executionAdmission=verified`，Jev 选择器 active；
- `candidatePool` 可设为 `all`，但保留候选数、单条摘录和总字节预算；
- System3 的入口路由、技能选择、任务卡、Reflex 上下文与监督、过程监督、输出折叠采用支持的主动模式；
- 为估计能力上限，completionReview 和 prefetch 也视为 active；
- 不增加更强的主模型、视觉能力、沙箱、搜索认证、API 额度、并发额度或领域 verifier，不假设 33 个独立 Session 自动跨 case 学习。

`admission=compaction` 与 `admission=user-message` 互斥，不能同时开启。本批没有 compaction 事件，因此 compaction 准入不是本批可直接兑现的改善手段。completionReview 只拦截顶层 Agent 的 `update_goal(action=complete)`；本批没有 Goal 或 `update_goal`，即使真实服务可用且配置为 active，也没有触发点。

## 三、具体缺陷与观测校正

本部分把问题分成三类：第一至第四项是行为或数据写入问题；第五项确认召回链已经运行，并区分候选池小与历史累积；第六至第八项主要影响观测和排查。每项都分别给出轨迹证据与当前源码事实。

### 1. 每日额度 403 被先归为 `AUTH`，UI 隐藏真实原因

本批 01、02、03、04 最终以 403 `token_daily_budget_exceeded` 结束；06 是 11 次 429 `key_concurrency_limit_exceeded`，不属于每日额度 403。

当前 [transport.ts:22-35](../packages/llm/llm-deepseek/src/transport.ts#L22-L35) 先对任意 401/403 赋 `AUTH`，下一个 `else if` 才调用 `isQuotaExceededError()`，所以 403 的配额正文没有机会参与分类。[error.ts:97-103](../packages/llm/llm/src/error.ts#L97-L103) 的五条英文正则也不匹配 `new_api_error`、`token_daily_budget_exceeded` 或“API Key 每日预算已用尽”。

默认 normal 策略的可重试码不含 `AUTH`，见 [retry-policy.ts:18-24](../packages/llm/llm/src/retry-policy.ts#L18-L24)。但这不能写成“AUTH 在任何配置下都不重试”：`normal` 允许自定义 `retryableCodes`，`always` 会重试所有模型请求失败。`QUOTA` 也不在默认重试码中，因此误分类不是“本可重试却没有重试”的充分解释，每日额度耗尽也不应靠盲目重试恢复。

UI 的 `displayFailure` 在 `AUTH` 时返回空 `message`，见 [event-projection.ts:149-159](../packages/client/ui-chat/src/client/conversation-nodes/event-projection.ts#L149-L159)。它清空的是错误展示字段，不是删除 Session 原始诊断或整条 assistant 消息。实际影响是读者容易把每日额度问题误认为凭证问题；修复分类或展示时仍需保留凭据脱敏。

### 2. execution 准入的提问框架不适配代码日志，97.2% 执行候选被拒

1,696 次写入触发共涉及 1,910 个候选：1,825 个执行候选被 `judge-rejected`，52 个执行候选被接受，另有 33 条初始用户消息被接受。按全部候选计算，接受 85 / 1,910，通过率约 4.5%；只看 execution，接受 52 / 1,877，通过率约 2.8%，拒绝率为 97.2%。这两个比例的分母不同，不能混用。

当前 [continuum-jev/src/index.ts:398-419](../packages/experimental/continuum-jev/src/index.ts#L398-L419) 对 execution 使用 `subject: 'executed output'`；[index.ts:774-777](../packages/experimental/continuum-jev/src/index.ts#L774-L777) 生成的提示仍询问输出是否陈述“关于用户或其生活相关者”的事实。默认标签为 `people / health / plans / dates / money / places / work / preferences` 八项，见 [index.ts:120-129](../packages/experimental/continuum-jev/src/index.ts#L120-L129)。

标签数量不是固定为八，`tags` 可以配置；`work` 包括任务、要求、约束和决定，`preferences` 也包括给助手的持续指令，因此不能说八类全都只描述个人生活。准确问题是：**这些默认标签共用“关于用户或其生活相关者”的提问框架，与 TerminalBench 的代码、构建日志和文件内容负载不匹配。**

在 `active` 且 Jev 判定成功的分支中，[index.ts:714-725](../packages/experimental/continuum-jev/src/index.ts#L714-L725) 只保留概率大于或等于 `minTagProbability` 的标签，并排除没有任何过线标签的候选。恰好等于阈值也会通过；off 或调用失败的回退不属于这一分支。

既有导出统计包含 15,016 个 execution 候选标签概率：中位数 0.0174，61 个达到 0.5；相关性重排的概率中位数为 0.923，77.3% 达到 0.5。两组概率来自不同提示语，不能把低标签概率简单解释为 Jev 整体失效，也不能据此认定真实 Provider 身份。接入真实 Jev 不会自动改变提示语、默认标签或阈值；调整这些配置后的准确率和副作用尚未验证。

### 3. execution 写入下游只消费 ID，61 个已判标签没有进入 L1

轨迹中的 51 个 execution 候选获得 61 个过线标签，对应 52 条 execution 记录；多出的记录来自一次写入重试。33 条 L1 条目全部来自 user-message，52 条 execution 记录没有对应 L1 条目。

准入结果类型同时携带 `id` 和 `tags`，见 [context.ts:121-126](../packages/context/continuum/src/context.ts#L121-L126)，continuum-jev 适配器也返回这两个字段。当前 [service.ts:661-700](../packages/context/continuum/src/service.ts#L661-L700) 却只构造 `keptIds`，后续没有消费 `memory.tags`。包内 L1 `appendMemoryIndexEvent` 的写入点只有 compaction 的 [service.ts:459-464](../packages/context/continuum/src/service.ts#L459-L464) 和 user-message 的 [service.ts:817-822](../packages/context/continuum/src/service.ts#L817-L822)。

这里缺的是 **L1 `continuum/memory-index` 条目**，不是所有索引：execution 仍会生成词法索引事件。user-message 显式写入 `tags: []` 和 `tagSource: 'unjudged'`，是该路径不运行标签判定的设计，不是提取失败。

`createAttempt` 将 `l1Status` 初始化为 `unverifiable`，成功进入该路径的 execution 尝试没有后续 L1 状态更新，因此它表示未尝试 L1 append，不是 L1 写入失败。这个结论不能扩展到所有 execution 失败分支：`store.create` 抛错时会记录 `l1Status: 'not_applicable'`，见 [service.ts:685-692](../packages/context/continuum/src/service.ts#L685-L692)。

### 4. 词法预筛在本批没有剔除记录，`lexical` 与 `all` 实际等价

1,663 次召回决策中，`activeRecords == candidateRecords` 全部成立，`index-prefilter` 没有出现；剔除只发生在后面的 `candidate-limit`，共 29 次召回、47 条记录。本批候选池最大只有 10 条，因此没有证据据此宣称明显性能损失；直接可确认的是，这批负载中的 `lexical` 与 `all` 没有得到不同候选集合。

当前 [memory-index.ts:124-130](../packages/context/continuum/src/memory-index.ts#L124-L130) 使用 `token.includes(term)`，即索引 token 包含查询 term 的子串匹配；[memory-index.ts:153-155](../packages/context/continuum/src/memory-index.ts#L153-L155) 会做小写化、切词和去重，但没有停用词表，长度大于 1 的 `in`、`at`、`or`、`to` 等功能词都会保留。子串匹配使这些短词很容易命中无关 token，整段任务描述又提供了大量实词，两层共同放大候选集合。

controller 在 [policy.ts:134-139](../packages/context/continuum/src/policy.ts#L134-L139) 显式传入 `index`，但 [retrieval.ts:155-169](../packages/context/continuum/src/retrieval.ts#L155-L169) 只在 `candidatePool !== 'all'` 时使用它；`all` 绕过词法预筛是既有分支，不应写成所有读路径都使用索引。等值匹配、停用词或缩小查询能否改善效果，需要另做召回准确率和回归验证。

### 5. 召回链已经运行；候选池小与历史重复累积是两个问题

1,663 次召回决策包括 1,630 次 `injected` 和 33 次 `empty-store`；1,630 次注入文本都进入 `memory_result`。因此“记忆召回没有生效”不成立。

写入通过率低可以解释许多轨迹只有初始任务或少量执行记录，也可以解释相邻召回经常选择同一批候选；它不能单独解释旧记忆消息为什么会在后续请求中不断增加。即使只有一条初始记录，`ks-solver-cpp` 仍在原任务之外注入其摘录，`ctr-optimization` 也出现单请求 107 条记忆消息。跨请求累积的当前源码原因见第四部分第 1 项，不能再用“池子小”概括全部重复现象。

记忆进入请求不等于模型采纳，更不等于答案改善；这一因果关系仍未验证。

### 6. `no-new-facts` 合并了多种零写入原因，影响排查解释

本批 1,613 次 `attemptStatus: not_attempted` 中，1,603 次有候选但全部被 Jev 拒绝，10 次确实没有候选；对应 1,612 次 `skipped / no-new-facts`，另有 1 次 `failed / cancelled`。因此本批大多数 `no-new-facts` 不是“没有可记内容”，而是“候选被判定拒绝”。

当前 [service.ts:623-626](../packages/context/continuum/src/service.ts#L623-L626) 的零候选分支和 [service.ts:702-712](../packages/context/continuum/src/service.ts#L702-L712) 的正常收尾分支都可能使用 `no-new-facts`。正常收尾只统计 `record_accepted`，所以源码中还可能包括记录已存在、store 创建失败或 record append 被拒；判定异常、取消和 stale 则走其他分支。不能把本批的两种构成误写成源码的全部可能原因。

这是观测命名和原因聚合问题，不等于所有写入都抛出异常。是否拆出 `all-candidates-rejected` 等原因，需要保持事件兼容性后再决定。

### 7. 当前 service 接线的 `routes.index` 误报为 `none`

本批 1,663 个 `memory_retrieval` 节点的 `routes[].index` 全为 `none`，但 lexical 池的 controller 读路径实际传入了词法索引。

当前 [service.ts:187-191](../packages/context/continuum/src/service.ts#L187-L191) 构造的 `retrievalConfig` 不含 `index`；[context.ts:301-308](../packages/context/continuum/src/context.ts#L301-L308) 从这个配置展开 `requestedLimits`，controller 内部另行加入的 index 不会回写该对象，审计函数最终按 `config.index === undefined` 记录 `none`，见 [context.ts:767-789](../packages/context/continuum/src/context.ts#L767-L789)。

误报的直接条件是当前 service 的配置对象缺少 index，不是 `retrievalBudget()` 普遍剥离 index；[context.ts:871-875](../packages/context/continuum/src/context.ts#L871-L875) 会保留调用方原本提供的 index。该结论也不适用于主动选择 `candidatePool: all` 的读取，因为该分支本来就不做词法预筛。

### 8. L1 条目不含词条，不代表词法索引提取失败

本批 85 次写入的词法词条均非空，最短 9 个、中位 110 个、最长 503 个；`indexStatus` 均为 `observed`，词法索引没有观察到待处理积压。因此“索引词提取失败”不成立。

L1 [MemoryIndexEntry](../packages/context/continuum/src/persistence.ts#L47-L54) 只有 `id / scope / tags / source`，本来就不保存词条。轨迹中的 33 个 `memory_index` 节点全部来自 user-message，显示 `untagged / unjudged` 是该路径的设计；52 条 execution 记录没有 L1 条目的原因见本部分第 3 项。

当前产品的词条属于 `continuum/memory-index-rebuilt` 的 `appliedRecords[].terms`，类型见 [persistence.ts:641-665](../packages/context/continuum/src/persistence.ts#L641-L665)，生成路径见 [memory-index.ts:79-103](../packages/context/continuum/src/memory-index.ts#L79-L103) 和 [policy.ts:204-209](../packages/context/continuum/src/policy.ts#L204-L209)。AutoEval 投影把它们呈现在 `memory_index_apply_updates` 和 `memory_write_result.lexicalIndex` 等字段中；`lexicalIndex` 是投影命名，不是当前 APUS `MemoryWriteResultEventData` 的源码字段。排查时必须区分 L1 标签条目、产品词法事件和 AutoEval 投影字段。

### 9. 服务重启后无法续跑已有 Session：`create` 与 `open` 接线错误

在 `d391e11772` 的真实服务上重启 `apus-v1` 后，向重启前已存在的 Session 提交新 run，返回 `JsonRpcError: session "<id>" already exists"`，run 终态为 `failed`，没有任何回合执行。

错误来自持久层 [session-persistence/lib/index.js:38](../packages/session/session-persistence/lib/index.js#L38) 的 `SessionAlreadyExistsError`，只在 `create` 被调用时抛出：

```
super(`session "${sessionId}" already exists`);
```

`session-persistence-jsonl` 里还有对应的拒绝逻辑（[index.js:3172](../packages/session/session-persistence-jsonl/lib/index.js#L3172)）：`refusing to materialize "<id>": a log already exists on disk (open it instead)`。这句错误文本本身就是修法：磁盘上已有日志时应当 `open`，不应 `create`。

当前调用链的错误在于，SDK 服务重启后仍以 `create` 打开已有 Session。重启后进程内的 Session 注册表为空，SDK 侧没有先尝试 `open`，直接落到持久层的 `create`，于是被上面两条检查拒绝。

影响范围与边界：

- **只影响重启后对旧 Session 的续跑。** 重启前已完成的回合与记录不受影响；同一进程内对同一 Session 连续提交 run 正常。
- **不影响记忆内容本身。** 重启后 `acc-a-1796008489` 的日志仍有 194 条记录、9 条 `continuum/memory-record`，用户原话与 execution 记录都可读。无限记忆要求的“重启后记录从日志 fold 恢复”成立。
- **不是新一轮版本引入的回归。** 同一现象在更早的 `tp-a-20261129a` 上已出现，`fix_plan.md` 第 8.3 节记录过。本文补充的是它属于 `create`/`open` 接线错误，而不是“日志格式不兼容”或“Session 冲突”。

**本文不把它记成记忆或决策能力缺陷。** 这是服务端打开 Session 的方式问题：`open` 已有日志的分支存在，只是重启路径没有走到它。修复需要改 SDK 服务侧的调用，不涉及 Continuum 或 System3 的任何判定逻辑。

## 四、完整开启后的共同差距

### 1. 单次注入有预算，历史中的记忆会跨步骤累积

1,673 个主模型请求中，1,640 个带 Continuum 记忆；这 1,640 个请求全部同时在记忆之外携带原始任务，1,607 个携带多条历史 Continuum 消息。累计出现 54,100 条 Continuum 消息，各次请求中的记忆正文字符合计约 143,923,804。该字符数是跨请求的重复内容累计，不是 token 数，也不是唯一存储量。

直接样例包括：`ks-solver-cpp` 的 `seq=57` 同时携带原始任务和一条 2,259 字符的记忆摘录；`cumulative-layout-shift` 的 `seq=2900` 有 327 条消息，其中 103 条是记忆，记忆正文约 674,589 字符；`ctr-optimization` 单请求最多有 107 条记忆消息。

当前源码只对本批 claimed 消息去重：[agent.ts](../packages/core/agent-loop/src/agent.ts) 把 `inbox.claim(...)` 的结果传给 `agent/pre-step`，[context.ts](../packages/context/continuum/src/context.ts) 的 `freshnessFacts()` 只在这批 `pre_step_messages` 上做完整记录正文子串匹配。原任务或旧召回即使已在模型历史中，只要不在本批 claimed 消息里，仍可能再次注入。

真实 Jev 服务不会改变这个调用关系。Reflex 上下文可以在真实判断成功时有界隐藏部分旧片段，但不能改变 Continuum 的追加行为，也不能保证净 token 或时延下降。

### 2. 自动写入执行事实，不等于自动维护一致任务状态

1,877 个执行准入候选中只有 52 个被接收；只有 11 条轨迹写入执行事实：03、06、08、09、14、15、22、23、30、31、33，其余 22 条只保存初始任务。52 条执行记录中只有 45 个不同 ID 实际进入召回。初始任务被注入 1,601 次，执行事实记录被重复引用 1,208 次；引用次数不等于不同事实数量。

`cumulative-layout-shift` 的 `seq=2898` 同时召回“6 pending、1 in progress、1 completed”和“0 pending、0 in progress、8 completed”，两条都是 active 记录。真实 Jev 可以在给定候选中判断准入和相关性，但不会自动知道哪条业务状态应取代另一条，也不会自行建立完整的状态修正链。

产品参考配置仍有 `maxCandidates=8`、`maxPool=200`、`maxExcerptBytes=2048`、`maxTotalBytes=8192`，见 [cordis.patch.yml](../packages/experimental/continuum-jev/cordis.patch.yml)。“无限记忆”不是无限上下文、无损摘录或无限磁盘。

### 3. 真实 Jev 只能判断现有输入，不能创造候选和能力

即使真实 Jev 服务完全可用：空技能目录仍无技能可选，不相关候选仍应弃权，`unsure`、超时和服务失败仍是合法回退；入口路由只能选择已配置且合法、健康的候选，不能创造 API 额度、并发、图像输入或搜索权限；运行中读图失败不等于入口路由会在运行中升级模态；输出折叠只处理工具结果中的重复行块，不限制主模型 reasoning；完成审查最多拒绝 2 次，失败回退为 complete，而且本批没有 Goal 完成调用。

### 4. 外部资源和单次输出预算仍会直接终止任务

全量工具结果中有 26 个 `isError=true`：14 个图像模态错误，涉及 01、06、14、18、23、25、26、27；4 个 web search 401，涉及 24、26、29、30；1 个无可用沙箱错误，位于 01。

01、02、03、04 最终遇到 403 `token_daily_budget_exceeded`；06 出现 11 次 429 `key_concurrency_limit_exceeded`，不是每日额度 403。14、15、16、20 都在单次回答中达到 32,768 输出 token。现有监督不是单回答输出 token 的可靠硬门禁，输出折叠也不处理 assistant 输出。

### 5. 自检通过与官方正确性之间仍缺独立验收

多条未通过轨迹有自检通过、文件结构合法、门户受理、同种子复现或自建代理指标达标，但这些只覆盖模型自己选择的检查项。真实 Jev 和 Continuum 不会自动获得官方隐藏样本、领域语义、FreeCAD 官方几何要求、浏览器安全 oracle、genuine-user 标签或完整匿名化与 source map 策略判定。因此不能把“自检通过”写成“官方应当通过”。

## 五、可以合理期待的改善范围

在真实 Jev 服务、配置和触发条件都满足后，合理预期只包括：

1. 部分重复错误、停滞或无效探索可能得到提醒或干预；
2. Reflex 可能减少部分旧工具结果和历史片段进入请求，但受判断、候选和字符预算限制，也有额外调用成本；
3. 入口路由和技能选择可以在已有合法候选中应用真实判断，但空候选、不相关候选和合法弃权不会消失；
4. 执行事实可以继续通过准入进入记忆，但不会自动完成全历史去重或业务状态修正。

这些可能性不能换算成已证实的分数提升、token 节省或时延下降。

## 六、33 条逐案对照

下表“注入”指非空 Continuum 记忆注入。除 22、23 外，技能候选均为空；所有案例都没有 Goal 完成审查触发点。涉及 Jev 路由、技能、任务卡、Reflex、语义监督或完成审查的“可能改善”，都以该路径实际触发真实 Jev 服务、返回明确判断并允许应用为前提。

| # 案例与结果 | 直接日志事实 | 完整开启后的判断 |
|---|---|---|
| 01 `freecad-platform-drawing`；error；未通过 | 注入 65 次；`seq=34` 图像不支持，`1282` 无沙箱，`1808` 每日额度耗尽 | 真实 Jev 路由还需要另一个合法、健康且能力匹配的候选才可能有帮助；不能创造视觉、沙箱或额度。官方失分范围未知。 |
| 02 `coq-block-bound`；error；缺分 | 注入 37 次；`seq=1034` 每日额度耗尽 | 真实 Jev、记忆和监督都不能恢复额度；没有最终解答可供评价。 |
| 03 `biped-contact-dynamics`；error；未通过 | 2 条记录、38 次注入；`seq=1071` 每日额度耗尽 | 已运行的记忆没有阻止外部终止；完整开启也不能补充额度。官方检查项未知。 |
| 04 `interleaved-vigenere`；error；缺分 | 注入 82 次；82 次成功模型响应后，`seq=2248` 每日额度耗尽 | 没有证据表明遗忘原任务；真实 Jev 不能恢复额度，也不能评价密码答案质量。 |
| 05 `vf2-speedup-networkx`；completed；通过 | 63 次注入全是初始任务；单请求最多 63 条记忆、约 142,317 字符 | 真实 Jev 驱动的 Reflex 可能减少部分历史呈现，但无实测净收益；没有已观察到的正确性缺口，也不能把通过归因于记忆。 |
| 06 `vba-userform-port`；error；缺分 | 3 条记录、61 次注入；`172/175` 图像失败；两段共 11 次并发 429 | 重复错误提醒最多减少无效尝试；不能赋予视觉或提高并发上限。 |
| 07 `ontology-kg-querying`；completed；未通过 | 注入 67 次；`1517` edit 失败、`1567` 重试；`1838` 自检 non-bnode 缺失为 0 | 一次编辑错误达不到重复监督条件；non-bnode 和查询行数检查不能证明 blank-node 语义正确。 |
| 08 `live-database-cutover`；completed；未通过 | 8 条记录、79 次注入；97 次工具调用无工具级错误；`2063` 报 `TOTAL_MISMATCH 0` | 真实 Jev 任务卡只能再次强调要求，Reflex 可能改善历史开销；没有并发迁移、外部等价和 p95 延迟验收器。 |
| 09 `cumulative-layout-shift`；completed；缺分 | 7 条记录、103 次注入；`2898` 同时召回新旧冲突状态；`2900` 有 103 条记忆 | 真实 Jev 不会自动修正状态取代关系；Reflex 只能条件性缓解历史呈现。多次测得 CLS 0 也不能替代缺失评分。 |
| 10 `cargo-flight-dispatch`；cancelled；未通过 | 注入 2 次；`96` 尚无最终回答，`102` 为 `aborted/user` | 外部取消原因未记录；不能声称真实 Jev、预取或监督能够避免取消。 |
| 11 `sound-change-cascade`；completed；未通过 | 注入 75 次；`2038` 的 78 条规则在 780/780 训练对上匹配，含完整字符串替换规则 | 真实 Jev 任务卡不能提供新的规则归纳算法；训练集拟合不证明未见样本泛化。 |
| 12 `session-window-debug`；completed；未通过 | 注入 18 次；`216/220` 编辑顺序错误；多轮自测失败后修改参数或断言，随后 ALL OK | 监督可提示失败循环，但不能判断每次断言修改是否错误；自建 ALL OK 不覆盖隐藏语义。 |
| 13 `roy-polymorph-cn`；completed；未通过 | 注入 26 次；`614/698` 拟合，`641–725` 检查 CSV，`747` 给六个答案 | 真实 Jev 没有独立物理或数值判定能力；具体哪项答案错误未知。 |
| 14 `retro-console-soc`；max-tokens；未通过 | 3 条记录、23 次注入；`606` 图像失败；`714` 单次输出 32,768 token、107,551 字符 reasoning | 真实 Jev 不能提供运行中视觉升级；输出折叠和步骤间监督不能可靠限制这段单回答。 |
| 15 `production-planning`；max-tokens；未通过 | 3 条记录、16 次注入；`487` 单次输出 32,768 token、99,329 字符 reasoning | 真实 Jev 不能保证主模型在预算内结束推理并形成计划；换模型或加预算不属于本次反事实。 |
| 16 `photonic-waveguide-routing`；max-tokens；未通过 | 注入 3 次；`109` 单次输出 32,768 token、106,212 字符 reasoning | 记忆没有旧上下文可恢复；真实 Jev 完成审查无触发点，单回答输出缺口仍保留。 |
| 17 `mvcc-lsm-compaction`；completed；通过 | 注入 10 次；`119` 编辑被拒后，`145` 读取、`179` 成功编辑；`258` 回归与 crash reproducer 通过 | 预取可能减少少量文件探索，但任务仅 13 次工具调用；没有可确认的正确性差距，也不能归因于记忆或 Jev。 |
| 18 `music-harmony`；completed；未通过 | 注入 56 次；`196` 无法读取乐谱图片；`1518/1521` 自写结构检查通过 | 单次图像错误未达到重复提醒条件；真实 Jev 不能补看图片或替代完整音乐和声规则。 |
| 19 `lake-temp-glm`；completed；缺分 | 注入 91 次；`2462–2465` 验证 checkpoint；`2487` 报可见数据 RMSE 0.264°C | 真实 Jev 不能补出隐藏日期泛化验证；缺分，不能归为通过或未通过。 |
| 20 `ks-solver-cpp`；max-tokens；未通过 | 仅 1 条初始记忆；`57` 同时携带原文和其摘录，并输出 32,768 token、118,588 字符 reasoning | 当前去重缺口直接可见；真实 Jev 不能自动完成数学推导，也不能保证进入实现和验证。 |
| 21 `html-js-filter`；completed；未通过 | 注入 51 次；`1338/1341` 自写 64 条 XSS／良性 HTML 检查，failures 0 | 真实 Jev 自检判断不是独立浏览器安全 oracle；规划中的注入防护不能算现有能力。 |
| 22 `intrastat-meldung`；completed；未通过 | 11 条记录、50 次注入；13 个技能候选但弃权；`1611` 门户接受且 memo schema 有效 | 真实 Jev 也不能强迫不合适候选变成可选；门户受理不等于每项申报业务判断正确。 |
| 23 `heat-pump-warranty`；completed；未通过 | 10 条记录、52 次注入；`409/412/415/418` 四次图像失败；13 个 APUS 开发类候选被合理弃权 | 重复错误监督可提醒停止；真实 Jev 不能恢复图片内容，也不能逐项核算理赔规则。 |
| 24 `gsea-proteomics`；completed；未通过 | 注入 51 次；`450` 搜索 401；后续验证文件结构及同种子复现 | 真实 Jev 不能修复搜索认证；结构可解析和复现性不证明统计结果正确。 |
| 25 `glycan-ms2-elucidation`；completed；未通过 | 注入 43 次；`439/442` 图像失败，`464` 改用 XML/OCR，`1193` 最终回答 | 过程提醒可能减少重复失败；真实 Jev 不能赋予图像能力。图片失败是否导致官方未通过未知。 |
| 26 `freecad-spring-clip`；completed；未通过 | 注入 67 次；`94` 搜索 401，`1578/1581` 图像失败；`1743` 几何、参数和不变量自检通过 | 已有 ASCII 和 FreeCAD 检查；真实 Jev 不能修复认证、恢复视觉或替代官方拓扑验收。 |
| 27 `freecad-impeller`；completed；未通过 | 注入 57 次；`773` 图像失败，`1258` 编辑顺序错误；后续检查形状、体积、包围盒和叶片数 | 这些检查不等于全部隐藏几何和参数化要求正确；真实 Jev 没有 FreeCAD 官方验证能力。 |
| 28 `embedding-drift-monitor`；completed；通过 | 注入 49 次，全是初始任务；62 次工具调用，无工具级错误 | 没有已观察到的正确性缺口；只能推测历史折叠可能改善成本，不能声称记忆或 Jev 促成通过。 |
| 29 `foodstuff-beta-activity`；completed；未通过 | 注入 52 次；`234` 搜索 401；后续检索有 429/403/超时/404；`1481` 最终写出 `-19.99 Bq/kg` | 真实 Jev 可重述任务要求，但不能推出正确放射测量公式或修复检索。负值是否应保留需领域核算。 |
| 30 `fin-saccr-rwa`；completed；通过 | 5 条记录、52 次注入；`129` 搜索 401、`157` 抓取失败，但官方通过；最终请求有 52 条记忆 | 没有已证正确性缺口；一次通过不能归因于记忆或 Jev，搜索错误也不是必然失败原因。 |
| 31 `data-anonymization`；completed；未通过 | 9 条记录、64 次注入；`1892` 请求达 64 条记忆；同 seed 字节一致及自建探针通过 | 真实 Jev 驱动的 Reflex 可能减少历史呈现；自建探针不覆盖所有身份合并、有效日期和策略语义。 |
| 32 `ctr-optimization`；completed；未通过 | 注入 107 次；107 次工具调用无工具级错误；`2897/2919` 使用 raw、IP 过滤和 high-dwell 代理指标 | 真实 Jev 不知道官方 genuine-user 标签；代理 CTR 达标不能替代官方因果与流量判定。 |
| 33 `bun-sourcemap-leak`；completed；未通过 | 2 条记录、19 次注入；`199` 写前未读后修正；`438` 的中间 `InvalidSourceMap` 后续修改；`491` 自检通过 | 不能把已修复的中间错误当作最终缺陷；真实 Jev 没有任意运行时应用的完整验证运行时来源策略的能力。 |

## 七、待验证项与未做事项

1. **真实 Jev Provider 身份和每次判断的真实调用链。** `judged` 字段不是部署身份的独立证明。
2. **注入内容与模型输出的因果关系。** 记忆进入请求不等于模型采纳，更没有同配置重放证明分数变化。
3. **01 和 03 的评分口径。** 两条以每日额度 403 结束却记录 `resolved=false`；若评测规范禁止链路故障记 0，需要另核查评分管线，本文不把该问题改写成已证实评分缺陷。
4. **`retry_scheduled.delayMs` 缺失。** 本批 10 个 `retry_scheduled` 节点均不含该字段，需确认是投影有意省略、字段改名还是记录缺口。
5. **`no-new-facts` 是否应拆分原因。** 需要产品语义决定，不能仅凭名称偏好判成行为缺陷。
6. **查询词表和预筛应怎样调整。** 等值匹配、停用词和查询缩小会改变召回集合，必须另做准确率和回归验证；本文不把任何修法当成已验证结论。
7. **重启后续跑的修复方式。** 第三节第 9 项已定位到 `create` 与 `open` 的接线错误，但修法（在 SDK 服务侧先探测已有日志再决定 `open`，还是改持久层允许幂等 `create`）会改变服务端行为，本文不选定其一。修好后需重跑重启续跑场景验证。

本次没有修改产品代码、没有新增功能、没有调用真实 Jev 或主模型、没有做同版配置重放，也没有运行产品构建或测试。模型节点的 `totalTokens` 与 `inputTokens + outputTokens` 存在未核清的口径差异，本文不使用其聚合值换算成本；32,768 输出 token 只采用有直接一致证据的四条单次回答记录。
