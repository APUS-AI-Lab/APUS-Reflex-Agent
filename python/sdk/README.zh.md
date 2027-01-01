# APUS Reflex Harness Python SDK

[English](README.md) | 中文

用于通过 stdio 上按行分隔的 JSON-RPC 驱动 APUS Reflex Harness 的 Python 子进程 SDK。安装 `deepseek-harness-sdk` 时，会同时安装当前平台上版本完全相同的 `deepseek-harness-runtime-bin` wheel 包。

```sh
python -m pip install deepseek-harness-sdk
```

## 启动运行时

Python SDK 没有独立的应用入口。它以 `--profile sdk` 启动内置的 `dsh` CLI（命令行界面）；所选 profile 负责 JSON-RPC 服务器、agent（智能体）组合、凭据、持久化、工具和关闭流程。

每次启动都必须显式指定 Harness home。请传入 `dsh_home`，或在子进程环境中提供非空的 `DSH_HOME`。SDK 刻意不会发现 `~/.dsh`。

```py
from deepseek_harness import DeepSeekHarness

with DeepSeekHarness(
    dsh_home="/absolute/path/to/isolated-dsh-home",
    cwd="/absolute/path/to/workspace",
    provider="deepseek-official",
    model="deepseek-v4-flash",
    reasoning_effort="max",
    max_tokens=49_152,
) as harness:
    result = harness.run("Say hi.", session_id="example-001")

print(result.final_response)
```

`DeepSeekHarness.cancel_session(session_id)` 停止一个会话的活动工作和排队工作，并且只在运行时确认该会话已停止后返回；共享运行时和其他会话继续运行。历史回放请求写出后，取消操作会发送 `session/cancel`，不等待整段回放回执；会话释放仍会等待该回放请求结算。取消到达时已经在投递的提示词会被拒绝，因此被取消的工作不会随后开始；取消返回后发送的提示词会在同一会话中开始新工作。运行时拒绝、失败或超时都会抛出异常，而不会正常返回。`HarnessClient.session_cancel(session_id)` 是 run API 下层的同一操作。

`DeepSeekHarness.release_session(session_id)` 会请求运行时释放一个空闲会话，并且只在完整日志可从持久化存储读取后确认成功。Python 的 `Session` wrapper 会保留，使其事件游标阻止下一轮重复上报旧事件；运行时随后从持久日志恢复同一会话。为 HTTP 服务设置 `DSH_RELEASE_SESSION_AFTER_RUN=true`，可在该路由上的最后一个并发运行结束后自动释放会话；默认值为 `false`。开启自动释放时，运行时必须声明 `session-release/v1`，否则当前任务会在提示词发送前失败。释放失败会单独记录，不会改写已完成的 run 结果。取消无法确认时，服务调用 `release_session(session_id, force=True)`：运行时拒绝已取消代次的后续投递，取消活动工作并 dispose 会话，不再让会话无限期留在注册表中。

`DeepSeekHarness` 延迟启动运行时，并在调用 `close()` 或退出上下文管理器前复用该进程。首次 profile 握手通过 `initialize_timeout_seconds` 使用独立的 30 秒默认上限；普通轮次在未设置 `request_timeout_seconds` 时仍不设上限。超时诊断会指明所选 profile，并包含保留的运行时诊断。`cwd` 是 agent workspace；`runtime_cwd` 独立选择子进程工作目录。两者都会在启动前转成绝对路径。`provider`、`model`、可选的 `reasoning_effort` 和可选的正整数 `max_tokens` 通过 JSON-RPC 初始化发送。`base_url` 与 `api_key` 会显式覆盖子进程环境中的 `DEEPSEEK_BASE_URL` 与 `DEEPSEEK_API_KEY`。

## 自定义插件

持久自定义属于 `dsh` profile。使用运行时 wheel 包提供的 `dsh` 命令初始化随附的 SDK profile，并安装外部 bundle：

