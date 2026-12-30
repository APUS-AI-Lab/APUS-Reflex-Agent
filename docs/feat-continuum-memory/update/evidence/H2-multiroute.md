# P2：Node SQLite 七路事务 store

阶段：P2；2026-12-14 03:43:16 UTC 开始，主 Agent 接回后定向补缺至 04:48 UTC；恢复期至 08:47 UTC 复核 P7 增量。只实现 store，不接 service；未提交、未推送、未构建、未安装、未调用真实模型。

## 基线与改动

- 基线 HEAD `447e6fcd6a167f76f371f7091d9b2d95d2ec9443`；开工前工作区已有 2 项文档改动、`bm25-types.ts` 与 H0 为未跟踪文件，均未改动。
- 新增 `packages/context/continuum/src/bm25-schema.ts`（367 行，SHA-256 `000dcee14acd2fbfedfd733970f50131b5ee0324b3cc75ddcf35d4b0c3720263`）。
- 新增 `packages/context/continuum/src/bm25-store.ts`（1093 行，SHA-256 `e3ad7cebb761ba61bf9cc3ba4aaa612f64ca4bfdddfb577b38af123f3c3ded4e`；P7 在该文件增加只读快照与版本接口）。
- 新增 `packages/context/continuum/tests/bm25-store.spec.ts`（646 行，SHA-256 `a40ea75c6fc4b9d6b5e3399a08c4b5d6914072513259db4c732df8d45729e5d1`；恢复期补充 P7 四项接口的 4 个用例）。
- `bm25-types.ts` 只读，未修改；未触碰 `service/policy/context`、其他 SQLite 包、`package.json`。

## 实现的接口

`bm25-schema.ts` 导出 `BM25_SCHEMA_VERSION = 3`、`BM25_APPLICATION_ID = 0x4453424d`、`openBm25Database(path, {journalMode, busyTimeoutMs})`、`ensureSchema`、`ensureUser`、`Bm25StoreError` 与错误码联合。打开序列：目录 0700、新文件 0600、WAL、`application_id` 校验、外库/未知表拒绝、`user_version` 0 时在建表完成后盖当前版本，其他版本以 `schema-mismatch` 拒绝而非原地迁移。

表为 `bm25_users/corpus/documents/postings/doc_freq/checkpoints/sources/tags`，全部 STRICT 且带外键。`bm25_corpus` 每个 `(user_id, scope, algorithm_version)` 一行，含 `document_count` 与 `total_len_2…total_len_8`；`bm25_documents` 用 `len_2…len_8` 列保存该修订的七路长度供扣减。正文不入库；`bm25_postings.spans_json` 存原文区间，posting 与 doc_freq 保留 `window_order` 以按窗口独立统计。活动去重唯一索引为 `(user_id, scope, dedup_key) WHERE status='active'`，索引覆盖 active 状态、来源身份与时间、标签 taxonomy。

`bm25-store.ts` 的 `ContinuumMemoryIndexStore`：`open()`、`enqueue(write, contribution)`、`transition(write, contribution?, previous)`、`applyTags(projection)`、`readSnapshot(scopes)`、`readPostings(scopes, terms, order)`、`readback({writeId|attemptId|checkpointId})`、`recover()`、`state()`、`close(drainMs)`、`algorithmVersion` getter；另导出纯函数 `dedupKeyFor(write)` 与 `readBm25AlgorithmVersions(path, userPartition)`。`Bm25Snapshot` 另含 `sources`（active 修订的持久来源，含 time/turn/step/rootSession/partition）与 `tags`（同版标签投影）；空 scopes 直接返回六个空数组。全部写路径按 user 串行入队（`maxPendingWrites` 饱和即 `queue-saturated`），每个写在一个 `BEGIN IMMEDIATE` 事务内完成去重判断、文档/来源/单行 corpus 的七路长度累加、DF/posting、检查点与一次 `snapshotVersion` 递增；任一步抛错整体 `ROLLBACK`。`DocumentContribution` 的 algorithm/unicode/regex 版本与 store 所有版本不一致时，在事务开始前以 `version-mismatch` 拒绝，不写入 options 中的另一版本。`applyCreate` 只让 active 修订计入统计；`transition` 先按存储长度与 posting 扣减旧修订，再应用新状态或写 deactivated 行。`close()` 先停止受理、在有界预算内排空已受理 tail，再关闭句柄；之后写入与读取均以 `closed` 拒绝。

