# 即时决策参数和源码索引

**本地评测开启配置每次最多给 16 条片段打分，只有达到 0.7 的才有资格参加最多 8 条的最终选择；它没有把 Jev 的 HTTP 超时从 30 秒改成 180 秒。** 180 秒是记忆适配器对每批决策的外层等待预算。具体确定一题会不会超时，还需要该实例的配置和耗时记录。判定过程见[即时决策怎样影响回答](decision.md)。

调查对象：[APUS-Reflex-Agent](../../../../) 本地分支 `feat/continuum-conflict-v4`，HEAD `801d735d6add374ed4cee91f9c5d224ab80fdfd0` 加工作树差异。下文“评测”指 [开启配置](../../../../deploy/evaluation.patch.yml#L118-L321) 所列值或未设置环境变量时的回退值，不是已查证的运行实例值。评测覆盖项优先于各包的配置默认值，若另有覆盖文件、运行时设置、服务替换或已编译产物不一致，须以实际加载值复核。

## 一、Jev 通用服务：发送什么，怎样得到分数

配置字段来自 [packages/experimental/apus-dsh-jev-plugin/src/index.ts:46-136](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L46-L136)、[151-194](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L151-L194)，评测配置 [deploy/evaluation.patch.yml:118-133](../../../../deploy/evaluation.patch.yml#L118-L133)，关闭配置 [deploy/evaluation-cjoff.patch.yml:121-140](../../../../deploy/evaluation-cjoff.patch.yml#L121-L140)。

| 参数 | 包默认值 → 评测配置 | 实际使用和影响 |
|---|---|---|
| `enabled` | true → 默认 true，关闭臂 false | 关闭后不派发；状态变化发 `jev/enabled`，影响工具注册及部分前置判断。`isReady` 不是连通性探测，未配置或未注册者也可能通过这个检查。 |
| `endpoint`, `model` | 均空 → `JEV_ENDPOINT`, `JEV_MODEL` | 两者都空视为未配置，只缺其一则加载出错。地址须为不内嵌认证信息、查询串或锚点的 HTTP(S) 地址。当前未读实际进程配置，不固定某个模型名。 |
| `apiKeyEnv` | 可选 → 仅引用凭据 | 优先凭据服务，否则使用启动环境；声明引用但无法取得凭据时报缺项。这里不读取或展示凭据。 |
| `providerId`, `defaultProviderId` | `system-one`，后者未设 → 同默认 | 请求指定身份优先，其次当前默认，最后内置身份。与 System3 的加载条目标识 `jev` 不同。 |
| `protocol`, `effort` | `openjev`, low → `JEV_PROTOCOL`，缺省 `chat-completions`；low | 非聊天分支使用 SDK，禁止 SDK 自动重试，`typesafe` 不发 effort。聊天分支按提供者配置的模型请求，不发送 effort。 |
| `chatTemplateKwargs` | 未设 → `enable_thinking` 只在 `JEV_ENABLE_THINKING` 等于字符串 true 时启用 | 只作用于聊天协议，是否被服务端接受未验证。 |
| `timeoutMs` | 30000 毫秒 → 未覆盖 | 聊天协议在取凭据后给整组连续问题共用一个计时器，而非每个 HTTP 调用各 30 秒。若同组 16 个请求依次执行，平均每个约 1.875 秒即用尽 30 秒；这是预算推算，不是延迟实测。 |
| `questionsPerRequest`, `maxConcurrentRequests` | 均未设 → 未覆盖 | 默认不拆组、此处不限同时执行的组数。显式拆组范围 1–16，同一决策各组并行；任一组失败取消同胞组。显式并发上限为 N 时最多排队 16N 组，超出返回限流。队列等待不算提供者自身计时，但会消耗调用方等待时间。 |
| `keepAliveMs`, `http2`, `resetAfterFailures` | 未设、false、未设 → 未覆盖 | 首项未设置时不用专属池；后两项启用需要首项。代理流量保留代理路径；专属池连续无响应达阈值才销毁重建，插件退出时关闭。 |

服务解析、队列及分组见 [packages/experimental/apus-dsh-jev-plugin/src/index.ts:200-213](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L200-L213)、[276-308](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L276-L308)、[329-434](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts#L329-L434)；地址、认证及协议见 [packages/experimental/apus-dsh-jev-plugin/src/client.ts:61-108](../../../../packages/experimental/apus-dsh-jev-plugin/src/client.ts#L61-L108)、[133-302](../../../../packages/experimental/apus-dsh-jev-plugin/src/client.ts#L133-L302)；连接池见 [packages/experimental/apus-dsh-jev-plugin/src/pool.ts:19-68](../../../../packages/experimental/apus-dsh-jev-plugin/src/pool.ts#L19-L68)。

**协议常量与解释限制。** [packages/experimental/apus-dsh-jev-plugin/src/protocol.ts:16-20](../../../../packages/experimental/apus-dsh-jev-plugin/src/protocol.ts#L16-L20)、[68-128](../../../../packages/experimental/apus-dsh-jev-plugin/src/protocol.ts#L68-L128)、[130-197](../../../../packages/experimental/apus-dsh-jev-plugin/src/protocol.ts#L130-L197) 规定每份请求 1–16 问、选择题 1–255 项、等级题 2–10 级，结构化回答的概率和容差 0.001。聊天协议更窄：只支持是非及最多 26 个字母选项，不支持等级题。`temperature=0`、`max_tokens=4096`（提供者可接收 `maxAnswerTokens`，本配置未传）、`logprobs=true`、`top_logprobs=20`。对每个问题独立提交一条用户消息。见 [packages/experimental/apus-dsh-jev-plugin/src/client.ts:221-330](../../../../packages/experimental/apus-dsh-jev-plugin/src/client.ts#L221-L330)、[348-404](../../../../packages/experimental/apus-dsh-jev-plugin/src/client.ts#L348-L404)。

- 是非题从末尾倒找最后一个有效 YES 或 NO 词元，YES 返回该词元概率；NO 取 1 减去该词元概率，并非对 YES、NO 两项单独归一化。若 NO 概率 0.25，返回值是 0.75，即便其余概率分布在其他词上，仍可过 0.7。这是计算反例，不是观测到的模型输出。没有可用词元判协议失败，不是零相关。
- 选择题只用最后一个合法字母及其对应候选概率，保留可见的有效选项并重新归一化；未出现在候选分布中的选项可能得到零。因而分数只适合作模型给出的决策信号，不能解释为最终答对概率。
- 有效请求在传输层出错通常变成 `unknown`；配置解析和调用方取消可能抛出。聊天协议循环只保留最后一次有用量的回答，拆组后再跨组合计；不能用单个回执的 `usage` 推算所有子调用开销。设置界面的连接探测仅接受 `openjev`、`typesafe`（[packages/experimental/apus-dsh-jev-plugin/src/settings.ts:8-19](../../../../packages/experimental/apus-dsh-jev-plugin/src/settings.ts#L8-L19)），不能替代聊天协议的实际验证。

## 二、记忆决策适配器：如何影响可用证据

配置定义 [packages/experimental/continuum-jev/src/index.ts:112-191](../../../../packages/experimental/continuum-jev/src/index.ts#L112-L191)、[316-342](../../../../packages/experimental/continuum-jev/src/index.ts#L316-L342)、[1433-1466](../../../../packages/experimental/continuum-jev/src/index.ts#L1433-L1466)；评测配置 [deploy/evaluation.patch.yml:141-202](../../../../deploy/evaluation.patch.yml#L141-L202)。这里的上限相互独立，不能把字节、字符、词元和记录数相互替代。

| 参数 | 包默认值 → 评测配置 | 消费位置与影响 |
|---|---|---|
| `mode` | off → `CONTINUUM_JEV_MODE` 或 active；关闭臂 off | `selectContinuumMemory` 在 active 才应用建议；shadow 记录但采用基线，off 不问。与记忆控制器自己的 `enabled` 和 `mode` 分开。 |
| `selection`, `evidenceSelection`, `minRelevance` | rank、false、0.7 → rank、true、`CONTINUUM_MIN_RELEVANCE` 缺省 0.7 | 证据选择为真时，即使 rank 也过滤低分。降阈值可能多保留部分证据，也可能放进同名干扰项；升阈值会漏掉不独立成答的片段。 |
| `tags`, `tagsPath`, `prepareTagsPath` | 无内联时服务默认加载包内表 → `CONTINUUM_MEMORY_TAGS_PATH` 或界面子类表，未指定准备表 | `tags` 与 `tagsPath` 互斥。直接调用辅助函数、产品默认和评测装配的分类表可能不同。准备表不判在线问题；同版本名配不同摘要会报错。 |
| `minTagProbability`, `minRouteProbability` | 0.5、0.5 → 未覆盖 | 前者用于写入标签，后者用于问题所需类别，均含等号；命中其中一项不保证另一项命中。 |
| `maxQuotedChars`, `maxQueryChars` | 600、500 → 未覆盖 | 分类一般取首尾、问题取开头，按 UTF-16 码元避免切断代理对，省略标记另计。相关性判断看的是已截取的候选片段，不受 600 这一分类参数直接限制。 |
| `routeAbove`, `protectLexicalRecall` | 16、false → 16、true | 可扩展分类时不受小池免问规则限制；混合检索自身也有同名参数。保护不跳过相关性判断。 |
| `timeoutMs`, `maxRequestBytes` | 2000、32768 → 180000 毫秒、131072 字节 | `askBatch` 对已解析整批 JSON 按 UTF-8 计量，超限拒发；读回准备记录后才启用外层发送计时。不是整道题的总预算。 |
| `privacyPolicy`, `sessionDataClasses` | local-only、未分类 → cloud-approved、`cloudApproval:true`，仅允许 `system-one` 和 workspace，当前分类 workspace | 网络路由同时要求标识许可、非空且全部获准的数据类别及本模式的明确同意；本地提供者另判。配置描述不构成本次外呼授权。 |
| `comparisonRemoteIds` | 空数组 → 未覆盖 | 私有证据比较在普通许可之外另查此名单；没有单独网络许可不能发送。 |
| `minConfidence`, `maxSelections` | 未设 → 未覆盖 | 旧参数一旦赋值，配置校验就拒绝；不能拿它们替代相关性阈值。 |
| 控制器传入的 `maxPool`, `maxRerankCandidates`, `maxCandidates` | 8、8、8 → 200、16、8 | 主调用从控制器 `limits` 接收，优先于直接辅助函数的值。校验最终上限不超过待判上限，待判不超过 16 或候选池。200 不代表 200 项都会判。 |
| 控制器 `maxExcerptBytes`, `maxTotalBytes`, `historyRetainTokens` | 2048 字节、8192 字节、8192 词元 → 未覆盖 | 单条摘录、整包记忆和近期历史是三种预算。未装载对应请求投影时，不能假定第三项已生效。 |
| `historyReplayConcurrency` | 4 → `CONTINUUM_HISTORY_REPLAY_CONCURRENCY` 或 4 | 这是单题回放窗口配置，不是题目并发，也不是 Jev 单批并发。实机若设置为 8，则取 8。 |
| `history_read.pageChars`, `history_search.maxMatches`, `snippetRadius` | 24000、20、160 → 工具注册没有额外覆盖 | 依次为每页字符数、一次搜索最多命中次数、匹配两侧各自摘取字符数。常见词可能在出现后续正确事实前就耗尽上限。 |

上表消费依据：[packages/experimental/continuum-jev/src/index.ts:494-617](../../../../packages/experimental/continuum-jev/src/index.ts#L494-L617)、[734-814](../../../../packages/experimental/continuum-jev/src/index.ts#L734-L814)、[914-939](../../../../packages/experimental/continuum-jev/src/index.ts#L914-L939)、[953-1182](../../../../packages/experimental/continuum-jev/src/index.ts#L953-L1182)、[1245-1370](../../../../packages/experimental/continuum-jev/src/index.ts#L1245-L1370)、[1409-1431](../../../../packages/experimental/continuum-jev/src/index.ts#L1409-L1431)、[packages/experimental/system3-policy/src/index.ts:75-121](../../../../packages/experimental/system3-policy/src/index.ts#L75-L121)、[packages/context/continuum/src/service.ts:195-260](../../../../packages/context/continuum/src/service.ts#L195-L260)、[873-927](../../../../packages/context/continuum/src/service.ts#L873-L927)、[1075-1115](../../../../packages/context/continuum/src/service.ts#L1075-L1115)、[packages/context/continuum/src/context.ts:713-756](../../../../packages/context/continuum/src/context.ts#L713-L756)、[packages/session-query/tool-history-recall/src/index.ts:29-55](../../../../packages/session-query/tool-history-recall/src/index.ts#L29-L55)、[364-403](../../../../packages/session-query/tool-history-recall/src/index.ts#L364-L403)。

**分类成本。** 评测缺省表 [packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json](../../../../packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json) 的版本是 `library-top-level-interface-children-3`，启用 25 类，`evidencePolicy=user-and-task`。未覆盖分类表、未拆组且使用聊天协议时，每条待分类文本需顺序完成 16＋9 两批；一次问题分类再加最多 16 条相关性判断，完整路径是最多 41 次单问 HTTP 调用，不含工具、其他消费者、失败或缓存。这里每次分类申请的条数为 `max(1, floor(16/25))=1`；不同消息可由回放窗口并行。见 [packages/experimental/continuum-jev/src/index.ts:914-939](../../../../packages/experimental/continuum-jev/src/index.ts#L914-L939)、[1195-1268](../../../../packages/experimental/continuum-jev/src/index.ts#L1195-L1268)、[1297-1299](../../../../packages/experimental/continuum-jev/src/index.ts#L1297-L1299) 和 [packages/experimental/apus-dsh-jev-plugin/src/client.ts:233-246](../../../../packages/experimental/apus-dsh-jev-plugin/src/client.ts#L233-L246)。

**发出请求的前置条件。** 一般记忆判定先持久化 prepared 回执，调用 `flush` 后打开读句柄，按事件序号核对类型、阶段、召回或写入编号，默认可见性窗口为 2000 毫秒，未读到时每 25 毫秒再读。这个时间不包括此前 flush 和打开句柄；核验不是对整份载荷做逐字比较。无法核实就不发送，取消继续向外传播。独立证据比较另用私有准备回调。见 [packages/experimental/continuum-jev/src/index.ts:420-488](../../../../packages/experimental/continuum-jev/src/index.ts#L420-L488)、[734-814](../../../../packages/experimental/continuum-jev/src/index.ts#L734-L814)。

## 三、System3 消费者：哪些信号真能干预普通问答

[评测配置](../../../../deploy/evaluation.patch.yml#L206-L321) 对应 [packages/experimental/system3/src/index.ts:209-372](../../../../packages/experimental/system3/src/index.ts#L209-L372)、[379-509](../../../../packages/experimental/system3/src/index.ts#L379-L509)。以下各项在包内默认不启用，列出的是开启臂的声明值；还须满足各自的注入依赖和输入条件。`frontLoadedDecisions` 默认真，与 `jev.isReady()` 一起控制入口、目标路由、技能、任务卡和预取，不控制记忆适配器。System3 使用 controlled、network、路线 `jev` 和数据类别 workspace，不与记忆适配器的提供者标识互换。

| 配置及评测值 | 实际作用、失败与边界 |
|---|---|
| `skillSelection`：`minConfidence=0.5`, `maxInputBytes=400000`, `maxContentBytes=200000`, `maxCandidates=15`, `deadlineMs=3000` | 每组最多 15 项，最多 15 组另加一个意图问题；各组取置信度最高且达标的技能，确认版本和可用性后最多注入一项。无候选、超时或不确定时不强制技能。[packages/experimental/system3/src/skill-selection.ts:126-235](../../../../packages/experimental/system3/src/skill-selection.ts#L126-L235)。 |
| `taskFrame`：active，`yes=0.5`, `no=0.3`, `deadlineMs=8000`, `maxItems=8`, `maxMessageChars=600`, `interjection=active` | 顶层任务首条建立任务卡，后续判断新任务、追加约束或无变化；超长消息跳过。无附加要求就不渲染任务卡。不是历史事实库。[packages/experimental/system3/src/task-frame.ts:115-175](../../../../packages/experimental/system3/src/task-frame.ts#L115-L175)、[245-314](../../../../packages/experimental/system3/src/task-frame.ts#L245-L314)、[348-372](../../../../packages/experimental/system3/src/task-frame.ts#L348-L372)。 |
| `reflexContext`：active，`yes=0.9`, `no=0.1`, `deadlineMs=5000`, `maxRequestChars=4000`, `maxCandidates=16`, `maxFragmentChars=1024`, `protectRecentMessages=4`, `maxRestoredChars=8192`, `maxSearchResults=8` | 在同会话检查可隐藏或可恢复的片段；该判定实际按 yes 线执行，跳过冻结、受保护及近期原文。`reflex_memory` 只查已隐藏片段。历史助手消息推进冻结边界，不能假设该功能会再检索全部回放原文。[packages/experimental/system3/src/reflex-context.ts:107-125](../../../../packages/experimental/system3/src/reflex-context.ts#L107-L125)、[223-322](../../../../packages/experimental/system3/src/reflex-context.ts#L223-L322)、[343-393](../../../../packages/experimental/system3/src/reflex-context.ts#L343-L393)、[packages/experimental/system3/src/reflex-context-state.ts:44-77](../../../../packages/experimental/system3/src/reflex-context-state.ts#L44-L77)。 |
| `compactionSweep`：active，`yes=0.9`, `no=0.05`, `deadlineMs=8000`, `fragmentChars=1000`, `maxFragments=240`, `fragmentsPerRequest=5`, `concurrency=8` | 只在压缩准备时扫未保护的工具输出；确定噪声另判，其他片段的三问须全低于或等于 no 才移除。记忆 active 请求历史服务不允许摘要压缩，不可把该扫描当成每题回放流程。[packages/experimental/system3/src/reflex-context-sweep.ts:62-72](../../../../packages/experimental/system3/src/reflex-context-sweep.ts#L62-L72)、[137-191](../../../../packages/experimental/system3/src/reflex-context-sweep.ts#L137-L191)、[packages/context/continuum/src/request-history.ts:111-118](../../../../packages/context/continuum/src/request-history.ts#L111-L118)。 |
| `prefetch`：active，`yes=0.5`, `no=0.3`, `deadlineMs=8000`, `maxItemBytes=2048`, `maxTotalBytes=8192`, `maxSourceFiles=30`, `maxSearchTerms=3`, `commandTimeoutMs=1000` | 对顶层文字输入预取只读工作区信息，不是记忆搜索。缺少 shell、目录或候选时不注入。正式评测工作区不能放参考答案或本报告。[packages/experimental/system3/src/prefetch.ts:159-189](../../../../packages/experimental/system3/src/prefetch.ts#L159-L189)、[284-346](../../../../packages/experimental/system3/src/prefetch.ts#L284-L346)。 |
| `completionReview`：active，`yes=0.5`, `no=0.3`, `deadlineMs=15000`, `maxRefusals=2`, `evidenceCalls=20`, `resultChars=300` | 仅对目标完成工具调用用最近 20 次工具证据，长结果各保留首尾 300 字符。当前目标无定论或服务失败不拦截；成功返回但任务卡过时可拒绝。[packages/experimental/system3/src/completion-review.ts:121-142](../../../../packages/experimental/system3/src/completion-review.ts#L121-L142)、[202-252](../../../../packages/experimental/system3/src/completion-review.ts#L202-L252)。 |
| `processSupervision`：advise；重复错误 2、累计失败 3、无进展 6、委派失败 3 | `progressTools` 仅列 web_search、web_fetch、read、grep、glob。若连续 6 次只成功调用历史工具、同轮未有其他进展，仍可能产生“无进展”提示。不是强制停止，也不是对答案的判分。配置详见 [deploy/evaluation.patch.yml:282-293](../../../../deploy/evaluation.patch.yml#L282-L293)；执行见 [packages/experimental/system3/src/process-supervision.ts:187-255](../../../../packages/experimental/system3/src/process-supervision.ts#L187-L255)。 |
| `outputFolding`：active；`minLines=6`, `minChars=200`, `minNetChars=300`, `minNetShare=0.1` | 只折叠符合命令模式的 bash 输出中的重复行，不折叠普通历史回答或历史工具正文。[packages/experimental/system3/src/output-folding.ts:113-164](../../../../packages/experimental/system3/src/output-folding.ts#L113-L164)、[185-200](../../../../packages/experimental/system3/src/output-folding.ts#L185-L200)。 |
| `reflexSupervision`：active，`yes=0.8`, `no=0.2`；其余监督和恢复参数见 [deploy/evaluation.patch.yml:264-281](../../../../deploy/evaluation.patch.yml#L264-L281) | 有活跃且已授权执行的目标、可干预的 Codex 子任务等条件才监督；原生恢复另有等待、外部操作、冷却及次数检查。不是普通问答重试器。[packages/experimental/system3/src/reflex-supervision.ts:265-275](../../../../packages/experimental/system3/src/reflex-supervision.ts#L265-L275)、[293-373](../../../../packages/experimental/system3/src/reflex-supervision.ts#L293-L373)、[399-435](../../../../packages/experimental/system3/src/reflex-supervision.ts#L399-L435)、[packages/experimental/system3/src/reflex-recovery.ts:97-142](../../../../packages/experimental/system3/src/reflex-recovery.ts#L97-L142)。 |

通用判断内核只在 active 且有确定结论时采用决策，隐私拒绝、服务不可用或超时按各消费者的策略回退；调用方取消不等于正常回退。独立的 `shadowDecision` 只追加比较记录。入口模型选择及委派（`entryRouting`）在此评测补丁未配置，不能据其他配置的能力称这里会自动换模型。见 [packages/experimental/system3/src/decision-kernel.ts:89-179](../../../../packages/experimental/system3/src/decision-kernel.ts#L89-L179)、[packages/experimental/system3/src/decisions.ts:145-215](../../../../packages/experimental/system3/src/decisions.ts#L145-L215)、[packages/experimental/system3/src/index.ts:219-256](../../../../packages/experimental/system3/src/index.ts#L219-L256)、[403-428](../../../../packages/experimental/system3/src/index.ts#L403-L428)。

## 四、调查范围与复查依据

- 逐行通读 [Jev 服务](../../../../packages/experimental/apus-dsh-jev-plugin/src/)、[记忆决策适配器](../../../../packages/experimental/continuum-jev/src/)、[System3](../../../../packages/experimental/system3/src/)、[隐私策略](../../../../packages/experimental/system3-policy/src/)、[历史回读工具](../../../../packages/session-query/tool-history-recall/src/) 的顶层 TypeScript 源文件及 [packages/context/continuum/src/request-history.ts:1-258](../../../../packages/context/continuum/src/request-history.ts#L1-L258)。System3 作为相邻消费者核实，不把整个包纳入改造授权。
- 在本页对应调查中局部核对 [packages/context/continuum/src/service.ts:190-262](../../../../packages/context/continuum/src/service.ts#L190-L262)、[845-935](../../../../packages/context/continuum/src/service.ts#L845-L935)、[1012-1265](../../../../packages/context/continuum/src/service.ts#L1012-L1265)、[2698-2736](../../../../packages/context/continuum/src/service.ts#L2698-L2736)，[packages/context/continuum/src/context.ts:435-598](../../../../packages/context/continuum/src/context.ts#L435-L598)、[660-834](../../../../packages/context/continuum/src/context.ts#L660-L834)、[845-996](../../../../packages/context/continuum/src/context.ts#L845-L996)、[1317-1349](../../../../packages/context/continuum/src/context.ts#L1317-L1349)，双臂相关部署字段、分类表启用项和 [packages/experimental/continuum-jev/tests/index.spec.ts:147-184](../../../../packages/experimental/continuum-jev/tests/index.spec.ts#L147-L184)、[371-450](../../../../packages/experimental/continuum-jev/tests/index.spec.ts#L371-L450)。未构建、运行测试、调用服务或读取凭据；未把测试中的固定分数当作实测。
- 工作树包含未提交的服务和适配器入口修改，以及未跟踪的 [packages/experimental/continuum-jev/src/evidence-selection.ts:1-112](../../../../packages/experimental/continuum-jev/src/evidence-selection.ts#L1-L112)。仅按 HEAD 分析会漏掉当前判断逻辑。是否在线生效须另核对已加载产物、最终配置、真实请求与回执。

| 取证时文件 | SHA-256 |
|---|---|
| [开启配置](../../../../deploy/evaluation.patch.yml) | `155421d4efbf53269577195a70312919347283bca09a153c862ea9c6a96a13b6` |
| [Jev 服务入口](../../../../packages/experimental/apus-dsh-jev-plugin/src/index.ts) | `92adac37de4f8702336846fc03ce396f5f607a2acbbf5281b1951bc7234e5ddd` |
| [记忆决策入口](../../../../packages/experimental/continuum-jev/src/index.ts) | `16c904a1b94228ffe2a260f98d276f513729fcca7b8c74a2612a69e620d56c25` |
| [互补选择](../../../../packages/experimental/continuum-jev/src/evidence-selection.ts) | `1d9b18291b3829f6179d7506dfe67ac600c701847c3c30bc5e2f42bf94844db4` |
| [分类表](../../../../packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json) | `e2461665ab68bd6709c7e18976decc38c312f48b46e981ee2127795be577385b` |
