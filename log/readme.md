# “无限记忆”与“即时决策”功能调查

“无限记忆”负责把已经发生过的会话历史变成可追溯、可修正、能按需重新进入模型上下文的数据；“即时决策”负责在生成回答、调用工具或宣布完成之前，用小模型的封闭式判断和确定性规则决定路由、约束、上下文与监督动作。两者都读取 Session 日志及其派生状态，但改变的数据不同：前者主要追加、替代或停用长期记录，更新派生索引并追加召回消息，不删改原始历史；后者还会更换模型、追加任务约束、委派执行或拒绝一次完成操作。

本文先按说明文档归纳两项功能应该提供的能力，再用 `packages/` 源码说明当前实现实际读取、判别和改变哪些数据。源码基线为 `421694ea6a9b1bd7df301320620b283d8665a9b5`（2026-11-25）。文档目标与代码事实分开陈述；配置数值以该版本的源码和出厂配置为准。本次工作没有运行测试，也没有调用真实 Jev 或其他模型，因此下文能证明代码结构和配置接线，不能代替真实产品链路验收。

## 一、两项功能共同的边界

两项功能都遵守“模型可见，就必须能从日志重建”的原则。任何新增给模型的文字，都要么原本就在 Session 中，要么以新的消息或上下文事件写入 Session。模型不能只因进程内存里出现过一段文字，就在后续请求中理所当然地看到它。

Session 日志是持久事实的来源。记录、索引、摘要视图、任务卡和运行投影都是派生状态：它们帮助程序查找和判断，但不能反过来取代原始事件。进程重启后，权威恢复路径仍然是读取并折叠日志。

Jev 在这里不是另一个自由生成的助手。它只回答有限问题：是非题给出概率，选择题给出选项、各项概率和置信度，评分题给出分数。单次请求最多携带 16 个问题。System3 的通用决策内核再按部署阈值把答案变成结果：概率达到 `yes` 才接受肯定判断，降到 `no` 才接受否定判断，中间区域记为 `unsure` 并使用回退结果。只有 `active` 模式中的确定判断才会改变行为；`shadow` 只记录，`off` 不提问。

隐私准入先于模型调用。路由在本机执行时仍按本地策略处理；需要网络路由时，路由标识和本次发送的数据类别都必须得到部署许可，云端执行还可能需要额外批准。隐私拒绝、Jev 不可用、超时和无效回答都应留下回执或明确的不执行原因，不能悄悄把失败写成成功。

## 二、“无限记忆”应该提供什么

### 2.1 目标效果是让旧历史可找回，而不是把全部历史一直塞进提示词

文档基线分为两层。[continuum-memory-proposal.html](../docs/feat-continuum-memory/continuum-memory-proposal.html) 已标为历史提案；当前完整目标由 [Continuum 整体架构总入口](../docs/feat-lossless-memory/design.html) 维护。后者要求的不只是当前 `MemoryRecord` 召回链，而是“无限上下文、无损输入、无损记忆”共同支撑长任务续做。

按完整文档目标，这项功能应覆盖以下能力：

1. 完整保存已确认的原始文本、附件字节和工具产物，使它们能够精确还原，并区分接收中、已保存、待处理、已处理和失败状态。
2. 从真实会话事件产生有来源的记忆，不让模型凭摘要自行创造“事实”。
3. 保存长期事实、任务状态和决策的修正关系，使新内容能够取代旧内容，同时保留追溯入口。
4. 按任务身份恢复当前有效要求，用处理账本记录未处理区间、完成区间和失败区间，使跨会话、压缩和重启后的续做不依赖最近若干条消息。
5. 在当前请求需要时找出相关记录，把超出预算的部分明确丢弃，而不是无限追加上下文；最终请求还要在实际模型路由确定后核对完整预算。
6. 让 Jev 在候选记录中判断相关性，但不允许它越权读取未授权范围、任意扩大检索或把读取权当成外发权。
7. 在压缩、修正、开关变化和进程恢复时维持一致的数据来源，避免派生视图变成第二套事实。
8. 记录写入、检索、筛选、注入和未注入原因，使一次召回为什么发生、为什么没有发生都能复查。

这里的“无限”指旧历史在逻辑上仍有访问入口，不表示磁盘无限、调用免费或语义无损。当前实现已经具备来源记录、词项检索、预算裁剪、Jev 选择和消息注入等主链；附件原件确认、可恢复的全量处理账本、最终路由的完整请求准入等仍属于整体目标缺口。当前召回仍受词项匹配、候选数量和字节预算限制；历史证据也可以通过专门工具读回原文，而不必先全部变成记忆记录。

### 2.2 持久记录只保存来源明确的事实、任务和决策

