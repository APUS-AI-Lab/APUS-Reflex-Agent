# P3：Node ranker 适配器

阶段：P3；2026-12-14 03:43:16 UTC 开始，恢复期 08:26 UTC 复核，08:47 UTC 截止。本包实现与三套测试完成，14/14 通过。

## 基线与文件哈希

- 仓库 `/home/Project/Harness/APUS-Reflex-Agent`，HEAD `2df4da33af3d`，未提交、未推送、未构建。
- 恢复前把六份文件原样备份到 `.artifacts/multiroute/recovery-20261214/P3/`，并记录哈希。
- `packages/context/continuum/src/l1.ts`：`f4737287aa5740060f90e6c53d41e74153d00ce3e49c1b7b08a20b33a855b798`
- `packages/context/continuum-normalization/src/index.ts`：`76b6989c02905333efd273c4344445deb5febf81f551c685224692e34449745a`
- `packages/context/continuum/tests/l1-adapter.spec.ts`：`01f677ee99ece8ca129da33e1648eed4265181bb07ba3a0437e93a9df3a017c4`
- `packages/context/continuum-normalization/tests/stored-ranking.spec.ts`：`681005f8adbf25948f297cabbfb4f2955b1096a458030c0950c4d4af2debee5d`
- `packages/context/continuum-normalization/tests/sqlite-worker.spec.ts`：`15a6b3a2f6e76f029326e69ca1ffd85abd808a0cc06efcf76179c42203ded61b`

## 接口（稳定，P4 直接导入）

`ContinuumHybridTextRanker extends ContinuumTextRanker`，新增三个方法；旧 `rank()`、`L1RankedRecord`、`ContinuumL1Index` 不变。

- `indexDocument(record, signal): Promise<DocumentContribution>`，worker 方法 `continuum.indexDocument`。
- `rankStored(selector, query, candidateGroups, limits, signal): Promise<HybridDraft>`，worker 方法 `continuum.rankStored`。
- `fuse(selector, routes, limits, signal): Promise<FusionResult>`，worker 方法 `continuum.fuse`。
- `SnapshotSelector` 带必需 `indexPath`（H0 增补）。

## 恢复期修正

- `RankedRouteRow.key` 与 `UnrankedRecord.key` 改为嵌套解码：`decodeMatch`/`decodeUnranked` 读 `value.key`，与冻结类型一致；旧实现读顶层字段，真实 worker 的嵌套 `key` 会整体失败。替身数据与断言同步改为 `{ key: { recordId, revision } }`。
- 替身启动器改为可执行 POSIX shell（`exec node`），不再依赖 `.mjs` 可执行位；替身自行应答 `normalizerInfo`。
- 清除 `l1.ts` 中接口后的多余空行。
- 复核：取消、超时、worker 退出、dispose 后请求分别保留原因；dispose 先判，返回 `Continuum ranker is closed`。

## 命令与退出码（实际）

```
PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run packages/context/continuum-normalization packages/context/continuum/tests/l1-adapter.spec.ts
```

退出码 `0`，3 个文件、14 个测试全部通过（stored-ranking 8、l1-adapter 5、sqlite-worker 1）。

```
PATH=/opt/node22/bin:$PATH ./node_modules/.bin/tsc -p packages/context/continuum-normalization/tsconfig.json --noEmit
PATH=/opt/node22/bin:$PATH ./node_modules/.bin/tsc -p packages/context/continuum/tsconfig.json --noEmit
```

normalization 包退出码 `0`；continuum 包对本包 `l1.ts`、`l1-adapter.spec.ts` 无错误（其余错误来自工作树中的其他期改动，未触碰）。

## 真实两记录互读

`sqlite-worker.spec.ts` 启动真实 Python `dsh_continuum_normalization.worker`（隔离模式，源码路径加 `/tmp/lm-judge-venv` 站点包），用真实 `ContinuumMemoryIndexStore` 写入两条记录，再经 `rankStored` 与 `fuse` 读回：`candidateKeys` 含 `record-a/revision 1`、`record-b/revision 1`，直接路 `2` 与元数据路首行均为 `record-a`，融合首条为 `record-a` 且贡献含 `2` 与 `metadata`。该用例通过，退出码 0。

## 未集成与边界

- 未运行其他包测试、全仓测试、构建或真实模型；未提交、未推送。
- 生产装配（`context.ts`/`service.ts`）调用方未在本期接线，由 P7 承担。
- P4 需改为导入本包 `ContinuumHybridTextRanker` 并删除重复定义。
- `budget-excluded`/`unsettled` 原因在 Python 尚未产出，仅类型与解码预留。
