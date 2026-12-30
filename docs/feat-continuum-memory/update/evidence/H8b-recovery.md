# P8b：原生监控预登记与启动恢复

阶段：P8b 恢复切片，2026-12-12 18:15–18:40 UTC，提前完成隔离验收。基线 [P8a](H8a.md)、[挂载](H8b-mount.md)、[共用视图](H8b-view.md)、[P6 队列](H6.md)。

改动：原生监控 `index.ts`、`intent.ts`、`mount.ts`、`outbox.ts` 与实际 Loader 测试。没有改 SDK 恢复流程、正式目标、评分、历史源数据或远端实例。

行为：意图持久读回后，从原 Session 定位尚未接通捕获时的事件，按原序排在 `run/start` 之后提交，再接正常捕获；条数超过现有 handoff 限额时持久标记退化、阻止投递，不修改原 Session 正文。终态写入前登记待投递 run 身份。重新启动实际挂载后，按原 Session 意图核对并续发已经持久化终态的队列，不打开 Agent 或重跑任务；查询确认收口后移除待投递索引。启动恢复不抢占尚无终态、仍可按原 replay 身份继续的运行。

测试：`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run packages/session/session-telemetry-autoeval packages/sdk/server`，28 文件、171 项通过、0 失败、0 跳过，退出 0。先分别复现挂载重启不恢复待发事件、意图后早到的 Session 事件丢失；改后隔离回环只收到原投递序号，重启实例没有新建 Session。又构造 10 个早到事件超过 8 个 handoff 限额，确认拒绝登记且无发送。

证据：启动恢复 RED（本地日志：`H8b-boot-recovery-red.log`）、早到事件 RED（本地日志：`H8b-early-red.log`）、最终回归（本地日志：`H8b-recovery-final.log`）。P7 的隔离长历史数据见 [H7 预算](H7-budget.md)：在测得的路径上验证逐批/一次投影节点等价，但未逼近 64 MiB、未跑真实长压缩，不把这些结果当生产容量保证。

未完成：进程在终态落盘前丢失的普通非 replay 工作不自动重跑，也未证明能从所有中断位置补全；未做完整远端制品、真实网络或真实 Langfuse 验收。摘要请求没有原生派发身份时仍为不可核实。P10 的来源事件登记、正式文档目录和候选还需核对。