当前 `MemoryRecord` 的字段是：

- `id`：稳定的记录标识；
- `revision`：同一记录当前版本的修订号；
- `kind`：`fact`、`task` 或 `decision`；
- `scope`：读取授权使用的精确范围；
- `content`：记录正文；
- `sourceRefs`：至少一个可重新打开的 Session 来源位置，由 `sessionId` 和 `eventSeq` 组成；
- `status`：`active`、`superseded` 或 `deactivated`；
- `supersedes`：新记录取代的前驱记录标识。

记录没有单独的主体、有效时间、记录时间或确认来源字段。调用方若要表达这些业务含义，当前只能放在正文或自有派生数据中，不能假定存储层已经提供这些语义。

`MemoryRecordStore` 负责确定性的版本变化。新建记录的版本从 1 开始，已经使用过的标识不能再次创建。修正一条记录时，存储层先检查预期版本、激活状态、新标识未使用且范围不变，再把旧记录标为 `superseded`、旧版本号加一，并创建版本为 1 的新记录。停用记录同样检查版本和状态，但保留来源引用。所有校验都在修改前完成，避免修正失败后留下半条新记录。

### 2.3 四条写入路径读取不同事件，但写入同一套记录

#### 显式写入

`admission: explicit` 时，Continuum 不自动把普通会话文字变成记忆。领域调用方决定写入哪条事实，并提供正文、范围和来源。存储层只负责版本与状态，不替调用方判断这段话是否值得长期保存。当前服务虽然公开 `create`、`supersede` 和 `deactivate`，但本次只在测试及通用 Cordis API 目录中找到这些入口，没有找到产品写入流程的调用方；因此部署默认使用 `explicit` 时，正常对话不会自行产生新记忆。

#### 每条人类消息写入

`admission: user-message` 时，服务读取已经提交的 `user/message`，只接受来源种类为 `user` 的文本。记录标识由会话和事件序号组成，范围取 `scopes` 的第一项。没有范围、文本为空、没有所属 Agent、消息不在窗口内、不是人类文本或记录已经存在时，服务不写入，并在候选事件中给出原因。

这条路径保存的是带来源的事实记录，不会自动裁掉过长文字。处理私密会话的部署需要自行决定能否开启；默认的 `explicit` 不会自动收集所有对话。

#### 压缩点写入

`admission: compaction` 时，服务读取一次压缩检查点替换掉的人类消息，把它们交给已挂载的 `continuumMemoryAdmitter`。Jev 分批阅读原文，判断哪些消息含有值得保留的长期信息，并给出标签。正常得到判定时，只有被接受的消息才成为记录；准入器调用失败时，为避免压缩后丢失消息，当前实现回退为保留全部候选且不附加 Jev 标签。助手回答和工具结果仍可通过历史工具读取，但不沿这条压缩路径自动入记录。

这条路径要求 Reflex 和 Jev 已挂载。进程若在排队判断尚未完成时退出，该次判断会丢失，重启后不会自动把同一个检查点再次交给准入器。这里的“失败时保留全部候选”只适用于压缩准入；下文的已执行文本写入仍要求真正得到判定，不能把两种回退混为一谈。

#### 已执行文本写入

`executionAdmission: verified` 是独立于上述三种准入模式的开关。服务读取一个已闭合步骤中的助手和工具文本，排除 Continuum 自己产生的召回、索引和记录事件，也排除已取消回合的消息。每条候选最多保留 16 384 个字符，每步最多检查 32 条；达到上限时，候选事件必须列出未检查的来源，并把窗口或候选清单标为不完整。

这些文本复用 Jev 的标签判断，但只有真正得到判定、而不是超时或回退的结果才允许写入。记录标识包含会话、步骤结束序号和来源事件序号，因此同一来源不会因重复判断而创建两条记录。默认值为 `off`，出厂配置没有开启它。

### 2.4 召回先确定查询，再筛选候选，最后追加一条用户消息

一次 pre-step 召回按固定顺序寻找查询文本：

1. 本批 pre-step 消息中最新的人类文本；
2. 当前会话表面中最新的人类文本；
3. 当前 Goal 的目标；
4. 当前会话表面中最近的助手或工具文本。

查询来源确定后，后面的来源标为未查阅。这样可以从事件复核“这次为什么用这句话找记忆”，而不是只知道最终注入了哪些记录。

确定性检索先过滤非激活记录和不在读取票据授权范围内的记录，再按查询词项在 `kind`、`scope` 和 `content` 中的命中数排序。`candidatePool: lexical` 只提供有词项重合的记录；`candidatePool: all` 还会在这些记录之后按从新到旧补充无词项重合的记录，供已挂载的选择器判断。索引按小写词项工作，没有中文分词，所以中文召回更依赖字面重合。

