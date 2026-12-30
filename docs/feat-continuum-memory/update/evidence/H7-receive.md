# P7：Hub 常驻正文与重启恢复切片

阶段：P7（主线接收切片），2026-12-12 16:01–16:26 UTC；本切片提前完成。压缩证据由另一写入者在 H7.md 交回，不能用本记录替代该部分。

基线：AutoEval `02792b2` 工作树，继承 [H3](H3.md) 身份冻结及生产评分关联，不改这些规则。改动 `src/autoeval/benchmarks/event_sink.py`、`tests/benchmarks/test_event_sink.py`；共享投影文件的 `TrajectoryRecord.event_count` 由投影执行者单独写入并验收。

新增或变更接口：`_CaseTrace` 与 `_SourceTrace` 不再保留已投影的完整事件数组；根轨迹持有准确事件数、原来源位置、最大结束时间及唯一终态报文。`_RecoveryCase` 扫描收件箱只保存身份摘要和位置；正式恢复重放索引字节偏移，回读单条后按摘要验证，不把整个历史装入等待表。原 `inbox.jsonl` 不删、不改。没有变更对外接收协议。

测试：在 `/home/Project/AutoEval` 以 `.venv/bin/python -m pytest tests/benchmarks/test_event_sink.py tests/benchmarks/test_evaluation_results.py -q` 执行，135 项通过、退出 0。新常驻正文反例在改前 1 失败、72 未选中、退出 1；改中发现一条旧测试用内部正文数组验证不重复扫描，改为验证数组已移除、独立计数和时间仍递增。重启回归核对来源顺序、节点名和原始收件箱逐字一致。

证据：改前失败（本地日志：`H7-state-red.log`）、最终接收及评分回归（本地日志：`H7-recovery-final.log`）。

已知缺口：接收进程仍需要将当前请求批次暂存；活动乱序报文、每来源的完整请求视图和投影索引尚待有界化。坏尾修复与批次 journal 仍有整段装载路径，长历史 RSS 和有界数值未测。本切片不能说明 L15 全通过。

下一阶段可依赖：P3 冻结身份不变；投影得到原来源位置、准确计数、同一最终回答及时间；恢复时每条历史事件从原收件箱按位置校验，不伪造不存在的报文。
