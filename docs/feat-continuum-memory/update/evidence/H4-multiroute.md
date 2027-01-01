# P4：九路候选、门禁与预算编排交接

阶段：P4；2026-12-14 03:43:16 UTC 起，补缺轮 04:22–04:48 UTC 完成；恢复期任务 08:47 UTC 前完成核对、备份与小增量。**状态：本包完成且两个 spec 全绿；未接 service/context，跨包验收不在本包。**

## 基线与保护

- 恢复期基线 HEAD `2df4da33af3d9c7d0061d7b3af263a5bea513510`。本包五个文件均为未跟踪新增；其他工作区改动（P1/P3/P5 与 H0–H3/H6 记录）未触碰，未提交、未构建。
- 备份（五个文件原样副本）：`.artifacts/multiroute/recovery-20261214/P4/`，该目录被仓库忽略，不属于提交物。

| 文件 | 行数 | SHA-256 |
| --- | ---: | --- |
| `src/metadata-routes.ts` | 171 | `f5aec227fdcb20618f3fae1385eaecdc75e656acc27238c0494099f5b604e719` |
| `src/recall-routes.ts` | 436 | `ec9ab5f2c05579eec89a3eaedf9473b655a9548b8ffb8dcb2d323aa157be1d7c` |
| `tests/metadata-routes.spec.ts` | 94 | `6edef00e4a12d4f4c4ee9f6589f1bc7de1d505693be2c8fb99c42c3ee84eeb18` |
| `tests/recall-routes.spec.ts` | 330 | `8a42bcbb33ed19fce7bd3bbaead4668edac39c2f193358378b0295dd1592ada3` |
| `docs/update/evidence/H4-multiroute.md` | 本文件 | 以写入后磁盘为准 |

## 接口

- `metadataRequest(query, context)` 返回 `{ groups, recentLimit, recognized, unrecognized }`。kind 决定/任务、上一轮/上一步（依赖 `context.turn/step`，缺则记 `unrecognized`）、近期（会话内 `recentBy:'eventSeq'`，否则 `recentBy:'time'`）、当前/根 Session、四种 origin、ISO 日期与显式偏移时间各成独立 group；`recentWindowMs` 给出时产出 `timeFrom: now - window, timeTo: now`。各条件仅取并集，`unrecognized` 永不作排除。
- `buildHybridDraft(ranker, request, signal)` 只调一次 `rankStored`，不请求 L1，校验 `snapshotVersion`。
- `completeHybridRecall` 校验 selector 快照一致，仅按已结算类别补一次 L1 `rankStored`，再 `applyL1Gate` 与 `ranker.fuse`；产出 `jevCandidates`（≤K1）、`capacityDrops`、`routeRanks`、`active`。
- `applyL1Gate` 仅唯一候选 `> routeAbove` 触发；未触发保留九路；触发且空类/失败 `active=false`、routes 为空；仅同版完整非空无交集标签才排除；`protectLexicalRecall` 保护直接词法命中；不改分、逐路重算名次、按 K1 名次深度保留并列。
- `toMemoryCandidates` 复用 `rankedMemoryCandidate`，附 `snapshotVersion`（P7 增量，取 `plan.snapshotVersion`）、`fusedRank/fusedScore/routeContributions/lexicalHit/routeFacts`；不截 K2、不应用字节预算。
- ranker 类型直接引用 P3 的 `ContinuumHybridTextRanker`，未新增平行接口；TS 内无 BM25/RRF 实现。

## 验证证据

- 命令：`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run packages/context/continuum/tests/recall-routes.spec.ts packages/context/continuum/tests/metadata-routes.spec.ts`，工作目录仓库根；收集 2 文件 29 用例，29 通过、0 失败、0 跳过，原始退出码 **0**。
- 类型：`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/tsc -p packages/context/continuum/tsconfig.json --noEmit --composite false`，原始退出码 **0**。
- 变异检验：①临时令 `triggered = false` 且去掉 K1 截断，6 用例变红、退出码 1；②临时删除 `snapshotVersion` 赋值，1 用例变红、退出码 1。两次均恢复后复跑回到 29 通过与 0。
- 覆盖：同快照、单次分类、无窗口重合的元数据/L1 候选、门禁未触发/触发、空类与失败两分支、头部排除后递补、全同分按 ID 稳定、K1 并列但 Jev 18→16、无有效分剔除、未截 K2、陈旧 revision 与空摘录丢弃、跨 user/scope 不参与门禁、取消传播、limits 校验、候选携带快照版本。

## 未集成与限制

- 未接 `service.ts`/`policy.ts`/`context.ts`/`retrieval.ts`；`expandL1` 返回类型扩展、K2 与字节预算、事件字段归 P7。
- `applyL1Gate` 名次重算为 O(n²)，未做性能测量；输入规模受 `maxPool` 约束，待真实负载确认。
- 未运行全仓测试、构建、真实 Jev 或数据集；未提交、未推送。