## 测试与证据

命令（工作目录 `/home/Project/Harness/APUS-Reflex-Agent`，PATH 前置 `/opt/node22/bin`）：

`./node_modules/.bin/vitest run packages/context/continuum/tests/bm25-store.spec.ts`

- 收集 34，通过 34，失败 0，跳过 0；原始退出码 **0**。恢复期日志 `/tmp/p2-recovery-test.log`；此前 30 项版本日志 `/tmp/bm25-final4.log`。每个用例使用独立 `mkdtemp` 目录，真实 SQLite 文件与多连接。两轮修补均先 RED 后 GREEN：去重反例（等价记录改换 proposed recordId 被误判冲突、同 id/revision 但 supersedes 不同的重放被误当幂等）；物理 schema 按方案统一后新增版本反例（algorithm/unicode/regex 任一漂移的 contribution 曾被静默接受）。
- 去重语义：同一 user/scope/kind/来源/正文/附件证据的等价记录，即使不同 case 生成不同 proposed recordId，也返回库内已有 recordId+revision 且统计不增加；`supersedes` 不在去重键内，命中时单独比对，同 id/revision 但 supersedes 不同仍以 `dedup-conflict` 拒绝，防止伪幂等；writeId/attemptId 允许不同并按恢复语义复用。
- 覆盖：0700/0600/WAL/application_id/user_version、外库与高版本拒绝且不改文件；七路单事务落库、snapshot 版本与 scope 统计隔离；同键 12 路并发只加一次且都返回原版本；等价跨 id 幂等返回、supersedes 冲突；同来源改 kind/正文/附件不合并、不同来源同短句保留；100 条并发与直接遍历的文档数、总长、词项集合一致；第七路 `tf=0` 全回滚且后续重试可提交；修订与停用按 `len_2…len_8` 扣减、退役修订拒绝再退；版本漂移在事务前拒绝且不落任何行；标签投影替换；快照返回 sources/tags 且退役后消失、空 scopes 返回空数组、`algorithmVersion` getter、`readBm25AlgorithmVersions` 读取已提交版本与未知用户拒绝；提交前崩溃回滚、重复 attempt 读回复用、未知写返回 `undefined`、重开文件恢复、算法版本不符拒绝、版本切换写入独立新文件而旧文件哈希不变；队列饱和、关闭后拒绝、关闭前排空、超变量分块合并、user 之间隔离。
- `tsc -p packages/context/continuum/tsconfig.json --noEmit` 退出码 **0**，整包无报错（恢复期实测日志 `/tmp/p2-recovery-tsc.log` 为空）。

## 未集成与缺口

- 未接 `service.ts`/`policy.ts`；`indexDocument()`、`rankStored()`、`fuse()` 仍由 P3/P4 提供，store 不重新分词、不算 IDF。
- `readSnapshot/readPostings` 只用于集成核对，生产查询评分仍归 P1 的 `sqlite_reader.py`。
- 跨进程崩溃后的事务回滚由 SQLite WAL 保证，本包只覆盖同进程第二连接持锁与重开恢复；真实进程 kill 与多主机锁等待留待 P8 目标实例复验。
- 检查点表记录 writeId/attemptId/dedupKey/status 与载荷摘要，未实现按 Session eventSeq 从事实源续放；该续放需要 P7 的来源回读，故 `recover()` 目前只校验每个文档所属 scope 恰有一行 corpus、算法版本一致，并返回未决检查点数。

## 主 Agent 下一动作

先核四文件哈希与测试退出码；P7 已在 `service.ts` 接线 `enqueue/transition/applyTags` 并读取快照 sources/tags。恢复期备份位于 `.artifacts/multiroute/recovery-20261214/P2/`。生产评分路径按 P1 reader 读取同一快照，避免第二套 BM25。
