# P0：多路召回与混合排序开工基线

阶段：P0；2026-12-14 03:36:54 UTC 开始，03:56:54 UTC 截止；仅冻结实施基线和共享类型，不验证产品行为。

## 基线与保护

- 输入方案：`docs/feat-continuum-memory/update-261212/执行方案.md`，SHA-256 `710104ef33953d9d69b7e0ad7d97cf38226d6813a474ffd24d4778f8f97a3759`。
- 当前分支 `main`，HEAD `447e6fcd6a167f76f371f7091d9b2d95d2ec9443`；开工时工作区 2 项文档变化，既有暂存为 0。
- 完整工作区状态、既有暂存、相关既有差异和 86 个文件指纹分别保存在 `.artifacts/multiroute/H0/worktree-status.txt`、`staged-names.txt`、`preexisting.diff`、`preexisting-sha256.txt`。
- 新增 `packages/context/continuum/src/bm25-types.ts`，SHA-256 `2856e6b88154f9347f9524fe2a3dfa6e3e79d66181e2d86e521eacf54eb51ad0`。本文件及本记录是 P0 唯一交付；没有恢复或覆盖既有源码改动。

## 冻结合同

1. 遵守输入方案 C1–C12。三个 benchmark 的固定 `userPartition` 分别为 `longmemeval`、`longmemeval-v2`、`membench`；普通部署没有已认证单用户映射时不得启用 hybrid。
2. `maxPool` 是每路条数上限，`maxCandidates` 是 K2，`maxRerankCandidates` 是 K1；校验 `1 ≤ K2 ≤ K1 ≤ 16` 且 `K1 ≤ maxPool`。legacy 的 `lexical`、`all`、threshold、off/shadow 行为不变。
3. 共享类型冻结 `WindowOrder`、`RecordKey`、`DocumentContribution`、`IndexWrite`、`SnapshotSelector`、`CandidateGroups`、`HybridRankingLimits`、`HybridDraft`、`HybridRecall`、`FusionResult` 和相关明细。`maxPostingRows` 与 `maxSourceSpansPerTerm` 明确查询工作集上限。
4. worker 方法固定为 `continuum.indexDocument`、`continuum.rankStored`、`continuum.fuse`；旧 `continuum.rank` 保持兼容。算法结果仍由 Python `continuum-normalization` 产生，TypeScript 不另写 BM25 或 RRF。
5. 数据库表固定为 `bm25_users/corpus/documents/postings/doc_freq/checkpoints/sources/tags`；正文只留在 Session 事实源。Node store 复用 SQLite 打开、WAL、权限、事务和关闭做法，不复用 `SqliteKvUnit` 承担多表事务。
6. P0 后 `bm25-types.ts` 对所有施工包只读；接口确需变化时停止受影响施工，由主 Agent 统一修改并逐个通知。

## 文件所有权与独立红测预期

| 期次 | 唯一写入范围 | 开工时必须能检出的缺失行为 |
| --- | --- | --- |
| P1 | `python/continuum-normalization/src/dsh_continuum_normalization/{ngrams,ranking,worker,sqlite_reader}.py` 及该包 tests | 无 SQLite 快照评分、文档贡献和外部路融合；超 maxGrams 未处理范围不能冒充全文 |
| P2 | `continuum/src/{bm25-schema,bm25-store}.ts`、新增 `bm25-store.spec.ts` | 无真实七路事务、去重、快照、恢复；第七路失败必须全回滚 |
| P3 | `continuum/src/l1.ts`、`context/continuum-normalization/src/index.ts`、各自新增独立测试 | Node 丢弃 rankedRoutes/unranked，且无三个新协议；旧 rank 不变 |
| P4 | 新增 `continuum/src/{recall-routes,metadata-routes}.ts` 及对应新测试 | 无九路、门禁后递补和 K1/K2 分界；分类与 L1 完成必须同快照 |
| P5 | `experimental/continuum-jev/src/index.ts`、该包 tests、README 和配置 | rank 门禁受旧前置限制、K1 固定 16、K2 缺失、未评分可占位 |
| P6 | 新增 `tools/score_recall.py` 及测试；`score_longmemeval_jev.py` 仅兼容转发 | 只有 LongMemEval 评分，缺 V2/MemBench 分母及新增首损原因 |

各期只写 `docs/update/evidence/H<期号>-multiroute.md` 作为自己的交接记录；不得并行修改同一测试、fixture、生成清单或锁文件。测试使用 `/opt/node22/bin`、现有 `node_modules` 和现有 Python 环境，不安装依赖、不运行生成器、不构建。

## 验证与下一步

P0 未运行产品测试、类型编译、构建、真实模型或数据集。`bm25-types.ts` 已检查仅含类型声明、统一换行和末尾换行；其类型正确性由 P2–P4 的源码测试和 P7 集成检查继续验证，不提前宣称通过。

已知缺口：P1–P6 尚未实现或验收，P7/P8 未开始，部署和真实验收未授权。下一动作是同轮派发六个施工包；每个子 Agent 最长 30 分钟，完成即交回实际 diff、测试原始退出码、证据路径和未集成项。

## 合同修订：补 SQLite 文件位置

2026-12-14 04:19 UTC，P1/P3 接回证明 `SnapshotSelector` 只有授权与版本字段时，Node 适配器无法告诉 Python worker 应读取哪个 SQLite 文件。主 Agent 按 C11 的部署配置责任为 `SnapshotSelector` 增加必需的 `indexPath`，其值只能来自部署配置，不能来自查询文本。修订后 `bm25-types.ts` SHA-256 为 `f356ff189f5c32e5a6aace15409223668956011ca278a73662c3d9cba507262b`；原哈希继续作为变更基点。该修订已在 P1–P5 补缺派工中统一下发，其他类型不变。