候选数量和正文预算分别受 `maxCandidates`、`maxPool`、`maxExcerptBytes` 和 `maxTotalBytes` 约束。核心默认候选数为 8，单条摘录为 2048 字节，总工作集为 8192 字节；产品补丁把交给 Jev 的候选池上限提高到 200。预算之外的内容必须带原因丢弃，例如无查询命中、超过候选上限、超过单条摘录或总字节预算。

Jev 选择器只能在交给它的候选中选择，不能要求上层扩大候选池或重新检索。候选数超过 `routeAbove` 时，可先按人物、健康、计划、日期、金钱、地点、工作和偏好等标签做路由，再判断相关性。`rank` 保留排序结果，`threshold` 只保留达到 `minRelevance` 的结果；未知记录标识会被丢弃，不能借返回值读取额外记录。

最终召回不是替换原有历史，而是在 `next()` 完成之后追加一条用户角色的消息。消息来源为 `continuum-memory`，形式为 `recall`，列出所带记录标识，正文以 `## Continuum memory` 开头。如果某条记录全文已经逐字出现在当前请求中，服务不重复注入，并在召回判定中记录已存在记录。

### 2.5 索引、开关和回执分别解决不同问题

索引是可丢弃的派生状态。控制器构造时对记录快照做全量重建，写入时把新版本排队并做有界重建。`memory-index-queued` 和 `memory-index-rebuilt` 分别记录进入队列和实际应用的版本、词项及耗时，使读取者能判断索引当时落后日志多少。冷启动计数会延迟到该 Session 能接受事件的第一次写入时补记，避免索引事件排到它依据的记录之前。

产品开关由 `enabled`、`mode` 和 Reflex 是否挂载共同决定。功能未启用、模式为 `off` 或没有挂载 Reflex 时，读取不会开始；开关变化会递增 generation，使已经开始的读取和判断不能继续提交结果。压缩准入还要求准入器确实存在，不能把缺少 Reflex 静默解释成一种新的记忆模式。

Jev 的选择和准入采用两阶段回执。服务先追加 `prepared` 事件，再等待 Session 刷写，并从持久存储按事件序号读回一条记录，逐字比较事件类型和数据；只有读回一致，才继续派发判断，随后写入 `settled` 结果。这一步防止进程把“内存里已准备判断”误当成“日志已经可靠保存判断”。

### 2.6 观测事件说明每一步实际发生了什么

Continuum 分别记录检索、逐条评分、预算裁剪、实际注入、召回判定、写入候选、写入判定和写入结果。`trace` 只控制部分读取审计事件，不改变检索和注入行为；无论是否开启 `trace`，每次 pre-step 召回都有一条带终态原因的 `memory-recall-decision`。

写入链还会记录候选来源、规范化方式、未提供的来源及原因、每条候选的真实去向，以及记录追加、来源事件、索引和标签各阶段是否成功。部分失败必须保留在结果里，不能因为记录已经存在就把后续失败抹掉。

摘要树和 `zoom` 能按记录重建导航视图并定位来源，但当前只有测试使用，没有生产调用方把它接入生命周期检索。因此，当前产品不能凭这些函数宣称已经提供分层摘要精读。

### 2.7 跨会话任务是独立选装链，不随记忆开关自动开启

当前源码还包含 `ContinuumTasks` 服务、示例 profile 和对应端到端测试，不能把跨会话任务简单归为“没有实现”。它与上述 `MemoryRecord` 主链分开工作：宿主必须显式提供 `root`、`workspace`、`domainId`、`principalId` 和 `taskId`，模型参数不能自行选择身份或工作区。

服务读取已提交的人类消息、完整文本块、来源事件位置与摘要，以及独立任务日志的 revision；只有真实工作区、任务身份和修订检查都通过时才允许读取或修改。它把任务操作写入独立 JSONL journal，在业务 Session 中追加 `continuum/task-receipt` 和 `continuum/task-binding`，把有界任务页加入系统提示，并提供 `read_continuum_task` 分页工具。修正或停用要求后，已经绑定旧状态的 Session 会被拒绝继续使用，要求用新 Session 避免旧回答和摘要继续携带已退休内容。

这条链已经超出纯设计，但不随“无限记忆”的 `enabled` 开关自动挂载，也没有并入默认产品界面。它能证明一个明确配置下的跨会话任务实现，不能代替完整总架构要求的通用任务恢复、附件保存、处理账本和产品验收。

## 三、“即时决策”应该提供什么

### 3.1 目标效果是把关键选择变成有回执的小判断

