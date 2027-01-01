# P7：主 Agent 集成记录

阶段：P7；2026-12-14 04:44 UTC 起。本文按实际完成顺序记录，当前只完成第 1 步“配置与身份”，其余步骤仍待实施。未提交、未推送、未构建、未部署。

## 接回基线

- HEAD `447e6fcd6a167f76f371f7091d9b2d95d2ec9443`，P0 基线在 `.artifacts/multiroute/H0/`。
- P1–P6 最终同版复跑：Node 12 文件、217 通过、1 跳过；Python 50 通过；原始退出码均为 0。日志为 `.artifacts/multiroute/main-p1-p6-final-node.log` 与 `main-p1-p6-final-python.log`。
- P1/P2/P3 真实互读已由 `sqlite-worker.spec.ts` 覆盖；协议修复与最终哈希见 H1、H3。P7 不把各包替身测试当作真实 Loader 验收。

## 第 1 步：配置与身份（已完成本机切片）

### 改动对象

- `service.ts`：`ContinuumConfigFields` 接受 `candidatePool:'hybrid'`，增加 `userPartition/indexPath`、SQLite 队列与查询限制、K1、门禁和 BM25/RRF 参数；服务加载时校验 hybrid 身份与跨字段预算。请求主体在配置提供时携带 `userPartition`，旧配置不增加该字段。
- `policy.ts`：`ContinuumMemoryPrincipal` 增加可选 `userPartition`，精确 `scopes` 授权不变。
- `retrieval.ts`：`MemoryCandidatePool` 增加 `hybrid`；旧检索函数继续只接受 `lexical/all`，误传 hybrid 明确拒绝，不静默退回单词法路。
- `context.ts` 与 `continuum-jev/src/index.ts`：同步 K1/K2 和 `candidatePool` 类型，P5 的运行结果可被消费端类型表达。
- `persistence.ts`：两处 `candidatePool` 改为引用 `MemoryCandidatePool`，消除关闭联合类型造成的类型漂移。完整持久事件扩展及生成确认仍属第 8 步。
- `hybrid-config.spec.ts`：新增 5 项配置与兼容测试。
- `deploy/evaluation.patch.yml`：选择 hybrid、K1=16、K2=8，从 `CONTINUUM_MEMORY_USER_PARTITION` 与 `CONTINUUM_MEMORY_INDEX_PATH` 读取单次评测运行的固定映射；缺失时服务拒绝加载，不使用 Session、case 或 query 猜测。
- `deploy/system3/runtime.patch.yml`、`continuum-jev/cordis.patch.yml`：保留 lexical，只补可信用户映射和索引路径的可选说明。

### 默认与校验

K1 默认 8；hybrid 校验 `1 ≤ K2 ≤ K1 ≤ 16` 且 `K1 ≤ maxPool`。默认 WAL、5000 ms 锁等待、逐记录微批、256 个待写请求、500 个 SQL 变量、256 条查询缓存、routeAbove=16、RRF k=60、BM25 k1=1.2/b=0.75、1000 个 posting 行预算、每词项 8 个位置；词法命中保护默认关闭。`userPartition/indexPath` 没有默认值，只有部署显式提供非空、去首尾空白的值时才允许 hybrid 加载。

### 验证

工作目录均为仓库根，PATH 前置 `/opt/node22/bin`；日志在 `.artifacts/multiroute/`。

- `p7-config-red.log`：实现前 5 项中 4 项按预期失败，首因是配置不接受 hybrid；旧检索拒绝 hybrid 的反例已通过。
- `p7-config-green.log`：最终配置测试 **5/5 通过，退出码 0**。中间一次使用 Schemastery 不支持的 `.optional()` 导致 0 收集，已改为项目原有的无默认值可选字段写法后重跑，不将该次计为产品通过。
- `p7-config-regression.log`：hybrid-config、retrieval、context、selector-evidence、execution-admission 共 **129/129 通过，退出码 0**。
- `p7-persistence-regression.log`：hybrid-config 与 recall-facts 共 **16/16 通过，退出码 0**。
- `p7-cordis-config.log`：`pnpm run verify-cordis-config`，**247 份配置通过，退出码 0**。
- `p7-continuum-typecheck.log`：`tsc -p packages/context/continuum/tsconfig.json --noEmit --composite false`，退出码 0。首次发现两处持久事件 candidatePool 联合类型未同步，修复后复跑通过。
- `p7-jev-typecheck.log`：`tsc -p packages/experimental/continuum-jev/tsconfig.json --noEmit --composite false`，退出码 0。
- 相关 `git diff --check` 通过。以上类型检查不生成构建产物，不等同于远端构建。

