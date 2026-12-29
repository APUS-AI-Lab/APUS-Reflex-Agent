# P7 补充：已持久 request-view 正文改为收件箱行引用

阶段：P7 剩余项单切片；2026-12-12，16:52 UTC 开始，17:16 UTC 截止；17:10 UTC 提前完成。执行者为子 Agent C，独占 `src/autoeval/benchmarks/event_sink.py`、`tests/benchmarks/test_event_sink.py`。本切片只把**已经持久收到**的原生 request-view 正文换成磁盘引用，未改 `source_events_by_seq` 整体策略，未重复上一切片的字段裁剪尝试，也未改 `langfuse_traces.py`（该文件在工作树的改动仍是第一切片交付的 `event_count` 与压缩括号收口）。

## 改动

1. **内存只留索引。** `_CaseTrace.request_view_positions` 按来源会话保存 `(dispatchSeq, turn, step, 收件箱行偏移)`；`request_views` 只装尚未提交到收件箱的视图（批次内暂存，或没有 `state_dir` 的降级路径）。视图正文本来随信封写进 `inbox.jsonl`，不再复制一份常驻内存。
2. **写收件箱时记偏移。** `_append_inbox_batch()` 返回 `{identity: 行首偏移}`；`_append_inbox()` 与 `batch()` 收尾各自登记到 `EventSink._inbox_offsets`，再由 `_index_request_view()` 把已提交视图换成索引条目。偏移由本次实际写入长度累加得出，既有“坏尾只追加一行换行”的修复路径也把该换行计入起点。
3. **投影时按偏移回读。** `_request_views_for()` 在每批投影前装配本批视图：内存副本加全部已持久视图（按偏移 `seek` 后只读一行）。回读时核对 trace key、来源会话、`dispatchSeq`、`turn`、`step`，不符立即 `ContractError("persisted request view does not match its inbox index")`，不退回“没有视图”。
4. **迟到配对与冲突检查保留。** `_known_request_view()` 先查内存副本，再按索引回读原正文；同一会话同一 dispatch 的重复上报仍按正文逐字比较，内容不同抛 `request_view conflict for dispatch <n>`。原始 `_match_request_view()` 的配对规则一行未改。
5. **恢复时重建索引。** `_replay_open_case()` 本来就逐行读收件箱校验身份，这次在同一循环里把每行视图登记成偏移条目，重启后仍能按引用回读。
6. **收件箱与上界不变。** 未新增写入路径、未重写任何既有行、未改 `AUTOEVAL_MAX_PENDING_CLOSURE_BYTES`（默认 64 MiB 原样保留），未引入外部存储。

## 反例（先红后绿）

`tests/benchmarks/test_event_sink.py`：

- `test_persisted_request_view_body_is_read_back_from_its_inbox_line`：第一批发 `turn/start`、`step/start`、`llm/dispatch`（带视图）、`assistant/message`、`llm/dispatch-settled`；断言 `case.request_views == {}`、索引里有 `(3, 1, 1)`；第二批发 `step/end`、`turn/end`，断言原收件箱字节是新文件的前缀（既有行未被重写）、且 `assistant_response` 的 Input 里 `request_view` 与上报值逐字相等。
- `test_a_conflicting_request_view_is_refused_after_its_body_left_memory`：视图正文已离开内存后，同 dispatch 再报一份不同正文，必须抛 `request_view conflict`。

两条都用现有 `.venv` 跑过“去掉回读”的对照（进程内把 `_request_views_for` 换成只返回内存副本、把 `_known_request_view` 换成恒 `None`）：第一条 `KeyError: 'request_view'` 失败，第二条 `DID NOT RAISE ContractError` 失败，均退出 1。恢复实现后两条通过。

## 测试与退出码（真实）

工作目录 `/home/Project/AutoEval`，`.venv/bin/python`（Python 3.12.15，pytest 9.1.1）。

