# P12：真实环境验收（进行中）

## 结论

LongMemEval 单题已通过真实链路全链验收。MemBench 与 LongMemEval-V2 尚未通过。

## 已修复缺陷（AutoEval）

`src/autoeval/benchmarks/event_sink.py` 把投递位置 `delivery_seq` 与来源 `first_seq` 混比。
生产端 `first_seq` 是该来源的首个事件序号（重放可从 5 开始），`delivery_seq` 是 case 内投递位置（从 1 开始）。
两处跨语义比较（`accept()` 第 441 行、`_validate_source()` 第 701 行）会让每个启用原生监控的重放 case 前几条事件被永久拒收，轨迹无法收口，因而没有 trace、没有 Score、Langfuse 无记录。

改法：只对显式 `delivery_seq` 施加其自身下界（≥1），移除跨语义比较；游标守卫保留并把报错改为 `delivery position precedes the drained cursor`。

测试：`tests/benchmarks/test_event_sink.py` 新增 3 条回归（源从 seq 5 开始被接受、已占位置冲突被拒、乱序到达后补洞排空）。
`tests/benchmarks` + `tests/persistence` 共 1370 passed、4 skipped、4 failed；4 条失败均为既有 `tiktoken` 缺失（`test_response_integration.py`），与本改动无关。

## LongMemEval 单题验收证据

- 运行身份：`lme-fix4-20261213T102323Z`，case `ad7109d1`，数据集 `longmemeval-s-official`（sha256 `d6f21ea9…`）。
- 官方结果：`resolved=true`、`reward=1.0`、`accuracy=1.0`；judge `deepseek-ai/DeepSeek-V4.1-Flash`、`judge_mode=non_official`；官方脚本 revision `9e0b455f…`、`script_sha256 ecce9c4c…`（非官方口径，不得称官方成绩）。
- Score：`accuracy=1`、`dataType=BOOLEAN`、`configId=eef4cf93-0c96-4b0c-ade9-70558668089c`、`status=confirmed`、`trace_closed=true`。
- trace：`4646e38d4dfce7f8f212e71532664f97`。
- Langfuse 读回：`events_full` 共 5255 行；根节点 `is_app_root=true`、`name=LongMemEval`、`user_id=lme-fix4-20261213T102323Z`；Score 行在 `scores` 表可查。

## 部署核对

- AutoEval 修复已复制到 `/home/ares/autoeval-release-10ccf437b7.1pPG3n6M/source`，容器内 `md5=198bbf0cb79c1f62b831e00439840712`，与本地一致。
- 隔离三件套：`apus-lme-fix1`（18156）、`lme-fix1-pipeline`（19132）、`autoeval-lme-fix1`（18156 Hub）。
- 未改动任何在途验收容器，未提交、未推送。

## 已知缺口

1. MemBench：4000 轮历史重放后当前 query 阶段报 `native monitor run is not available for binding`，未定位完成。
2. LongMemEval-V2 真实 8 题、多并发、双臂：未开始。
3. 并发与放量（8→16→32）：未执行。
4. 六类真实触发、监控故障恢复、真实进程中断恢复：未执行。
5. 两臂（Continuum on/off）对照：未执行。

## MemBench 真实验收

### 根因

MemBench 数据把每条事实写成独立的无回复 user 轮：`comparative.json` 的 4000 条历史全部是
`role=user`（管线落盘的 `inputs/*.json` 实测 `Counter({'user': 4000})`）。重放写入器
`packages/sdk/server/src/history.ts` 遇到下一条 user 即闭合上一轮，于是 4000 条事实成为
4000 个单消息轮。monitor 的 `bindReplayTurn` 在这种形态下判定
`native monitor replay run is not available for binding`。

排除了的假设：`pendingHandoffs`（提到 100000 仍失败）、outbox 字节/条目上限
（`accepted 13311, count 0, bytes 0`）、投递与凭据（事件全部 202）、轮数阈值
（940 轮交替历史通过）。

### 改法（Benchmark 侧，不改 APUS 通用语义）