```sh
export DSH_HOME=/absolute/path/to/isolated-dsh-home
dsh --profile sdk --dump-default-config >/dev/null
dsh plugin --profile sdk add file:/absolute/path/to/my-plugin-bundle
```

`file:` 形式会把本地 bundle 安装到 profile 包树中，使其 peer import 可以到达内置安装后备。profile manifest（元数据清单）会记录已安装依赖与有序 bundle 层；`$DSH_HOME/profiles/sdk/cordis.patch.yml` 是持久用户 patch。只有管理外部包时，`dsh plugin` 才需要 `pnpm`。运行 SDK 不需要系统 Node.js。

对于单次调用的变更，可传入一个或多个 patch 文件。它们会转成绝对路径，并在 profile 层与 home patch 层之后按顺序传给 CLI：

```py
with DeepSeekHarness(
    dsh_home="/absolute/path/to/isolated-dsh-home",
    profile="sdk",
    patches=("/absolute/path/to/first.patch.yml", "/absolute/path/to/last.patch.yml"),
) as harness:
    result = harness.run("Make the requested code change.")
```

`profile` 可以选择另一个已存在的 profile，但该组合必须保留 `@deepseek-ai/dsh-sdk-app` 或另一个 `@deepseek-ai/dsh-sdk-jsonrpc-server` 配置项。配置错误会在 CLI 启动或 SDK 初始化时失败；不存在完整配置回退。`dsh_bin` 可以选择另一个 `dsh` 可执行程序，同时保持相同的 profile 语法。任意 argv 替换仅是内部 fake-runtime 测试适配器，不属于公开 API。

`provider` 选择指定 Cordis 组合所注册的提供方路由；`model` 是该适配器解析出的模型 ID。`reasoning_effort` 是该确切路由可选的非空适配器自有标识符；省略时保留模型自身的默认值。`max_tokens` 是一个可选的正整数，用于限制根 agent 及其进程内后代在每次请求中输出的 token 数量；省略该参数时，由提供方的默认行为决定输出上限。缺少适配器、模型不可用或推理强度不受支持时，初始化会在提示词运行前拒绝。压缩（compaction）摘要继续使用压缩插件单独配置的上限。内置默认组合注册 `deepseek-official`。自定义组合可以挂载 `llm-pi-ai`，在其中配置各提供方专属的凭据和端点，并选择 pi-ai 已安装 catalog 中存在的任意提供方／模型组合。

随附的 `sdk-minimal` profile 是独立显式配置树，而不是 `dsh-base` 上的 overlay。使用 `profile="sdk-minimal"` 选择它；普通 `model` 参数是唯一运行时模型选择，也适用于不在适配器建议目录中的模型 ID。它只提供按平台选择的持久 shell、本地执行与 JSONL 会话；文件系统工具、设置、托管凭据、遥测、Web 工具与完整默认工具清单仍由独立的完整 `sdk` 与 `web` profile 提供。

`current_user_id` 由宿主在存在已认证账号时提供稳定账号 ID。监控任务可用可选的 `trace_user_id` 显式指定 Langfuse 用户分组；省略时，服务在 run 创建时使用 `<账号>-<UTC yyyyMMddHH>`，无账号时只使用该小时。该值随运行状态持久化，并在同一 run 的事件、重试和 `run/end` 中复用；它不进入提示词、输入摘要或评分。

## 结果与通知

`Session.run()` 的活动区间从提示词入队事件被记录时开始，到整个 agent 下一次进入空闲状态时结束，并返回 `RunResult(session_id, final_response, finish_reason, events, notifications)`。`final_response` 是该区间内根会话最后提交的助手文本。`finish_reason` 是最后一个根会话 `turn/end` 的 `kind`，例如 `completed`、`max-tokens` 或 `error`；没有轮次结束时为 `None`。缺少字符串 `data.reason.kind` 的 `turn/end` 违反协议，并会抛出 `SdkProtocolError`。