| 套件 | 结果 | 退出码 |
|---|---|---|
| 开工基线（event_sink + evaluation_results + langfuse_traces + observation_projection） | 551 passed | 0 |
| `tests/benchmarks/test_event_sink.py` | 75 passed | 0 |
| 六个受影响文件合并跑（上表四文件 + native_replay_compaction + history_replay_closure） | 582 passed | 0 |
| 全量 `tests` | 9 failed, 1752 passed, 2 skipped | 1 |

全量 9 项失败均与本期改动无关，属既有环境缺件：`test_response_integration.py` 5 项（`ModuleNotFoundError: No module named 'tiktoken'`）、`test_dsh_runner.py::test_the_gateway_route_is_configured_by_default`（缺 `/home/Project/Harness/Deepseek-Harness/.dsh-home/profiles/sdk/cordis.patch.yml`）、`tests/targets/test_isolation.py` 3 项（同一缺件）。本期没有新增失败用例。

`ruff check` 本期新增两行长行已拆分；剩余告警都是既有行（`event_sink.py` 814 行 import 排序与若干既有 E501）。

## 冻结版本

| 文件 | SHA-256 |
|---|---|
| `src/autoeval/benchmarks/event_sink.py` | `6200466e26acfae1b611c288779f03526a0bcae57a176678254f6b2163d5031f` |
| `tests/benchmarks/test_event_sink.py` | `5a3e3c03730ff8661243432fe56a70d87cb5db557fa812b10bf9fd4c5d1b80b5` |
| `src/autoeval/persistence/langfuse_traces.py`（本切片未改） | `04e1ea95d1a55d47fe92677e722db46e847c92c1647a0f1e5cae68ab07b25694` |

基线：AutoEval HEAD `02792b27fdfcc50d4fcaeac8a612a1f9630ad888`；未 stash、未 reset、未暂存、未提交、未推送。

## 未完成与边界

1. **跨批常驻视图仍有区间副本。** `append_event_tree()` 的 `_TreeState.request_views` 仍按 `{**old, **new}` 累积：`event_sink.py` 每次投影传的是全量视图，写入器合并后仍是全量常驻。本切片只保证接收侧不再保留第二份正文；写入器侧要按“已消费即丢弃”收窄，属另一条接缝（`langfuse_traces.py` 内部状态机），未在本次窗口内动。
2. **本批暂存正文仍常驻。** 批次内视图在收件箱提交前仍以内存副本承载（`case.request_views`），这是“迟到配对”能工作的前提，也是后续改成“先提交后投影”的空间。
3. **摘要 request-view 配对**仍未做：`compaction/summary` 不附实际摘要请求与结算，也不标 `unverified`；不从相邻事件猜。
4. **Hub RSS 与有界数值**未测量。
5. 未连真实 Langfuse、未跑真实评测；验证全部为本地替身与事件构造。

## 补节：投影器消费视图后释放正文

阶段：同文件续作；2026-12-12，17:18 UTC 启动，17:42 UTC 截止，17:27 UTC 提前完成。只改 `src/autoeval/persistence/langfuse_traces.py` 与 `tests/persistence/test_langfuse_traces.py`；`event_sink.py` 由主线改动，本次未写。

### 改动

`_match_request_view()` 配对成功、视图正文写进调用节点后，新增 `_release_consumed_request_view()` 从 `_TreeState.request_views` 删除该 dispatch 的正文。已消费身份仍由 `relations_state["request_view_consumed"]`（形如 `s1:3`）保留，所以同一视图再次随批上报仍抛 `request_view already consumed by an earlier call`；配对规则本身（真实 `llm/dispatch` + `llm/dispatch-settled`、三方 `prefixEnd`、会话归属、多候选冲突）一行未改。未消费的视图不动，未来批次的调用仍能配对。上限未提高，`source_events_by_seq` 未碰。

### 新增测试（先红后绿）

`tests/persistence/test_langfuse_traces.py`：

