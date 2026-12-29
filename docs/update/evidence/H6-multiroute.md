# P6：三数据集证据首损与分母统计

阶段：P6；2026-12-14 03:43:16 UTC 开始，04:13:16 UTC 截止。只新增共享评分器与合成夹具测试，未运行真实数据集，未提交、推送或部署。

## 基线与工作区

- 基线 HEAD `447e6fcd6a`，基线证据在 `.artifacts/multiroute/H0/`；`docs/update/evidence/H0-multiroute.md` 冻结 P6 只需该记录列出的写入范围。
- 实际改动：新增 `python/continuum-normalization/tools/score_recall.py`（367 行）、`python/continuum-normalization/tests/test_score_recall.py`（242 行）；`python/continuum-normalization/tools/score_longmemeval_jev.py` 由 129 行改为 16 行薄转发（原 `score()` 保留为 `score_longmemeval_legacy` 别名，`main()` 直接调用共享实现）。未改其他 Python 文件、官方输入、参考答案、judge 或真实数据。

## 冻结接口（`score_recall.py`）

- `DATASET_SPECS`：`longmemeval` = 479 `gold` + 21 `gold_session_fallback`（500）；`longmemeval-v2` = 683 `gold` + 27 `partial_mapping` + 188 `unmapped` + 4 `unresolved`（902）；`membench` = 26628 `gold` + 5 `unresolved` + 4 `unannotated`（26637）。`partial_mapping + unmapped = 215`。
- `DatasetSpec(name, groups, total)`：`score_cases(cases, spec, depth=8)` 先核实际 status 直方图与 `spec.groups` 相等、case 总数与 `spec.total` 相等，不符抛 `ValueError`（含 `denominator` 字样）。
- 每个 case：`{case_id, status, evidence, corpus, arms:{strict,protect}}`；arm 轨迹字段 `candidates, windowScored, afterGate, depth, fused, sent, scored, judged, installed, depthOrdered, l1RecallNew, compensationOnly, unsettled, failure, elapsedMs, costUsd, multiRouteTieWithoutScore, unannotatedCandidates`。缺省按上一位置继承。
- 六位置→十首损：`notInCorpus, notInCandidates, noWindowOverlap, gate, routeCapacity, noFusionContribution, jevCapacity, unscored, postJevOrder, assemblyBytes`。每项官方证据只在第一个丢失位置计 1；`scorable` 为全部官方证据数，`finalHit` 为最终装入数，二者与 `firstLoss` 各桶满足加和。位置链为 `windowScored ⊆ candidates`、`afterGate ⊆ candidates`、`depth ⊆ afterGate ⊆ ... ⊆ installed`；元数据或 L1 候选可无窗口重合而保留到门禁，因此 `afterGate ⊆ windowScored` 不成立，这类证据计 `noWindowOverlap` 而不是报错。违反上述子集关系抛 `ValueError('Evidence stages are not nested')`。
- `_ranking`：固定深度 `recallMacro × mrrMacro × ndcgMacro`，每 case 先算再按 arm 取均值；`recallMicro` 为该 case 深度内证据比例。nDCG 用 `1/log2(rank+1)` 与同长度理想 DCG。
- 分列字段：`positions[arm].l1RecallNewEvidence/candidates/sent`、`flags[arm]`（补偿命中、未结算路数、失败数、累计耗时与成本、全同分无有效分 case 列表）、顶层 `unannotatedCandidates`；`evidence.sessionFallback[arm]` 只计 21/会话级回退的 case 命中。未标证据候选只进 `unannotatedCandidates`，不进入 `firstLoss`，也不产生任何错召字段。
- `score_longmemeval_legacy(directory, allow_partial, diagnostic_mock, expected_cases=500)`：保留原 `STAGES=('beforeGate','afterGate','sent','top8')`、原 manifest/sqlite 校验、原 500 例硬校验（可用 `expected_cases` 参数在合成夹具中下修为 1，生产入口不传即 500）与 `messageEvidenceFirstLoss` 六键。旧 CLI 输出键与语义不变。

## 验证

- 命令：`python3 -m pytest python/continuum-normalization/tests/test_score_recall.py -q`；工作目录仓库根；实际收集 11 项，`11 passed`，原始退出码 0。
- 覆盖：三分母常量冻结；V2 缺失映射与 unresolved 不进消息级分母；十首损互斥加和（`sum(losses)+finalHit == len(official)`）；无窗口重合的元数据/L1 候选保留到门禁并计 `noWindowOverlap`；全同分无有效分只报 flag；补偿命中与运行时分列；手算 Recall/MRR/nDCG（DCG=`1/log2 3`，IDCG=`1+1/log2 3`）；重复证据与重复路行只计一次；嵌套违规与分母不符负例；旧四阶段评分输出与 CLI 转发。
- 负例自审（临时脚本，未入库）：afterGate 含非候选、windowScored 含非候选、depth 超出 afterGate 均抛 `nested`；分母不符抛 `denominator`；语料为空时 `finalHit=0` 且 `notInCorpus` 记 1；`unannotated` 状态不进 `scorable`，均符合预期。

## 未集成项与下一步

- 未运行真实 LongMemEval/V2/MemBench，未接入真实 Jev 事件或 request-view；`score_cases()` 的输入适配器（从 runner 结果构造六位置 trace）尚未写，需 P7 从实际事件与装配结果取字段。
- 首损十类在真实链路中哪个字段供数仍未核（如 `noWindowOverlap` 需 P1/P4 的窗口与融合明细）；当前只保证给定 trace 时口径确定。
- 旧 CLI 的 `expected_cases` 新参数只在合成测试使用；生产 500 例路径未真实运行，未声称通过。
- 主 Agent 下一动作：P7 接线后用真实小样本核六位置字段来源，再按冻结分母跑 P8；真实跑批仍需授权。