按文档目标，这项功能应在主模型开始工作前后完成以下事情：

- 为输入选择合适且获准的执行路由，必要时建议委派；
- 在大量技能中选出确实适用的一项，而不是把所有技能说明都交给主模型；
- 把用户后续补充的要求保留为任务约束，并在宣布完成前逐项核对；
- 让 Jev 判断哪些旧上下文可以隐藏、哪些归档内容需要恢复；
- 对重复失败、停滞和偏离目标的执行给出有限监督，不把监督建议当成新授权；
- 在不改变原始日志的前提下压缩重复输出、预取只读事实，并保存每次判断的请求、回答、结果、原因和是否实际生效。

它不应替代主模型完成开放式推理，也不应仅凭一次低置信判断扩大权限、修改用户目标或宣布任务成功。无法判断时，回退到原生路径是正常结果，不是需要掩盖的错误。

### 3.2 回合开始前的判定决定由谁执行、需要带什么

| 判定点 | 读取的数据 | 判别方式 | 改变的数据或行为 |
| --- | --- | --- | --- |
| 入口路由 | 会话 API 已准入的纯文本输入、数据类别、候选模型的上下文窗口与模态、路由健康状态 | 一道选择题；置信度低于出厂 `minConfidence: 0.8` 或选择弃权时保留基线 | 通过提示路由器选择模型；写 `system3/entry-decision`，记录候选、选中、保留、避开及耗时 |
| Goal 入口路由 | 活跃且已授权的 Goal、与 Goal 同版本的任务卡要求、候选子代理提供方和工具是否可用 | 一道委派选择题 | 启动子代理并追加 Goal 委派输入和结果；按 reserved、started、completed、failed、interrupted 等状态写 `system3/goal-entry`，失败或恢复后无负责人时阻止盲目重放 |
| 交接包 | 最近若干条此前的人类消息；出厂读取 12 条，每条最多 500 字符，协议上限 16 条 | 每条一道是非题，出厂以概率 0.3 判定是否仍是委派任务的有效要求 | 把命中消息原话拼成 `[System3 交接包]`，追加到委派指令；写 `system3/handoff-pack` 及命中消息标识 |
| 技能选择 | 本轮用户纯文本、可模型调用的技能目录、名称和描述；目录过大时先按共享词预筛 | 一道输入意图选择题，加每组技能一道选择题；每组出厂 32 项，最多 15 组，跨组取达到置信度阈值且最高者 | 追加一条 `skill-invocation` 用户消息，正文为完整技能说明；超出内容字节上限则跳过；写 `system3/skill-decision` |
| 预取 | 工作区只读事实：变更和差异、文件列表、README、manifest、输入点名的文件、含输入词的行，以及小项目全部源码 | 每个候选事实一道是非题 | `active` 时把需要的事实输出作为 `system3-prefetch` 用户消息放在输入之后；单项和总量分别受字节上限约束 |
| 路由健康与保活 | 本进程内每条模型路由的首 token 延迟、输出速率和失败率；出厂窗口 20 个样本、有效期 30 分钟、至少 3 个样本 | 依次判断错误率是否超过 0.5、首 token 中位延迟是否超过 45 秒、输出速率是否低于每秒 10 token | 在仍有其他候选时把降级路由列入 `avoided`；空闲 30 分钟后用固定文本和 64 token 上限探测；活动后 5 分钟内每 2 秒保活 Jev 连接 |

入口路由选择模型候选时会实际改变请求路由；选择委派候选时则保留基线模型，只在 pre-step 追加一条指令，请主模型调用指定子代理工具。界面因此区分“建议委派”“已经注入委派指令”和“已经调用委派工具”，三者不能互相替代。

预取命令通过只读沙箱并发执行，Jev 同时判断哪些结果有用。隐私拒绝、命令失败、超时或没有 shell 服务时，本步保持原样。当前出厂配置没有 `prefetch` 键，而插件默认值为 `false`，所以这条路径尚未启用。

### 3.3 回合中的判定改变任务约束和模型可见上下文

