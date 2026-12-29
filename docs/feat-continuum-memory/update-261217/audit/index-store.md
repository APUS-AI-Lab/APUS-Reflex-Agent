# 记忆从入库到可检索的条件与参数

**Session 已记录、SQLite 已提交、标签可用、回答模型看到了所需原文，是四件不同的事。** 用户消息可以成为完整文本记录；通过准入的助手或工具消息超过长度上限时，只把首尾写入该记忆正文。索引按记忆正文建窗口，不会自动补上被省略的中段。匹配规则见[检索与排序](index-search.md)。

## 事实在哪儿，索引又存什么

- [service.ts:947–981、1012–1167](../../../../packages/context/continuum/src/service.ts#L1012-L1167) 区分实时接收与原生回放。实时用户消息延至微任务写入；受控回放写来源事件时避免重复实时准入，再按原生源事件审查。回放中先安排用户记录，分类可并发，按源顺序提交标签；满足条件时用户与执行判断可以重叠。`historyReplayConcurrency` 是判断的并发限额，不是同时写入 SQLite 的连接数。
- [service.ts:2830–2953](../../../../packages/context/continuum/src/service.ts#L2830-L2953) 与 [persistence.ts:753–758](../../../../packages/context/continuum/src/persistence.ts#L753-L758)：在 `user-message`、启用、有人类来源、文本非空、有作用域和匹配 Agent 时，按 Session 和事件序号建一条 `fact`。只取文本块，换行拼接、首尾去空白，不把运行时伪装为用户角色的上下文当人类输入。初始 `tags: []` 是未判断，不是分类结论；补标签另需判定成功、同一记录及有效分类版本。
- [service.ts:2626–2640、3035–3050](../../../../packages/context/continuum/src/service.ts#L3035-L3050)：通过执行准入的文本候选走 `executionRecordContent`。超过 2,048 个 UTF-16 码元时，扣除 26 个码元的省略标识后，通常保留开头 1,348 和末尾 674 个码元，遇代理对边界会再缩短。完整来源仍可由 `sourceRefs` 定位，直接索引的却是截过的正文。若答案仅在中段，不能因整条消息进了历史就将它算作已索引；还要查其他等价证据或授权原文回读。此处不是后面的 2,048 **字节**摘录预算。
- [sharing.ts:101–147](../../../../packages/context/continuum/src/sharing.ts#L101-L147) 和 [service.ts:2176–2210](../../../../packages/context/continuum/src/service.ts#L2176-L2210)：评测配置 `sharing: session` 只发当前 Session 的读取许可；同一逻辑作用域下仍以内容类别、受众、所有者区分实际键。回放即使进入 `scoped` 也有隔离分支。作用域名不能替代分区和 Session 身份，跨题应核对实际会话键，不能只看 `workspace` 文本。
- [service.ts:1693–1768、1820–1874、2127–2160](../../../../packages/context/continuum/src/service.ts#L1693-L1768)：先创建内存记录，再追加 `continuum/memory-record`，成功才尝试索引。追加失败时可能只剩内存记录，索引未尝试。按调用方式直接等待或排到当前 Agent 的任务后面；先记 `continuum/memory-index-queued`。必须有可读范围、非空正文和可定位的原始消息；核实人类用户、非中断模型助手或工具来源，记录原事件时间、序号和可用的轮次与步骤。这里的 `time` 取 `found.time`，不等同于用户说的事件发生日期。
- [continuum-normalization/src/index.ts:239–292](../../../../packages/context/continuum-normalization/src/index.ts#L239-L292) 只把记录编号、版本、正文及协议版本交给本地 Python `indexDocument`，不拼接作用域或分类。`worker.py:77–93` 调用 [ngrams.py:107–131](../../../../python/continuum-normalization/src/dsh_continuum_normalization/ngrams.py#L107-L131)，生成每个窗长的总窗口数、每个唯一窗口的频次、原文位置和未处理范围。`complete=false` 不进入正常统计。
- [bm25-schema.ts:171–342](../../../../packages/context/continuum/src/bm25-schema.ts#L171-L342) 定义十张表：分区版本、语料统计、文档版本、倒排、文档频次、写入检查点、来源、分类、查询诊断、恢复记录。没有以正文列保存整段 `record.content`，但倒排词和位置本身仍含可识别文本，不能当成匿名数据；调用方另行提供诊断载荷。

## 什么时候能查到，什么时候不能证明已经查到

1. [bm25-store.ts:182–250、522–564、594–682](../../../../packages/context/continuum/src/bm25-store.ts#L594-L682) 对每个存储实例串行排队，读也排在前序写之后。新写入以 `BEGIN IMMEDIATE` 事务同时写检查点、版本、来源、活跃统计与倒排，递增快照号并标为已提交。事务出错回滚；不完整窗口另记失败检查点后拒绝写入。队列已满、进程忙或调用超时并不必然生成同一种失败检查点。排队完成和业务写入成功不能互换。
2. [bm25-store.ts:1419–1435、684–740、973–1170](../../../../packages/context/continuum/src/bm25-store.ts#L1419-L1435) 去重键由分区、作用域、记忆种类、排序后的来源身份、正文及附件派生依据组成，不是同文就合并。重复写可返回原记录键，调用方还会核对是否为所要求的准确版本。替代或停用在事务内扣减原统计、删原倒排、原来源行和原标签；替代时另留退役审计版本。普通查询只读取活跃版本，不自动恢复问题所问时点的旧状态。
3. [service.ts:1848–1930](../../../../packages/context/continuum/src/service.ts#L1848-L1930) 在提交并核对 ID 和版本、重读统计后才追加 `continuum/memory-index-rebuilt`。分类是另一事务，`applyTags` 也会递增快照号并产生同类重建事件，故一次重建事件不能同时证明正文和标签都成功。异步任务捕获部分错误后仅告警并减少待办计数，`whenSettled()` 是等待已安排工作，不是对每条记录的肯定回执。
4. [SDK server.ts:1432–1447、1474–1568、1997–2021](../../../../packages/sdk/server/src/server.ts#L1474-L1568) 在历史回放进度和结束处等待工作并刷新 Session，重读事件后计算 `canPrompt`。`indexPersistence` 对创建、排队、重建取的是 **记录 ID 集合**，不是逐版本、逐标签、逐倒排词验证；`canPrompt` 还要求源持久、无待证索引、无失败候选和未覆盖来源、无缺项写入。明确被判拒绝的候选不等于执行失败，也不意味着其事实可查。
5. [service.ts:1348–1414、1417–1502](../../../../packages/context/continuum/src/service.ts#L1348-L1414) 从授权范围取得当前快照，初次无对应用户索引时可返回空草稿。查询按快照版本读，第二次读版本不同会拒绝，不把新旧排名混合。候选正文从活跃会话快照或持久 Session 日志重新构造，核对来源、版本、访问范围及附件；找不到来源、无法读取日志或版本不符都不能证明获得有效正文。`readSources`、`readTags` 和 Python 排名分别读数据库，不是一次跨进程长事务。
6. [service.ts:1933–2096、2757–2789](../../../../packages/context/continuum/src/service.ts#L1933-L2096) 的显式恢复在独立文件核对清单、源文件摘要、Session 覆盖序号和写入身份，重建获准活跃记录、统计、倒排和标签后写恢复标志。已有目标需匹配恢复标志并过一致性检查。未配置清单时，两个重放补索引函数对混合模式直接返回，不能据原始 Session 还在就断言丢失的 SQLite 会自动补齐。

## 索引与检索参数字典

下列 `C` 指 [packages/context/continuum/src/](../../../../packages/context/continuum/src/)，`P` 指 [python/continuum-normalization/src/dsh_continuum_normalization/](../../../../python/continuum-normalization/src/dsh_continuum_normalization/)，`N` 指 [packages/context/continuum-normalization/src/index.ts](../../../../packages/context/continuum-normalization/src/index.ts)，`E` 指 [deploy/evaluation.patch.yml:137–192](../../../../deploy/evaluation.patch.yml#L137-L192)。值按“插件默认 → 评测补丁明确覆盖”列出；没有箭头表示未在该段另设，不代表已核实运行中的环境变量、构建产物或 Python 安装版本。

| 参数与值 | 实际用途、调整影响及定位 |
|---|---|
| `candidatePool=hybrid`，`sharing=session`，`evidenceRecall=true`，`requireSelector=true`（评测） | E:152–176；C/service.ts:1417–1486、C/context.ts:493–514。需要完整检索服务和选择器，不得把缺失时的行为解释为普通词法回退。 |
| `userPartition`、`indexPath` 无缺省身份 | E:158–159 取 `CONTINUUM_MEMORY_USER_PARTITION`、`CONTINUUM_MEMORY_INDEX_PATH` 去空白后传入；C/service.ts:379–386、2099–2125。混合模式缺任一必拒绝；不同部署状态不可自行混用。 |
| `recoveryManifestPath`、`recoveryManifestSha256`、`recoveryIndexPath` 默认未设置 | C/service.ts:238–240、387–393、1933–2096。须成套提供，目标不得与当前文件同名，不宜用恢复流程覆盖现场。 |
| `journalMode=wal`、`busyTimeoutMs=5000`、内部 `lockWaitMs=5000` 毫秒 | C/bm25-schema.ts:91–157、C/bm25-store.ts:182–195、920–932。前者还可选 `delete/truncate/persist`。初始化等待和写锁不是两个叠加的重试；写前会改连接 `busy_timeout` 为内部锁等待值，C/service.ts:2109–2116 未传 `lockWaitMs`。只改前者未必能延长写锁等待。 |
| `maxPendingWrites=256`、`maxWriteBatch=1`、存储关闭 `drainMs=5000` | C/service.ts:243–244、2109–2116；C/bm25-store.ts:510–542、846–861。超限写拒绝，关闭最多等预算后关句柄；批次参数在已核主路径只有声明和默认值，不能据此推断实际合并了事务。 |
| `python=python3` → 环境指定或 `/workspace/.python-venv/bin/python` | N:33–39、302–367，E:137–140。`CONTINUUM_RANKING_PYTHON` 优先；本地子进程以 `-I -B -m dsh_continuum_normalization.worker` 加载安装包，不自动等于工作树。非本地提供者或单实例忙时拒绝，没有并发排队承诺。 |
| `maxFrameBytes=4194304`，`maxGrams=250000`，`timeoutMs=3000` 毫秒 | N:33–39、302–365；P/worker.py:177–229。请求先按 UTF-8 参数字节加 256 预检，Python 另核整帧与响应；超时含启动并关闭故障子进程。增大窗口上限仍可能碰到响应帧上限。混合模式逐文档或单次查询计窗，旧 `rank` 是查询加语料共用额度。 |
| 协议 `1`，算法 `bm25-rrf-v1`，SQLite 结构版本 `5`，应用标识 `0x4453424d` | P/worker.py:17–18、90–93；C/bm25-schema.ts:16–19、116–156、351–388。写入另核 Unicode 和 `regex` 版本。新建后重开可从数据库取版本；N:364–365 握手只查协议，P/sqlite_reader.py:96–110 查库中用户、算法和快照，不是按当前 Python 重新核验全部版本。 |
| `maxQueryTermsPerStatement=500`、`queryCacheEntries=256` | C/service.ts:245–246、1602–1603；P/sqlite_reader.py:83–91、113–139、196–207。分批查词和作用域；缓存满时整批清空。P/worker.py:133–141 每次存储排名新建读取器，因此不是跨题缓存。调大主要影响开销，不应当作召回数。 |
| `maxPostingRows=1000`、`maxSourceSpansPerTerm=8` | C/service.ts:252–253、1604–1605；P/sqlite_reader.py:158–164、398–413。前者超限会使正常融合不活跃；后者实际截的是直接路每条记录每种窗长合并后的来源位置。N:264–268 未向 `indexDocument` 传 `maxSourceSpans`，并非建库时每词只存 8 次。 |
| `bm25K1=1.2`、`bm25B=0.75`、`rrfK=60` | C/service.ts:249–251、1598–1601；P/ranking.py:53–96、107–149。分别调词频饱和、长度惩罚、名次权重差距。`routeWeights` 虽有类型定义，C/service.ts:1593–1608 和 P/worker.py:162–164 未带入该生产融合调用。 |
| `maxPool=8→200`、`routeAbove=16`、`maxRerankCandidates=8→16`、`maxCandidates=8` | E:160–162；C/service.ts:231–249、394–399；C/recall-routes.ts:318–378、430–448。分别是单路容量、类别筛选触发界线、重排名额和最多选入数，不能把 200 当最终条数。`routeAbove` 和 `rrfK` 配置声明容许 0，混合运行检查须为正。 |
| `untaggedLimit=2`、`protectLexicalRecall=false→true` | N:38、249–252；C/recall-routes.ts:180–194、340–365，E:157、189。前者只补入尚有余量的分类候选；后者保护直接命中不被标签排除，同时也可能保留无关词组。 |
| `maxExcerptBytes=2048`、`maxTotalBytes=8192` | C/service.ts:231–233；C/recall-routes.ts:391–425；C/context.ts:746–786。先限单条原文摘录再限整份渲染结果，8 条并非必然都放得下。增大单条预算可能挤掉后续证据。 |

## 建议限于两个功能内部，不改判分或宿主

1. **把零共同词组但同类的记录真正交给即时决策比较。** 在无限记忆自身的分类候选形成处保留已授权、同版本的无词组候选及标签依据，单列来源，不制造词组分数；由两模块的连接层在现有 16 条限额内分配复核位置，保留强直接命中。验收看最终 8 条及请求正文中能否新增正确事实，并同时排除同类不同对象，不以候选数增加取代正确率。
2. **只在一处截断，给已核验的回读和关联来源留出比较空间。** 区分“可比较的融合清单”与“交给 Jev 评分的最多 16 条”。先在有界清单里按既有授权和版本检查处理补位，再截给选择器。用第 17 条才含必要证据、无关联项、过期版本、保护项已满四种输入验证，不提高对外请求上限。
3. **长助手记录用来源定位补齐中段。** 同一记忆保留可追溯到源消息的分段位置，在检索时按命中段取有限上下文而非只索引首尾；必须区分真实内容和省略标识。检验只有中段有答案、相邻轮敏感内容不得混入，以及旧索引重建前后的兼容行为。若涉及独立归一化包修改，先由主方案界定授权；可先在无限记忆调用侧完成，不要求改宿主。
4. **把读取不全与没有证据分开。** [N:119–130](../../../../packages/context/continuum-normalization/src/index.ts#L119-L130) 当前解码未保留 Python 上报的超限窗口和词；[P:127–130](../../../../python/continuum-normalization/src/dsh_continuum_normalization/sqlite_reader.py#L127-L130) 读取未提交检查点按分区而不是授权作用域，`source_seq` 是检查点序号，不等于原 Session 事件序号。共享分区下某题失败检查点可能让另一题融合停用，这是可用性影响，不是跨题正文泄漏证据。优先由记忆调用侧区分不完整与空结果，空类别分支也明确标记；不因预算被截断就推断用户没说过。涉及额外包改动时不越界。

## 阅读与证明范围

依据本地 `801d735d6add374ed4cee91f9c5d224ab80fdfd0` 加现有改动，特别包含未跟踪的 `evidence-recall.ts`。逐行通读 C 下 `bm25-schema.ts`、`bm25-store.ts`、`bm25-types.ts`，N 和 P 下 `ngrams.py`、`ranking.py`、`sqlite_reader.py`、`worker.py`，共 8 文件 3,513 行；另通读 C 下 `evidence-recall.ts`、`memory-index.ts`、`sharing.ts`、`recall-routes.ts`。其余按所列调用段查阅，含服务、SDK、选择器、上下文、持久化与部署补丁。已查样例 `001be529` 的原文；本分册不把任何静态匹配判断作为真实索引、模型排名或 Judge 成绩。未改项目、未编译、未调用模型、未启动评测。