`harbor_execution_bridge/membench_inputs.py` 新增 `_dialogue_messages()`：连续无记录回复的
事实合并为一个 user 轮，以 `ACK = "Noted."` 收尾；有记录回复的轮保持原文。
事实文本与顺序不变，只有轮边界改变。

测试：`test_membench_inputs.py` 共 8 项通过，含 2 条新增（连续事实成组、记录回复不被替换）
与 1 条按新语义更新并保留原断言的用例。

### 验收证据

- `mb-fix7-20261213T150921Z`，case `membench:17`：官方环境判分 `resolved=true`、`reward=1.0`、
  `accuracy=1.0`；scorer `benchmark.env.Membenenv.MemBenchEnv.step`，source_commit `f66d8d10…`。
  Score `confirmed`（`configId eef4cf93…`，`score_id b2502571…`），trace `9c9d40ea…` 已收口。
- 规范化后的历史实测为 `user:1 / assistant:1`（原 4000 条全 user）。

### 已知缺口

1. 该次运行的轨迹事件未进 Langfuse：Hub 的 `LANGFUSE_BASE_URL` 当时仍是容器内主机名，
   导出失败且不可补发。已改为 `http://43.156.206.110:8150`，并以 `mb-fix8` 重跑取完整证据。
2. 轨迹事件数 0 但 Score 已写入，属于两个通道的独立结果，不作为通过证据。

## LongMemEval-V2 真实验收（进行中）

### 环境缺口（已修）

APUS 默认 `max_run_request_bytes = 4 MiB`，而 V2 small 档单题历史 77–94 MB，请求在受理前即被拒绝。
源码 `python/sdk/src/deepseek_harness/service.py` 要求三个预算同时覆盖一次最大请求，并按 1 GiB 上限校验：

| 变量 | 值 |
|---|---|
| `DSH_MAX_RUN_REQUEST_BYTES` | 805306368（768 MiB） |
| `DSH_MAX_READING_RUN_BYTES` | 1073741824（1 GiB） |
| `DSH_MAX_PENDING_RUN_BYTES` | 1073741824（1 GiB） |
| `DSH_HISTORY_IMPORT_TIMEOUT_SECONDS` | 3600 |

设置后 `/v1/capabilities` 报 `max_run_request_bytes = 805306368`，V2 任务从「受理被拒」进入 `replay-pending`。

### 数据形态核对

V2 轨迹按 state 切分为 `user`（accessibility tree 观察）与 `assistant`（thought/action），
抽样 20 条轨迹 940 个 state 中 940 个都有 thought，消息序列为 user/assistant 交替，
不存在 MemBench 那种连续 `user` 问题，因此不需要输入规范化。

### 隔离四件套

- `apus-lmev2-fix1` → 10.11.50.36:18157
- `lmev2-fix1-pipeline` → 10.11.50.36:19133（数据 `/datasets`、代码 `/opt/lmev2/code`，均与当前源码同版）
- `autoeval-lmev2-fix1` → 10.92.64.230:18157（Hub，`LANGFUSE_BASE_URL` 用宿主可达地址）

### 状态

旧单题 `lmev2-fix2-20261213T153230Z`（`cdb47c5d`）最终失败：当前问题绑定阶段返回 `native monitor replay run is not available for binding`，不能计作有效判分。

### 压缩配置部署（2026-12-14 01:48 UTC）

`gpu004` 上的 `apus-lmev2-fix1`（开启臂）和 `apus-v2-off`（关闭臂）均已更新各自的 `sdk` 配置补丁：`thresholdRatio: 0.8`、`retainRatio: 0.16`。原补丁以 `.bak-20261214T014805Z` 为后缀保留在同目录，新补丁的 SHA-256 两臂均为 `084ff45ceb2b4e708eadad43fb59c80e379c2e81d26d3c14c2ae2ef9e4e06248`。

