# P4b：未就绪回执与准入续作

阶段：P4b；目标恢复行为已有本地证据，整阶段命令未通过。

基线：APUS `f94d851fde`、[H0](H0-baseline.md) 和 [H4a](H4a.md)。验证版本 SHA-256：SDK Server `83ff4ba596d07f22efa31ac90762b52671d270a46d130323922138559ce27eab`；Continuum service `2b1d4aed028c7de8b0eefc85c0a35edfe17d6766144065002e5efd21e20871fd`。

改动文件：`packages/sdk/server/src/server.ts`、`packages/context/continuum/src/service.ts`、`packages/sdk/server/tests/history-continuum-composition.spec.ts`、`packages/sdk/server/tests/history-replay-recovery.spec.ts`。未改压缩策略、回执事件结构、Python、监控协议或外部服务。

新增或变更接口：无新公共方法。`performOrRecoverReplay()` 验证同一身份的历史回执；已就绪回执直接返回，先前不可提示的回执保留，不覆盖。最新回执有未确认索引、未完成准入或可恢复压力失败时，持匹配 intent 恢复；没有 intent 的历史拒绝接管。不就绪回执不留在进程请求缓存，状态未变时不追加等价回执。监控后的当前提示读取同一 replay 的最新回执，拒绝已经成功结算后再追加的回执。

准入证据：`resumeSettledIndexes()` 根据候选写入 ID、已提交记录与索引游标恢复未确认的词法条目；`indexOnlyJudgement()` 只在记录和此前的 L1 标签可核时从结算事实复用判断。只缺索引确认时保留已提交的来源、记录、判断及队列事实。其他恢复沿用既有 admissions 队列、prepared 检查点和稳定的 `replayId + step/end` 写入身份。

测试：APUS 根目录，Node 22.20.0。单独运行恢复场景时先得到「恢复索引后仍返回旧回执」及「只缺索引却重判」的失败，再分别修复；两组原始退出码均为 1。最终 `./node_modules/.bin/vitest run packages/sdk/server/tests/history-continuum-composition.spec.ts packages/context/continuum/tests/replay-admission-recovery.spec.ts packages/sdk/server/tests/history-replay-recovery.spec.ts` 11 通过，退出 0。反例覆盖未确认、已排队未确认、没有匹配意图、已有历史但尚无回执，以及恢复前拒绝和恢复后只发送一次当前问题。

测试总入口：`./node_modules/.bin/vitest run packages/sdk/server packages/context/continuum` 返回 1；当时 531 通过、2 失败、1 跳过。随后新增无意图反例并复跑得到 532 通过、2 失败、1 跳过；命令的 `--exclude '**/live-compaction-admission.spec.ts'` 没有排除项目下的该文件。两个失败均来自要求真实 Reflex 的测试，当前没有向测试注入真实配置；未联系端点。限定文件的 `git diff --check` 退出 0。

证据：回执 RED（本地日志：`H4b-resume-red.log`）、只补索引 RED（本地日志：`H4b-index-only-red.log`）、最终定向测试（本地日志：`H4b-focused.log`）、整套结果（本地日志：`H4b-suite.log`）、新增无意图反例后的整套结果（本地日志：`H4b-isolated-suite.log`）。

已知缺口：要求接真实端点的 2 项未通过，跳过的 1 项不计作通过。尚未测试跨进程的正式监控回执续作或真实 Jev 中断；未运行本地产品构建。正式文档、事件注册和候选仍按 P10 合拢。

下一阶段可直接依赖：不可提示的历史回执保留；状态修复后可追加新回执；当前问题只从原 `session/prompt` 进入；没有匹配 intent 或最新回执仍不就绪时，不重新发送问题。
