# 历史如何进入无限记忆，何时才能用于回答

按当前评测开启侧的配置，**用户原话先存后分类，助手原话先经即时决策筛选、再截取首尾入库**。即使 SDK 允许发出最新问题，也不能据此断言全部助手原话、分类标签和答案证据已经可检索。原始会话日志、可检索的记忆记录和回答模型看到的历史是三份不同的对象。

本页说明源码事实与成立条件，不是线上运行记录。根目录为 `/home/Project/Harness/APUS-Reflex-Agent`，基于 `feat/continuum-conflict-v4` 的 `801d735d6add374ed4cee91f9c5d224ab80fdfd0` 加当时工作树。下文无额外目录的文件均以 `packages/context/continuum/src/` 为基准；SDK 指 `packages/sdk/server/src/`。另见[参数、旁路和逐行阅读清单](write-reference.md)。

## 1. 一道题的多段历史进入同一个原生会话

[SDK history.ts:195–251](../../../../packages/sdk/server/src/history.ts#L195-L251) 遍历有序消息；遇到下一个用户输入时关闭前一轮，最后再关闭末轮。每轮只有一个步骤，首轮另写空系统消息。用户保留 `source.kind=user`，助手使用 `imported-history`、`unknown` 作为提供方与模型名，[消息工厂:264–275](../../../../packages/llm/llm/src/message.ts#L264-L275) 给它 `kind=model`。这条路径不重新生成历史答案，不执行历史工具。源会话段数、原生轮数和记忆记录数不必相等。

[SDK server.ts:1330–1447](../../../../packages/sdk/server/src/server.ts#L1330-L1447) 先写回放意图并从存储读回。首次回放、记忆处于 active、用户准入为 `user-message`、执行准入为 `verified`、并发上限至少 2，而且准入服务同时实现用户分类与执行判断时，走整轮准入。否则可走常规消息观察路径；已有历史前缀还会在补写后按意图序号补核准入。条件见 [service.ts:1012–1072](../../../../packages/context/continuum/src/service.ts#L1012-L1072)。

- **整轮路径**：[SDK history.ts:365–426](../../../../packages/sdk/server/src/history.ts#L365-L426) 每次交一轮给 `admitReplayedHistory`，等该轮准入和检查点完成再交下一轮。服务在写源事件期间暂时阻止实时准入监听器重复处理，按 `afterSeq + 1` 截取源窗口。用户批次先创建记录、并行分类、按源顺序提交标签；执行判断可与用户分类重叠，执行记录等用户准入完成后按窗口顺序提交。详见 [service.ts:1074–1302](../../../../packages/context/continuum/src/service.ts#L1074-L1302)。单轮一问一答时，调大并发上限并不会同时开启多轮或多个会话。
- **常规路径**：[service.ts:929–983](../../../../packages/context/continuum/src/service.ts#L929-L983) 观察 `session/event`，用户写入延至微任务，以免重入 `Session.append`；步骤开始记下窗口与取消信号，步骤结束进入该 Agent 的串行队列。另一个兼容入口 [SDK server.ts:2375–2419](../../../../packages/sdk/server/src/server.ts#L2375-L2419) 在构造时传种子，因构造不发实时事件，单独补调历史准入。不能把种子导入等同于逐轮检查点路径。
- **时间**：仅在 active 且调用方传入 `historyTimeline` 时，[SDK history.ts:22–181、297–330](../../../../packages/sdk/server/src/history.ts#L22-L181) 核消息摘要、分段连续性、遗漏位置和日期，再按消息 ID 将原会话序号、原消息位置、角色、会话陈述时间映射到实际事件序号。服务临时绑定查表函数，回放结束释放；自动准入记录可带 `sourceTimes`（service.ts:503–509、835–838、2633–2639、2904–2907；SDK server.ts:1407–1412、1587–1589）。无表时这里不从正文猜时间。会话陈述时间不是事实生效时间；[原生事件:779–786](../../../../packages/core/session/src/index.ts#L779-L786) 和 [索引来源:2127–2160](../../../../packages/context/continuum/src/service.ts#L2127-L2160) 用的是写入时钟及事件时间，两者不能替换题目发生日期。

## 2. 同一轮的用户与助手走不同的写入规则

### 用户原话先保存，标签后补

[service.ts:2830–2952](../../../../packages/context/continuum/src/service.ts#L2830-L2952) 和 [persistence.ts:753–758](../../../../packages/context/continuum/src/persistence.ts#L753-L758) 只接受真正的用户来源；工具输出、运行时上下文及以用户角色注入的记忆均不能冒充用户原话。按顺序用换行连接纯文本块、去掉首尾空白，不作语义抽取、按句去重或长度裁剪。空文本、缺首个作用域或没有匹配 Agent 会跳过。以 `会话ID:源事件序号` 建单条事实，重复 ID 进入恢复或已存在分支；两个不同序号的相同句子并不会因此合并。

先追加空标签 `memory-index`（`unjudged`），再记录本次写入结果。用户分类通过即时决策的 `preserveRecord=true` 路径：分类失败或未命中标签不删除原记录。有效结果另记分类体系版本、摘要和判断序号，并独立投影到混合索引。回放提交见 service.ts:1117–1167；实时提交见 service.ts:2936–2968；桥接见 [continuum-jev/src/index.ts:579–590](../../../../packages/experimental/continuum-jev/src/index.ts#L579-L590)。因此 `l1Status=added` 可能只证明最早那条空标签事件已追加。

### 助手输出先过任务事实判断，还会经过三种不同的长度限制

[service.ts:2387–2425、2469–2698](../../../../packages/context/continuum/src/service.ts#L2469-L2698) 仅在功能启用、执行准入为 `verified` 时处理闭合步骤。无作用域、无判定服务、取消、过期或判定抛错均不产生该次新记录。历史查询工具结果经 [service.ts:3138–3158](../../../../packages/context/continuum/src/service.ts#L3138-L3158) 核匹配后不重新写成新事实。

| 作用位置 | 实际行为 | 对回答的影响 |
|---|---|---|
| [persistence.ts:862–893](../../../../packages/context/continuum/src/persistence.ts#L862-L893) | 每闭合步骤最多提供 32 条非空助手或工具文本；排除中断助手消息；每条最多取前 16,384 个 UTF-16 代码单元。超过条数时另记未检查序号。 | 超过前缀的尾文根本没有进入本次判断候选。 |
| [continuum-jev/src/index.ts:1245–1325](../../../../packages/experimental/continuum-jev/src/index.ts#L1245-L1325) | 一般分类默认只引用首 400、尾 200 个代码单元，中间加省略标记；界面属性标签可改取中段界面行。标签概率 ≥ 0.5 入选，子类可带父类；active 下助手没有命中任何标签就不准入。 | 回答所需的项目可能在判断器看不到的中部，即使别的内容足以让该消息入库。 |
| [service.ts:3035–3050](../../../../packages/context/continuum/src/service.ts#L3035-L3050) | 对已准入的候选，≤2,048 原样保存；超过则保留前 1,348 和后 674 个代码单元，中间插入 26 个单元的标记，必要时避开代理对边界。 | 索引正文是这个首尾摘录，尾部相对于候选而非无限长的源消息。写入候选的 `truncated=false` 仍可能在本步丢掉中间事实。 |

后续召回的 `maxExcerptBytes=2048` 是另一个 **UTF-8 字节** 上限，不是上述字符限制。可检索记录 ID 为 `会话ID:execution:步骤结束序号:候选ID`，候选 ID 是原消息序号。保存来源引用不代表会自动从日志复原被省略的正文。

默认分类文件 [l1-memory-tags-interface-children.json:244](../../../../packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json#L244) 使用 `user-and-task`。该策略对执行输出要求是已验证、可复用的任务事实，例如约束、复现、根因、实际变更或测试结果，明确排除猜测与拟议步骤（[判定提示:1353–1369](../../../../packages/experimental/continuum-jev/src/index.ts#L1353-L1369)）。过去助手给出的书单、建议等并不天然符合这个问题。**这是静态发现的筛选风险，不是每条建议都会被拒绝的实测结论。**

[桥接:621–663](../../../../packages/experimental/continuum-jev/src/index.ts#L621-L663) 对首次执行的非 `judged` 结果跳过该批；恢复已有候选时同类结果会抛错。首次跳过后名单中缺失的项会被服务记为 `judge-rejected`（service.ts:2604–2609）；单看这个理由分不出确实判否和决策未完成，必须一并核对 `continuum/memory-admission` 的阶段、结果和失败原因。这里的准入判断不等于对最终答案判分的 Benchmark Judge。

## 3. 写入、落盘和可检索之间有三个独立确认点

1. **内存记录。** [records.ts:112–202](../../../../packages/context/continuum/src/records.ts#L112-L202) 用不可变记录和版本检查维护 Map，初始版本 1。显式替换操作要求旧条目有效、版本相符、新 ID 未用、作用域相同；旧条目加版本并退役，新条目另从 1 开始。停用保留来源。普通新陈述使用新的源 ID，不自动替换旧陈述。记录来源、附件提取依据、每个来源的时间与角色由 records.ts:204–294 校验和冻结。
2. **会话事实。** [service.ts:1685–1767](../../../../packages/context/continuum/src/service.ts#L1685-L1767) 先改 Map，再追加 `continuum/memory-record`，后者失败不会回滚 Map。候选、结果及决策日志的追加还可以单独告警失败（persistence.ts:895–1006）。[Session.append:751–809](../../../../packages/core/session/src/index.ts#L751-L809) 是内存日志快照和事件通知。JSONL 后端 [storage.ts:534–566](../../../../packages/session/session-persistence-jsonl/src/storage.ts#L534-L566) 把实时消息排队，收到刷新时排空并刷新对应写句柄。`appendStatus=accepted` 本身不是重新打开会话可读的证明。
3. **派生索引。** [service.ts:1770–1930](../../../../packages/context/continuum/src/service.ts#L1770-L1930) 记录排队事件，按 Agent 串接操作。正文通过 `indexDocument` 产生词项贡献，SQLite `enqueue` 提交，核对返回的 ID 与版本，再追加 `memory-index-rebuilt`。标签使用单独的 `applyTags` 事务；它必须指向已存在的记录版本，先删除同版本旧标签再插入（[bm25-store.ts:742–773](../../../../packages/context/continuum/src/bm25-store.ts#L742-L773)）。部分错误只告警，队列完成不代表每个操作都成功。`pendingRecords` 是该服务共用的待处理计数，不能作单题缺失数。

[SDK server.ts:1985–2046](../../../../packages/sdk/server/src/server.ts#L1985-L2046) 等待分发记录和该 Agent 的 `whenSettled`，先固定确认范围再刷新，写 `session/flushed.throughSeq` 后再刷新一次。每轮进度和末尾都等待；[SDK server.ts:1474–1589](../../../../packages/sdk/server/src/server.ts#L1474-L1589) 从存储读回，核对最后轮末与索引事件是否在刷新范围内、候选及执行窗口覆盖、失败和缺证，追加回放回执并读回比对。提问前还要过 [SDK server.ts:1633、1757–1806](../../../../packages/sdk/server/src/server.ts#L1757-L1806) 的门禁。

**为什么 `canPrompt=true` 仍可能答错？** 合法的 `rejected` 不算失败；索引确认按记录 ID 集合比较 `create` 与 `appliedRecords`，不按正文、标签、分类体系及版本分别读回数据库。正文成功、标签投影异步失败但无其他错误时，回执仍可能允许提问。若正文从未确认、仅有排队事件则应为 `pending`，不放行。门禁对成功记录的可用性与本题证据是否充分回答的是两个问题。

## 4. 恢复时哪些状态可以重建

- **会话恢复**：[service.ts:2217–2255](../../../../packages/context/continuum/src/service.ts#L2217-L2255) 首次为 Agent 建投影，按 [persistence.ts:1070–1168](../../../../packages/context/continuum/src/persistence.ts#L1070-L1168) 依序重放创建、替换和停用，严格比较重复记录。只有旧式无版本索引记录可在缺正文时由同一日志用户原话还原；新式标签按活跃状态、版本、域和来源匹配。恢复 Map 不等于重建 SQLite。
- **重放续接**：[SDK server.ts:1005–1088](../../../../packages/sdk/server/src/server.ts#L1005-L1088) 比对输入及配置指纹，成功回执可直接复用，不重新证明当前 SQLite 文件仍然完整。未成功时只在指定条件下恢复；SDK history.ts:341–426 逐条核前缀，只写缺失后缀。service.ts:2979–3024 利用源事件、回放 ID、候选覆盖、结果和失败记录识别已完成写入，已判拒也可算完成。
- **索引恢复**：[service.ts:2729–2827](../../../../packages/context/continuum/src/service.ts#L2729-L2827) 可复用完整的准入凭据。混合检索且未配置恢复清单时，`resumeSettledIndexes` 与 `restoreRecordIndex` 都提前返回；不能把同一份历史再提交视为自动补齐缺失索引。特别是已有成功准入、异步正文入库失败且没有 `rebuilt` 的情况，需要区分仍在等待、确实缺行和缺事件。
- **独立重建**：[service.ts:1932–2125](../../../../packages/context/continuum/src/service.ts#L1932-L2125) 校验清单、分区、来源文件摘要和日志末序号；在独立目标文件按授权活动记录重建正文、词项及有效版本标签，比较记录身份、语料计数、词频与位置并写覆盖标记。重开已有目标还要匹配清单标记。普通打开不等于走了此路径；`expectRecoveredRecords`（service.ts:404–437）也没有逐条对照标签。未执行任何重建。

## 5. 真正接入召回的入口与可行改进

[service.ts:903–928](../../../../packages/context/continuum/src/service.ts#L903-L928) 注册真正的步骤前消费者，提供当前授权、等待队列、L1 标签、混合检索和可选冲突处理。 [context.ts:440–519、679](../../../../packages/context/continuum/src/context.ts#L440-L519) 等待当前 Agent 队列、申请读票、生成混合草稿，再按分类完成融合。 [service.ts:1348–1582](../../../../packages/context/continuum/src/service.ts#L1348-L1582) 依次按 SQLite 命中键回查活动版本：活跃会话使用内存事件快照，冷会话走持久化；找不到来源、来源不可用或版本不符不换用其他版本。`resolveRecordKeys` 重建的是记忆记录，不会自动把记录正文替换成原助手全文。

例如 `001be529` 询问等待庇护申请决定的时长，若“超过一年”出现在用户原话中，这一路径保存整段用户文本，不需要 Jev 先批准事实。回答时仍需找到**那次申请**的时长，不能把回放入库时间拿来计算。相反，若题目问过去助手列表的中间一项，先核执行准入结果和截取区间，再查近期历史或工具是否直接提供该项。 [context.ts:854–937](../../../../packages/context/continuum/src/context.ts#L854-L937) 的后续步骤工具命中提权只接受同会话真实用户原文；这不禁止模型直接阅读工具结果。[request-history.ts:192–256](../../../../packages/context/continuum/src/request-history.ts#L192-L256) 还独立保留预算内的近期历史；查到原话与通过长期记忆找到原话须分开归因。

仅建议改动无限记忆和即时决策，以下未实施，不能据此预报得分：

1. **先区分助手陈述与工具事实。** 在 `scanExecutionWindow`、`admitStepFacts` 和 Jev `judgeExecution` 中从已核实的源类型传递角色；历史助手给出的明确列表、推荐、步骤可以作为“助手曾说过什么”的证据，不当成用户已经采纳的事实。保留工具回读排除与权限。对照同一建议、用户否认采纳、中断输出和判定不可用四种情况；不能让未完成的判断静默变成有效拒绝。
2. **让长消息中部也能被发现。** 在准入前按原文区间有界分段，分段携带同一源序号和原文位置，按段建立可查词项；读回后按原文核角色、版本与区间，重叠段按来源归并。只在召回后按命中位置截显示窗口，保留单条与总字节预算。仅扩大显示预算无法找回写入时已删除的词。验证中段唯一事实、末端超过 16,384 的事实、跨段否定和多字节边界；旧记录没有位置时不能猜测位置。
3. **把“排队结束”与“哪些索引确实可用”分开。** 在 `queueHybridOperation`、`indexHybridCreate`、`indexHybridTags` 及准入结算处维护同一记录版本的正文与标签两份结果；复用 `readSources`、`readTags` 核对作用域、来源和分类版本，缺项按原身份有界补投，不重判已完成决策。用正文失败、仅标签失败、仅回执失败、重启和重复回放验证。遵守现有 Session 事件与 SDK 合同；若需要改变外部放行规则，另列为授权边界，不在此方案内修改。