1. `test_a_consumed_request_view_body_does_not_stay_resident`：一次调用的 dispatch、assistant/message、dispatch-settled 同批到达，断言状态里不再有该视图正文、`request_view_consumed == {"s1:3"}`、response 节点 Input 的 `request_view` 逐字保留；下一批（step/end、turn/end）后仍为空。先做对照：进程内把 `_release_consumed_request_view` 换成空操作，该用例 **1 failed**，断言 `state.request_views` 仍含视图，退出 1；恢复实现后通过。
2. `test_a_view_for_a_later_batch_is_not_dropped_before_its_call_arrives`：视图随第一批上报、调用在第二批到达，断言第一批后视图仍在状态里，第二批仍得到 `request_view_status == "native"`。此用例用于防止“有界化”退化成提前丢证。
3. `test_reoffering_a_consumed_view_is_a_conflict_not_a_second_match`：同一视图再次随批上报，仍按已消费身份拒绝。

### 测试与退出码（真实）

| 命令 | 结果 | 退出码 |
|---|---|---|
| `tests/persistence/test_langfuse_traces.py` | 155 passed | 0 |
| `tests/persistence` | 797 passed, 2 skipped（需 DSN） | 0 |
| 全量 `tests` | 9 failed, 1755 passed, 2 skipped | 1 |

全量 9 项失败都不在本文件：5 项 `test_response_integration.py` 缺 `tiktoken`，1 项 `test_dsh_runner.py` 缺 DSH overlay 文件，3 项 `tests/targets/test_isolation.py` 同因缺件；另有 1 项 `test_event_sink.py::test_batch_append_repairs_tail_without_duplicate_inbox_rows` 由主线正在改的坏尾恢复引起（`_pending_batch_events()` 现在需要 `key` 参数，`src/autoeval/benchmarks/event_sink.py:1329` 仍按旧签名调用），不在本次改动文件内。刚开始跑 `tests/persistence` 时出现 2 项失败，复跑同一命令 797 passed，判断为并发写入期间的热加载瞬时结果，已在无并发时确认。

### 冻结版本

| 文件 | SHA-256 |
|---|---|
| `src/autoeval/persistence/langfuse_traces.py` | `0272520fe10f469e2a0971a18ba15802326fba0aa436198ee2e6cdddee797b9d` |
| `tests/persistence/test_langfuse_traces.py` | `0caeb980edbbd139d80aa9e08e4bda5a5b044841734ec3c2a95104c1897f69c7` |

### 未完成

`event_sink.py` 每批投影仍把全量视图传给写入器，写入器合并后立刻释放已消费部分，所以跨批常驻的是“尚未被任何调用消费的视图”，不再是历史全部。若要把接收侧装配也改成只传未消费集合，需要 `event_sink.py` 与写入器共享消费状态，属另一条接缝，未在本窗口内动。摘要 request-view 配对与 Hub RSS 仍未做。

## 补节：跨批来源正文按收件箱位置读回

阶段：P7；2026-12-12，17:34 UTC 启动，17:58 UTC 截止，17:52 UTC 完成。改动 `src/autoeval/persistence/langfuse_traces.py`、`src/autoeval/benchmarks/event_sink.py`、`tests/persistence/test_langfuse_traces.py`、`tests/benchmarks/test_event_sink.py`；主线只改 APUS 构建清单，未与本切片的文件重叠。保留了坏尾逐行校验、已消费视图释放、原事件哈希与 64 MiB 待结算上限。

### 改动

1. 新增 `InboxEventPosition(path, offset, digest)`：一条已持久事件的读取位置与整行 SHA-256；`read()` 定位读回该行、核对摘要后才返回 `event`，不符抛 `ContractError("persisted event does not match its inbox position")`。
2. 新增 `SourceEventIndex(Mapping)`：`_TreeState.source_events_by_seq` 的默认实现。有位置的条目存位置、无位置的条目存正文；`__getitem__` 按需回读，`resident_bodies` 报告仍持有正文的条目数。它不删除任何记录，只改变正文的存放位置。
3. `append_event_tree(..., source_positions=...)`：调用方可给出 `{seq: InboxEventPosition}`。写入器登记索引时优先用位置；本批投影通过 `ChainMap(本批事件, 跨批索引)` 读取，同一批内不重复回读，只对早先批次按位置读。
4. `event_sink.py`：`_append_inbox_batch()` 额外返回每行摘要；`EventSink` 维护 `_inbox_offsets` 与 `_inbox_line_digests`，新增 `_source_positions()` 把本批已提交事件转成位置传给写入器。无状态目录或批次未提交时返回空映射，写入器保留本批正文，正确性不变。