会话的初始化事件在提示词被拼接进收件箱之前写入，因此它们先于回执到达订阅。当该来源会话此前没有被读取过时，`Session.run()` 把这些事件作为本次区间的开头保留。上一次 run 已经返回过的通知，包括该 run 结束后才追加的更高序号事件，都不会进入下一次区间。

`HarnessClient` 会在运行时进程的整个生命周期内保留已发现的 subagent 谱系。在 `Session.run()` 期间，`RunResult.notifications` 与 `on_notification` 按协议顺序接收根会话和已知后代的通知，每个来源事件只出现一次。`RunResult.events` 只包含根会话事件，因此后代输出不会替换根响应。底层 `session_prompt()` 会立即返回已排队消息的 id；绕过 `Session.run()` 的调用方自行负责后续活动边界。

新会话需要先前对话时，请在 `history_messages` 中按顺序传入 `role`/`content` 消息，并只把本轮用户内容放入 `input`。历史内容可以是文本，也可以是带有既有持久附件引用的有序文本、图片和文件块。未传 `monitor_context` 且运行时声明 `native-history/open-v1` 时，SDK 使用 `session/open-native-history`。调试重放要求 `debugHistoryReplay: true`；运行时声明 `native-replay-pressure-v1` 或报告 Continuum 记忆处于启用状态时，SDK 使用 `debug/session/replay-history`。如果只凭已启用记忆的报告允许重放，回执还必须确认 `historyMode: continuum-active`。两条路径都在历史就绪后通过独立的 `session/prompt` 提交当前问题；调试重放要求 `canPrompt: true`。重试同一份历史时应传入稳定的 `replay_id`；省略时由 SDK 生成。HTTP 服务使用 `request_id`，缺省时使用 `run_id`。重放不重新生成历史回答或执行历史工具；原生压力压缩可以调用模型生成摘要。后续复用会话时应省略 `history_messages`。运行时声明 `history-reuse-v1` 时，`history_reuse` 提供独立的来源 Session／重放编号，并选择持久化回执序号 `source_through_seq` 或截至旧成功回执的完整原生前缀。客户端将其映射为 `settledReuse`，HTTP 服务为重启恢复保存持久记录引用。能力不足或前缀无效时直接拒绝，不重复历史 Jev 判定。

要让多个问题共享同一段历史，请先确认同一台已鉴权的 HTTP 服务支持 `history-seed-v1`，并将所有分支都发往该服务。它需要持久化存储、`history-reuse-v1` 和 `replay-concurrency-v1`。`DSH_MAX_HISTORY_REPLAY_CONCURRENCY` 默认是 16；仅在记忆准入也支持 32 时，才将 HTTP 服务和 Node 运行时的该值同时设为 32。应分别核对每个运行时可用的会话数 `limits.max_sessions_per_runtime` 和题目并发上限 `max_case_concurrency`。服务还会返回 `max_reading_run_bytes` 和 `max_pending_run_bytes`，供调用方核对请求总字节预算。

1. 先提交 `task.history_only=true` 和非空的 `history_messages`，不附问题、指令或复用引用。使用独立的 `session_id` 和 `request_id`，提供 `evaluation_id`、`case_id`、`run_user` 和 `dataset_sha256`。成功后，`GET /v1/runs/<run_id>` 返回 `history_receipt`，不生成回答。等回执确认历史和索引已完整持久化且 `canPrompt=true` 后再提问。
2. 每道题使用新的会话和请求，将问题放入 `current_user_query`，将来源运行编号写入 `history_seed_run_id`。将回执中的 `sessionId`、`replayId` 和 `receiptSeq` 依次填入 `history_reuse` 的 `source_session_id`、`source_replay_id` 和 `source_through_seq`。不要再次附上历史、时间表或回放并发参数。部署路由、评测批次、用户、数据集、工作区和预设均须保持一致。服务核对来源后读取原始消息，来源不可用时不会另起回放。

