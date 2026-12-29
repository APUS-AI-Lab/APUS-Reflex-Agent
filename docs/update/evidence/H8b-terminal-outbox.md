# P8b：恢复尚未入队的终态

2026-12-13 00:46 UTC 开始，01:06 UTC 截止；本切片在本地验证完成。普通任务的监控写入器在索引已提交、`run/end` 尚未入队时中断，旧启动恢复会跳过该运行。

修复：在同一个持久索引记录中保存原运行 ID、根 Session、终态及其时间。恢复先读回原运行意图，仅当原队列存在且终态记录可核对时补写结束事件；已经入队时不重复写，无终态记录或状态无效时不补造。业务任务不重发。修改位于 [监控后端](../../../packages/session/session-telemetry-autoeval/src/index.ts)、Loader 与恢复用例及配套双语说明；不新增 Session 事件或更改会话日志格式。

改前反例：实际 Loader 回环测试在指定入队断点抛出错误，新实例未恢复原运行。1 失败、4 通过，退出 1。改后相同场景核对四个投递序号、原终态报文逐字段一致且只投递一次，重启后无新建 Session；旧索引和损坏索引均不凭空产生终态。

最终：`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run packages/session/session-telemetry-autoeval packages/sdk/server/tests/monitor-replay-restart.spec.ts`，8 文件、30 项通过，退出 0；双语配对与 `git diff --check` 通过。见 改前（本地日志：`H8b-terminal-outbox-red.log`） 和 最终（本地日志：`H8b-terminal-outbox-final.log`）。

仍未覆盖：业务终态尚未写入索引、或原生源事件队列本身未提交时的全部故障；不从不完整的 Session 推断业务结果。没有执行远端、中断真实服务或真实发送；此记录补充 [H8b 恢复](H8b-recovery.md)，不升级 [P11](H11.md) 清单为部署候选。
