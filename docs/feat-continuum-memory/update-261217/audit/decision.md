# 即时决策怎样影响回答

**按本地评测开启配置，Jev 决定哪些记忆值得送给回答模型，但不替模型答题，也不逐题核验最终答案。** 它可在词面检索之外按分类补找记忆，随后逐条判断片段是否相关。它没有在这条路径上核对“合在一起是否足够”，也不因证据不足自动再查一次。主模型仍可主动查本题历史；能用这个工具不等于它一定会用。

本页以 [APUS-Reflex-Agent](../../../../) 当前工作树为准，版本、阅读范围和详细参数见[决策配置与证据索引](decision-parameters.md)。以下路径均从该项目根目录起算。判据来自源码和配置；不代表已加载到评测实例，也不是某题的实测判分。

## 1. 先分清谁做决定

| 负责方 | 输入、动作和结果 | 源码依据 |
|---|---|---|
| Jev 通用服务 | 接收状态和一组封闭问题，选服务提供者，返回概率或失败原因。没有直接读写记忆库或向用户回复的权限。 | [packages/experimental/apus-dsh-jev-plugin/src/index.ts:301-308](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L301-L308)、[330-434](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L330-L434) |
| 记忆决策适配器 | 根据原文、问题或候选片段构造判断题；向记忆模块注册分类、选择和证据比较接口。模式为 off 时仍提供选择器，不安装此处的准入器与历史工具。 | [packages/experimental/continuum-jev/src/index.ts:494-678](../../../../packages/experimental/continuum-jev/src/index.ts#L494-L678) |
| 无限记忆（Continuum） | 授权、读取候选、完成混合检索、复核判定与字节预算；决定有无记忆消息进入本步，再投影实际请求。 | [packages/context/continuum/src/context.ts:440-521](../../../../packages/context/continuum/src/context.ts#L440-L521)、[667-820](../../../../packages/context/continuum/src/context.ts#L667-L820)、[1326-1348](../../../../packages/context/continuum/src/context.ts#L1326-L1348)；[packages/context/continuum/src/request-history.ts:140-257](../../../../packages/context/continuum/src/request-history.ts#L140-L257) |
| System3 的其他消费者 | 并行处理技能推荐、任务要求、工作区预取和可逆的上下文精简；可影响主模型看到的材料。目标完成核验只拦截特定工具调用。 | [packages/experimental/system3/src/index.ts:379-509](../../../../packages/experimental/system3/src/index.ts#L379-L509)；[packages/experimental/system3/src/completion-review.ts:185-252](../../../../packages/experimental/system3/src/completion-review.ts#L185-L252) |

评测配置从 [deploy/evaluation.patch.yml:118-202](../../../../deploy/evaluation.patch.yml#L118-L202)、[206-321](../../../../deploy/evaluation.patch.yml#L206-L321) 装载各包的 **lib 产物**。这里的源代码判断以产物来自同一工作树、所需依赖确实装载且环境未另行覆盖为前提。[deploy/evaluation-cjoff.patch.yml:121-148](../../../../deploy/evaluation-cjoff.patch.yml#L121-L148)、[175-182](../../../../deploy/evaluation-cjoff.patch.yml#L175-L182)、[198-220](../../../../deploy/evaluation-cjoff.patch.yml#L198-L220) 同时关闭 Jev 和记忆，并把选择器设成 off；System3 行仍在。两臂差异既涉及召回，又涉及历史裁剪、历史工具和前置决策，不能把准确率差直接解释为某一种检索算法的贡献。

## 2. 回放时：用户原文和助手输出受到不同的保护

用户消息按 `user-message` 路径先尝试保存或恢复，随后才取该记录做分类。`classifyStoredMessage` 指定 `preserveRecord:true`，成功分类即便没有标签也能保留已写的原文；分类失败或记录被替换时不会提交这次标签。回放按窗口并行判定、按来源次序提交，经 `appendMemoryIndexEvent` 后更新标签投影并排入混合索引恢复。已存在同写入编号且带分类身份的标签，有跳过判定的分支。**不能从没有分类标签推出原文没有保存，也不能从写入完成推出混合索引已可查。** 见 [packages/context/continuum/src/service.ts:1012-1167](../../../../packages/context/continuum/src/service.ts#L1012-L1167)、[packages/experimental/continuum-jev/src/index.ts:578-617](../../../../packages/experimental/continuum-jev/src/index.ts#L578-L617)、[1269-1288](../../../../packages/experimental/continuum-jev/src/index.ts#L1269-L1288)。

执行事实不同：`executionAdmission:verified` 还要求步骤中实际产出了可判定候选。候选发布后，`judgeExecution` 用“已执行输出”口径问每个标签，active 模式只留有标签且有真实判定的候选；未判定的回退结果不作为执行事实。恢复时还核对写入编号、批序号、规模、候选顺序和分类版本，优先复用已判定回执，未决请求要能核对。**历史助手曾经给过的建议，不必然被当作已经核实的执行事实。** 见 [packages/context/continuum/src/service.ts:1169-1263](../../../../packages/context/continuum/src/service.ts#L1169-L1263)；[packages/experimental/continuum-jev/src/index.ts:618-664](../../../../packages/experimental/continuum-jev/src/index.ts#L618-L664)、[1195-1289](../../../../packages/experimental/continuum-jev/src/index.ts#L1195-L1289)、[1353-1369](../../../../packages/experimental/continuum-jev/src/index.ts#L1353-L1369)。

评测缺省分类表启用 25 类。单条消息逐类判断是否提供可复用事实、偏好、决定、需求或约束；用户的单纯提问通常不算，执行输出要求有证据的结论，明确排除猜测和拟议步骤。每类看同一消息的有限摘录，长文一般取前 400 和后 200 个 UTF-16 码元，中段可能不可见；界面属性类有单独的控件抽样规则。分数达到 0.5 的类别被选中，写入时还补已启用的父类。代码见 [packages/experimental/continuum-jev/src/index.ts:1245-1331](../../../../packages/experimental/continuum-jev/src/index.ts#L1245-L1331)、[1353-1369](../../../../packages/experimental/continuum-jev/src/index.ts#L1353-L1369)，分类版本验证见 [packages/experimental/continuum-jev/src/taxonomy.ts:46-98](../../../../packages/experimental/continuum-jev/src/taxonomy.ts#L46-L98)。

## 3. 提问时：从分类补召回到最终入选

1. **等待并限定范围。** 预处理先等待本 Agent 的待定准入，获取当前读权限；强制选择器或混合检索缺相应服务会抛错，不悄悄换成纯词面检索。检索后剔除本次已经可见的重复内容，因而“本次没有再次注入”不等于“主模型没看到”。见 [packages/context/continuum/src/context.ts:440-521](../../../../packages/context/continuum/src/context.ts#L440-L521)、[550-577](../../../../packages/context/continuum/src/context.ts#L550-L577)。
2. **问需要哪些类别。** 能执行分类扩展且有分类版本时，即使初始池为空或不超过 16 条，也会询问各类别；旧式单池另有大于 16 的门槛。问题一般只取前 500 个 UTF-16 码元。每类概率达到 0.5 才入选。命中后通过回调返回同一轮混合检索的去重、过滤、融合候选，不再叠加一次旧式单池过滤。见 [packages/experimental/continuum-jev/src/index.ts:963-987](../../../../packages/experimental/continuum-jev/src/index.ts#L963-L987)、[1020-1138](../../../../packages/experimental/continuum-jev/src/index.ts#L1020-L1138)、[packages/context/continuum/src/context.ts:677-731](../../../../packages/context/continuum/src/context.ts#L677-L731)。
3. **分清空分类与调用失败。** 分类成功但没有类别，在开启词面保护时保留初始正分项，混合模式按分数降序送判；此分支跳过融合。分类调用失败则不同：评测开启 `evidenceSelection`，此时直接返回空选择，不能挪用正分项。用分数保护的是候选资格，绝非免判通行。相邻反例见 [packages/experimental/continuum-jev/tests/index.spec.ts:403-449](../../../../packages/experimental/continuum-jev/tests/index.spec.ts#L403-L449)（只读测试源码，未执行）。
4. **最多判 16 条。** 若池子超限，先延后原文副本和同类的规范化复述；只有原前列因此空出位置时，才优先补能覆盖问题遗漏词项的候选。前 16 条各不相同且未被识别为复述时，第 17 条即使是唯一缺失事件也不会自动替补。去重不删除原始记录。见 [packages/experimental/continuum-jev/src/evidence-selection.ts:9-72](../../../../packages/experimental/continuum-jev/src/evidence-selection.ts#L9-L72)。
5. **逐条评分。** 每题仅提供受限问题、候选序号表和自身片段，不给另外 15 条原文联合判断。提示要求同主体、同条件，区分计划和已完成行动，也接受部分证据、同义词及纠正。排序分数相同保留原次序。评测虽写 `selection:rank`，但同时开启 `evidenceSelection:true`，因此仍要达到缺省 0.7 分。见 [packages/experimental/continuum-jev/src/index.ts:1138-1181](../../../../packages/experimental/continuum-jev/src/index.ts#L1138-L1181)、[1340-1351](../../../../packages/experimental/continuum-jev/src/index.ts#L1340-L1351)。
6. **互补选择不等于完整覆盖。** 合格项不超过 8 条就按分数全选；超过时先选最高分，再以“相关分 ×（1＋新增问题词或数字个数－与任一已选片段的最大词集交并比）”贪心选取。只比较文本和数字，不能证明两个同额支出是同一笔、两份经历分属不同人，或已找到全部事件。而且最终互补函数使用 `termsOf(query)`，不同于预筛的 `topicTerms`，日期头仍可能参与互补计算。见 [packages/experimental/continuum-jev/src/evidence-selection.ts:9-18](../../../../packages/experimental/continuum-jev/src/evidence-selection.ts#L9-L18)、[81-111](../../../../packages/experimental/continuum-jev/src/evidence-selection.ts#L81-L111)。
7. **模型收到的可能少于 8 条。** 消费方再校验 active、已完成、确为 Jev、候选与题号一一绑定、分数合法且过线，去重、核对当前候选、限制数量和完整渲染字节。结果为空则本步不追加记忆。否则加入消息列表，待实际请求投影再验证对应回合、步骤、读权限和必要来源；已过期的旧召回不能顶替这一步。见 [packages/context/continuum/src/context.ts:736-820](../../../../packages/context/continuum/src/context.ts#L736-L820)、[1326-1348](../../../../packages/context/continuum/src/context.ts#L1326-L1348)、[packages/context/continuum/src/request-history.ts:174-257](../../../../packages/context/continuum/src/request-history.ts#L174-L257)。

## 4. 有哪些补救路径，哪些并不存在

**主模型可以主动查本题历史。** 适配器在非 off 且 Jev 启用、相关服务可用时安装 `history_search`、`history_read` 和相应系统提示。前者按不分大小写的字面字符串查可读原文，后者能读事件或压缩检查点，不要求原文事先成为记忆记录。搜索工具本身有跨会话参数，但本配置 `sharing:session` 另在工具执行前拒绝其他会话。见 [packages/experimental/continuum-jev/src/index.ts:665-677](../../../../packages/experimental/continuum-jev/src/index.ts#L665-L677)、[packages/session-query/tool-history-recall/src/index.ts:27-168](../../../../packages/session-query/tool-history-recall/src/index.ts#L27-L168)、[364-403](../../../../packages/session-query/tool-history-recall/src/index.ts#L364-L403)、[packages/session-query/tool-history-recall/src/transcript.ts:80-119](../../../../packages/session-query/tool-history-recall/src/transcript.ts#L80-L119)、[packages/context/continuum/src/service.ts:873-885](../../../../packages/context/continuum/src/service.ts#L873-L885)。

下一步可把查到的本会话用户原文提到前面，但要求在同一最新用户输入之后、工具调用与成功结果配对、非检查点、来源事件与正文或命中偏移可验，且记录仍在授权范围。助手原文可以由工具直接返回，却不能借这条“用户消息优先”路径冒充用户事实。前一步的候选复用也要同轮相邻步骤、同问题、同读取者和同版本；最多占待判上限减一，仍须重新判断。见 [packages/context/continuum/src/context.ts:503-514](../../../../packages/context/continuum/src/context.ts#L503-L514)、[568-576](../../../../packages/context/continuum/src/context.ts#L568-L576)、[851-996](../../../../packages/context/continuum/src/context.ts#L851-L996)。这些条件构成**被动利用已有回读**，不是选择器主动调用搜索。

**已有的冲突比较并未默认开启。** 适配器能依次判断范围、事实关系和针对当前问题的取舍，区分纠正、真实变更、共存、未决和信息不足。默认配置的读写比较均为 off；网络提供者还须单独获得 `comparisonRemoteIds` 许可，普通分类授权不能代替。active 需要单写者、校准版本及置信下限；遇到要求限制历史范围的有效截止条件，混合路径也可能直接拒绝该步骤。不能把打开一个开关当作已解决时序问题。见 [packages/experimental/continuum-jev/src/index.ts:734-760](../../../../packages/experimental/continuum-jev/src/index.ts#L734-L760)、[816-903](../../../../packages/experimental/continuum-jev/src/index.ts#L816-L903)、[packages/context/continuum/src/service.ts:210-230](../../../../packages/context/continuum/src/service.ts#L210-L230)、[849-863](../../../../packages/context/continuum/src/service.ts#L849-L863)、[923-927](../../../../packages/context/continuum/src/service.ts#L923-L927)、[packages/context/continuum/src/context.ts:466-492](../../../../packages/context/continuum/src/context.ts#L466-L492)。

**System3 不是最终答案核验器。** 它对 `update_goal(action=complete)` 的特定顶层调用才核验目标，依据是工具执行记录而非普通回答。它还能恢复同一会话内自己隐藏的段落，但不能据此恢复所有因记忆投影预算而未发送的历史。技能意图分类的 `retrieval` 只作为分类结果记录，技能选择器本身并不据此发起记忆补查。见 [packages/experimental/system3/src/completion-review.ts:128-142](../../../../packages/experimental/system3/src/completion-review.ts#L128-L142)、[185-252](../../../../packages/experimental/system3/src/completion-review.ts#L185-L252)、[packages/experimental/system3/src/reflex-context.ts:223-322](../../../../packages/experimental/system3/src/reflex-context.ts#L223-L322)、[343-393](../../../../packages/experimental/system3/src/reflex-context.ts#L343-L393)、[packages/experimental/system3/src/skill-selection.ts:176-234](../../../../packages/experimental/system3/src/skill-selection.ts#L176-L234)。

## 5. 真实题目与受限改进方向

题目 [001be529](../../../../../../../Data/ContinueMemory/longmemeval/cases/001be529.json) 的 `messages[422]`（从零起算，原会话 `answer_530960c1`，`turn_index=4`）先谈找房工具，后说申请获批前等待了 “Over a year”。原文长 327 个英文字符，按当前分类上限可完整引用。问题问等待时长，不是获批日期；若同一主体和 “Over a year” 一起送达，证据足以支持回答“一年多”。仅找房相关片段或“已获批”不足。此处未实测标签、入选次序、模型请求和判分。

| 限定在两模块内的建议（未实施） | 反例与验收方式 |
|---|---|
| 在记忆候选和 Jev 适配器内部记录问题所需的主体、属性、时点、说话人和待齐的证据组。复用现有授权、回读验证和选择器；当首批只覆盖部分要求时，在剩余时间和候选预算内补查一次缺项，重新绑定评分与回执。 | 双事件只有一条时触发；单事实已齐时不重复查询。无授权、被取消、类别请求失败、读者或版本变化时禁止补查。比较最终上下文而不只看候选数。 |
| 截取片段时保留来源和关键邻句；助手建议与已执行事实分开表达，不为提高召回而把建议当用户经历。对跨期变化，先验证现有比较路径适用性，未获网络比较授权时不外发。 | “建议买两件”不能变成“已买两件”；两次同额支出不能因措辞近似合并；旧时点问题不能按最新消息覆盖。 |
| 在原有可追溯的记忆消息中明确呈现已覆盖、互相冲突和没有证据的部分，不接管主模型，也不改全局提示、判分程序或 Judge。 | 核对拒答题不因相似对象而生成肯定事实；反例为明确有据的题，不能把路由故障或证据欠召概括为“原历史没有答案”。 |

真正验证时，应按同一 `writeId` 核对候选、准入和索引，再按同一 `recallId`、回合和步骤核对分类、`questionBindings`、分数、`selectedIds`、最终注入、`continuum/history-projection` 保留的消息和实际模型输入。另查工具读回、最终文本和原始判决。`prepared` 仅证明提出请求，`rankedIds` 还含未评分和被过滤的候选，均不可拿作成功召回的凭证。