**可选的只读索引快照。** 默认关闭。HTTP 服务目前只接受 `benchmark=beam` 的整段对话启用：先核对 `history-snapshot-v1`，再对来源和全部分支都传 `task.history_snapshot=true`。来源题号为 `beam:<档位>:<对话号>:history`，分支题号为同一段的 `beam:<档位>:<对话号>:<类别>:<题号>`。只接受持久化来源引用，不接受内联事件。SDK 在提问前核对分支回执和来源回执的 `snapshotId`，成功结果以 `history_snapshot_id` 返回该标识。重启后若只剩提问，SDK 仍携带该标识，分支缺失时拒绝提问。运行时不支持、来源不符或重启后无法确认时直接失败，不降级为逐题建索引。LongMemEval 和普通会话不启用这条路径。

传入非空历史时，先通过已鉴权的 `GET /v1/capabilities` 核实 `replay-concurrency-v1` 及两项上限 `max_case_concurrency` 和 `max_history_replay_concurrency`。将 `task.case_concurrency` 和 `task.history_replay_concurrency` 一起设为各自上限内的正整数，或一起省略以沿用默认值。流水线调度并行题数。SDK 持久保存两项参数，只把第二项作为 `historyReplayConcurrency` 传给 `debug/session/replay-history`，不传给当前提问。直接调用 Python 的 `run()` 时可指定 `history_replay_concurrency`。仅支持原生历史导入的后端不能使用此参数。只有待重放的历史才会再次发送回放并发参数。如果所有待恢复运行都只需发出当前问题，且都记录了题目并发上限，独立会话可并行恢复，并发数不超过各运行记录值和当前服务上限中的最小值。同一会话内按原顺序恢复，不重放历史。含待回放任务或旧版无并发参数的恢复批次仍串行执行。

HTTP 服务只在 `DSH_ENABLE_HISTORY_TIMELINE=true`、已配置持久化主目录且 SDK 握手匹配时接收新的带表任务。只有默认路由就绪，`GET /v1/capabilities` 才会声明 `history-timeline-v1`。服务重新检查实际任务路由，能力不符时拒绝，不丢表继续。回退时先停发新的带表任务，再关闭该选项；为已受理任务保留兼容的运行时。

来源提供会话日期时，可在非空 `history_messages` 旁传入 `history_timeline`，不要写入单条消息或当前提问。两种历史 RPC 都接收 `historyTimeline`；旧输入省略该参数。半开区间 `[start, end)` 按实际发送的消息定位，保留空字符串，跳过未发送的发言。会话级日期或分钟不能证明每条消息的精确发送时间、时区或事情生效的时间。重试调试重放时必须沿用原表和原历史。

所选 home 保存 profile、插件与每个 profile 自有的持久资源。完整 `sdk` profile 使用其中的凭据、设置与会话存储；`sdk-minimal` 只使用自己的 JSONL 会话存储。需要隔离这些资源时应使用新的 home；独立工作应使用新的会话 ID。同时复用 harness 与会话 ID 会延续持久对话和会话资源。

对于 APUS Continuum 回放，可调用 `latest_continuum_memory_decision(result.events)` 读取最新的 `continuum/memory-decision` 回执。该投影只在本地回放，不会调用 Jev 或重新检索；日志没有决策时返回 `None`。

`POST /v1/runs` 接收单个带 `Content-Length` 的 JSON 请求体。`DSH_MAX_RUN_REQUEST_BYTES` 默认 4 MiB，最大可配置为 64 MiB；鉴权后的 `GET /v1/capabilities` 通过 `limits.max_run_request_bytes` 返回实际值。`DSH_MAX_READING_RUN_BYTES` 限制正在读取或检查受理条件的请求字节之和，默认 16 MiB，至少等于单请求上限。`DSH_MAX_PENDING_RUN_BYTES` 按原始请求字节计入已受理的 HTTP run，直到工作线程退出，默认 128 MiB。两项总预算均不得超过 1 GiB，也不得低于单请求上限。这些数值不是实际内存或待发事件占用。单请求超限返回 413；暂时缺少输入容量或 Session 名额时返回 429 和 `accepted: false`，调用方可在自身预算内用原 `request_id` 重试。