| 判定点 | 读取的数据 | 判别方式 | 改变的数据或行为 |
| --- | --- | --- | --- |
| 任务卡 | 当前任务目标和用户新消息；两段原文都写入每个问题 | 一道选择题区分继续、顺便提问、换任务和不清；五道是非题判断具体工作、持续约束、完成标准、打断和纠正；出厂阈值 `yes: 0.5`、`no: 0.3` | 新建或更新 `system3/task-frame`；保留最近 8 条、每条最多 600 字符的要求；`active` 时把任务卡作为 `system3:task-frame` 系统提示上下文 |
| 排队消息插话 | 正在运行回合之后排队的人类消息及其任务卡判定 | 复用任务卡结果；只有继续当前任务且要求打断或补充约束时才考虑 steer | `interjection: active` 时把队列项移入当前回合；若有可 steer 的委派运行，再转发原文；写 `system3/interjection` |
| Reflex 上下文 | 本批用户请求、活跃 Goal、此前任务卡约束、活动文本片段和已归档区间 | 每片段一道是非题；出厂 `yes: 0.9`、`no: 0.1`，分别判断能否安全删除或是否需要恢复 | 在派生消息中隐藏或恢复文本区间，写 `reflex/context-projection` 及 token 差；恢复归档内容时可追加 `reflex-memory` 用户消息；用缓存锚点冻结已经发送的前缀 |
| 压缩前清扫 | 摘要前工具输出的片段；出厂每段约 1000 字符，最多 240 段，每请求 5 段，并发 8 | 每段三道独立是非题，分别检查信息价值、任务相关性和后续引用需要；三道都不超过 `no: 0.05` 才删除 | 在摘要前隐藏被判为无用的片段，原始日志仍保留 |
| 完成审查 | 最近 20 次工具调用及截断到 300 字符的结果、当前 Goal 和任务卡要求；排除模型自述与 `update_goal` 自身 | 目标一道是非题，每条要求一道是非题，判断执行记录中是否已有满足证据 | `active` 且有明确未满足项时拒绝 `update_goal` 的 complete；每个 Goal 最多拒绝 2 次，写 `system3/completion-review`；`shadow` 只记录 |

任务卡只保留用户原话，不让 Jev 自己生成新约束。Goal 打开期间，新消息不能直接把任务目标换掉；已被新任务卡取代的旧判断会被丢弃。关闭前置决策后，已经记录的任务卡仍留在提示中，但不再启动新的判断或插话。

Reflex 上下文在应用结果前再次核对 Goal、上下文修订号和会话表面，避免异步判断把旧片段写进新任务。删除操作还要求 token 估算确实下降。`reflex_memory` 工具允许主模型搜索有界摘录并按引用恢复内容；原文仍来自日志，而不是模型记得的一段文字。

完成审查的回退结果是 `complete`，所以即使配置为 `active`，无法判断或超时也不会阻断完成。更重要的是，出厂配置把 `completionReview.mode` 设为 `shadow`，当前部署只记录审查，不会实际拒绝完成操作。

### 3.4 执行监督与输出处理使用不同的证据强度

| 判定点 | 读取的数据 | 判别方式 | 改变的数据或行为 |
| --- | --- | --- | --- |
| Reflex 监督 | 子代理操作和结果摘要、语义动作的类别与路径、Goal、任务要求、距离上次进展的时间及先前干预 | 对齐选择题判断最近完整操作窗口是否持续偏离；动作选择题决定观察、诊断、验证、缩小范围或纠偏；出厂 `yes: 0.8`、`no: 0.2` | 追加 `[Reflex 自动监督]` 建议消息并写 `system3/reflex-supervision`；建议明确保留原目标和权限，不构成新授权 |
| 监督反馈复审 | 干预前后的有界证据、成功验证及其原生目标摘要 | 只有成功且明确对应当前 Goal 或验收条件的验证才能证明改善；普通读取、文件变化或确认收到建议都不够 | 把结果记为 improved、unchanged 或 inconclusive；只有改善才结束本轮反馈跟踪 |
| Reflex 恢复 | 原生静默、重试次数、恢复预算和中断宽限 | 按恢复规则与阈值决定继续观察、打断或重新评估 | 写 `system3/reflex-recovery`，状态包括 intent、continued、completed、stale 和 unknown；出厂最多 2 次恢复 |
| 过程监督 | 会话中的重复报错、失败尝试、停滞步数、委派失败，以及编辑、验证、浏览工具事件 | 纯规则，不经过 Jev 决策内核 | `observe` 只写 `system3/process-notice`；出厂 `advise` 还会追加提示，使模型看到规则发现的问题 |
| 输出折叠 | 已配置 shell 工具（出厂为 `bash`）的逐行输出 | 找与此前保留行逐字相同的连续块；至少重复 6 行、200 字符，净节省至少 300 字符且达到原文 10% | `active` 时把重复块替换为可精确展开的回指标记，写 `system3/output-fold`；不调用模型，不删除日志中的原始结果 |
| 委派进度 | 子代理运行的步数分类、最近一步、启动和停滞时长 | 规则阈值：出厂超时 6 分钟、已有步骤后停滞 3 分钟、启动后无步骤 2 分钟 | 每 2 秒最多写一次不含业务正文的 `system3/delegation-progress`，必要时写告警，供用户停止或 steer |

