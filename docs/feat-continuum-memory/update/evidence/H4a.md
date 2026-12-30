# P4a：压缩认领与已闭轮进度补齐

阶段：P4a；2026-12-12，首轮 14:58–15:28 UTC；主线代码和三组指定测试已完成，正式持久类型记录留给 P10 合拢。

基线：APUS `f94d851fde` 加 [H0 指纹](H0-worktrees.json)，SDK Server、重放 writer 和恢复测试在开工前已有未提交内容。验证版本 SHA-256：server.ts `1c87c0f4217e15e131e9293313c9ebb73399aac3f80a103fdc2214b3b8b74cb1`；history.ts `d519c6789d828edd30d51634deb8ec2d1a6d5db5d3ce8b3f444403c2b1d1617d`；恢复测试 `bf92d3dc719c3f294db129b48624f535089f2e9b4241741644ccbc3e3e5aaa9e`。

改动文件：SDK Server 的 `src/server.ts`、`src/history.ts`、`tests/history-native-recovery-compaction.spec.ts`、`README.md`、`README.zh.md`、`README.i18n.yaml` 和本期证据。`region.ts` 未改；该事务原本已按 start → summary → replacement → end 写入，断点测试验证恢复不会重做已持久化的摘要。不改回执选路、压缩阈值、保留尾部及 active 准入。

新增或变更接口：`recoveredReplayPressure(events, turn, stepEndSeq, closedThroughSeq?)` 返回认领、推断、失败或需现测。writer 的 `settleTurn(turn, nextMessageIndex, stepEndSeq, closedThroughSeq?)` 在缺对应进度时执行，第四个参数指已持久化的轮末；已有匹配进度的轮次跳过。`debug/history-replay-progress` 新增可选 `pressureEvidence: 'inferred-from-closed-turn'`；仅已闭轮无压缩记录时补写，并且不写 token 数。旧进度缺字段仍按原字段读取。

来源核对：`compaction/end` 本身不存区间。轮次由真实 `step/end`、压缩开始与结束、以及已有 `turn/end` 的顺序验证；替换区间取自 `compaction/summary`，须与紧随其后的 `compact-checkpoint` 替换区间和来源序号一致。压缩保留尾部，不要求把当前轮全部消息压入摘要。记录不完整或有冲突时不认领、不重问摘要、不发送当前 query。已闭合且在写出摘要之前就失败的尝试，开放轮次保留既有重试行为。

测试：在 APUS 根目录用 `/opt/node22/bin` 下 Node 22.20.0，执行 `./node_modules/.bin/vitest run packages/sdk/server/tests/history-native-recovery-compaction.spec.ts packages/sdk/server/tests/history-native-pressure.spec.ts packages/sdk/server/tests/history-replay-recovery.spec.ts`。改前既有测试 10 通过，退出 0；新加「压缩和 turn/end 已落盘、progress 未写」用例后只运行恢复文件，1 失败、6 通过，退出 1，失败值为没有压缩结果字段；改后三文件共 16 个，16 通过、0 失败、0 跳过，退出 0。命名文档配对和限定路径 `git diff --check` 均退出 0。

证据：基线（本地日志：`H4a-baseline.log`）、目标失败（本地日志：`H4a-closed-red.log`）、最终测试（本地日志：`H4a-final-vitest.log`）、持久类型检查（本地日志：`H4a-persistence-check.log`）。测试覆盖：end 后轮未闭、轮已闭但无进度、无压缩的已闭轮、仅 start、仅摘要未结束、区间错误、轮次错误。错误区间和错误轮次由既有持久读取校验拒绝，未触发摘要或当前问题；不完整但可读的 bracket 由新恢复分支拒绝。中间两轮发现构造的错误区间有一次恰好未改变单节点区间、一次提前触发令牌投影校验；改用持久来源列表与实际区间不符的反例。

已知缺口：只读 `verify-persistence-changes --json` 退出 1。除本期 `pressureEvidence` 外，检查还发现原先未生成的六个 replay 压力字段和 `exec/endpoint`、`job/registered`；生成器会一起更新共享目录，留到 P10 统一生成和核对，不把本轮 README 配对通过写成持久目录通过。未运行本地编译、未部署、未进行真实进程中断或真实模型调用。

下一阶段可直接依赖：已关闭轮次的 `throughSeq` 必须指向原 `turn/end`；匹配的已持久来源不会重新追加；可以补写缺失进度，但不认领不完整的压缩；P4b 仍需处理回执与 active 准入续作。