启动后的运行时宣告 `session-monitor-v1` 时，服务把该运行的 `monitor_owner` 持久记为 `native`，停止由 Python 侧发送 `run/start`、事件和 `run/end`，改为把运行身份交给原生提示。业务状态、取消、结果回调和运行查询仍由服务负责。已持久为 `python` 的旧运行继续使用原 outbox。`DSH_MONITOR_EVENT_URL` 配置部署级默认事件接收端，使未携带任务 `event_url` 的手动和 SDK run 也复用现有事件发送器、持久 outbox、重试与 `run/end` 上报。任务显式 `event_url` 优先。使用生产 HTTP sink 时，默认与任务选择的目标都必须匹配 `DSH_EVENT_CALLBACK_URLS` 中批准的路径；未获批准的默认值在服务构造时、受理任何 run 前拒绝。所选目标随 run 持久化，供 outbox 恢复。未设置该变量时不生成默认地址。获准的 Hub 确认批次已写入接收日志后，APUS 持久保存已受理的位置，并查询最终位置的回执。`delivery_state.monitor` 分别记录 Hub 已接管（`accepted`）、原始事件已写入 inbox（`stored`）和 Hub 已收口（`closed`）；收口不等于已从 Langfuse 读回。查询用尽重试次数仍未收口时记为 `degraded`；重启后可查询同一位置，不重跑任务、不重发已确认批次。旧接收端仅返回 HTTP 成功时，不据此判定已保存或已收口。原生监控状态经 `session/monitor-status` 按原 run 和 Session 读回；运行时无法回答时，状态为 `unverified`。服务将已持久化的请求视图和结果回调正文放在 `state.json` 之外。重试结果回调时，服务读取原记录；记录缺失或摘要不符时保留投递失败，不重建回调正文。部署事实优先取自实际运行的组合：运行时启动后，其 `initialize` 结果报告 `runtimeFeatures.memory` 与 `runtimeFeatures.decisions`；这两个值会在 `run/start` 之前替换受理时的值，因此轨迹不会以过时的功能声明开启。首次启动前以及运行时不报告该字段时，`DSH_DEPLOYMENT_FEATURES` 提供后备值：恰好包含 `memory`、`decisions` 两个布尔字段的 JSON 对象，`DSH_ARTIFACT_DIGEST` 可选地重复构建清单写出的 64 位制品摘要。服务启动时通过 `DSH_RUNTIME_MANIFEST` 核对 `DSH_BIN` 指向的入口和清单列出的每个文件，并分别报告源码提交 `sourceCommit`、工作树状态 `worktreeState` 和制品摘要 `artifactDigest`。缺清单、入口未列入清单、文件字节不符，或 `DSH_ARTIFACT_DIGEST` 与清单冲突时，制品标为 `unverified`；只设置摘要环境变量不能证明制品版本。文件通过核对时，源码提交仍可能未知。服务不读取补丁文本或运行现场的 Git 仓库。旧字段 `buildHash` 仅供兼容；核对制品身份用 `artifactDigest`。更换制品文件和清单后需要重启服务。`historyMode` 表示 active 准入是否生效，与重放回执一致；决策开关单独由 `decisions` 表示，不改变该值。

自由执行 TerminalBench 时，`DSH_TRACE_CASE_MANIFEST` 按版本保存获准 case 的题面摘要，`DSH_TRACE_EXEC_ORIGIN` 指定独立执行服务，`DSH_TRACE_SERVICE_TOKEN` 与 `DSH_TRACE_RESULT_CALLBACK_BASES` 单独管理其凭据和回调白名单。此类运行使用 `terminalbench-trace`、`trigger_kind=manual` 和 `trace-*` Session，不携带 evaluation/case，也不继承 `DSH_MONITOR_EVENT_URL`；配置不完整时拒绝启动。外部遥测是否排除该 benchmark 由宿主监控配置另行决定。