监督只在 Goal 仍活跃且已授权、没有等待处理的人类输入、运行未进入恢复状态时继续。重复失败会清空于一次成功验证之后，避免很早以前的失败一直触发干预。出厂配置还限制每轮最多 3 次干预、两次建议之间冷却 60 秒，并在建议后等待新证据再判断反馈。

输出折叠与记忆压缩不同。折叠在工具结果进入模型上下文时，把重复行替换成带回指位置的标记；展开标记即可逐字还原。它不会把内容变成语义摘要，也不会调用模型。接受折叠后的结果就是随后记录和展示的工具结果，因此不能把这份回执当成未折叠原文的副本。

### 3.5 前置决策总闸并不控制所有 System3 行为

`frontLoadedDecisions` 默认开启，并且每次请求还会检查 `jev.isReady()`。它控制入口路由、Goal 入口路由、技能选择、任务卡和预取；关闭后，新请求走原生路径，不问 Jev、不执行预取命令，也不追加这些 System3 记录。已经开始的工作可以完成，恢复中的 Goal 委派仍要收尾。

过程监督、Reflex 监督、Reflex 上下文、完成审查和输出折叠不随这个总闸关闭。设置页把这一开关称为“决策前置”，其能力子项只展示 `entryRouting` 和 `skillSelection`；因此不能把界面上的“已暂停前置决策”理解为整个 System3 都不再工作。

## 四、界面实际展示和没有展示的数据

System3 的运行界面读取 `system3Runtime` 投影，而不是直接把全部日志展示给用户。

- 输入框旁的 Dock 展示路由建议、保留或实际采用的路由、被避开的路由、委派运行状态、进度与告警、最近 steer、过程提示、Reflex 监督与恢复状态、上下文移除或恢复数量、任务卡和插话提示。详情区还区分建议模型、采纳模型和实际产生回答的模型。
- 回合头展示该回合的路由行及决策执行位置；同一位置优先显示技能判定结果。
- 技能判定文案展示输入意图、技能已选择或已注入及耗时，并区分超时、未配置、输入过大和不可用。
- Reflex 设置页展示总开关、连接模式、决策前置开关及两个前置能力状态。
- Continuum 设置行只提供一个布尔开关，读取 `continuum-memory` 设置表单的 `enabled`，并显示不可用、只读或保存失败状态。它不展示准入模式、召回条数或记录正文。

当前没有界面投影展示完成审查、交接包、预取、输出折叠、完整 `system3/judgement` 回执、路由健康实时数值，或 Continuum 的记忆记录和召回过程。`continuum-memory` 与 `system3-prefetch` 消息在聊天中会按通用“上下文注入”行显示，来源标签使用各自的消息 kind；这只能说明有一段上下文被加入，不等于界面已经呈现背后的判定细节。

## 五、文档目标与当前实现的主要差异

| 文档侧的能力描述 | 当前源码事实 | 对功能判断的影响 |
| --- | --- | --- |
| 无限记忆同时覆盖无损输入、无限上下文和无损记忆 | 当前主链覆盖来源记录、词项检索、预算裁剪和召回；附件原件确认、可恢复的全量处理账本及最终实际路由的完整请求准入仍未形成完整产品链 | 不能把“已有记忆记录召回”写成完整三目标已经完成 |
| 记忆具有主体、有效时间、记录时间和确认来源等业务字段 | `MemoryRecord` 没有这些独立字段 | 当前不能按这些字段直接筛选或解释记录；修正关系只由版本、状态和 `supersedes` 表达 |
| 跨会话恢复当前任务、有效要求和纠正链 | `ContinuumTasks` 已有独立服务、示例 profile 和端到端测试，但需要宿主显式配置，未随无限记忆开关或默认界面接入 | 应判为独立选装实现，不是完全缺失，也不能据此宣称默认产品已能跨会话续做 |
| 摘要树支持分层导航和按需精读 | 构建与 zoom 均存在，但没有生产调用方，也没有自动模型摘要和后台合并链 | 不能把摘要树算入当前产品召回链 |
| Jev 选择器可按需要扩大检索或再次检索 | 选择器只能从上层提供的候选中选择 | 召回质量受候选池与词项预筛限制，选择器无法补救未进入候选池的记录 |
| 索引与处理覆盖能够区分“未扫描”和“无命中” | 执行写入候选能报告未检查来源，索引重建有界；查询级持久水位和完整覆盖报告仍不足 | 部分分支已有覆盖事实，但不能推广为任意长输入都具有可续查覆盖证明 |
| 完成审查会在宣布完成前真正拦截 | 出厂为 `shadow`，回退结果也是 `complete` | 当前配置下它提供审计，不提供硬性完成门禁 |
| 预取为主模型提前准备工作区事实 | 实现和测试存在，出厂未配置 | 代码可用不等于当前部署已启用 |
| 三类历史数据都由记忆记录承载 | `fact`、`task`、`decision` 进入记录；被压缩的完整历史主要由 `history_read`、`history_search` 读回；跨会话任务另有独立 journal | 长期记录、历史原文访问和跨会话任务是三条相关但不同的数据路径 |