## 第 2 步：写入、生命周期与标签（本机完成）

- `createAttempt()` 在 hybrid 下不再重建内存 lexical Map，而是在事实事件接受后追加 queued、返回 `indexStatus:'queued'`，再把来源解析、worker 分词和 SQLite 提交串入同一 Agent 的 admissions 链。公开 `create()` 仍同步返回，`whenSettled()` 等待索引到达成功或失败的终态。
- `indexWriteFor()` 只接受精确授权 scope、非空正文和可核实的用户/模型/工具消息来源；事件时间来自 Session，turn/step 只取事件所在开放 step，rootSession 只在完整父链可核时填写。缺来源、未开放 Session、递归 Continuum 事件或非法来源均不调用 worker。
- 每个 user 的 store 由服务持有，首次贡献提供三项算法版本；多个 Agent 共享同一个打开 Promise，卸载时等待 admissions 和打开结果后关闭。store 返回的 recordId/revision 必须与 Session 事实一致，否则保留未结算而不改事实。
- SQLite 提交成功才追加 bounded rebuilt；分词、来源或数据库失败保留原事实和 queued，不伪造 rebuilt。新增 `hybrid-write.spec.ts` 覆盖显式 create、自动 user-message、自等待排除、分词失败和缺来源。
- 证据：`p7-write-red.log` 为实现前 3 项失败；`p7-write-final.log` 为最终 hybrid-write 与 hybrid-config **9/9 通过、退出码 0**；`p7-write-regression.log` 为旧 admission/write-facts/replay/execution 与 hybrid 共 **62/62 通过、退出码 0**；`p7-write-typecheck.log` 严格类型检查退出码 0。相关 `git diff --check` 通过。
- supersede 先将旧 revision transition 为 superseded，再把 successor 经 create 队列写入；deactivate 以 `undefined` 贡献扣减旧活动语料。分类产生同版 taxonomy 后，在当前异步准入任务内 `await applyTags()`，不再把标签排到分类自身之后；过期 revision 不写入。旧 revision 的真实身份、successor 活动集合和停用后的零长度均有 SQLite 断言。
- 联调发现 Cordis `ctx.get()` 每次生成调用代理，直接比较代理会误判提供方已替换。新增 `sameService()` 以 `symbols.original` 比较底层实现，同步修复 prepareTaxonomy 与 classifyStoredMessage 的三处身份检查；真正替换提供方仍会拒绝。
- 最终 `hybrid-write.spec.ts` **6/6 通过**；`p7-write-complete-regression.log` 覆盖 hybrid、旧 admission/write-facts/replay/execution，共 **64/64 通过、退出码 0**；`p7-transitions-tags-typecheck.log` 退出码 0。红测与修正过程保留在 `p7-transitions-tags-red-confirmed.log`、`p7-transitions-tags-green.log`，临时诊断日志已移除，相关 `git diff --check` 通过。
- 本机第 2 步的新建、修订、停用和新分类投影已完成；跨进程恢复续放、历史标签恢复和完整多 Agent 并发验收仍属后续工作，不在此宣称通过。

## 第 3 步：共享投影与历史续放（本机完成）

- `ContinuumMemoryController` 新增显式 `legacyIndex:false`：hybrid 不执行完整内存 `MemoryRecordIndex.rebuild`，legacy 默认仍创建并冷启动旧索引。hybrid 误调旧 `observe()` 会明确失败，不以无操作冒充已索引。
- `beginRead()` 现在保留 `principal.userPartition`，不再只复制 scopes。服务继续按 Session fold 权威记录，SQLite store 由服务跨 Agent 共享并单飞打开、统一关闭。
- 重开测试先写入 snapshotVersion=1，卸载服务后以另一 Session 写入第二记录，实际得到 snapshotVersion=2 和两条活动记录，没有重置或覆盖旧快照。
- `p7-projection-red.log` 证明实现前 hybrid 仍调用一次旧 Map rebuild；`p7-projection-green.log` 为 hybrid/policy/memory-index **28/28 通过**；`p7-projection-regression.log` 为上述与写入、配置、旧准入恢复共 **86/86 通过、退出码 0**；`p7-projection-typecheck.log` 退出码 0。相关 `git diff --check` 通过。
- `resumeSettledIndexes()` 与 `restoreRecordIndex()` 的 hybrid 分支不再调用旧 `observe()`，而是为当前 SQLite 重放同一 recordId/revision，并把历史同版标签排在正文恢复后。store 去重避免已有文档重复计数，旧 rebuilt 不再被当作另一份 SQLite 已存在的证明。
- 恢复测试先构造有记录和分类但无 rebuilt 的 Session，再以相同 Session ID、另一份空 SQLite 重放；实际恢复一条正文和 `taxonomy-1/preference` 标签，分类探针零调用。`p7-recovery-red.log` 保留初始失败，`p7-recovery-green.log` 记录通过；`p7-recovery-regression.log` 为 hybrid 与既有 JSONL/admission/write-facts 共 **31/31 通过、退出码 0**，`p7-recovery-typecheck.log` 退出码 0。临时诊断已移除。
- 真实多进程 kill、锁等待和目标实例恢复仍属 P8 条件验收，本机历史续放不冒充这些结果。