未改变：`_settled_native_replay_prefix()` 的压缩收口判定、请求视图配对与消费释放、原始事件哈希与去重、`AUTOEVAL_MAX_PENDING_CLOSURE_BYTES` 默认 64 MiB。

### 新增测试

`tests/persistence/test_langfuse_traces.py`
- `test_cross_batch_source_bodies_are_read_back_from_the_inbox`：第一批（召回 + step/start 等）写出后断言 `resident_bodies == 0`、`index[5]` 仍读回 `step/start`；第二批晚到结算（`continuum/memory-write-*` 引用 `eventSeq`）投影成 `memory_create` 组，子节点 seq 为 `[10, 12, 14]`。
- `test_a_tampered_inbox_line_is_not_silently_read_as_a_source_event`：改动原行一个字符后按位置读取必须抛错。

`tests/benchmarks/test_event_sink.py`
- `test_projected_source_events_cross_batches_by_inbox_position`：真实 `EventSink` 接收 3 条后，`case.state.source_events_by_seq` 跨批条目 `resident_bodies == 0`，`index[2]` 与收件箱第 2 行原文逐字相等。

三条都用“把位置回读改成直接抛 `KeyError`”的对照确认会红（2 failed 退出 1；接收侧一条在 `resident_bodies` 断言处失败），恢复实现后通过。

### 测试与退出码（真实）

| 命令 | 结果 | 退出码 |
|---|---|---|
| 开工基线：`test_event_sink.py + test_hub_server.py + test_evaluation_results.py + tests/persistence` | 980 passed, 2 skipped | 0 |
| 同一命令，交付版 | 983 passed, 2 skipped | 0 |
| 全量 `tests` | 9 failed, 1760 passed, 2 skipped | 1 |

全量 9 项失败与基线相同且不在本切片文件：5 项 `test_response_integration.py` 缺 `tiktoken`、1 项 `test_dsh_runner.py` 缺 DSH overlay、3 项 `tests/targets/test_isolation.py` 同因缺件。两个跳过项需 Postgres DSN。`ruff` 无新增 F821/F841/F401。

### 冻结版本

| 文件 | SHA-256 |
|---|---|
| `src/autoeval/persistence/langfuse_traces.py` | `9a15da8d29d047eae7176bb893638992bfca98ddcefddfdfb28b0745f4a7d56c` |
| `src/autoeval/benchmarks/event_sink.py` | `e818300514be771bf744178941af7194108b60dcd9b7a64d79bec5313e9c84fd` |
| `tests/persistence/test_langfuse_traces.py` | `71ce8b3d37bbb4b7de39def3c0e03385fb85267dbb07cfcdc07d0c3fe981f6b4` |
| `tests/benchmarks/test_event_sink.py` | `36c4f179174fe13bc867cb5479dbf0baf259bbe358dc1c2193f3ab6120045828` |

### 未完成与边界

- 索引里没有位置的条目（无状态目录、批次未提交、恢复时未重建位置）仍保留正文；这是有意的正确性保底，不是遗漏。
- 位置回读没有缓存：同一批内若多次回查同一 seq，会重复读行；当前 `ChainMap` 保证本批事件只走内存，跨批重复次数受引用数限制，未测大历史下的读放大与 RSS。
- 摘要 request-view 配对与 Hub RSS 仍未做。本切片不能把 L15 全量标为通过。
- 未提交、未推送；改动仅在工作树。
