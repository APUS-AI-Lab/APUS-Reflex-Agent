# 500 道 LongMemEval 题怎样进入 Agent、怎样判分

这 500 题适用 `LongMemEval`，不适用 `LongMemEval-V2`；正式任务把按原顺序展开的历史、分段时间表和当前问题送给 Agent，评分器只用题干、评分参照和最终回答构造判分提示。**召回正确记忆不直接得分，只有回答得到正确标签才算通过。** 本次没有发起评测，未核实当前部署和实际模型。另核的[三份历史快照](old-runs.json)记录了当时的非官方模型 `deepseek-ai/DeepSeek-V4.1-Flash`，不能替代当前部署证据。

源码引用相对 `/home/Project/Benchamark`。2026-12-20 核对分支 `feature/terminalbench-trace`、基线 `bfc31e77a09585ac62e777242990b777fd5c6f13` 及当时工作树。与一代直接相关的未提交差异包括 `LongMemEval/PIPELINE.md` 及 `LongMemEval/tests/test_pipeline_service.py`，不能把文档、测试配置当作已部署配置。对判分应以当前实现及未来同版运行回执为准。

## 数据与正式入口的关系

- 在 `/home/Data/ContinueMemory/longmemeval` 用隔离的 Python 逐个读取 500 份 JSON；文件摘要全部与 `MANIFEST.json` 对应，500 个不同题号的文件名、内部题号、参照题号及内外题型相符。每题来源均声明 `LongMemEval/longmemeval.json`、SHA-256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`，转换版本清单为 `continue-memory/0.1.0`。这是**来源声明**，不是本报告对原始文件的重新计算。
- 全部 246,750 条历史消息只含 `role` 和字符串 `content`，其中用户 122,416 条、助手 124,334 条。每题 396–616 条，正文按 UTF-8 求和为 456,919–515,899 字节，均小于源码默认 2,000,000 字节。每题开头带 `Session Date: ` 的消息 38–62 条，合计 23,867 条，与 S 的历史规模相符。标记数不能替代原始会话表。所有独立问题均符合 `Current Date: …`、`Question: …`、`Answer:` 三段形式，题干逐字匹配参照；500 份参照的题号、题型、题干、答案均为非空字符串。
- **转换件可供逐题审阅，不能直接当成正式输入文件。** 500 份都不含 `haystack_sessions` 或任务级 `history_timeline`，也没有 V2 的 `reference.eval_function`。在本项目用 `find . -iname '*longmemeval*.json*'` 未找到原始文件；未在本项调查中另读范围外的数据副本。无法仅靠日期前缀恢复被略去的原始消息下标，也不能默认线上任务缺时间表。复核正式任务时，须另以登记原件和部署回执比对消息摘要、独立问题、时间表摘要与参照。
- `LongMemEval/Dockerfile:1-17` 构建时从上游取固定版本 `9e0b455f4ef0e2ab8f2e582289761153549043fc`，另复制服务与共享桥接层。此处只读到本地 `LongMemEval/src/evaluation/evaluate_qa.py`，文件 SHA-256 为 `ecce9c4c79dc89d99534ac17b383a5cbb5b9f0c69ee98adaf0684742e3d95251`。服务报告的 `script_sha256` 针对原文件，不含启动后在内存中注入的选项；不能仅凭文件哈希确认整个评分实例同版。

## 历史、日期和问题怎样送入 APUS

1. **选题。** `LongMemEval/pipeline_service.py:390-415,538-550,594-605` 只有配置 `AUTOEVAL_HARNESS_ENDPOINT` 才装配正式作答服务。`POST /jobs` 走 `prepare_job`；`POST /score` 可以只评分，不证明 Agent 作答。`harbor_execution_bridge/response_datasets.py:28-71,108-119,177-207` 从 `PIPELINE_DATA_ROOT` 和 `PIPELINE_DATASETS` 注册快照，初次加载校验原始字节摘要并缓存。选题必须带匹配的键、版本、摘要和无重复题号清单；正式选题拒绝传入自定提示或参照。接口允许子集，因此仍要独立核对 500 题全集。
2. **标准化。** `harbor_execution_bridge/longmemeval_inputs.py:23-87,134-199` 读非空题目数组，检查会话 ID、日期、轮次配对。整数参考答案转成字符串；只略去缺正文或正文为 `None` 的助手消息，空字符串仍占位置。按原会话和消息顺序展开；每个会话首条实际发出的消息有日期才加 `Session Date: …`。问题用原始提问日期和题干单独拼装，不落在历史末尾。超历史预算直接拒绝，不截断。`answer_session_ids` 必须非空且属于本题，只留在评分端参照；`has_answer` 不随消息发出。
3. **时间粒度。** `harbor_execution_bridge/longmemeval_inputs.py:91-113,141-158,192-199` 另生成版本 1 的会话时间表，使用从 0 开始、含起点不含终点的发送区间，保留原会话顺序号、原消息数和略去的下标。可辨认到分钟或日时保留相应精度，无时区不补时区，无法解析留原文和未知精度，缺日期留空。会话陈述时间不等于事实生效时间或每条消息的精确时间。`harbor_execution_bridge/shared_history.py:15-66` 按键排序、紧凑 UTF-8 编码后计算历史摘要；时间表绑定历史摘要再单独计算自身摘要。
4. **会话和持久化。** `harbor_execution_bridge/job_service.py:52-79` 与 `harbor_execution_bridge/response_job_service.py:118-173,185-237,306-330` 在本服务已知任务中，同一请求同摘要返回原任务，内容改变、同一批次同题换请求、另一任务复用同一会话均拒绝。历史按摘要复用只读文件，问题、时间表、参照和历史摘要保存在任务私有输入中；执行前读回核验。复用输入文件不是跨题共享 APUS 记忆；服务端会话唯一也不证明 APUS 内部检索隔离。
5. **发送。** `harbor_execution_bridge/response_runner.py:145-157,216-265,281-304,467-494` 用协议 2.0 一次提交历史、当前问题、时间表和任务身份，不同时发送扁平提示。题型在元数据 `category` 中，题号和选题清单也可见，但不能依此猜拒答或定制答案。对携带时间表的请求，在提交前核对所有候选端点的 `history-timeline-v1` 及最小请求上限，另受代理上限约束。历史正文预算通过，不等于含身份、元数据和时间表的完整请求已通过。`LongMemEval/pipeline_service.py:491-496` 没给数据预检路由传 `preflight_runs`，单查该路由不能证明实际请求容量。`/inputs` 用的是 `harbor_execution_bridge/longmemeval_inputs.py:116-131` 的单段兼容提示，不是上述正式路径。
6. **消息写入和召回。** Benchmark 不负责把每一轮写入 APUS，也不等待具体索引。它把两部分数据交给被测服务；APUS 是否逐轮准入、是否在提问前建好索引、能否看到整段原文，都必须看 APUS 端的执行路径，而非根据“两阶段”名称推断。
7. **答案提取。** `harbor_execution_bridge/response_runner.py:305-379,508-550,553-603` 部署路径先等同一运行结束，再等与其 `run_id` 一致且状态为 `succeeded` 的回调。`harbor_execution_bridge/response_job_service.py:255-304` 按请求、批次、题目、会话四个身份校验并保存回调。同一回调重复到达不再触发评分，冲突拒绝。只取回调 `result.final_response` 整个字符串，非字符串失败；没有抽最后一句、抽框或去除解释的步骤，空字符串也能进入评分器。没有回调装配的替身路径才直接读 Harness 返回的同名字段。

## 判分的 5 种实际要求

`LongMemEval/src/evaluation/evaluate_qa.py:24-43,83-117` 根据题号和题型拼成一条用户消息。Judge 看不到历史、日期表、记忆记录或检索排名；输入只有原始题干、参考答案（或评分说明）及生成回答，不自动附上 Agent 所见的提问日期。下表是对 500 份本地题号和题型按代码路径重分组，**不是实测得分**。

| 实际判分分支 | 题数 | 原提示要求与作答重点 |
|---|---:|---|
| 普通事实 | 241 | 用户事实 64、助手事实 56、多会话 121。包含完整正确答案、等价表达或足以得出答案的全部中间步骤可判对；只给必要信息的一部分应判错。列举、统计题不能仅举一例。 |
| 时间推理 | 127 | 同普通事实；另允许时间数量相差一个单位，提示明确提到天、周和月等。不是所有日期、顺序或统计错误都可豁免；仍应按事实精确回答。 |
| 知识更新 | 72 | 旧信息可以并列，但要明确给出题目要求的更新值；不能仅列出两个互相冲突的候选。 |
| 个性化偏好 | 30 | 不要求覆盖全部评分要点；必须正确回忆并实际运用用户信息。复述偏好却给出与偏好矛盾的建议，不能仅靠命中记忆保证通过。 |
| 无法回答 | 30 | 题号包含 `_abs` 时优先走此分支，覆盖多会话 12、更新 6、用户事实 6、时间 6。须识别现有资料不足，允许说明已知的是别的信息、缺的是所问信息。该规则仅用于离线审阅；Agent 应依据证据而非题号作出判断。 |

**判分条件与判分结果有差别。** 模型请求固定 `n=1`、`temperature=0`、`max_tokens=10`。脚本取第一条文本，去除首尾空白并转小写，只检查是否含 `yes` 子串，不严格解析 `yes` 或 `no`。因而返回空字符串或其他不含该子串的文本也会得到假标签；若返回 `None` 则 `.strip()` 失败。服务校验的是题号、模型和布尔标签，不二次验证判分文本的语义。不能把每个零分都直接归因为记忆缺失；也不能通过诱导 Judge 或重写评分规则提分。

## 非官方模型、重试和超时

下表均为**源码默认值或控制条件**，不是部署读取值。判分模型和回答模型是两个独立对象。

| 参数或入口 | 当前实现及影响 |
|---|---|
| `JUDGE_MODEL`、`PIPELINE_ALLOW_NONOFFICIAL_JUDGE` | `LongMemEval/pipeline_service.py:110-158` 读取脚本模型表，默认 `gpt-4o`。表外模型必须另给非空许可值（建议按约定为 `1`，代码并未将字符串 `0` 视为关闭）。使用内部文件别名 `autoeval`，按真实模型名记录 `judge_mode=non_official` 与 `judge_official=false`。 |
| `JUDGE_ENABLE_THINKING` | `LongMemEval/pipeline_service.py:62-91,136-157` 仅表外模型使用，支持空、`true`、`false`。空值不加模板参数；另两值注入 `chat_template_kwargs.enable_thinking`，不改变 10 个输出 token 上限。模型能否在该上限内输出可用判分文本尚未实测。 |
| 主备与路由 | 本次约定优先 `glm-5.2`，失败才考虑 `deepseek-v4.1-flash`。`LongMemEval/tests/test_pipeline_service.py:309-366` 是替身测试配置，不能证明部署。检索当前一代服务、评分脚本和共享桥接，未见 `JUDGE_FALLBACK_MODEL` 的消费者；`LongMemEval/pipeline_service.py:274-328` 重试沿用已选模型，不自动换模型。`OPENAI_BASE_URL` 非空时启动会预检 `/models`，4xx 阻止启动，其他不可用状态可记录后继续；健康状态不能替代实际回执。见 `LongMemEval/pipeline_service.py:168-194,483-488`。 |
| `PIPELINE_JUDGE_MAX_ATTEMPTS`、`PIPELINE_JUDGE_ATTEMPT_TIMEOUT_SEC`、`PIPELINE_JUDGE_RETRY_BUDGET_SEC` | `harbor_execution_bridge/judge_transport.py:21-22,47-72,87-144` 包装层默认每进程最多 3 次调用、单次 30 秒；45 秒预算从调用前计时，失败后再决定是否有时间等下一次，不是硬性中断在途请求。仅连接、超时或 HTTP 408、429、500、502、503、504 等瞬时错误可在此层重试。包装层次数不等于底层 HTTP 次数。 |
| `PIPELINE_JUDGE_STARTUP_SEC`、`PIPELINE_TIMEOUT_SECONDS`、`PIPELINE_SCORER_MAX_ATTEMPTS` | `harbor_execution_bridge/judge_transport.py:59-71` 默认每个评分子进程上限为 15 + 3 × 30 + 45 = 150 秒，可显式覆盖。`LongMemEval/pipeline_service.py:56-59,103-109,276-358` 外层默认至多启动 3 次，间隔为 `min(2, 0.5 × 已失败次数)` 秒。最后一次记录显示非瞬时 4xx 时停止；进程超时异常沿用 `retryable=True`，故**仍可能重跑评分进程**。这与 `LongMemEval/PIPELINE.md:36-38` 写的 120 秒和超时不重试有别。不会因此重新生成 Agent 答案。 |
| Judge 并发与排队 | `LongMemEval/pipeline_service.py:159-166,233-274` 默认 `PIPELINE_JUDGE_CONCURRENCY=4`，`PIPELINE_JUDGE_QUEUE_CAPACITY=64`，`PIPELINE_JUDGE_QUEUE_WAIT_MAX_SEC=600`，`PIPELINE_JUDGE_CB_THRESHOLD=5`，`PIPELINE_JUDGE_CB_COOLDOWN_SEC=30`。`harbor_execution_bridge/judge_transport.py:176-229` 队列计数满后仍可有未计入的等待者，不是第 65 个必然拒绝。熔断、队列超时不产生有效标签。 |
| 输入与作答预算 | `LongMemEval/pipeline_service.py:94-102,390-400` 默认请求体上限 `PIPELINE_MAX_BODY_BYTES=16777216`，历史正文 `PIPELINE_MAX_HISTORY_BYTES=2000000`。`harbor_execution_bridge/response_runner.py:553-603` 默认 `PIPELINE_CONCURRENCY=1`、`AUTOEVAL_HARNESS_POLL_SEC=1`、`AUTOEVAL_HARNESS_TOTAL_WAIT_SEC=30`、`AUTOEVAL_RESPONSE_DEADLINE_SEC=7200`。受理后轮询墙钟等待和业务时限分开，前者默认可能先耗尽；回调另起等待预算。不得仅据此断言线上超时或并发数。 |

## 如何核对正式判决与满分

- `LongMemEval/pipeline_service.py:307-370,557-579` 每次用临时文件写入本题假设和参照，读回必须恰有一行、题号正确、模型一致、标签为布尔值。`/score` 返回 0 或 1、原始布尔标签与来源；输入不合法为 400，评分不可用为 503。通过 `/jobs` 的执行失败、取消、未确认应和答错分开。`harbor_execution_bridge/response_job_service.py:82-105,306-351` 重启时保留状态、恢复未确认的回传，不自动重跑 Agent 或 Judge；已受理但轮询找不到的任务可能保留为未知。
- `harbor_execution_bridge/response_runner.py:47-93,531-550` 的任务结果保留答案、分数、评分来源、运行标识及可用的轨迹标识，不等于 `/score` 的完整原始回执。向外回传时，成功使用 `missing=false`、二值 `reward`，未完成使用 `missing=true`；`200` 才确认回传，`202` 表示尚未确认。字段 `reason=official_response_score` 是固定文字，不证明 Judge 官方；必须看 `scorer.judge_mode`、实际模型与版本。普通结果没有保留原始 Judge 自然语言，单靠它无法区分明确的 `no` 与空字符串造成的假标签。
- `LongMemEval/src/evaluation/evaluate_qa.py:88-132` 对实际产生的标签取均值；服务每题单独调用，不保证整批完整。`LongMemEval/src/evaluation/print_qa_metrics.py:16-33` 区分题型宏平均和逐题总平均，且强制断言 `gpt-4o-2024-08-06`，不能原样用它宣称非官方成绩。验收先以唯一题号对齐完整 500 题，记录每题终态和判分模型；要求 500 个有效标签均为真，各题型及 30 个拒答题全部通过。少一题、模型来源不清或混用备用模型均须单列，不用已返回子集的 100% 替代全量同口径结果。

## 例题 001be529：决定答案的是用户说出的时长

`cases/001be529.json` 的 514 条历史正文合计 488,553 字节。按 `SharedHistory` 的规范编码独立计算，历史摘要为 `25e05123b911843f2e628d649943822d1641c2cf156495b088ca6a818a7dc66e`。从 0 计数，消息 418 标记 2023/05/28 18:12，下一会话从 430 开始；422 的用户原话含 “Over a year of uncertainty”，423 的助手回复没有给出这个时长。2023/05/30 10:18 问的是等待庇护申请决定多久，并非距最近一次会话多久。

这里的充分答案是“超过一年”，不能把两个会话日期相减，也不能只说“获批了”。若记忆只召回助手祝贺或仅保留审批结果，证据不足；若用户原句完整进入回答上下文，就有直接作答依据。它走普通事实判分而不是时间推理分支；这只是语义与源码推断，没有实测召回、生成或判决。

## 为什么不按 V2 计分

`LongMemEval-V2/pipeline_service.py:43-80,116-159,192-237` 与 `harbor_execution_bridge/longmemevalv2_inputs.py:66-99,122-190` 依赖另一套问题、轨迹与历史文件，按环境观测和动作形成消息，不是本批日期会话。`LongMemEval-V2/scoring.py:98-165` 读取每题 `eval_function`，仅两个判定函数调用模型，其余按确定性函数处理。它会抽取最后一个 `\boxed{}`、把明确的 `UNKNOWN` 记零，并对模型判定保留原标签和理由；一代不采用这些规则。V2 模型调用默认输出 4096、超时 600 秒，客户端 `max_retries=10`，解析二值 `label` 而非查找 `yes`，见 `LongMemEval-V2/src/evaluation/qa_eval_metrics.py:26,180-218,459-544`。不能把这些参数、格式或判分门槛移植到本批 500 题。

核查范围：通读一代服务、评分脚本、统计脚本、镜像入口、两版数据适配、共享历史、数据登记、响应任务、执行器、Judge 传输层以及 V2 服务与评分包装。定向核对任务去重、测试配置、V2 判分函数和文档差异。全量数据检查限于上文列出的格式、计数与摘要，本节仅对示例作语义说明；未运行项目代码、调用外部模型、读取凭据或修改项目。
