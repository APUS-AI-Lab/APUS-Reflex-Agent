# 无限记忆如何找出与问题有关的原文

在开启混合检索的评测配置中，连续词组和单个主题词走不同路径。**分类标签相同，不足以让毫无共同词组的记忆在 Python 分类路得到排名；但单词和同段线索仍可能通过 TypeScript 的来源补充进入候选。** 所以不能只看标签、只看两个词连续命中，或只看候选编号，就断言该题召回成功或失败。

以下定位相对 [APUS 工作树](../../../../)。[评测配置](../../../../deploy/evaluation.patch.yml#L137-L176)选用混合检索、当前会话共享范围、来源补充和词组保护。这里只分析该配置按源码生效时的行为，不代表部署实例使用了同版代码。索引写入与参数详见[存储与参数](index-store.md)。

## 逐题分析时怎样判断词组命中

1. **先确定文本。** [service.ts:1417–1503](../../../../packages/context/continuum/src/service.ts#L1417-L1503) 读取许可范围和索引版本。当开启 `evidenceRecall` 或启用了相应访问控制，传入当前会话的获准记忆投影。[recall-routes.ts:88–103、180–194](../../../../packages/context/continuum/src/recall-routes.ts#L88-L103) 在此条件下两次检索都用 `searchSubject(query)`：删除开头符合日期时间格式的单行标题、各行开头的问题及答案标签并去除首尾空白，若为空回退原文。正文里的日期不删；入库对象是 `record.content`，不是整个 Session，也不在 Python 写入时剥离时间标题。未传入投影时两次检索均用原始查询。
2. **再按相同规则切词。** [ngrams.py:12–104](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ngrams.py#L12-L104) 按字素做 Unicode 兼容分解 NFKD，重新按字素组合 NFC，再做 `casefold`，位置保留原文 UTF-16 半开区间。拉丁字母、组合标记及数字组成连续单词；标点和空白分隔单词但不切断词组，所以 `don't` 分成 `don` 和 `t`，句号、换行也能跨越。汉字、日文假名、韩文按符合脚本条件的字符连续取窗，遇标点空白断开。脚本切换或不符合规则的符号也会切断；不把所有语言都当英文词序列。
3. **取七种长度。** 每个连续片段分别取长度 2、3、4、5、6、7、8 的全部重叠窗口。英文用空格连接，东亚文字直接连接。该路不去停用词，不提取词根，不做同义改写，不用向量相似度。单个英文词不能独立构成窗口。无预算截断时，只需检查有无相同二元组就能判断有没有任意长度的词组匹配；正向匹配不等于最终有排名。用简单英文正则近似时须标明与 Unicode 实现的差异。
4. **核对读取是否完整。** [worker.py:96–141](../../../../python/continuum-normalization/src/dsh_continuum_normalization/worker.py#L96-L141) 将同长度、同文本窗口去重用于查库，但保留原始查询的重复次数用于打分。`recallNgrams` 是现有窗口的去重结果，不是新增语义扩展。[sqlite_reader.py:96–180](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L96-L180) 按分区、算法、授权作用域、活跃版本取数。每次请求七路共用 1,000 行倒排记录预算，顺序由短窗到长窗；每行对应某个窗口词与某个记忆版本，不按词频重复计数。数据库实际返回第 1,001 行时整份草稿标为 `unsettled`，不是保留前 1,000 行继续正常注入。按词排序分批查询，单批 SQL 内没有显式排序，不能据源码指定最后读到哪条。
5. **逐路评分。** [ranking.py:107–149](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ranking.py#L107-L149) 与 [sqlite_reader.py:196–207、384–413](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L384-L413) 用授权语料的全部活跃记录数 N 和当前窗长的平均窗口数 A；同长度不同词分别计算。每个匹配词的贡献为 `查询出现次数 × ln(1+(N−含该词记录数+0.5)/(含该词记录数+0.5)) × 词频 × (k1+1)/(词频+k1×(1−b+b×该记录窗口数/A))`，相加得该路分数。默认 `k1=1.2`、`b=0.75`。分数相同并列并跳号，再按记录 ID、版本稳定排列。单路按条数留前 200，直接路每条记录每种窗长最多回传前 8 个去重原文位置，不影响词频得分。

## 为什么没有词组也可能送到选择器

**来源补充可以跨过连续词组这一关。** [evidence-recall.ts:13–102](../../../../packages/context/continuum/src/evidence-recall.ts#L13-L102) 和 [memory-index.ts:164–174](../../../../packages/context/continuum/src/memory-index.ts#L164-L174) 将问题转小写，保留字母、数字、下划线与连字符，去重并去掉长度不足 2 的项；去掉指定英文功能词后若为空则仍用原词。补充连字符成分、有限的复数与时态变体、连续大写开头词构成的首字母缩写。拉丁文本匹配整个词或连字符成分，另有受限的复数匹配；含规则指定的非拉丁字符时可匹配子串。单词来源补充不是任意英文子串搜索，也不等于理解同义词。

[rankEvidence:163–321](../../../../packages/context/continuum/src/evidence-recall.ts#L163-L321) 按题目是否涉及钱款、时长、计数等，优先选择出现实际支付、明确时长或亲身发生事件等线索的句子。否定、设想、疑问等影响加分，并非统一删除。随后比较命中词稀有度之和 `Σ ln(1+命中记录总数/该词命中记录数)`、原词命中数、已有分数、用户一手来源标志及 ID。相同作用域、种类、正文、来源角色及陈述时间的重复记录后移；对有事件加分且分值相同的记录，优先覆盖不同来源段。

[withSourcePeers:104–161](../../../../packages/context/continuum/src/evidence-recall.ts#L104-L161) 从直接匹配中取每个来源组第一条为起点。起点和补充项须为只有一条用户来源、时间元数据吻合的事实，且记忆域、Session、来源会话段一致、消息位置不同。它们还要共享非查询词、非指定功能词、长度大于 2 且含字母的线索。先比起点排名，再比共同线索数量、消息距离；每个起点最多补一条。计数类问句先放全部直接命中再放补充，其余交替插入。**这一补充并不能直接找回同段助手回答。**

[supplementMetadata:99–147](../../../../packages/context/continuum/src/recall-routes.ts#L99-L147) 只在草稿已就绪、有当前会话 ID 和获准投影时使用。先放已核验的回读，再交替放原元数据路和来源补充项，按 ID 与版本去重，用 `1/(rrfK+次序)` 重排这一路，限 200。它不伪造七路词组命中。回读还要求步骤大于 1、单一用户来源、摘录与正文逐字对应、SQLite 来源存在且快照未变（[service.ts:1447–1468](../../../../packages/context/continuum/src/service.ts#L1447-L1468)）。普通来源补充没有这次逐条回读检查，但后续投影仍查版本和来源。

## 为什么标签命中仍然可能没有分数

- [sqlite_reader.py:209–266、268–345](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L209-L345) 按组并集取来源条件；`recentBy` 按时间或事件序号倒序并限制每组数量。分类路取相同分类版本、相同摘要值、标签完整且存在标签交集的活跃版本；按入库创建时间而非问题所问时点倒序，最多 200 条；剩余位置最多补 2 条缺少可比非空标签的记录。这里的“补”只表示列入候选编号。
- [sqlite_reader.py:347–368、414–466](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L347-L368) 的 `_internal_route` 只在这些编号中取已有七路词组分数，再按名次融合。因此**即使标签准确，和问题完全没有共同窗口的记录也不能仅靠分类获得该路正分**。`candidateKeys` 包含未排名者；首轮元数据候选也不能被当成最终入选。[recall-routes.ts:177–224](../../../../packages/context/continuum/src/recall-routes.ts#L177-L224) 第二次查询只取分类路的有分行、预算丢弃和未就绪信息，不保留第二次候选全集或未排名清单。
- [applyL1Gate:318–378](../../../../packages/context/continuum/src/recall-routes.ts#L318-L378) 统计九路实际有行的不同记录版本，**超过** 16 才触发分类筛选。触发且无可用类别时整套选择不活跃；有可用类别时，配置保护所有直接词组路命中，即使是常见虚词组合。其余记录仅在有同分类版本、完整非空标签且无交集时排除。边界内未触发仍要截断排名。任一草稿未就绪则不生成融合候选；不能据此推断主模型一定答错，近期历史或其他合法路径仍可能有证据。

**有一种例外不能漏算。** [评测侧 Jev 配置](../../../../deploy/evaluation.patch.yml#L179-L192) 同时启用词组保护和证据选择。[selectContinuumMemory:965–1078、1094–1100、1138–1140](../../../../packages/experimental/continuum-jev/src/index.ts#L965-L1140) 在分类请求成功但没有类别达到阈值时，直接保留正分草稿并排序，不调用上述九路融合和分类筛选；此处正分也可来自命中主题词的来源补充，不止七路词组。超过 16 条时仍会重新选出打分池。即使草稿未就绪，该分支也没有通过 `completeHybridRecall` 检查未就绪状态；不能一概说所有未就绪都使整个回答无法获得记忆。相反，分类请求失败并非分类成功但结果为空：前者在评测默认主动模式下返回空选择。

## 融合、重排和最终可见是三道不同的关

[ranking.py:53–104](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ranking.py#L53-L104) 遵循并列名次，按 `1/(60+路内名次)` 求和。**一路所有分数相同，包括只有一条时，如果某条记录还在其他路出现，那么这一路不给该记录贡献。** 多个恒分路反复出现的记录可能合计为零。[recall-routes.ts:227–254、450–477](../../../../packages/context/continuum/src/recall-routes.ts#L227-L254) 在有获准投影、存在直接路且所有路只指向同一记录版本时，特判只交第一条直接路计分一次。该特判不用于 Python 内部的分类或元数据融合。

每路先按前 16 个名次深度保留并列；[worker.py:144–174](../../../../python/continuum-normalization/src/dsh_continuum_normalization/worker.py#L144-L174) 再按融合名次和 ID 截前 16 **条**。生产 Python 返回值已截断，因此 TypeScript 中要求 `ordered.length > k1` 的回读提位和依赖 `plan.capacityDrops.length > 0` 的冲突对端补位，不能仅靠放宽后续筛选生效（[service.ts:1523–1556](../../../../packages/context/continuum/src/service.ts#L1523-L1556)）。Python 已丢弃项在 `unranked`，不在返回的 `fusedCases` 内。

[recall-routes.ts:391–425](../../../../packages/context/continuum/src/recall-routes.ts#L391-L425) 只投影可解析的准确活跃版本，以有贡献路中排名最好的首个来源片段作摘录锚点。后续还要经过 [context.ts:677–819](../../../../packages/context/continuum/src/context.ts#L677-L819) 的重复剔除、选择器判定、分数资格、前 8 条及渲染总字节预算。把第 16 名或某个命中词直接解释成模型看到了答案，会高估效果。

## 真实输入示例：问的是等待时长，不是是否获批

[001be529.json](../../../../../../../Data/ContinueMemory/longmemeval/cases/001be529.json) 问 “How long did I wait for the decision on my asylum application?”。来源 `answer_530960c1` 第 4 号消息（从 0 起）有 “my asylum application” 和 “Over a year of uncertainty”。如果用户原文按该版本入库，查询与记录有共同二、三元组，具备直接匹配条件。相邻助手也有 “your asylum application” 和获批信息，但这段话本身不等于实际等待时长。提交该题的充分证据须保留 “Over a year”，不能把“获批”或“等了一年”当作等价答案。这是原文与源码的条件判断，不是一次运行记录。
