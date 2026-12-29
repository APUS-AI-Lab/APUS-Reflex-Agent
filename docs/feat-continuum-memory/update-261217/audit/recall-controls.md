# 召回配置、冲突机制与证据边界

仓库的评测开启补丁采用混合检索，先让即时决策最多评 16 段，再让记忆模块尝试装入最多 8 段；**该补丁没有开启专门的写入冲突比较、按问题比较或来源日期展示**。不要把这些可选能力当成评测时已经生效。检索到注入的实际调用顺序见 [召回分析](recall.md)。

## 配置字典

下列数值按 [开启臂补丁:137–202](../../../../deploy/evaluation.patch.yml#L137-L202) 与源码声明核对。列中的「开启」是该补丁独立加载、未受其他补丁或环境覆盖时的值。对 `!!js` 指明可覆盖变量；没有运行实例读回，均非线上实测。下文中 `C` 指 [packages/context/continuum/src/service.ts](../../../../packages/context/continuum/src/service.ts)，`J` 指 [packages/experimental/continuum-jev/src/index.ts](../../../../packages/experimental/continuum-jev/src/index.ts)，`N` 指 [packages/context/continuum-normalization/src/index.ts](../../../../packages/context/continuum-normalization/src/index.ts)。行号均属本次工作树。

### 决定哪些记录可参与

| 参数与定义 | 开启时取值 | 消费者和影响 |
|---|---|---|
| `enabled`、`mode`、`sharing` | `CONTINUUM_MEMORY_ENABLED` 非 `false`，`CONTINUUM_MEMORY_MODE` 默认 `active`，`sharing=session` | C:873–927、2176–2255。按真实 Session 划分可见范围，读取授权变更会使旧读凭据失效。 |
| `userPartition`、`indexPath`、`scopes` | `CONTINUUM_MEMORY_USER_PARTITION`、`CONTINUUM_MEMORY_INDEX_PATH` 去空白；`CONTINUUM_MEMORY_SCOPES` 默认只含 `workspace` | C:379–400、1417–1486。混合模式前两者为空不能装载；没有授权范围不能启动检索。 |
| `admission`、`executionAdmission`，C:204–206 | `explicit` → `user-message`；`off` → `verified`。各受 `CONTINUUM_MEMORY_ADMISSION`、`CONTINUUM_EXECUTION_ADMISSION` 控制 | C:947–974、2598–2669。真人消息与经判定的执行记录分开；不能据此推断所有助手消息必然成为记忆。 |
| `historyReplayConcurrency`，C:258 | `CONTINUUM_HISTORY_REPLAY_CONCURRENCY` 默认 4 | 是回放判断并发，不是题目数、召回深度或已部署值。 |
| `candidatePool`、`requireSelector`，C:207–209 | `lexical` → `hybrid`，`false` → `true` | C:914–927、[context.ts:493–502](../../../../packages/context/continuum/src/context.ts#L493-L502)。选择器缺失抛错；不能用词法路径替代评测。 |
| `evidenceRecall`、`protectLexicalRecall`，C:203、254 | 均由 `false` → `true` | C:873–875、1443–1445、1593–1607。`session` 或 `scoped` 也会打开证据召回；直接窗口命中只受类别筛选保护，不保证进入最终 8 条。 |

### 决定取多少、排什么顺序

默认值见 [C:231–260](../../../../packages/context/continuum/src/service.ts#L231-L260)、[J:317–342](../../../../packages/experimental/continuum-jev/src/index.ts#L317-L342)、[N:32–39](../../../../packages/context/continuum-normalization/src/index.ts#L32-L39)。C:1593–1607 组装排序限制，J:965–990 在有调用方限制时优先用调用方的两个数量上限。

| 参数 | 默认 → 开启（同值只列一次） | 实际用途与边界 |
|---|---|---|
| C `maxPool` | 8 → 200 | 单路容量与来源分批读大小，不是九路合并总数；调高不能放宽最终评分上限。C:1354–1361。 |
| C `maxRerankCandidates`、`maxCandidates` | 8 → 16；8 | 前者是每路深度和融合后硬上限，后者是最终条数上限。须满足 `1 ≤ 最终 ≤ 重排 ≤ 16` 且重排不大于单路容量。C:394–399。 |
| C 与 J 各自的 `routeAbove` | 均为 16 | C 管九路合并后的去重数量，J 管选择器收到的池；都用严格大于。两处不是同一个变量。C 字段允许零，但 [运行时校验](../../../../packages/context/continuum/src/recall-routes.ts#L430-L448) 拒绝零。 |
| C `rrfK`、`bm25K1`、`bm25B` | 60、1.2、0.75 | 分别控制名次融合平滑、词频饱和、文长校正。前二者在混合执行时必须大于零；`bm25B` 介于 0 和 1。不要把 `bm25K1` 当成候选条数。 |
| C `maxQueryTermsPerStatement`、`queryCacheEntries` | 500、256 | [worker.py:133–141](../../../../python/continuum-normalization/src/dsh_continuum_normalization/worker.py#L133-L141) 将前者交给 SQL 变量分批（至少 8），后者限制本次读取器的逆文档频率缓存，不缓存完整跨题答案。 |
| C `maxPostingRows` | 1000 | [sqlite_reader.py:127–164](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L127-L164) 合计跨窗口倒排行，遇到第 1001 行返回未决范围。未提交检查点按用户分区查，不按本题范围查；同分区共用库时其他写入可能影响完成状态，不能据此指称跨题读到了原文。 |
| C `maxSourceSpansPerTerm` | 8 | [sqlite_reader.py:387–411](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L387-L411) 对直接路每记录的合并匹配位置限量；N:264–268 的建索引请求未传 `maxSourceSpans`，不能说写入已按此值截断。 |
| N `python`、`maxFrameBytes`、`maxGrams`、`timeoutMs` | `python3` → `CONTINUUM_RANKING_PYTHON` 或 `/workspace/.python-venv/bin/python`；4194304 字节、250000 窗口、3000 毫秒 | N:302–380。每个排序器实例只允许一个在途请求，忙时直接报错。请求体另留 256 字节，跨进程失败或超时可关闭工作进程，不是自动改用其他算法。 |
| N `untaggedLimit` | 2 | [分类补位](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L334-L345) 只用已匹配标签之后的剩余名额；不保证补两条，更不保证零词法命中有分。 |
| J `mode`、`selection`、`evidenceSelection`、`protectLexicalRecall` | `off` → `CONTINUUM_JEV_MODE` 或 `active`；`rank`；后两项由 `false` → `true` | J:963–969、1057–1073、1169–1180。开启后必须过相关性门槛；成功但空类别时可用草案正分，分类调用失败则主动模式不选。 |
| J `minRouteProbability`、`minTagProbability`、`minRelevance` | 0.5、0.5、`CONTINUUM_MIN_RELEVANCE` 或 0.7 | 问题选类、写入打标签、逐候选相关性是三种不同判断。相关性与选类达到边界即符合；提高相关性门槛可能丢掉互补证据。J:1061–1063、1169–1172、1184–1194。 |
| J `maxQueryChars`、`maxQuotedChars` | 500、600 | J:1023、1252、1302–1304。前者约束决策问题引用前缀，后者用于标签判定的正文引用，不是最终召回摘录字节数。 |
| J `timeoutMs`、`maxRequestBytes` | 2000 → 180000 毫秒；32768 → 131072 字节 | 决策服务的请求约束，包含重复问题和序列化包装；与排序进程和最终模型的限制独立。J:755–765。 |
| C `maxExcerptBytes`、`maxTotalBytes`、`historyRetainTokens` | 2048 字节、8192 字节、8192 词元 | 单摘录、完整召回消息及近期历史分别计算，不应相加为同一单位。见 [请求历史投影](../../../../packages/context/continuum/src/request-history.ts#L140-L257)。 |
| C `trace` | `false` → `true` | [context.ts:585–627](../../../../packages/context/continuum/src/context.ts#L585-L627) 区分混合库详情与传统 Session 事件；不改变候选预算。 |

[关闭臂:121–181](../../../../deploy/evaluation-cjoff.patch.yml#L121-L181) 同时停用 Jev、记忆和选择器。即使保留 `mode=active` 的默认表达式，`enabled=false` 仍使主动记忆不可用。不能将这个对照解释为只改了相关性阈值。

## 冲突比较有实现，但本补丁未启用

[配置定义 C:210–230](../../../../packages/context/continuum/src/service.ts#L210-L230) 的 `conflict.queryMode`、`writeMode` 默认 `off`，`singleWriter`、`presentation`、`isolatedHistory`、`writeFallback` 默认 `false`。`shadow` 只观察，`active` 需要独占写入、非空 `calibrationVersion` 和 `(0,1]` 内的 `minChoiceConfidence`，否则 C:852–858 启动即拒绝。若是网络比较，[J:748–759](../../../../packages/experimental/continuum-jev/src/index.ts#L748-L759) 还要求 `comparisonRemoteIds` 单独批准，默认空；普通分类和排序的远端批准不能代替。不能为提分自行开放权限。

1. **写入比较不是覆盖旧事实。** C:947–977 在记录创建、替代时观察，C:511–538 取同归属域的早期记录。独占写入且开启比较时，[conflict-writes.ts:62–173](../../../../packages/context/continuum/src/conflict-writes.ts#L62-L173) 以会话和事件序号排队，`maxPendingComparisons=32` 含在途任务，`writeConcurrency=1`，同会话串行。重号、已关闭或满队列拒收；刷新通知只释放已确认前缀，注销取消，关闭等待在途工作结束。它不是用户消息准入完成的同义词。
2. **写入比较通常只试一对。** C:540–655 以新记录正文检索至多两个旧候选，取首个正分、单一来源者；另等日志刷新并精确读回，再核对角色、文字和事件。首选因本地助手长摘录不完整或发送准备前的请求预算被拒，才可能走可选替补。[conflict.ts:62–96](../../../../packages/context/continuum/src/conflict.ts#L62-L96) 只用同会话、同范围、更早的单源记录，按稀有共词权重除以长度平方根排序；先取 `maxWriteAlternatives=2`，再要求 `minSharedRareTerms=2`，稀有阈值为 `max(1, floor(记录数 × maxRareFraction))`，默认比例 0.01。
3. **问题比较不会补出已经丢失的证据。** C:694–833 从预算内候选及已在上下文中的近期记录配对，每对至少一条入选，同源去重，按共享查询词长度之和排序，同会话按事件顺序区分左右。默认 `maxQueryPairs=3`，写入的一次处理或查询的一批共享各自 `comparisonTimeoutMs=1000` 毫秒。需从持久日志核实完整纯文本、原说话人和来源；一个记录在一次提议中至多被应用一次。截短的入选记录不能用于改序。可调整顺序或提示两者兼看、有争议、证据不足，不能借机擅删记录或扩充入选集合。
4. **关系和问题适用性分开判定。** [conflict.ts:164–274](../../../../packages/context/continuum/src/conflict.ts#L164-L274) 先判断范围，可比再判断复述、共存、更正、更新等，只有适用性步骤才发问题。已有同向唯一已提交关系可复用；独立或未知关系不作适用性选择。选项必须齐全，概率和误差不超过 0.001，结算成功后若选择置信或对应概率未过门槛、或有并列更高选项，按未知处置。`noBelow`、`yesAbove` 属于另一套 [二值概率比较函数](../../../../packages/context/continuum/src/conflict-resolution.ts#L43-L110)；在本次 `git grep -nE 'resolveRelationship|resolveForQuestion' -- 'packages/*/*/src/*.ts'` 的两个命中均为定义，C 的实际调用为 `compareAndSettle`，不应把旧阈值套到此处。
5. **比较回执不等于已经送入模型。** [conflict-store.ts:344–435](../../../../packages/context/continuum/src/conflict-store.ts#L344-L435) 在私有单写存储串行准备、封止和结算并读回验证；已存在的请求不重发。关系先写待提交主记录，核对两端引用后才提交；读取需要主记录已提交且镜像引用一致。[关系与读取:464–542](../../../../packages/context/continuum/src/conflict-store.ts#L464-L542)。打开时校验比较、关系和邻接记录，失败关闭该存储单元。应用记录只表示提议，主动模式还要确认预算、顺序、原话依赖和当前授权，见 [context.ts:755–785](../../../../packages/context/continuum/src/context.ts#L755-L785)。
6. **问“截至某时已知什么”和“事实何时有效”不同。** [conflict-cutoff.ts:9–52](../../../../packages/context/continuum/src/conflict-cutoff.ts#L9-L52) 只认一个明确截止标志和严格日期或分钟；不可判定返回 `null`，没有标志返回 `undefined`。按原话的本地陈述时间筛前缀，排除缺日期、来源不明和混合来源，绝不由此证明事实生效时间。任一比较模式为主动时，[context.ts:466–492](../../../../packages/context/continuum/src/context.ts#L466-L492) 遇到此类截止标志而走 `hybrid`，会拒绝整个步骤；因此不能直接打开比较开关就宣称解决时间题。`presentation=true` 也只尝试加一行原说话人和会话日期，并不计算发生时间。

## 非混合路径和取证限制

[旧倒排索引:32–182](../../../../packages/context/continuum/src/memory-index.ts#L32-L182) 在内存里按 ID 合并待建修订，重建时先撤旧词、更新快照，明细记录本批真正应用的修订。按小写字母、数字、下划线和连字符切词，长度须大于 1，按子串查 ID。分类后只索引正文，旧记录还含种类和范围；未决替换不能当作已核实回读。C:2250–2252 在混合路径禁用此旧索引；[policy.ts:158–165](../../../../packages/context/continuum/src/policy.ts#L158-L165) 在有授权管理时也不把本地索引当跨来源预筛依据。[l1.ts:119–177](../../../../packages/context/continuum/src/l1.ts#L119-L177) 另存分类表版本、摘要和 ID 的映射，查具体修订时可退回无版本旧条目，不会直接用别的分类版本。

[retrieval.ts:159–254](../../../../packages/context/continuum/src/retrieval.ts#L159-L254) 普通词法路径只看活动记录，以命中数和 ID 排序，启用证据模式则采用主题排序及同段补充，`all` 另把未命中项倒序附后。这个阶段可缩短摘录适配预算，和最终整条跳过不同。旧路径的 [retrieval-events.ts:54–179](../../../../packages/context/continuum/src/retrieval-events.ts#L54-L179) 可能把重复扫描尾部指向同会话前条记录；遇新轮或监控意图断开复用。顶层查询截 500 个 UTF-16 单元，多种列表限 64 条，精确数量另存。追加失败被捕获并警告，不能因事件缺失断言没有发生检索。

## 两模块内部可验证的改进

- **先处理不可达的替补和过早截断。** 在无限记忆现有融合调用处保留一个有界的正分候补序列，或先对通过授权、确实已在请求中的记录标明不占新增名额，再选 16 条。重排仍不超过 16；同一快照内最多补一个已核实的关联来源，不得伪造 BM25 分或绕过权限、类别及相关性判断。用 17 个可区分正分记录核验：含一个已呈现项时第 17 项可候补；无已呈现项或授权失效时不得随意挤占。保留 Python 排序器协议与其他消费者不变作为首选约束。
- **把零窗口补召和词法保护分开验证。** 仅在独立问题证据不足时，由即时决策为有限、同分类且有独立依据的备选陈述判断适用性；记忆模块标明非词法来源，保留原始分和位置。验证要排除变形词、同段提示、工具和近期原文的解释，并检查最终前 8 与模型正文；标签不取自题库。另用关键词相同但实体、条件或时点不同的反例检验误召，不以越过标签门替代证据判断。
- **先保护确定答案必需的短事实，再放长摘录。** 记忆模块在已有预算内保留原说话人、陈述时点、否定、单位和原文定位；即时决策对缺失的事件、比较对象、计数项分别判断。复核角色相反、相同数字不同单位、旧值在当时有效和无依据拒答等情形；展现日期不得替代事件生效判断。核验时分别记录最终请求、Agent 原答和 Judge 判决。

上述是建议，不是已经修改或验证的行为。逐行通读 `packages/context/continuum/src/` 下 `retrieval.ts`、`retrieval-events.ts`、`recall-routes.ts`、`metadata-routes.ts`、`evidence-recall.ts`、`l1.ts`、`memory-index.ts`、`request-history.ts`、`conflict.ts` 及 `conflict-cutoff`、`conflict-resolution`、`conflict-store`、`conflict-writes` 四份 TypeScript 实现，共 13 份、3501 行。另通读 `sharing.ts`、N、`evidence-selection.ts` 和排序进程的 `ngrams.py`、`ranking.py`、`sqlite_reader.py`、`worker.py`；其余调用方按文中引用段落核对。未读取线上凭据，未运行产品、模型或正式评测。
