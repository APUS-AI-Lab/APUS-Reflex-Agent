# 正确历史怎样进入回答请求

按仓库内的评测开启配置，**同类标签不能单独把一条与问题完全没有连续词组重合的历史送入回答模型**。这条历史仍可能靠单词变形、同段用户陈述、工具回读或近期原文到达模型。反过来，直接匹配、进入前 16 条、选择器选中、写入召回消息、出现在最终请求，是五个不同结论。

本文核对 [APUS-Reflex-Agent 工作树](../../../../) `801d735d6add374ed4cee91f9c5d224ab80fdfd0` 加未提交变更，包括未跟踪的 [evidence-recall.ts](../../../../packages/context/continuum/src/evidence-recall.ts) 和 [sharing.ts](../../../../packages/context/continuum/src/sharing.ts)。以下为静态源码事实及标明条件的推断，不是容器配置读回或实测命中。另见 [配置、冲突与核对范围](recall-controls.md)。

## 先确定本题能读什么、用什么检索

1. 评测开启补丁指定会话隔离、混合检索、证据召回和强制选择器。[service.ts:873–927](../../../../packages/context/continuum/src/service.ts#L873-L927) 在有 Agent 服务时注册步骤前的检索；没有既有请求历史服务才安装自己的投影器。隔离时 [sharing.ts:108–147](../../../../packages/context/continuum/src/sharing.ts#L108-L147) 按基础范围、分区、受众和 Session 标识生成 6 个主题范围；不能把同一 `workspace` 名称当成可跨题查询。还要确认实际每题采用独立 Session。指向别的 Session 的原始历史工具调用会被拒绝。
2. [context.ts:440–499](../../../../packages/context/continuum/src/context.ts#L440-L499) 先等其他步骤前监听器和已有准入工作。下游拒绝、没有查询、服务不可用、读凭据无效等不做本次注入；要求选择器却未挂载时抛错，不能当普通零命中。[查询组合:1097–1181](../../../../packages/context/continuum/src/context.ts#L1097-L1181) 优先本批最新真人输入，其次当前消息投影里的最新真人输入，再取目标或最新非用户文本。文本块按换行连接、去首尾空白；旧召回不是新的真人问题。
3. [service.ts:1417–1503](../../../../packages/context/continuum/src/service.ts#L1417-L1503) 固定本次授权范围、用户分区、算法和已提交的 SQLite 快照版本。混合索引不存在且返回 `not-found` 时不给出草案；其他错误继续抛出。草案和补分类两次读取必须使用相同快照。按记录 ID 与修订号从 SQLite 回查来源，核对在线事件或持久化日志、记录状态、权限和附件证据；找不到、修订不同或读取失败的记录不能作为已验证候选。[来源回查:1348–1415](../../../../packages/context/continuum/src/service.ts#L1348-L1415)。
4. 有授权记录集合时，[searchSubject:13–18](../../../../packages/context/continuum/src/evidence-recall.ts#L13-L18) 从检索文本去掉格式匹配的首行日期和各行起始的问答标签；问题正文中的日期仍保留，去完为空则用原文。原问题仍供决策使用。元数据条件由原查询另行构造。

## 九路并不是九种独立的语义理解

| 路径 | 怎样获得候选 | 不能证明什么 |
|---|---|---|
| 七个直接窗口 | 拉丁文字按连续 2 至 8 个词、中日韩文字按连续 2 至 8 个字生成窗口。兼容分解、重组并折叠大小写；保留原文 UTF-16 位置。拉丁词间普通标点和空白不截断序列。每个窗口长度独立按 BM25 排序，结合查询词频、文档词频、稀有程度和记录长度。见 [ngrams.py:32–131](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ngrams.py#L32-L131)、[ranking.py:107–149](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ranking.py#L107-L149)。 | 只重合一个孤立单词不能产生直接窗口分；重合 “did I” 等泛用词组也不等于事实相关。 |
| 元数据 | [metadata-routes.ts:33–157](../../../../packages/context/continuum/src/metadata-routes.ts#L33-L157) 把决策、任务、上一轮或步骤、最近、会话、来源、日期等识别为并集。大部分是中文固定表达，另有 `root session` 和 ISO 日期。纯日期按 UTC 整日，时间戳须带偏移，多日期取极值间隔；无法解析的不作排除。SQLite 先按条件取键，再在这些键上合并七路窗口分。[sqlite_reader.py:209–266](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L209-L266) | `2023/05/30`、英文相对日期不是该 ISO 条件。SQL 取 `s.time`，而写入传的是 [原事件的 time](../../../../packages/context/continuum/src/service.ts#L2127-L2159)，不能自行认作事实发生或生效时间。命中元数据键也不一定有正分。 |
| 一级分类（L1） | 查询类别与记录标签须同分类版本、同摘要，标签取交集；完整标记的记录按创建时间从新到旧限量，空位才补最近的不可比较或无标签记录。然后依据窗口分做内部融合。[sqlite_reader.py:268–368](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L268-L368)、[生成分类路:430–465](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L430-L465)。 | 分类能缩小竞争集合或帮助低排名的有分记录，不能给零窗口重合的记录凭空增加词法分。入选标签集合不等于已有 L1 排名。 |

**元数据路还有一条独立补充来源。** [recall-routes.ts:88–147](../../../../packages/context/continuum/src/recall-routes.ts#L88-L147) 在快照无未决范围、有本会话授权记录时，先放已核实的回读，再交替加入原元数据结果和本地证据匹配结果，按记录版本去重，用插入名次重设分数并截至每路上限。这里能补充零窗口命中，归因时不能算作 L1 补召。

- [evidence-recall.ts:24–102](../../../../packages/context/continuum/src/evidence-recall.ts#L24-L102) 去常用功能词，处理连字符、部分单复数、过去式、进行时和首字母缩写。拉丁词逐词或按连字符组件匹配，非拉丁词可用子串；命中按首个符合的原文词定位。这不是通用同义改写。
- [证据排序:163–321](../../../../packages/context/continuum/src/evidence-recall.ts#L163-L321) 按提问特征优先金额、时长或已发生事件，再比较命中词稀有度、原词数、分数、是否第一手用户陈述及 ID。计数题在同等事件质量下推迟同组重复观察；完全相同的记录签名后移，不删除。计划、疑问和否定主要影响加分，不能当作统一排除。
- [同段补召:104–161](../../../../packages/context/continuum/src/evidence-recall.ts#L104-L161) 只把单一来源、带匹配时间来源、角色为用户的 `fact` 作为组内线索，组由记忆归属域、Session、历史段序号决定。同组取首个种子；另一条不同位置的陈述还需共享查询词和功能词以外、长度大于 2 且含字母的词。每个种子至多补一条，重合多且近的优先；计数问法放在全部直接命中之后，其他问法穿插。它不能直接把同段助手答复补进来。

## 排名到注入之间的四次取舍

**第一，分清分类成功、空结果和失败。** [选择器:1020–1100](../../../../packages/experimental/continuum-jev/src/index.ts#L1020-L1100) 有分类身份和扩展回调就尝试分类，不要求候选超过 16。开启保护且分类成功但没有选中任何类别时，跳过九路融合，保留草案正分项并排序。这里的正分还可能来自含命中词的元数据路，不能都叫直接窗口命中。若分类调用失败且开启证据选择，主动模式不选任何记录；这与分类成功但空集不同。

**第二，类别筛选不等于最终保送。** 有类别时，[recall-routes.ts:160–260](../../../../packages/context/continuum/src/recall-routes.ts#L160-L260) 对相同快照补 L1。九路按记录和版本去重后，只有总数严格大于 `routeAbove` 才触发 [类别筛选:318–379](../../../../packages/context/continuum/src/recall-routes.ts#L318-L379)。在评测开启配置中，任一直接窗口命中都不因类别不交而删；缺标签、不完整或分类版本不同也不删。不受保护且有可比完整标签、与所选类别无交集才从所有路删除。若真正进入这段筛选却无可用类别、或融合前出现未决范围，完成计划不激活。不能把这条规则机械套用到前述空类别旁路。

每路只取有限正分，按竞争名次截至 16，同分同名次；合并用各路名次倒数相加，默认单路贡献是 `1/(60+名次)`。一路全部同分时，多路出现的记录不从该路重复获益；只有一个共同直接命中且有授权集合时，调用方专门只保留一次贡献。[单路截断:450–476](../../../../packages/context/continuum/src/recall-routes.ts#L450-L476)、[融合:53–96](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ranking.py#L53-L96)。

**第三，最早的硬截断发生在排序进程。** [worker.py:144–174](../../../../python/continuum-normalization/src/dsh_continuum_normalization/worker.py#L144-L174) 按 `maxRerankCandidates` 直接裁掉尾部；[调用方:284–292](../../../../packages/context/continuum-normalization/src/index.ts#L284-L292) 将同一限制传入。因而在这个同版组合中，返回的正分列表至多 16 条，[后续处理:245–260](../../../../packages/context/continuum/src/recall-routes.ts#L245-L260) 的 `ordered.length > k1` 不成立、`capacityDrops` 为空，[service.ts:1526–1552](../../../../packages/context/continuum/src/service.ts#L1526-L1552) 依赖此数组的关联替补也不能启动。这不否定早先在元数据路加入回读的能力。排名进程另用 `unranked` 报告被排除键，满额时甚至会把未贡献的键也标为预算排除，不能仅按此字段定位根因。

[context.ts:551–576、677–703](../../../../packages/context/continuum/src/context.ts#L551-L703) 对草案、融合后候选分别去掉请求中已有原文的项。比较的是用户角色可见文本中是否原样包含完整的记录正文，区分大小写；主动模式不拿将被替换的旧召回作证明。[比较规则:1590–1674](../../../../packages/context/continuum/src/context.ts#L1590-L1674)。因此，融合后腾出的名额不能自动从第 17 位回填；原文已在近期上下文则可能仍能答对。

**第四，即时决策与主模型拿到的是有长度上限的原文摘录，不一定是完整记录。** [retrieval.ts:351–423](../../../../packages/context/continuum/src/retrieval.ts#L351-L423) 用原文 UTF-16 位置确定锚点，按 UTF-8 字节取连续片段，先给前文约三分之一空间，接近结尾时往前补，无锚点则取前缀。长助手记录可能已经在 [service.ts:3035–3050](../../../../packages/context/continuum/src/service.ts#L3035-L3050) 经 2048 个 UTF-16 单元的首尾保留（可用长度约 2:1），丢掉中段，再受单摘录字节上限约束。这两次截取的单位、时机和丢失内容均不同。

[即时决策打分:1138–1180](../../../../packages/experimental/continuum-jev/src/index.ts#L1138-L1180) 把各原文片段和问题分别绑定，在 `rank` 下仍因 `evidenceSelection=true` 要求相关概率达到门槛。合格项超 8 条时，[互补选择:81–112](../../../../packages/experimental/continuum-jev/src/evidence-selection.ts#L81-L112) 首选最高分，再用相关度乘以「1＋新增查询词数－与已选项的最大词集重叠比」选下一条。它没有证明答案所有分项已齐。只有送评分池超过 16 时才会先尝试推迟改述和副本；正常已裁到 16 的融合路径未获这种补位。

[context.ts:736–820](../../../../packages/context/continuum/src/context.ts#L736-L820) 再按 [逐候选评分凭据:1326–1348](../../../../packages/context/continuum/src/context.ts#L1326-L1348) 校验，未结算、未评分、无对应答案或分数无效的记录不能进入主动选择。按所选顺序去重取至多 8 条后，[总字节预算:291–335](../../../../packages/context/continuum/src/retrieval.ts#L291-L335) 计算标题、标识、修订号、来源、截断信息、分隔符及正文，放不下整条就跳过，仍尝试后续短条目。可选来源提示只用余量。4 条恰好 2048 字节的摘录加标题即超过 8192 字节，故最多放下其中 3 条；这是边界示例，不是每题固定只有 3 条。

## 最终可见性和补检能力

[注入消息:1717–1722](../../../../packages/context/continuum/src/context.ts#L1717-L1722) 是来源 `continuum-memory` 的用户角色消息，含记录 ID 与呈现文本，不是新的真人陈述。步骤前返回了消息不等于模型看到了它。

- [request-history.ts:111–191](../../../../packages/context/continuum/src/request-history.ts#L111-L191) 主动模式禁止摘要压缩，保留系统和开发者消息、当前轮真人输入、匹配的当前目标、含任务段的最新运行上下文及获准的最新召回。非主动模式若启用证据召回则去掉记忆消息，其余原样返回。开启与关闭两臂可能拿到不同长度原文，正确率之差不能单独归因于检索算法。
- [近期历史:192–257](../../../../packages/context/continuum/src/request-history.ts#L192-L257) 从后往前按独立词元预算保留消息，完整工具调用和结果成组；超额即停，不再寻找更短的更早消息。丢弃不完整组，当前输入之后完全相同的成功只读历史调用对去重。若召回与本轮步骤不符、授权过期或所依赖的真人原话已被裁掉，撤下整条最新召回；历史日志不改。
- [context.ts:503–514](../../../../packages/context/continuum/src/context.ts#L503-L514) 第 2 步起有条件解析同一问题后的成功 `history_search`、`history_read`；[核验:854–937](../../../../packages/context/continuum/src/context.ts#L854-L937) 检查会话、事件、搜索偏移和原话，排除检查点及助手记录，混合路径再验 SQLite 版本和来源。相邻步骤可把仍有效的回读与旧摘录前移，至少保留一位竞争空间，不跳过重新评分。[优先序:966–997](../../../../packages/context/continuum/src/context.ts#L966-L997)。这是消费已有工具结果，不证明 Agent 会主动发起补检。
- [Agent 最终装配:848–868](../../../../packages/core/agent-loop/src/agent.ts#L848-L868) 在最新请求上下文确定后再次投影；已知总窗口不足时输入估计加输出预留会在 [发送前报错](../../../../packages/context/continuum/src/request-history.ts#L126-L138)，未知窗口不能据此确认放得下。发送调用见 [agent.ts:562–582](../../../../packages/core/agent-loop/src/agent.ts#L562-L582)。

## 怎样逐题查证

以 `001be529` 为例，题面询问庇护申请等待多久。检索主题去掉首行日期及问答标签后，`asylum application` 可作为连续两词信号；`over a year` 中的 `a` 不在时长正则的数字及数词范围内，不能靠这段表达本身获得时长加分。既不能因为出现了关键词就报召回成功，也不能因为没有该加分就报失败。要核实包含等待时长的陈述本身是否被保留、其摘录是否还含限定词 `over`，以及原文是否来自与申请有关的那次决定；只答约一年可能损失“超过”的限定。此处用题面和参考语义解释分支，不是运行或 Judge 结果。

核对同版轨迹时应按 Session、轮、步骤和 `recallId` 对齐：混合检索走 [context.ts:585–620](../../../../packages/context/continuum/src/context.ts#L585-L620) 写 SQLite 详情，不能只搜传统 Session 的 `continuum/memory-injected`。再用 [终态决策:1242–1278](../../../../packages/context/continuum/src/context.ts#L1242-L1278) 的消息 ID 和所选摘录范围，对照调用模型前的最终 `continuum/history-projection` 与实际发出的文本。投影也用于步骤前去重，不能误取同一步第一次投影。另查近期原文和工具结果；有正确答案不证明记忆注入有因果贡献。