此外，文档曾列出的约束检查、续作判断、进度复审、注入防御、运行时升级、能力披露和 `memory.*` 经验记忆，在当前 `packages/` 源码中没有找到与这些名称对应的实现。`constraintCheck` 只出现在决策内核的注释示例中。其中多项在能力清单里本来就标为“规划中”，应视为尚未提供的能力，而不是本次改动造成的回归。这里能得出的结论是“本次源码调查未找到实现”，不是根据文档名称推断它们一定永远不会加入。

## 六、出厂配置决定默认体验仍然保守

默认状态要按核心代码、产品补丁和部署覆盖三层读取。Continuum 核心默认值为 `enabled: false`、`mode: off`、`scopes: []`、`admission: explicit`、`executionAdmission: off`、`candidatePool: lexical`、`maxCandidates: 8`；这些是直接使用核心服务时的回退值，不等于产品补丁或 System3 部署的最终配置。

`packages/experimental/continuum-jev/cordis.patch.yml` 中的产品默认把 Continuum 设为 `enabled: false`、`mode: active`、`admission: compaction`、`candidatePool: all`、`maxPool: 200`，同时把 Jev 选择器设为 `mode: off`、`selection: threshold`、`minRelevance: 0.7`，隐私策略为 `local-only`。因此，这组值描述了该配置层准备怎样运行，并不表示默认安装已经在写入或召回记忆。

`deploy/system3/runtime.patch.yml` 又由部署环境覆盖这些值：Continuum 只有 `CONTINUUM_MEMORY_ENABLED=true` 才启用，模式默认取 `shadow`，准入默认取 `explicit`，`continuum-jev` 默认 `off`。System3 本身还会在没有配置获准远程数据类别时禁用；启用后，前置判定、Reflex 上下文、监督和输出折叠多为 `active`，完成审查为 `shadow`，预取未配置。System3 包自己的 `cordis.patch.yml` 主要配置技能选择，不能据此推断所有 System3 能力都已开启。

Continuum 设置行只修改 `enabled`，不能配置 Jev 模式、准入方式、隐私策略或阈值。打开这个开关不等于补齐跨会话任务服务，也不等于真实模型已经能正确选择记忆。

所以，“代码中存在”“配置已接线”“当前部署实际启用”“真实效果已经验收”是四个不同状态。评估功能是否完成时，必须分别检查这四层，不能只看模块数量、配置示例或界面开关。

## 七、结论与尚未验证的部分

当前源码已经形成两条主要数据链和一条独立选装任务链。Continuum 从明确来源写入记忆，经授权和预算筛选，再由 Jev 选择并追加召回消息；System3 把入口、技能、任务约束、上下文、完成和监督拆成多个小判断，并用 Session 事件保存依据和结果；`ContinuumTasks` 则在宿主明确授权的身份和工作区中维护独立任务 journal。三者共同的效果不是“让一个小模型接管整个 Agent”，而是在保留原生 Agent 和原始日志的前提下，对若干关键位置做可回退、可审计的调整。

默认产品仍然保守：Continuum 默认不启用，部署默认 `explicit` 准入又缺少普通对话的自动写入入口；Jev 选择器默认关闭，跨会话任务需要另装服务。文档中的完整无限记忆目标和 System3 规划能力，不能由这些已有主链直接推定为产品已交付能力。

本次结论仍有明确边界：没有运行单元测试、组合启动测试或真实模型链路，没有验证不同数据规模下的召回质量、时延、成本和中断恢复，也没有把文档中的 L1—L5、B0—B5 等验收目标逐项执行为通过结果。历史文档中的延迟和精度数字未经本次复核，不能当作当前效果保证。已有真实模型记录只覆盖受限的合成场景，也不能代替当前生产链验收。本文因此是当前实现的结构化调查说明，不是效果验收报告。

## 主要源码与配置位置

### Continuum

