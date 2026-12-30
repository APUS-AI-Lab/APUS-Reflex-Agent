# P7：收件箱坏尾与已消费请求视图

阶段：P7 接收与释放切片，2026-12-12 17:17–17:42 UTC，提前完成。基线 AutoEval `02792b2` 工作树，加 [压缩判断](H7.md)、[接收](H7-receive.md) 及 [视图索引](H7-views.md)。身份规则和生产评分接口不变。

改动文件：`src/autoeval/benchmarks/event_sink.py`、`tests/benchmarks/test_event_sink.py`；投影写入者另改 `src/autoeval/persistence/langfuse_traces.py` 及对应测试，详见 H7-views。未改 P3 的冻结身份、原生压缩写入方和正式配置。

行为：坏尾恢复逐行验证原收件箱，按最多 1 MiB 的块复制原有完整前缀，只有可由持久批次证明的尾部才替换。批次日志在进程中只缓存文件路径、批次序号与 case 键，按需读取相关 case；不长期缓存正文。已持久的乱序事件只存读取位置，待缺口补齐按原引用和摘要读回。投影接受请求视图后释放正文；接收器下一批不再为已消费的派发重读视图，仍能按原位置核对同身份异文。

测试：AutoEval 根目录，`.venv/bin/python -m pytest tests/benchmarks/test_event_sink.py tests/benchmarks/test_hub_server.py tests/benchmarks/test_evaluation_results.py tests/persistence -q`，980 项通过、2 跳过、0 失败，退出 0。改前分别复现坏尾整文件读取、日志缓存、两条乱序事件正文等待、已消费视图重复读回；相关定向命令均退出 1，最终一并转绿。

证据：坏尾 RED（本地日志：`H7-tail-red.log`）、日志缓存 RED（本地日志：`H7-journal-red.log`）、乱序 RED（本地日志：`H7-held-red.log`）、重复读取 RED（本地日志：`H7-view-reload-red.log`）、最终回归（本地日志：`H7-bounded-final.log`）。两个跳过项需要 Postgres DSN。跨批配对测试保留原收件箱字节和节点请求原文，不把释放正文等同于删除原始记录。

已知缺口：`source_events_by_seq` 仍保留供跨批来源引用用的事件正文；按 case 读批次日志仍需暂存本 case 的待修复报文。实际摘要请求配对和大历史 RSS 仍未证。本切片未扩大 64 MiB 待结算上限，不能据此将整个 P7 或 L15 标为通过。