## 第 4 步：跨 Session 回读（本机证据切片完成）

- `Bm25Snapshot` 增加活动记录来源行，`readBm25AlgorithmVersions()` 允许新服务直接从既有 `bm25_users` 打开库，不要求先写新记录。`readMemorySourceEvents()` 增加可选同步观察回调，在同一打开 Session 内提供完整事件流，原返回合同不变。
- `resolveRecordKeys()` 限制最多 maxPool 个键，只在调用内缓存选中 Session 的日志和 fold 结果。返回记录必须同时满足 SQLite 来源、精确 recordId/revision、active、授权 scope 和全部 sourceRefs；失败分别标 `missing-source/source-unavailable/revision-mismatch`，不以当前 revision 顶替。
- 关闭源 Session 后，另一个 Agent 通过相同 SQLite 与 JSONL 成功回读正文和来源；不存在的 revision 返回不可核。`p7-readback-red.log` 为方法缺失的初始红测，`p7-readback-green.log` 为通过；`p7-readback-regression.log` 为 store、hybrid、恢复与持久事件共 **73/73 通过、退出码 0**，`p7-readback-typecheck.log` 退出码 0。
- 附件核验要求每个 derivation 的源事件包含同 attachmentId、同字节数的 FileBlock，且记录正文实际包含派生文本。missing/unverified 的合法派生文本可回读，错字节和伪造文本均被拒绝；旧 verification 只保留其生成时语义，不升级为当前完整读取证明。`p7-attachments-red.log` 保留错字节反例，`p7-attachments-green.log` 记录通过；`p7-attachments-regression.log` 为 hybrid/store/persistence/records/replay 共 **75/75 通过、退出码 0**，`p7-attachments-typecheck.log` 退出码 0。
- 当前 `FileBlock` 只有 attachmentId/name/bytes，没有独立 mediaType 字段；本机核验不声称重新执行附件媒体识别或重新运行派生工具。真实附件字节读取、媒体类型与派生工具复核仍需在具备 attachment provider 的验收环境完成。

## 第 5 步：两阶段服务召回（完成，pre-step 接线待做）

- `Bm25Snapshot` 同时携带来源与同版标签，`algorithmVersion` 可从 store 读取。`beginHybridRecall()` 由 read ticket 的 user/scopes、部署 indexPath 和当前 Session/root 构造 selector，固定 snapshotVersion，复用 P4 `buildHybridDraft()`，并把 draft 键通过 `resolveRecordKeys()` 投影成有界初候选。
- `completeHybridRecall()` 在同一 request/draft 上接收 selector 已结算的 categories，补一次 L1、执行 P4 门禁与一次融合，再以 `toMemoryCandidates()` 输出带 fusedRank/fusedScore/routeFacts 的候选。`hybridRankingLimits()` 集中解析 K1/K2、BM25/RRF 和查询预算。
- 固定 ranker 装配测试确认 metadata 包含当前 Session、第一次调用不请求 L1、第二次在同一 snapshotVersion 只补 selectedTagIds、fuse 只调用一次，最终候选 fusedRank=1。`p7-recall-stages.log` 记录通过；`p7-recall-stages-regression.log` 为 hybrid/store/metadata/recall-routes 共 **71/71 通过、退出码 0**，`p7-recall-stages-typecheck.log` 退出码 0。
- 服务两阶段能力已成立，并由下一节所述 pre-step 消费链接入真实模型输入；旧同步读取仍只服务 legacy。

## 第 5–7 步：pre-step 召回、精选与装配（本机完成）

