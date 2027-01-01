# P7：受控长历史的 RSS、队列字节与点读次数

阶段：P7 规模验收切片；2026-12-12，18:16 UTC 启动，18:40 UTC 截止，18:24 UTC 完成。**未修改任何产品代码**；测量脚本在隔离临时目录运行，用真实 `EventSink` 与真实投影写入器，事件为脚本构造，不含真实轨迹、不连真实服务、未安装依赖。

## 复现命令

```bash
cd /home/Project/AutoEval
# 无 flush 的批边界（现状：turn 内无 session/flushed）
.venv/bin/python /tmp/p7-budget/measure.py 500 300
# 每轮带 session/flushed（对应原生日志的真实落盘节奏）
P7_FLUSH=1 .venv/bin/python /tmp/p7-budget/measure.py 100 300
P7_FLUSH=1 .venv/bin/python /tmp/p7-budget/measure.py 200 300
P7_FLUSH=1 .venv/bin/python /tmp/p7-budget/measure.py 500 300
P7_FLUSH=1 .venv/bin/python /tmp/p7-budget/measure.py 200 4000
# 回归基线
.venv/bin/python -m pytest tests/benchmarks/test_event_sink.py \
  tests/benchmarks/test_hub_server.py tests/benchmarks/test_evaluation_results.py \
  tests/persistence -q
```

脚本 SHA-256：`bce4867b2a0819f24796e88e07bb8c4802addf49e1a37b10a7e28d528080a706`（只做运行期插桩：进程内包装 `InboxEventPosition.read` 计数，结束时还原；产品代码零改动）。每条命令的工作目录 `/home/Project/AutoEval`，解释器 `.venv/bin/python`（Python 3.12.15）。

## 原始结果（真实退出码均为 0）

| 规模 | 轮数 | 正文/轮 | RSS 增长 | tracemalloc 峰值 | inbox 字节 | 待结算字节 | 点读次数 | 点读字节 | 节点数 | 逐批=一次性 |
|---|---|---|---|---|---|---|---|---|---|---|
| 无 flush | 50 | 300 | 1,856 KB | 1,535 KB | 240,611 | 53,692 | 500 | 352,100 | 351 | 是 |
| 无 flush | 200 | 300 | 6,736 KB | 5,803 KB | 962,828 | 219,006 | 2,000 | 1,408,400 | 1,401 | 是 |
| 无 flush | 500 | 300 | 17,912 KB | 15,030 KB | 2,410,628 | 551,706 | 5,000 | 3,521,000 | 3,501 | 是 |
| 带 flush | 100 | 300 | 4,656 KB | 3,280 KB | 545,556 | 120,020 | 1,005 | 707,721 | 801 | 是 |
| 带 flush | 200 | 300 | 8,400 KB | 7,356 KB | 1,092,711 | 242,570 | 2,005 | 1,411,921 | 1,601 | 是 |
| 带 flush | 500 | 300 | 19,756 KB | 16,415 KB | 2,735,511 | 610,970 | 5,005 | 3,524,521 | 4,001 | 是 |
| 带 flush | 200 | 4,000 | 9,744 KB | 7,839 KB | 1,832,511 | 978,671 | 2,005 | 2,895,220 | 1,601 | 是 |

每次运行结束前取样：`cross_batch_index_entries = 5`、`cross_batch_resident_bodies = 0`。跨批索引只保留收件箱位置，不持有正文，与 H7-views 的切法一致。

## 读法与结论

1. **逐批与一次性等价成立。** 每个规模都用同一份事件重跑 `record_trajectory()`，比较 351–4,001 个节点的 `(name, session_seq, source_session_seq, parent_name)` 四元组，全部相等；`signature_equal` 为 `true`。对照时必须给一次性路径同样的 `benchmark`，因为根节点名取自它（`LongMemEval` vs `Trajectory`），且 `run/end` 在接收路径是服务受理、不写节点。
2. **点读次数等于事件数，不随历史放大。** 500 轮 300 字节时点读 5,005 次、共 3.52 MB，正好是 4,001 条事件各被读回一次；没有出现同一事件被反复点读。尾巴处多出的 5 次对应最后一个未封闭轮次的 5 条跨批索引。
3. **RSS 随轮次近似线性增长，但有界的是索引而非投影。** 500 轮时 RSS 增长约 17.9–19.8 MB、tracemalloc 峰值 15–16 MB，约为 4.0 KB/轮；带 flush 的两次复跑分别得到 8.4 MB/200 轮与 7.36 MB tracemalloc 峰值，与首次结果相差不到 2%。增长来自待结算尾部（`pending_closure`）与已写节点对象，不是 `source_events_by_seq`（5 条、0 条正文）。
4. **待结算字节按轮累计，未接近上限。** 500 轮、300 字节时 611 KB；200 轮、4,000 字节时 979 KB；距 64 MiB 上限约 66–110 倍余量。它随 `turn/end` 保留轮次增长，不会自行释放，因为本构造没有在轮内给出 `session/flushed`。
5. **`session/flushed` 不减少待结算量。** 带 flush 与不带的两组曲线几乎重合（500 轮分别为 19.8 MB / 610 KB 与 17.9 MB / 552 KB），说明本轮构造的 flush 不是当前收口分支的释放键；真正的释放依赖原生重放进度（`debug/history-replay-progress`）与压缩收口，本测量未构造该路径。

## 未测到或未证实的指标

- **没有测重放进度路径下的待结算释放**：未构造 `debug/history-replay-progress` 与对应压缩括号，因此“历史轮已结算后尾部释放”的字节曲线缺失。
- **没有测真实 `session.flushed` 频率与真实正文长度**：全部为脚本构造的固定长度正文与逐轮 flush。
- **没有测 64 MiB 上限边界**：最大只到 979 KB，未做逼近上限或超限拒绝的测量。
- **没有测多 case 并发与多来源会话**：每次只跑一个 case、一个来源会话。
- **没有测恢复路径的 RSS**：重启后按位置重建索引的内存曲线未测。
- **没有测真实 Langfuse 客户端**：使用测试替身，flush 不产生网络开销。

## 回归

交付前同一命令 `tests/benchmarks/test_event_sink.py + test_hub_server.py + test_evaluation_results.py + tests/persistence`：**983 passed, 2 skipped，退出 0**（跳过项需 Postgres DSN）。产品文件哈希与 H7-views 记录一致，本切片没有改动它们。