在禁网的临时容器中，以两臂各自的 `sdk` 配置和原评测补丁运行 `--dump-config`，部署前后均确认 `compaction-basic` 解析出上述两值。未改镜像、共享源码挂载或其他服务。两臂各有两个未终结的旧任务，服务启动后可能自动续跑；因此原容器仍停止，未续跑旧任务，也未提交新评测。真实压缩与评分证据仍待验证。

### 新阈值双臂各两题（2026-12-14 02:12 UTC）

四个新作业均已受理并进入历史重放，未读到判决。开启臂评测为 `v2-c08-20261214t0203z-on:longmemevalv2`，关闭臂为 `v2-c08-20261214t0203z-off:longmemevalv2`。每臂使用独立容器、运行目录、流水线和 Hub，不启动原容器，不续跑旧任务。两臂使用相同 APUS 镜像与只读源码挂载、相同模型和输出上限、相同 small 档数据，流水线并发均为 2。启动前，两臂各自的 `sdk` 配置解析为 `thresholdRatio=0.8`、`retainRatio=0.16`。

| 题号 | 开启臂作业 | 关闭臂作业 | 两臂共用的实际输入摘要 |
|---|---|---|---|
| `01307e07` | `60e55b6b811549c0be3813cb0033c4c5` | `da03b06811844389828b2a5cc9d4ae95` | `663318fffdabba0d4f67e714616713f8846bcfb0fb60c03099f1d0dd9f8448c5` |
| `025db8ef` | `8f2f48810ccd4acc91a535a646d20499` | `bcd9b384bc6146b3821acf18473bfb4a` | `7f3f4a76f7eb91d19b370fffa1987c506bd4240f8e0592d7431c231b1aee5b78` |

题目文件 SHA-256 为 `0a3ae5ebea938c24d7800e1e0b0828e08ae1646f939a53853b2b8cdc08e292b7`。AutoEval 在 `runs/v2-c08-20261214t0203z/` 保存受理回执，并按原评测标识读回结果。待核对四题判决、Score、Langfuse 轨迹以及关闭臂的实际压缩阈值与压缩次数；未据启动结果判定验收通过。

### 关闭臂真实长历史专项：`86f00073`

单题已启动，未通过最终验收。正式评测 `lmev2-off-native-86f00073-20261213T200237Z:longmemevalv2` 的 job 为 `fbbaf30e80084497a3c6841a176123b2`，APUS run 为 `64eec4370b3140d9af38c4c7a080a4f3`，Session 为 `session-58b16bf0691e455b8c1d72cc362ac1da`。官方 small 档题目、haystack、轨迹三个文件与发布校验值一致；已落盘历史为 3,574 条消息、77,332,052 字节（序列化文件大小）。未裁剪、未调整压缩阈值。

本次只验证原生压缩与作答主链，不使用下文 B 的新 bundle。运行时为 `aba239956d` 原构建（清单 955 项通过），单独挂载关闭臂配置（SHA-256 `32cf5fa76c6deebc71519938820ec376315b8ffa3e8c58bb3e7add85640d0f76`，`pendingHandoffs=65536`）。隔离实例为 `p12-v2-native-apus-b`、`p12-v2-native-pipeline-b` 和 `p12-v2-native-hub-b`；判分沿用官方脚本，首选 `glm-5.2` 不在网关模型列表中，实际使用备用模型 `deepseek-ai/DeepSeek-V4.1-Flash`。

20:11:57 UTC 的原生 Session 采样确认同一会话已完成两次压力压缩：第 49 轮的 `start/summary/end` 序号为 440、441、443，第 61 轮为 552、553、555。两次均无压缩错误且 `generationAdvanced=true`；压缩阈值为 419,430 token。随后重放已闭合 69 轮，第三次压缩刚开始。尚无完整重放回执或当前问题的模型派发记录，不能判定作答通过；Benchamark 判决、Hub 关闭和 Langfuse Score 均待核。受理回执和脱敏 Session 事件摘要已保存于 AutoEval 本地运行目录。

## 双臂 8 题并发 8（2026-12-13 16:08 UTC）

### 输入一致性（双臂可比前提）