- `installContinuumMemoryControllerContext()` 增加 hybrid 分支，legacy 同步读取不变。draft 初候选进入 selector，`expandL1` 调用服务 complete 并返回 gateEvidence/candidateKeys/active；P5 不重复旧单池过滤，`settledSelections()` 过滤后按 selector 顺序应用 K2 和原字节预算。
- selector 身份比较与 admitter 统一使用 `service-identity.ts` 的 `sameService()`，避免 Cordis 代理不同造成误判。空库没有算法版本时直接空选，不调用 selector；selection 返回前 generation 失效时丢弃结果，不按 RRF 补位。最终模型来源只含 K2 内的 recordIds。
- `product-memory.ts` 接受 hybrid 联合类型但默认 lexical。`p7-prestep-red.log` 记录旧同步读取拒绝 hybrid，`p7-prestep-green.log` 为 hybrid 与旧 context 共 **60/60 通过**；`p7-prestep-jev-source-regression.log` 为 Jev 源码五文件 **129/129 通过**；Continuum/Jev 类型检查均退出 0。
- 联合运行 `p7-prestep-regression.log` 曾包含空库失败与真实 Loader 失败：空库问题已修并复验。恢复期再次核实时，Loader 先因 evaluation 仍按 lexical 预期且未提供 hybrid 身份而失败；`product-bundle.spec.ts` 已改为显式可信 user/indexPath 并断言 hybrid/K1/K2，最终整包通过，见下方恢复复验记录。

## 第 8 步：持久事件（实现完成，正式确认待做）

- `MemoryRecordRefFact` 增加可选 fusedRank/fusedScore/routeContributions/snapshotVersion，legacy 不添加属性；routeId 支持 metadata/l1/2–8 与 lexical，索引标识增加 sqlite_bm25。drop reason 增加 route-capacity/l1-gate/no-fusion-contribution/jev-k2/unsettled。
- `ContinuumHybridCompletion` 携带完整 P4 plan，context 将实际 routes、fused candidates、首次排除原因和 snapshotVersion 合并进 retrievalFacts。K2 截断在 selection budgeted 中以 jev-k2 记录，不混入前序路容量。legacy 的 lexical route 和旧事件形状不变。
- `p7-events-red.log` 证明原事件没有九路或 fused/snapshot；`p7-events-green.log` 最终通过，断言 K1 两条候选均带 fused/snapshot，record-b 以 jev-k2 排除。`p7-events-regression.log` 为 hybrid/context/recall/retrieval/Jev 共 **250/250 通过、退出码 0**，`p7-events-typecheck.log` 退出码 0。批量替换曾误改 candidateRefOf 自身形成递归，已修复并复验，未遗留诊断代码。
- 新增 `candidatePool:'hybrid'`、`indexStatus:'queued'` 及上述持久字段尚未执行正式类型确认生成器；下一步按类型确认流程生成记录，不能仅凭测试宣称持久化确认完成。

## 恢复与整体复验（2026-12-14）

- 原未提交成果曾被其他会话移除；用户确认停止相关会话后，P1–P6 原执行者与 P7 恢复执行者按 transcript 恢复最终文件，并在 `.artifacts/multiroute/recovery-20261214/` 留存副本与哈希。当前 HEAD 为 `2df4da33af3d9c7d0061d7b3af263a5bea513510`，无关 SDK/API 改动未触碰。
- 主 Agent 独立复核：P1 39、P2 34、P3 14（含真实 worker/store 互读）、P4 29、P5 129、P6 11 均通过；Python 合计 50 项通过。Continuum/Jev 类型检查均退出 0。
- 整体复验：`main-integrated-continuum-no-live-final.log` 为非 live Continuum 与 normalization **490 通过、1 跳过**；`main-integrated-jev-final.log` 为含真实 Loader 的 Jev 整包 **144 通过、1 跳过**。live-compaction 两项需要真实 Jev 凭据，未运行、未冒充通过。
- `persistence-preview-final.log` 只含 5 个 Continuum roots；K1/K2 policy 已改可选，不再构成 required-property-added。candidatePool、routeId/index、drop reason 和 indexStatus 的闭集扩展仍被明确判为需要升版，故采用保留旧事件语义的 V5→V6 相邻迁移；正式确认和迁移验收尚在进行，不记为完成。

## 未完成项

- 第 8 步剩余正式类型确认、README/JSDoc 和受影响快照；真实附件媒体类型和派生工具复核列入真实环境验收。
- P8 的相关包完整回归、真实 Loader、文档门禁、候选清单，以及获准后的 gpu004 构建、真实 Jev 和三数据集验收均未执行。
