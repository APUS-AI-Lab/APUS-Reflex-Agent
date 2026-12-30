# P5：Jev 门禁触发与 K1/K2 精选交接

阶段：P5；2026-12-14 03:43:16 UTC 起，04:13:16 UTC 首期超时；04:48 UTC 完成本包；恢复期 08:47 UTC 截止，在 HEAD `2df4da33af3d9c7d0061d7b3af263a5bea513510` 上重新施加并补齐持久化兼容。**状态：本包实现与测试完成，未集成、未提交。**

## 基线与改动

- 恢复期备份（改动前原样）：`.artifacts/multiroute/recovery-20261214/P5/`，含 `index.ts`、`index.spec.ts`、`H5-multiroute.md`、`product-memory.ts`。
- `packages/experimental/continuum-jev/src/index.ts`，SHA-256 `4dda5f43e83218395dc0782dafbfd7d219c4a9a486761ca3dfd0fb81a9acb9db`，相对 HEAD +121/−16。
- `packages/experimental/continuum-jev/tests/index.spec.ts`，SHA-256 `fa6eb86a41c7b737d0c5aeb8fce5f167dc49f3ee0eee0c95a9c3c9fd558bd847`，+150/−1。
- `packages/experimental/continuum-jev/src/product-memory.ts`，SHA-256 `eeb724bd04c26a5b5f649abc8c376079cba518456bdf3cd947e7305ffd4eeba3`：`candidatePool` 接受 `'hybrid'`，默认仍 `'lexical'`。
- `admission.spec.ts`、`taxonomy.spec.ts` 未改动；`cordis.patch.yml` 的两行差异不属本期，未触碰。

## 实现（方案 P5 第 1–4 条）

1. **门禁触发**：`gateApplies()` 只按去重 `pool.length > routeAbove`，去掉 `threshold || canExpand` 前置；rank 大池与无 `expandL1` 调用也进入分类门禁。触发且类别全空时 active 空选。
2. **K1/K2 来源**：`input.limits.maxRerankCandidates` 为 K1（缺省 8），`input.limits.maxCandidates` 为 K2；校验 `1 ≤ K2 ≤ K1 ≤ 16` 且 `K1 ≤ maxPool`，非法抛 `TypeError`。`MAX_JEV_QUESTIONS` 仍是协议上限，`pool.slice` 按 K1。
3. **rank 精选**：relevance 降序、输入索引稳定排序，只从已评分项取 K2；`rankedIds` 留全量明细，`selectedIds` 仅 K2，未评分不占位不补位。threshold 仍按 `minRelevance`，不受 K2 影响。
4. **配置面**：`ContinuumJevConfig` 增可选 `maxRerankCandidates`/`maxCandidates`；未给 `input.limits` 时用它们，均缺省则 K1=K2=协议上限 16，legacy 调用不变。
5. **持久化兼容**：`ContinuumMemoryDecisionPolicy.maxRerankCandidates`/`maxCandidates` 改为可选，JSDoc 说明旧回执可缺省、缺省应读作未知而非零。运行时仍照常写入两值，测试预期未改。

## 接口信封（供 P7 对齐，未改 context.ts）

- 本包声明 `ContinuumL1Expansion = Awaited<ReturnType<ExpandContinuumL1>> & { gateEvidence?, candidateKeys?, active? }`，`MemorySelectionRequest.expandL1` 改用 `ContinuumL1Expander`。
- 识别方式：`expandL1` 结果带 `gateEvidence` 即视为 P4 已去重、已门禁、已融合的 `HybridRecallPlan`；此时不执行旧单池过滤，直接用返回候选作送评池，并以 `gateEvidence.excludedKeys`、`candidateKeys` 记 `l1Gate`；`active === false` 时空选。
- `HybridGateEvidence` 只声明 selector 读取的 `triggered`、`status`、`excludedKeys`，与 P4 `L1GateEvidence` 字段名一致。P7 需把 context 侧回传与这三字段对齐；若 P4 改名，本处随之调整。

## 测试与类型证据

命令：`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run <五个源码 spec>`

- 五个源码测试文件（index、admission、taxonomy、checkpoint、composition，不含 build 派生的 product-bundle）：**5 文件、129 通过、退出码 0**。
- 整包（含真实 Loader 的 product-bundle）：**6 文件、144 通过、1 跳过（145）、退出码 0**。evaluation 用例显式提供可信 `CONTINUUM_MEMORY_USER_PARTITION` 和临时 `CONTINUUM_MEMORY_INDEX_PATH`，并断言 hybrid、K1=16、K2=8，服务正常激活。日志 `.artifacts/multiroute/recovery-20261214/main-integrated-jev-final.log`。
- 类型检查：`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/tsc -b packages/experimental/continuum-jev/tsconfig.json`，退出码 0，无输出。
- 新增覆盖：rank 无 expandL1 且 pool>routeAbove 触发；pool 恰等 routeAbove 不触发；K2 只截已评分项；K1=16 送评 16 问；K2>K1、K1>16、K2=0、K1>maxPool 四组拒绝；threshold 不受 K2 影响；hybrid 已门禁池不重复过滤；触发门禁无 active 候选时空选；未触发空类继续其他路；hybrid 后正文失败空选；17 条候选未评分项不入 `selectedIds`。
- 既有回归：23 类 16+7 分批、第二批失败 `transport` 空选、threshold `minRelevance`、准备回执与持久化用例继续通过。

## 未集成项与风险

- 未改 Continuum 消费端、`context.ts`、Python、部署补丁、README（留 P8）；未提交、推送、部署、构建或调用真实模型。
- `product-bundle.spec.ts` 已随 P7 的 hybrid 部署补丁更新，显式提供可信身份并验证真实 Loader 激活；不再有待处理的默认值冲突。
- `runtimeConfiguration()` 的 K1/K2 已由 P7 在 Continuum 类型中声明，并由 pre-step 消费端传入 selector limits。
- 旧回执缺 policy 两字段时，消费端不得据此推断 K1/K2；「未评分不补位」在本包由 `selectedIds` 截断保证，P7 需验证与字节预算叠加一致。