| 项 | LongMemEval on/off | MemBench on/off |
|---|---|---|
| 数据集 sha256 | `d6f21ea9…` 两侧相同 | `4388930408453e7b…` 两侧相同 |
| case 列表 | 8 题同序同集合 | 8 题同序同集合 |
| 并发 | 8 | 8 |

两臂部署差异共 21 行，只含 `continuum-memory.enabled: false`、`continuum-jev.mode: "off"`、
`selection: rank` 等功能开关。

### 结果

| 批次 | complete | accuracy | 逐题 | Score |
|---|---|---|---|---|
| LongMemEval on | true | **0.875** | 7 成 1 错（`75f70248`） | 8/8 confirmed |
| LongMemEval off | true | 0.0 | **8/8 missing** | 无 |
| MemBench on | true | **0.875** | 7 成 1 错（`380`） | 8/8 confirmed |
| MemBench off | true | **0.875** | 7 成 1 错（`380`） | 8/8 confirmed |

MemBench 双臂同题同分：两臂都在 `membench:380` 判错，其余 7 题一致判对，说明 off 臂部署可用、
输入一致，且该题的错误不是功能开关造成的。

LongMemEval off 臂 8/8 失败，统一报
`JsonRpcError: native monitor replay run is not available for binding`（missing，非 0 分）。

### 已排除与已确认

已排除（均有实测）：提交重发（两臂各 8 次 `POST /v1/runs`）、重放不完整（两臂重放消息数同为
466–517，即该 benchmark 完整历史）、缺少 `monitor/run-intent`（两臂各 1 条）。

已确认的差异：重放回执 `historyMode`，on 臂 `continuum-active`、off 臂 `native`。
native 模式下 `canPrompt: true` 之后、当前 query 绑定时失败。

### 未解决

`replayRun()` 四个失败条件（`replay !== true` / `root` 不匹配 / `ended` / `messageBound`）
中被置位的是哪一个尚未读出。此前诊断输出写入 stderr，被 Python 服务收进内存环形缓冲，
不进容器日志。下一步需改为写入 Session 事件或运行状态字段，再据此修复。

## 背压修复（B）：`emit()` 容量耗尽不再永久失败

### 缺陷

`packages/session/session-telemetry-autoeval/src/index.ts` 的 `emit()` 在
`run.pending >= pendingHandoffs` 时写入
`run.error = new Error('native monitor handoff capacity exhausted')` 并返回。
`run.error` 一旦置位，`replayRun()` 即判定该 run 不可绑定，当前 query 永不发送。
`pendingHandoffs` 本意是约束**在飞写入数**，却被当成**单次运行可交接的事件总量**，
越限即永久失败。off 臂走 native 重放、事件突发更大，因此 8/8 稳定复现。

### 改法

- 低于预算：同步启动写入，保持原有同步捕获语义。
- 达到预算：记录进入 `run.queue` 等待槽位，不写 `run.error`。
- 新增 `startWrite()` / `drainQueue()` / `scheduleDrain()`：槽位释放后继续消费队列。
- `finish()` 先排空队列与在飞写入，再置 `ended`，避免终态前记录被丢弃。
- 注册前缀（prelude）完成后触发一次 drain。

### 验证

单元：新增 `queues every record when a burst exceeds the handoff slots instead of failing the run`，
先 RED（失败于 `capacity exhausted`），改后 35/35 通过（34 项既有用例无回归）。
测试在远端 Node 24 容器内执行（本机 Node 20 缺 zstd）。

真实：用 `pendingHandoffs: 256`（与 8/8 失败时完全相同的配置）+ 新 bundle
（`types-C9fCUmfU.js`，含 3 处 `drainQueue`、0 处 `capacity exhausted`），
off 臂单题 `lmevoff-bp-20261213T195658Z` 得 `resolved=true`、`reward=1.0`。

### 说明

构建产物在远端容器内生成（`tsc -b` + `tsdown`），以原文件名
`types-B9oiX5vj.js` 覆盖挂载，因此 `mount.js` 的引用不变。
本地 Node 20 无法构建该包（`node:zlib` 缺 zstd），这是既有环境限制。
