# 写入配置、授权与旁路查阅表

本表区分**服务默认值、仓内评测配置和实际运行值**。前两项可查源码，运行进程加载哪份构建产物、环境覆盖和实际模型判断未验证。表中“开启”指 [deploy/evaluation.patch.yml:135–192](../../../../deploy/evaluation.patch.yml#L135-L192)；“关闭”见 [deploy/evaluation-cjoff.patch.yml:144–184](../../../../deploy/evaluation-cjoff.patch.yml#L144-L184)。未写完整路径的模块相对 [packages/context/continuum/src/](../../../../packages/context/continuum/src/)。主线结论见[历史写入与恢复](write.md)。

## 写入相关参数按实际用途查找

[service.ts:194–264](../../../../packages/context/continuum/src/service.ts#L194-L264) 定义配置模式；给定部署补丁中的字面值或环境表达式优先，未给值时才用模式默认值。开启补丁加载的是 `lib/index.js`，不持有构建与部署证据时不能把本工作树当成容器实际版本。下表的“默认”指经加载器校验、补齐字段的路径。

| 参数 | 服务默认 → 开启配置 | 谁使用、改动会影响什么 |
|---|---|---|
| `enabled`、`mode` | `false`、`off` → `CONTINUUM_MEMORY_ENABLED` 不等于字符串 `false` 时启用，`CONTINUUM_MEMORY_MODE` 缺省 `active` | service.ts:985–1005、1676–1683，policy.ts:40–45、117–140。没有 Jev 服务或设为 off 则开关无效；shadow 不是 active。变更会使旧读票失效。关闭补丁直接指定 `enabled=false`，Jev 桥 `mode=off`。 |
| `scopes` | 空数组 → `CONTINUUM_MEMORY_SCOPES` 解析为数组，缺省 `["workspace"]` | service.ts:1183、2265、2414、2840，自动写入只取第一个；空数组不会生成可写域。读取按受权集合，而非全局任意搜索。 |
| `sharing`、`projectGrant`、`taskGrant`、`sharedGrant` | `legacy` → `session`；三种额外授权均未配置 | service.ts:2176–2255、sharing.ts:102–147。开启和关闭补丁仅让本会话成为可见范围，不能通过问题文字扩大授权。 |
| `admission` | `explicit` → `CONTINUUM_MEMORY_ADMISSION` 缺省 `user-message` | service.ts:2262–2276、2830–2952。改为 `compaction` 时，用户准入取决于是否发生压缩及其选择；不是“更勤快地摘要”。 |
| `executionAdmission` | `off` → `CONTINUUM_EXECUTION_ADMISSION` 缺省 `verified` | service.ts:1178、2413、2549–2575。关闭会停止将历史助手和工具输出作为执行事实候选；并非删除原生日志。 |
| `historyReplayConcurrency` | 4 → `CONTINUUM_HISTORY_REPLAY_CONCURRENCY` 缺省 4，最小 1 | service.ts:1012–1018、1086–1104、1186–1263。限制批内独立判断；小于 2 不走首次整轮专用准入。不能据配置推断实际同时有多少模型请求。 |
| `historyRetainTokens` | 8,192 → 开启补丁未覆盖 | request-history.ts:145–155、192–256。限制近期历史预算，不是长期记忆记录数，也不是回答模型完整上下文窗口。 |
| `candidatePool`、`userPartition`、`indexPath` | `lexical` → `hybrid`；分区和路径分别取 `CONTINUUM_MEMORY_USER_PARTITION` 与 `CONTINUUM_MEMORY_INDEX_PATH` 去首尾空白后的值 | service.ts:379–400、2098–2125。混合模式缺任一项直接拒绝；按用户分区共享同一个索引打开过程。关闭侧指定 `lexical`，但开关已关。 |
| `journalMode`、`busyTimeoutMs` | `wal`、5,000 毫秒 → 未覆盖 | service.ts:241–242、1952–1955、2111–2115。控制 SQLite 日志模式与锁等待，不是判断模型超时。日志模式还接受 `delete`、`truncate`、`persist`。 |
| `maxPendingWrites`、`maxQueryTermsPerStatement` | 256、500 → 未覆盖 | service.ts:244–245、1954–1955、2113–2115。传给存储层；后者最小 8，同时用于拆分查询。服务自己的 `hybridPending` 是观测值，不能用来承诺队列容量。 |
| `maxWriteBatch` | 1 → 未覆盖 | service.ts:99、243 只有声明和校验。检索 `packages/*/*/src/*` 与 `apps/*/src/*` 的跟踪源码，仅此两处；创建存储实例未传入，不能靠调整它保证批量写入。 |
| `recoveryManifestPath`、`recoveryManifestSha256`、`recoveryIndexPath` | 均未配置 | service.ts:266–281、387–393、1932–2125。三者须成组，目标路径不能等于当前索引路径；是独立恢复路径，不是打开失败自动执行。 |
| `evidenceRecall`、`protectLexicalRecall`、`requireSelector`、`trace` | 均为 `false` → 开启补丁均为 `true` | service.ts:873–875、908–927、1606；context.ts:493–499。会话隔离或分域模式还会启用证据召回。追踪只改变可观测材料，不能保证候选质量。 |
| `maxPool`、`maxRerankCandidates`、`maxCandidates` | 8、8、8 → 200、16、8 | service.ts:394–399、1354–1361、1593–1608。混合模式要求最终候选上限 ≤ 重排上限 ≤ 每路候选上限，重排上限为 1–16。单路和单次分块读取上限不代表所有召回路的并集上限。 |
| `maxExcerptBytes`、`maxTotalBytes` | 2,048、8,192 → 未覆盖 | service.ts:231–233、909、1499、1556。单位为字节；不是写入时助手正文的 UTF-16 长度限制。 |

### 影响“写不写”的判断参数

[即时决策桥:328–339](../../../../packages/experimental/continuum-jev/src/index.ts#L328-L339) 和 [实际判断:1195–1299](../../../../packages/experimental/continuum-jev/src/index.ts#L1195-L1299) 使用 `minTagProbability=0.5`、`maxQuotedChars=600`，开启补丁未改这两个值。`CONTINUUM_JEV_MODE` 缺省 `active`，`CONTINUUM_MEMORY_TAGS_PATH` 缺省指向 `l1-memory-tags-interface-children.json`；`timeoutMs=180000`，`maxRequestBytes=131072`。分类按标签逐个提问；每批候选数取 16 除以参与提问的标签数向下取整、至少 1，过多问题另分批（[协议:17](../../../../packages/experimental/apus-dsh-jev-plugin/src/protocol.ts#L17)，桥接 index.ts:922–934）。`minRelevance` 不是写入准入阈值。

[SDK server.ts:1957–2007](../../../../packages/sdk/server/src/server.ts#L1957-L2007) 的 `settlementTimeoutMs` 缺省 30,000 毫秒、0 表示关闭此计时器，约束的是 SDK 调用 `drainSettled` 时等待结算的部分及各次刷新。它不覆盖整个回放，更不能以 30 秒直接推断 180 秒判断请求一定提前失败。首次整轮回放先等 `admitTurn` 再执行检查点，两者不是同一个计时范围。`DSH_HISTORY_DIAGNOSTICS=1` 只开回放过程采样，见 service.ts:1051–1057、1252–1259。

## 读取权限与数据归属

- [sharing.ts:34–99](../../../../packages/context/continuum/src/sharing.ts#L34-L99) 把陈述主体与受众分开。保密、假设或限制共享的文本限当前会话；只有直接用户原话才按开头模式识别偏好、个人信息、经历、项目知识与任务信息，未识别归本地上下文。**限本会话不等于没有保存，也不是 Jev 分类标签。**
- [sharing.ts:108–147](../../../../packages/context/continuum/src/sharing.ts#L108-L147) 以基础域、用户分区、受众、所有者生成授权键，再加主体区分；写入时没有相应授权即收窄到本会话。只有 `scoped`、非回放且用户分区非空才可以附加用户、项目、任务或共享授权。旧 `legacy` 模式不走这里。回放意图、`admitReplayedHistory` 及恢复扫描都会据条件隔离，见 service.ts:947–955、1020–1024、2176–2189。
- [service.ts:2195–2255](../../../../packages/context/continuum/src/service.ts#L2195-L2255) 在有授权控制时拒绝其他会话的写入来源；执行结果和任务默认限本会话，明确跨会话发布需校验完整原始用户文本、来源和限制。只有非隔离会话间才会把对方具备非本地受众的记录加入可见集合，再按授权键筛选。`history_read`、`history_search` 指向其他会话时在 service.ts:876–885 拒绝；共享单条记录不授予整本会话日志权限。
- 读票校验依赖 policy.ts:130–140、216–223 的代次，Jev 插件变化和 Agent 销毁会刷新或释放服务状态。 [service-identity.ts:10–15](../../../../packages/context/continuum/src/service-identity.ts#L10-L15) 去掉 Cordis 跟踪代理才比较底层服务身份。取消信号、过期读票与被移除服务各有独立检查，不能靠旧分类结果继续授权。

## 与标准回放不同的路径

### 显式记录、压缩准入及分类预备

`create`、`supersede`、`deactivate` 由外部调用方明确触发，非普通对话中新旧事实自动合并的机制。同步 `create` 返回已创建对象，不能证明日志和混合索引已完成；改变版本时普通路径更新内存词法索引，混合路径另排退休与替换操作（service.ts:1304–1346、1876–1906）。

`admission=compaction` 只从 `compaction/summary.shadowedSeqs` 所指的原始人类消息里排除空文本和已存在记录，再交准入服务。它不把摘要正文作为事实。未挂准入服务时不启动这条路径；判断抛错且未取消时回退到全保留、无标签。与助手执行路径不对称（service.ts:2262–2385、2700–2727）。旧词法模式下 controller 初始化时由当前记录重建，下一次观察先报全量快照，再每次处理一个排队项（policy.ts:81–104、238–270）；混合模式不建此内存索引。

`prepareTaxonomy` 是有上限的显式调用，逆序扫描已授权记录，只接受当前会话内、能与完整用户原文相等的来源；它报告已完成、缺源、待处理及失败数，不会自动补分类全部助手历史（service.ts:1610–1674）。`projectHybridTags` 内部可能仅告警，所以完成计数不是 SQLite 实际读回结果。`writeTags` 按记录版本替换已有标签而非保留两个分类并行投影；启用新分类前需比较旧、新版本实际可查范围，见 bm25-store.ts:742–773。

### 写入时的冲突判断不是覆盖旧事实

[service.ts:511–655](../../../../packages/context/continuum/src/service.ts#L511-L655) 需开启额外写侧模式、单写者及相应服务，才会对活跃单源新记录从同授权域旧记录中找正匹配候选。先核持久化原文与仍有效的版本，再比较；active 可保存关系，shadow 不能借此改写事实。`relatedRecall` 与混合分支只有满足写侧配置、问题时点和快照等条件才会优先关联候选（service.ts:664–692、1526–1552）。`compareRecall` 可提出换序或证据提示，不代替记录版本操作（service.ts:694–833）。开启评测补丁并未把 `conflict.writeMode`、`conflict.queryMode` 从默认 `off` 改成 `active`。

### 摘要树没有成为混合召回的必经步骤

[policy.ts:187–210、281–286](../../../../packages/context/continuum/src/policy.ts#L187-L210) 暴露 `summary` 与 `zoom`。summary-view.ts:24–55 只看当前有效记录；summary-tree.ts:33–66、124–144 按作用域、类别、ID 排序分组，默认每叶 32 项（`maxItemsPerLeaf`），以 ` | ` 拼接已有摘要或正文，`maxSummaryBytes` 不配置时不设上限。空根节点自身无条目，按叶路径才得到来源。这里没有模型摘要、自动分层向下查找或对时间关系的推断。

summary-tree.ts:74–121 的全词包含测试和相邻文本公共前缀统计由 ablation.ts:30–58 的本地实验使用，不是线上缓存读数。查 `packages/context/continuum/src`、`packages/experimental/continuum-jev/src`、`packages/sdk/server/src` 内 `.summary(`、`.zoom(` 调用未命中；实际步骤前入口直接走 controller 或混合检索（context.ts:493–519），故不能假定树会补齐遗漏证据。

### 跨会话任务记忆是另一套显式授权服务

[packages/bundle/base/cordis.patch.yml:162](../../../../packages/bundle/base/cordis.patch.yml#L162)、[sdk-minimal:42](../../../../packages/bundle/sdk-minimal/cordis.patch.yml#L42) 挂的是任务权限守卫。检索项目跟踪的 YAML 挂载名，`@deepseek-ai/dsh-continuum/tasks` 命中 [CLI 示例:5](../../../../apps/cli/config/examples/continuum-task.patch.yml#L5)，不是本次评测补丁。不能据任务服务的能力推断评测会自动通过它找回所有历史。

| 源码位置 | 仅在对应任务机制启用时的行为 |
|---|---|
| tasks.ts:1–8、task-types.ts:1–132、task-service.ts:22–117 | 任务入口独立导出。宿主必须给 `root`、`workspace`、`domainId`、`principalId` 和 `taskId`。前两者要求绝对路径。隔离 JSONL 日志根为 `root/task-journals`，任务域 ID 的摘要用作日志 ID。服务卸载会停收、等待队列、关闭日志和后端。 |
| task-service.ts:249–337、task-source.ts:23–100 | 只收用户消息文本块，按会话、事件、块序号确认原文和身份，活跃源先刷新，冷源独占写句柄并复读；核工作区真实路径，计算文本摘要，逐项提交。业务会话里的 `task-receipt` 仅是镜像，不能据此重建任务。 |
| task-journal.ts:59–187、189–307 | 单写队列；按请求 ID 与请求摘要幂等，再核域版本。创建、追加、替换、停用均将动作落盘、刷新、读回后才发布新状态。结果不确定则拒绝再读写直到重开，重开校验连续序号、身份、动作摘要和回执。 |
| task-binding.ts:14–64、task-guard.ts:21–40、task-service.ts:154–166、205–247、312–324 | 会话首次绑定任务及退役集合摘要，不能替换。已有绑定却缺服务、任务已变或退役集合变化时阻止请求；请求期间租约避免并发更正抢先提交。 |
| task-service.ts:118–135、174–203、339–358、task-pages.ts:50–163 | 系统提示放首页，`read_continuum_task` 继续读取。`maxContextBytes`、`maxPageBytes` 各默认 8,192、最小 1,024，计完整 JSON 的 UTF-8 字节；续读校验版本和 UTF-16 偏移，不能切断代理对。`pending` 表示仍有未读原文，不是任务运行状态。 |

## 阅读范围及可复核条件

本支线逐行读取以下 15 个文件共 6,233 行：service.ts 3,188、persistence.ts 1,168、records.ts 294、sharing.ts 148、service-identity.ts 15、summary-tree.ts 163、summary-view.ts 55、task-binding.ts 64、task-guard.ts 40、task-journal.ts 307、task-pages.ts 163、task-service.ts 388、task-source.ts 100、task-types.ts 132、tasks.ts 8。另通读本目录 index.ts、policy.ts、ablation.ts、evidence-recall.ts 与 SDK history.ts。相关 SDK server、Session、JSONL、消息构造、Jev 桥、BM25、步骤前上下文及部署配置只核上文所指分支，非全仓通读。

当前 `service.ts`、`persistence.ts` 和开启补丁有未提交改动，`sharing.ts` 未纳入 Git 跟踪。下列工作树 SHA-256 用于区分相同提交下的文件，不能证明已部署。

| 文件 | 阅读时的内容指纹 |
|---|---|
| service.ts | `b448fdfda1fb79ec8aca9763e1a2c3a7bd5269695d906bc053175c733b22922b` |
| persistence.ts | `fb74809fd20c46efafff53a0b49b7d3f99683a6d2b11832d29c5bf247ea7fca9` |
| sharing.ts | `00819176bc46cd121c22d61fd00ec395c7a947edb24a37e3b844f0e00eaf4b07` |
| deploy/evaluation.patch.yml | `155421d4efbf53269577195a70312919347283bca09a153c862ea9c6a96a13b6` |

未运行产品、未接触线上数据或调用模型。对 [001be529](../../../../../../../Data/ContinueMemory/longmemeval/cases/001be529.json) 的局部原文核对：`messages[422]`（从 0 数）是用户消息，原会话 `answer_530960c1` 标注的 `turn_index=4`，含 `Over a year of uncertainty was really tough.`。这支持“超过一年”，不支持精确天数。原文存在和符合用户准入条件不能证明它在某次运行中实际被选中。