- [design.html](../docs/feat-lossless-memory/design.html)：当前完整总架构与验收范围。
- [records.ts](../packages/context/continuum/src/records.ts)：记录字段、版本与修正规则。
- [policy.ts](../packages/context/continuum/src/policy.ts)：产品开关、读取票据、索引观察与摘要视图。
- [service.ts](../packages/context/continuum/src/service.ts)：准入配置、会话事件接线、用户消息和执行事实写入。
- [context.ts](../packages/context/continuum/src/context.ts)：查询组成、召回判定、选择器接线和用户消息注入。
- [retrieval.ts](../packages/context/continuum/src/retrieval.ts)：词项评分、候选排序、摘录和总字节预算。
- [persistence.ts](../packages/context/continuum/src/persistence.ts)：记忆与写入链事件。
- [task-service.ts](../packages/context/continuum/src/task-service.ts)、[task-types.ts](../packages/context/continuum/src/task-types.ts)、[tasks.ts](../packages/context/continuum/src/tasks.ts)：独立任务 journal、宿主授权、修订检查与模型工具。
- [continuum-task.patch.yml](../apps/cli/config/examples/continuum-task.patch.yml)：跨会话任务服务的选装配置示例。
- [continuum-jev/index.ts](../packages/experimental/continuum-jev/src/index.ts)：相关性选择、准入、执行判断、持久回执和历史工具。
- [cordis.patch.yml](../packages/experimental/continuum-jev/cordis.patch.yml)：Continuum 产品默认值。

### 共享 Jev 与隐私策略

- [Jev 插件说明](../packages/experimental/apus-dsh-jev-plugin/README.md)、[protocol.ts](../packages/experimental/apus-dsh-jev-plugin/src/protocol.ts)、[index.ts](../packages/experimental/apus-dsh-jev-plugin/src/index.ts)：封闭问题协议、提供方注册和调用方职责。
- [reflex-local/provider.ts](../packages/experimental/reflex-local/src/provider.ts)：声明本机执行域的本地 Jev 提供方。
- [system3-policy/index.ts](../packages/experimental/system3-policy/src/index.ts)：路由标识、执行域、数据类别和云端批准准入。

### System3

- [decision-kernel.ts](../packages/experimental/system3/src/decision-kernel.ts)：模式、阈值、回退和 `system3/judgement`。
- [index.ts](../packages/experimental/system3/src/index.ts)：配置结构、能力接线与前置决策总闸。
- [entry-routing.ts](../packages/experimental/system3/src/entry-routing.ts)、[goal-entry-routing.ts](../packages/experimental/system3/src/goal-entry-routing.ts)：输入与 Goal 路由。
- [handoff-pack.ts](../packages/experimental/system3/src/handoff-pack.ts)、[delegation.ts](../packages/experimental/system3/src/delegation.ts)：委派要求和指令。
- [skill-selection.ts](../packages/experimental/system3/src/skill-selection.ts)、[prefetch.ts](../packages/experimental/system3/src/prefetch.ts)：技能和只读事实的预先准备。
- [task-frame.ts](../packages/experimental/system3/src/task-frame.ts)、[completion-review.ts](../packages/experimental/system3/src/completion-review.ts)：任务约束和完成审查。
- [reflex-context.ts](../packages/experimental/system3/src/reflex-context.ts)、[reflex-context-sweep.ts](../packages/experimental/system3/src/reflex-context-sweep.ts)：上下文隐藏、恢复和压缩前清扫。
- [reflex-supervision.ts](../packages/experimental/system3/src/reflex-supervision.ts)、[reflex-recovery.ts](../packages/experimental/system3/src/reflex-recovery.ts)、[process-supervision.ts](../packages/experimental/system3/src/process-supervision.ts)：执行监督与恢复。
- [output-folding.ts](../packages/experimental/system3/src/output-folding.ts)、[route-health.ts](../packages/experimental/system3/src/route-health.ts)：重复输出折叠和路由健康。
- [runtime-projection.ts](../packages/experimental/system3/src/runtime-projection.ts)：界面可读取的运行投影。
- [runtime.patch.yml](../deploy/system3/runtime.patch.yml)：部署配置和各判定点的出厂模式与阈值。

### 界面

- [System3Dock.tsx](../packages/experimental/client-ui-system3/src/client/System3Dock.tsx)、[TurnHead.tsx](../packages/experimental/client-ui-system3/src/client/TurnHead.tsx)、[reflex-judgment.ts](../packages/experimental/client-ui-system3/src/client/reflex-judgment.ts)：System3 运行反馈。
- [ReflexSettings.tsx](../packages/experimental/client-ui-system3/src/client/ReflexSettings.tsx)：Reflex 与前置决策设置。
- [ContinuumRow.tsx](../packages/client/ui-settings-continuum/src/client/ContinuumRow.tsx)：Continuum 设置开关。
- [ContextInjectionRow.tsx](../packages/client/ui-chat/src/client/chat/ContextInjectionRow.tsx)：聊天中的通用上下文注入展示。