服务对 Node 运行时报告的 `runtimeConfiguration` 计算摘要，不使用传给 Loader 的环境设置代替。`run/start` 和 `run/end` 保存同一份配置与摘要。只收到部分配置时保留已知部分，但不确认摘要；不支持的版本或前后矛盾的报告也不能用于确认配置。

对同时有评测编号和题号的 `longmemeval`、`longmemevalv2` 和 `membench` 任务，HTTP 服务要求 `final_response` 包含非空白文本。如果模型只输出推理而没有回答，即使轮次以 `completed` 结束，或配置允许接受 `max-tokens`，该任务仍记为失败。服务保留原结束原因和事件。重启后，服务核验尚未交付的结果，不重新执行题目，也不改写已交付的答案。普通 SDK 调用和不要求文本回答的任务仍可返回空文本。

Python 客户端接受当前提问的显式 `monitor_context`。`monitor_status(session_id, run_id)` 读取原运行的发送状态，不启动会话轮次。旧调用不传该字段，不会请求原生接管。

无论由原生监控还是 Python 上报事件，或未启用上报，`GET /v1/runs/<id>` 和 `GET /readyz` 都根据运行阶段变化及根会话、已确认子会话的新事件判断进展。`progress.last_event_seq` 是最近有进展的会话内的事件序号，不是投递队列的位置。查询状态、重复事件和投递回执不会重置计时。受理与启动阶段使用 `DSH_RUN_STUCK_SEC`，执行阶段（含恢复执行）使用 `DSH_RUN_EXECUTING_STUCK_SEC`。超过阈值只报告停滞，不取消运行。

根会话调用 `ask_user_question` 等待人工答复时，运行状态仍是 `running`，执行阶段显示 `waiting_human`。提醒只记录运行编号和调用编号。`GET /readyz` 在 `waiting_for_human` 中列出这些运行，不将其列为卡死。无关工具返回不会解除等待。服务不会因此代答、取消或延长原期限。

原生监控接管投递时，请查看 `GET /v1/runs/<id>` 返回的 `delivery_state.monitor`。其中的 `pending_events` 和 `pending_bytes` 表示原生队列的积压量，`delivery_state` 顶层的同名字段只统计 Python 队列。客户端从运行时读取 `pending`、`queuedBytes` 和 `deliveryFailure`。有失败记录时，`delivery_failure` 只包含失败类型 `kind`（`http`、`timeout`、`transport` 或 `receipt`）、可选的 `http_status`、批次事件数 `batch_items`、批次字节数 `batch_bytes` 和尝试次数 `attempts`。运行时未提供的字节数或失败详情会省略，不能据此认定队列为空或投递成功。

通过高层 Python 接口先重放再提问时，客户端向两次请求传入同一份 `monitor_context`。普通重放使用 `debug-replay`；评测使用 `evaluation`，并同时提供评测 ID 与题目 ID。

Node 进程提供 `deploymentFacts` 时，服务在开立轨迹前记录该进程的实例身份。服务启动核对与 Node 报告的制品摘要不一致时，制品标为未核实；仅源码提交不一致，不否定已经核对一致的制品字节。旧运行时仍保留启动清单结果，但没有 Node 报告。

服务发送 `run/end` 前，从已保存的原生请求视图读取根会话最后一次非历史重放的派发，记录为 `modelDispatch`。它核对会话、派发序号、请求前缀、轮次和步骤后，才报告提供方、模型和输出上限。没有匹配视图时标为未核实；视图未提供上限时用空值表示。结果随结束事件保存，重试不会重新推算。

每条源事件和 `run/end` 都携带 `run_id`、`request_id` 与 `trace_kind`。`run/start` 在 worker 启动前进入同一持久 outbox，以受理时间和 `trigger_kind` 开启轨迹。触发类型只允许 manual、sdk、schedule、condition、evaluation、debug-replay；有评测身份时强制为 evaluation，其余服务调用默认为 sdk。只有调用方显式声明时才记录 debug-replay，因为仅传入历史不能证明实际执行的是哪一条重放入口。触发值持久化并在恢复后沿用。普通任务使用 `trace_kind=run`，评测字段为空；`task_id` 不用作评测题号。真实评测使用 `trace_kind=evaluation_case`，且必须同时提供非空字符串 `evaluation_id` 和 `case_id`。服务在创建 run 前拒绝残缺的字段组合。`run_id` 和 `request_id` 通过既有 run 状态持久化，`trace_kind` 在每次上报时由保存的评测坐标重新推导；`trace_user_id` 仍只负责 Langfuse 用户分组。

HTTP 服务使用 `DSH_REQUEST_TIMEOUT_SECONDS`（默认 30，必须为有限正数）限制控制请求和取消确认。`debug/session/replay-history` 使用独立的 `DSH_HISTORY_IMPORT_TIMEOUT_SECONDS`（默认 300，必须为有限正数）；普通提示仍使用控制请求预算。此上限不限制模型输出 token 数或整题运行时长；已完成 run 的取消请求仍返回其原完成状态。`DSH_MAX_OUTBOX_BYTES` 限制整个服务排队待发的源事件报告字节数（默认 268435456）。队列满时，事件生产者等待已投递批次释放容量；run 状态通过 `delivery_state.backpressure` 以及排队事件数和字节数报告这一等待。

HTTP 服务只接受默认值 `DSH_RUNTIME_SCOPE=session`。每个根会话独占一个 Node 进程及其通信管道。Web 和内嵌 SDK 分别鉴权，共用进程池。独立评测服务另用自己的进程池、凭据和存储。`DSH_MAX_RUNTIMES` 在独立 HTTP 服务中默认为 4，在 Web 桥中默认为 32。独立服务要跑 32 并发，请设为 32。同一会话释放后，模型路由不变且原进程仍空闲时，后续任务可以复用该进程。达到上限时，服务回收最久未用的空闲进程。等待接单位置超时，`POST /v1/runs` 返回 429；能力探测无可用位置时返回 503。

部署切换时，可将 `DSH_READ_ONLY_RUN_MANIFEST` 设为 JSON 文件的绝对路径。文件以已结束的运行 ID 为键，以对应 `state.json` 原始字节的 SHA-256 摘要为值。服务在接单前验证这些记录，保留请求去重，按需读取历史结果，不改写记录或重发回调。记录变化、任务未结束、存在历史种子或仍有排队事件时，服务拒绝启动。清单外的运行按原规则恢复。

只有直接构造且未启用 HTTP 或 Web 配置的服务默认使用 `DSH_RUNTIME_SCOPE=route`，同一模型路由共享一个进程。此时 `DSH_MAX_SESSIONS_PER_RUNTIME` 可指定活动会话上限；未指定时按 `DSH_MAX_OUTBOX_BYTES / DSH_SESSION_OUTBOX_RESERVE_BYTES` 推导，后者默认 8388608，上限至少为 1。

为独立服务使用单独的持久化目录 `DSH_HOME`。部署配置必须读取 `DSH_NATIVE_MONITOR_OUTBOX_ROOT`，SDK 会为每个会话分配固定子目录，避免其他进程误接管待投递事件。每个进程单独使用内存和历史缓存，应根据实际内存占用和进程数限制确定并发上限，不能只看 CPU 数量。

如果提交提示后等待回执超时，SDK 先回收该会话的进程，再报告失败。此时不能确定任务是否已收到，SDK 不会重发。可在 `/readyz` 的 `session_runtime` 查看回执超时、取消失败和释放失败次数。业务结果不证明轨迹已完整投递，仍需核对 `delivery_state.monitor` 和 Hub 回执；原进程不可用时，监控状态显示为 `unverified`。

另见 [Python 教程](../../docs/user/guide/python-sdk.zh.md)、[可运行示例](examples/README.zh.md) 和 [运行时 wheel 包参考](../sdk-runtime/README.zh.md)。
