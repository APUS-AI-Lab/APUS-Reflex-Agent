# APUS Reflex Agent“无限记忆”与“即时决策”保功能修复计划

## Context

总目标是在不新增或改变现有功能的前提下，完整开启 [log/readme.md](/home/Project/Harness/APUS-Reflex-Agent/log/readme.md) 描述的“无限记忆”和“即时决策”。本计划依据 [log/error.md](/home/Project/Harness/APUS-Reflex-Agent/log/error.md) 的实际报错，修复现有实现中阻碍这两项能力按文档工作的缺陷；当前只制定计划，不修改业务代码、不运行产品、不部署。

**推荐方向：** 沿现有真实入口和扩展点修复接线、状态与时序缺陷，复用已有实现和测试，不引入另一套记忆或决策机制。具体故障点和文件范围以只读源码证据为准。

## 1. 目标、范围与不变要求

- **用户已决定的开启范围（2026-11-28）：** 相关默认配置全部开启，而非仅保留手动开启路径。也就是修改默认配置值和必要的默认装配，让使用这些配置的用户无需另行打开开关；不改变两项功能本身的职责、输入输出、权限、隐私和回退语义。
- **默认主动配置基线：** 按 [error.md 的能力上限配置](/home/Project/Harness/APUS-Reflex-Agent/log/error.md#L49-L59) 核对现有选项，目标包括 Continuum `enabled=true`、`mode=active`、`admission=user-message`、`executionAdmission=verified`、Jev 选择器主动运行，以及 System3 已有主动模式、完成审查和预取。`candidatePool=all` 是文档允许的配置选择，不是放松候选数和字节预算的理由；`admission=compaction` 与 `admission=user-message` 互斥，不能同时打开。默认值落在实际产品 bundle、SDK 评测 overlay 和 Web runtime overlay；核心服务被独立嵌入时的保守回退不随产品默认改动，除非真实 Loader 证据表明目标入口绕过了所有产品组合。
- **用户已决定的远程准入（2026-11-28）：** 默认允许 `workspace` 类别的会话数据发往现有远程 Jev 配置，用于消除 Web 默认远程数据类别为空导致 System3 整体禁用的问题。仅限现有路由和该数据类别；不默认放宽其他数据，不绕过凭据、网络、健康、超时、无效回答或 `unsure` 回退。本规划阶段不实际发送数据。
- **运行就绪条件：** 默认开启不等于伪造可用性。真实 Jev Provider、隐私策略、数据类别、凭据、网络与健康状态未就绪，或判断超时、无效、弃权时，仍按现有规则回退并记录原因；不得为追求“active”绕过这些检查。
- **范围内：** 两份日志明确涉及的功能、默认装配、入口、配置、状态、调用方、测试和必要文档；按共同失败原因检查同条件的其他分支。
- **范围外：** 新能力、新公开接口、新数据格式、新依赖、无关重构、部署和 Git 提交推送。
- **保持不变：** 文档已承诺的用户行为、现有公开 API 与配置语义、既有 Session 数据和事件格式、资源释放规则、权限与错误语义；若证据显示必须改变其中任一项，先停下并请用户决定。
- **完成标准：** 每项纳入范围的报错都有根因证据、修复位置、正常与异常回归测试；两项功能的现有实现分别从文档声明的真实入口走到可观察结果，且现有行为回归通过。静态阅读、局部测试、真实入口验证分别记录，互不替代。完成本计划不代表 readme 中明确标为尚未实现的完整总架构缺口也被补齐。
- **计划深度：** 模块协作级；两项能力可能跨初始化、会话状态、持久化和事件流，需要明确调用链、文件成员、任务依赖与分层验证。

## 2. 基线与工程约束

- 代码基线：提交 `421694ea6a9b1bd7df301320620b283d8665a9b5`，分支 `main`。
- 调查时工作区已有非本任务改动：`docs/feat-jev-decision-kernel/APUS-Reflex-demo-kit.zip` 处于删除状态；`log/error.md` 与 `log/readme.md` 为未跟踪文件。后续实施必须保留这些既有状态，不恢复、不删除、不混入提交。
- 根目录 [AGENTS.md](/home/Project/Harness/APUS-Reflex-Agent/AGENTS.md) 与 [架构说明](/home/Project/Harness/APUS-Reflex-Agent/docs/architecture.md) 要求新行为接在既有扩展点，模型可见输入必须可由 Session 日志重建，能力接缝须同时具备服务定义、提供者与消费者；本任务只恢复既有能力，不另造旁路入口。
- 生命周期、并发或释放相关修复须遵循 [防御式编程约定](/home/Project/Harness/APUS-Reflex-Agent/docs/defensive-patterns.md)：异步状态不能当作单条输入的完成结果，回调异常不能阻断其他监听器，资源释放须等到工作实际停止。
- [测试规范](/home/Project/Harness/APUS-Reflex-Agent/docs/testing.md) 要求产品可见插件具有真实组合测试，尽量只替换模型、网络或时钟等外部边界，并从外部重读持久化结果；验证按受影响表面选择聚焦测试、类型检查、无密钥快照或真实入口测试，不以全量测试代替针对性证据。根 [package.json](/home/Project/Harness/APUS-Reflex-Agent/package.json) 已提供 `pnpm exec vitest run <相关测试路径>`、`pnpm run typecheck`、`pnpm run test:snapshot -- -t <场景>` 与 `pnpm run test:e2e -- <相关测试路径>` 等入口，实施时只选择覆盖本次差异的命令。
- [包级约定](/home/Project/Harness/APUS-Reflex-Agent/packages/AGENTS.md) 要求状态只在提交点后发布、注册贡献具有卸载测试；若修改包实现，同步维护所属 README 与必要的 JSDoc，但不借修复改写无关文档。

## 3. 调查结论与范围处置

### 3.1 当前实现不是“完全未接线”

- **无限记忆主链已存在。** 真实 `agent/pre-step` 会进入 Continuum 检索和可选 Jev 选择，召回通过 `decision.messages` 追加为 Session `user/message`，后续模型请求由 Session 派生。已提交记录能从日志 fold 恢复；本轮未运行这些链路。
- **即时决策按入口分裂。** 评测 SDK 的 [evaluation.patch.yml](/home/Project/Harness/APUS-Reflex-Agent/deploy/evaluation.patch.yml#L156-L183) 只主动配置技能选择；Web 的 [runtime.patch.yml](/home/Project/Harness/APUS-Reflex-Agent/deploy/system3/runtime.patch.yml) 已有入口路由、任务卡、Reflex、监督和输出折叠等主动配置，但完成审查仍为 `shadow`，预取未配置，远程数据类别默认空还会禁用整个 System3。
- **SDK 入口不经过现有路由器。** [SDK server](/home/Project/Harness/APUS-Reflex-Agent/packages/sdk/server/src/server.ts#L437-L462) 直接调用 `agent.followup()`；现有入口路由注册在 [Session API prompt router](/home/Project/Harness/APUS-Reflex-Agent/packages/api/session-controller/src/prompt-router.ts#L94-L172)。只给 SDK 增加 `entryRouting` 配置不会产生入口路由。
- **历史轨迹不是同版动态证据。** [error.md](/home/Project/Harness/APUS-Reflex-Agent/log/error.md#L9-L15) 的 33 条轨迹没有 APUS 构建 SHA；当前源码结构已核实，但历史症状仍需同版测试或真实重放确认。

### 3.2 已证实缺陷与处理去向

| 对象 | 当前证据与影响 | 本计划处置 |
|---|---|---|
| 默认记忆配置 | 核心、产品 bundle 和部署 overlay 的开关、准入及 Jev 模式不一致，界面只能修改 `enabled` | 修改默认配置与装配，复用 evaluation 的主动配置参考；不新增配置项 |
| 默认 System3 配置 | 评测只开技能；Web 完成审查为 `shadow`、预取关闭、远程类别为空 | 在已有配置键上开启各主动模式；按用户授权默认允许 `workspace` 远程判断 |
| SDK 入口路由 | SDK prompt 绕过现有 `SessionPromptRouting`；路由器由 SessionController 私有持有，SDK 也不依赖该包 | 复用现有路由逻辑，不另写算法；但当前没有能同时保留 SDK `source={kind:'user'}`、取消语义和现有公开接口的调用接缝，列为独立阻塞，未解除前不宣称 SDK 模型入口路由已开启 |
| 历史记忆重复累积 | [freshnessFacts](/home/Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L822-L868) 只比较本批 pre-step 消息；旧召回已持久化并进入后续完整历史 | 修正现有“当前请求已存在则不重复”判断，使当前派生模型历史参与等价比对；压缩后原文已离开该历史时仍允许重新召回。保持原始事件和审计可重建，不把单次注入预算误写成全部历史预算 |
| execution 提示不匹配 | [tagInstructions](/home/Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L774-L777) 对执行日志仍询问用户或生活相关者事实 | 只修正现有执行主体的问题措辞，保留标签、阈值、批量、准入和回退；用模型可见快照与真实 Jev 质量测试验证 |
| execution 标签丢失 | [service.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L661-L700) 只消费 ID；L1 append 仅在 compaction 和 user-message 路径 | 复用现有 L1 写入函数，把已接受的 `memory.tags` 写入同一标签索引；不改事件结构 |
| 检索路由误报 | service 的配置不含 `index`，controller 内部实际注入；审计却按外部配置报 `none` | 让审计读取实际生效配置；`candidatePool=all` 仍应如实记录未使用词法预筛 |
| 零写入原因混杂 | `no-new-facts` 同时覆盖无候选、全部拒绝、重复和部分失败 | 在既有事件类型和消费者兼容范围内恢复精确原因；若必须扩展公开事件语义，则缩小为保留原值并补充已有明细，不自行新增协议 |
| 技能协议边界 | Web 候选上限 32，chat-completions 选择题最多 26 项，另加弃权可能越界 | 用现有配置或候选限制保证协议上限，覆盖 26/27/32 边界，不改变技能选择规则 |
| 每日额度误分类 | [transport.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm-deepseek/src/transport.ts#L22-L43) 先把任意 401/403 归为 `AUTH`，[配额识别器](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm/src/error.ts#L97-L103) 又不认识 `token_daily_budget_exceeded` | 作为独立辅助修复：识别明确配额代码，只让“403+明确配额”先于通用 403 进入 `QUOTA`；401 和显式认证错误仍为 `AUTH`。现有 UI 会显示中立额度文案，无需改 UI 或重试策略 |

### 3.3 明确不借本次修复新增的能力

- 不改词法等值匹配、停用词或中文分词算法；本批只证明 `lexical` 与 `all` 候选相同，未证明算法替换会改善效果。默认 `candidatePool=all` 继续使用既有预算。
- 不新增自动业务状态取代、未结算判断续跑 worker、附件原件链、全量处理账本、最终实际路由后的完整请求预算或摘要树生产化；这些超出“开启并修复现有功能”。
- 不创造 API 额度、视觉、搜索认证、沙箱、单回答输出硬限制、技能候选或官方领域验收器；不承诺 TerminalBench 分数、token、时延或成本改善。
- 保留 `unsure`、超时、隐私拒绝、Provider 不可用和合法弃权等回退；`shadow` 记录不能算作行为已应用。

## 4. 实施任务与依赖

实施顺序为 **T1/T2/T3/T4 并行修复独立缺陷 → T5 修正技能协议配置 → T6/T7 分别开启 Web 与评测默认配置 → T8 分层验收**。T8 的 SDK 模型入口路由另受 T9 阻塞；T9 不阻碍其余任务。默认主动配置必须在 T1、T2、T3 和 T5 转绿后合入，避免把重复召回、缺失 L1 或协议越界变成默认行为。共享文件由同一任务独占写入，不并行修改。

### T1：修正跨步骤重复召回与检索路由审计

- **前置与写入范围：** 无前置；独占 [continuum/context.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts) 及其 `tests/context.spec.ts`、`tests/recall-facts.spec.ts`。不改 `agent-loop` 的 `agent/pre-step` 载荷或 `decision.messages` 持久化职责。
- **重复召回修复：** 两个 Continuum pre-step consumer 在调用 `freshnessFacts()` 时，比较当前 `agent.session.deriveMessages()` 派生表面中的用户消息、`next()` 后本批 `decision.messages` 以及事件载荷中的本批输入，按消息 ID 去重并保持模型顺序。这样原任务、已持久化的旧召回和本批新输入都参与“完整记录正文已存在”判断；原文因压缩或现有投影离开当前派生表面后，仍允许再次召回。不得改成按 record ID 永久跳过，也不得对全部原始日志去重。
- **兼容审计：** 保留现有 `comparisonScope='pre_step_messages'` 和 `reason='already_in_pre_step_messages'`，把 JSDoc 和说明明确为“本次 pre-step 实际可见的用户消息表面及本批消息”；`comparisonMessages` 记录实际参与比较的完整集合，`matchedMessageId` 指向真正命中的旧消息。trace 关闭时不新增审计事件。
- **索引误报修复：** 给内部 `retrievalSourceFacts()` 提供“本次读取是否实际使用 controller 词法索引”的事实，不再仅凭外部 `config.index` 推断。controller 且 `candidatePool !== 'all'` 时记录 `disposable_lexical_index`；`candidatePool='all'` 或未提供索引的 baseline 仍记录 `none`。保持 [policy.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/policy.ts) 现有索引注入，不改检索算法。
- **完成条件：** 第 5.3 节 M1/M5 的 RED 先按预期失败、修复后转绿；原始用户消息、旧召回和记录均不被删除或改写，其他 pre-step 插件消息不受影响，重开同一日志得到同样结果。

### T2：补齐 execution 的 L1 标签与部分失败结果

- **前置与写入范围：** 无前置；独占 [continuum/service.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts) 及 `tests/execution-admission.spec.ts`、`tests/admission.spec.ts`、`tests/durable-admission.spec.ts`。T2 同时处理同一文件的零写入原因，避免共享文件并改。
- **L1 修复：** 用准入结果 ID 找到完整 `ContinuumAdmittedMemory`，不再只保留 `keptIds`。record append 成功后复用 compaction 的 `appendMemoryIndexEvent()` 写法，以相同 record ID、scope、source 和 `tags:[...memory.tags]` 追加 `continuum/memory-index`，来源使用现有 execution/reflex 标识；把事件引用加入 `indexEventRefs`，随后才更新 `projection.tags` 和 `l1Status='added'`。
- **部分失败：** L1 append 失败时保留已经写入的唯一 record，记 `l1Status='failed'` 和候选 `reason='l1-index-rejected'`，不得重试生成第二条 record；外部重读日志必须看到 record、L1、词法索引和各阶段状态的一致关系。
- **零写入原因：** 不扩展 `MemoryWriteDecisionReason`。零候选继续由 candidates 事件的 `no-candidates` 区分；全部 Jev 拒绝可保留顶层 `no-new-facts`，但逐候选 `judge-rejected` 必须完整；全部已存在保留 `already_exists/existing-record`。store/record append 失败且没有任何写入时改用已有 `outcome='failed', reason='error'`，不能记成正常 `skipped/no-new-facts`；部分写入仍为 `admitted` 并保留 `partialFailures`。
- **完成条件：** 第 5.3 节 M3/M4 全部通过；同一来源重试不重复创建 record 或重复追加已提交 L1，取消、stale、judge-error 和无 admitter 分支保持原语义。

### T3：只修 execution 的 Jev 提问主体

- **前置与写入范围：** 无前置；独占 [continuum-jev/src/index.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts) 的 `tagInstructions()` 及 execution 调用处，以及 `tests/admission.spec.ts` 和所属 README 的模型可见说明。默认配置由 T6/T7 修改，不在本任务并改 bundle。
- **实现：** 仅对 `subject='executed output'` 改用与已执行任务、要求、约束、决定和产物相符的问题措辞；保留现有 `DEFAULT_MEMORY_TAGS`、16 问题批量、`minTagProbability`、过线标签过滤、阈值等于即通过和全部回退。普通 `user message` 与 compaction 提示逐字不变。
- **完成条件：** 第 5.3 节 M2 通过，模型可见文本快照只出现经审查的 execution 提示差异。97.2% 历史拒绝率不是放宽门槛的依据；真实接受率是否改善只由真实 Jev 验收回答。

### T4：修正每日额度 403 分类

- **前置与写入范围：** 无前置，和两项功能开启相互独立；独占 [llm/error.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm/src/error.ts)、[llm-deepseek/transport.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm-deepseek/src/transport.ts) 及第 5.2 节所列测试。
- **实现：** 让 `isQuotaExceededError()` 识别明确的 `token_daily_budget_exceeded`；在 DeepSeek transport 中只让“403 + 明确配额”先于通用 403 归为 `QUOTA`。401、显式 `authentication_error/permission_error` 仍为 `AUTH`，单独的 `new_api_error` 不视为配额，并发限制仍为 `RATE_LIMIT`。
- **完成条件：** 第 5.2 节全部通过；不修改 UI、重试策略、账号凭据处理或公开错误类型。

### T5：把 Web 技能候选约束到现有协议上限

- **前置与写入范围：** 无前置；独占 [system3/tests/skill-selection.spec.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/experimental/system3/tests/skill-selection.spec.ts) 和 chat-completions 客户端组合测试，配置值由 T6 在同一 Web overlay 中修改。
- **实现配合：** Web `skillSelection.maxCandidates` 从 32 调整为 25，使 25 个技能加 `abstain` 恰好为 chat-completions 的 26 个选项；26 个技能按现有分组规则形成 25+1，不超过每请求 16 个问题。通用 System3 上限和其他 Jev 协议不变。
- **完成条件：** 以 25、26、32 个候选证明每组含弃权均不超过 26；选择、弃权、低置信和 invalid response 语义不变。当前 32 配置的 RED 必须实际出现 33 选项协议错误。

### T6：开启产品 bundle 与 Web 默认主动配置

- **前置与写入范围：** T1、T2、T3、T5 转绿；独占 [continuum-jev/cordis.patch.yml](/home/Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/cordis.patch.yml)、[deploy/system3/runtime.patch.yml](/home/Project/Harness/APUS-Reflex-Agent/deploy/system3/runtime.patch.yml)、`continuum-jev/tests/product-bundle.spec.ts`、System3 的真实 Loader 组合测试和受影响 README/注释。核心 Continuum 保守默认值不改。
- **Continuum 默认值：** 产品 bundle 与 Web overlay 均使用现有键设置 `enabled=true`、`mode=active`、`admission=user-message`、`executionAdmission=verified`、`candidatePool=all`、`scopes=[workspace]`、`maxCandidates=8`、`maxPool=200`、`maxExcerptBytes=2048`、`maxTotalBytes=8192`，Jev bridge 为 `active`。Web 环境变量改为只有显式 `CONTINUUM_MEMORY_ENABLED='false'` 才关闭；显式 mode/admission 覆盖仍有效，compaction 与 user-message 不并开。
- **默认远程准入：** 按用户已授权范围，将这两个实际产品组合的 Continuum Jev 隐私策略设为现有 `controlled` 模式，只允许当前默认 Provider 注册 ID `system-one` 和 `workspace` 数据类别，并设置 `sessionDataClasses=[workspace]`。这里不能使用 Loader 行 ID `jev` 代替 Provider ID；真实 Loader 测试须解析实际 `providerId`，若部署覆盖该 ID，配置必须同步，否则应加载失败或明确隐私拒绝，不得悄悄换路由。System3 自己的 `approvedRemoteIds` 仍使用现有 Loader 路由 ID，不新增 `fast/reasoning/codex` 之外的成员。
- **Web System3：** 将 overlay 中所有 `SYSTEM3_SESSION_DATA_CLASSES || 'null'` 的默认回退统一改为仅 `['workspace']`，包括总开关、Reflex、监督、任务卡、完成审查、技能和入口路由；显式设置 JSON `null` 仍禁用 System3。保持已有 active 模式和阈值，把 `completionReview.mode` 改为 `active`，`skillSelection.maxCandidates` 设为 25。
- **Web prefetch：** 使用现有 `prefetch` 配置对象设 `mode=active`、`yes=0.5`、`no=0.3`、`deadlineMs=8000`、`sessionDataClasses=[workspace]`；首次生产默认值采用 `maxItemBytes=2048`、`maxTotalBytes=8192`、`maxSourceFiles=30`、`maxSearchTerms=3`、`commandTimeoutMs=1000`。前两项与现有记忆字节预算一致，后三项来自现有测试合法配置；这些数值是本次待验收的默认配置，不冒称已经过生产效果验证。无 shell、无 cwd、命令失败、隐私拒绝和超时仍不产生 prefetch 消息。
- **完成条件：** 更新默认断言，同时保留显式关闭、已有用户设置、显式 `local-only` 隐私拒绝和无密钥回退测试；真实 Loader 证明实际 effective config、注册和 dispose，而不只读取 YAML。

### T7：开启 evaluation 已有能力，不伪造 SDK 路由

- **前置与写入范围：** T1、T2、T3 转绿；独占 [deploy/evaluation.patch.yml](/home/Project/Harness/APUS-Reflex-Agent/deploy/evaluation.patch.yml) 及对应 SDK/System3 组合测试。
- **实现：** 保留 evaluation 已正确的 Continuum active/user-message/verified、Jev active、`system-one` 与 `workspace` 准入，补 `candidatePool=all` 和 `maxPool=200`。System3 保持现有 `skillSelection` 输入预算、15 候选和环境 deadline，增加与 Web 相同的 taskFrame、Reflex context/supervision、过程监督、输出折叠、active completionReview 和 prefetch；数据类别仍只有 `workspace`，不复制 Web 的 DeepSeek/Codex 模型候选。
- **边界：** 没有现有 delegate provider 就不新增 Goal 委派装配；在 T9 解除前，不把 `entryRouting` 配置或注释写成 SDK 已会路由。其余 pre-step、request、工具和 Goal 完成审查路径仍须分别验收。
- **完成条件：** evaluation 的真实 Loader 与 SDK prompt 测试证明上述已接消费者的四层结果；entryRouting 单列为未验/受阻，不用其他 System3 事件代替。

### T8：集成、恢复与真实环境验收

- **前置：** T1—T7 各自转绿；只运行受影响测试和必要检查，不为流程重复全仓测试。
- **工作：** 执行第 5.4 节的聚焦回归、类型检查、模型可见快照、Session 外部重读、卸载和真实 Jev 场景。核对模型可见内容均可从 Session 日志重建，全能力并发下 deadline、取消、stale generation、Provider 移除和 dispose 不留下迟到消息、模型选择覆盖、计时器、保活或监听器。
- **构建约束：** 如需构建，只在用户指定的远程环境执行；远端不可达时报告并等待，禁止本地顶替。真实凭据按需从 `/home/.env` 加载，不回显、不写入计划、日志或提交。
- **完成条件：** 第 5 节所有适用项有真实结果；无密钥、无健康 Provider 或缺真实环境的项目记 blocked，不把 skip 记通过，不承诺分数、token、时延或成本改善。

### T9：SDK 模型入口路由的授权阻塞

- **已证实阻塞：** `SessionPromptRouting.admit()` 已封装 baseline 准备、隐私校验、路由、竞争输入复查、自动选择和 turn/end 恢复，但它由 SessionController 私有持有；SDK 当前直接 `followup()`，且不依赖 session-controller。改调 `SessionController.prompt()` 会把消息来源变成带 `rpcId` 的 `user-rpc` 并改变准入语义；另建 `ApiSessionAgentController` 会形成第二套模型选择状态。这两种做法均不采用。
- **必须先获得用户决定：** 若要不复制算法地接通 SDK，就需要一个宿主内部的 routed-admission 调用接缝，让 Web 与 SDK 共用同一个 `SessionPromptRouting` 实例，同时 SDK 保留原 `source={kind:'user'}`、附件和 cancel generation。若该接缝暴露为新的公开 SessionController/SDK 方法或新增跨包依赖，就超出本任务当前“不新增公开接口、数据格式和依赖”的授权，必须单独获批；未获批时不实施、不用改变 Session 来源的方式凑绿。
- **解除后的 RED→GREEN：** 在 `sdk/server/tests/server.spec.ts` 先证明 text-only SDK prompt 当前没有 `system3/entry-decision`、`model/automatic-selection` 和实际请求路由变化；接通后三者应与判断一致，而 `user/message.source` 逐字不变、消息只入队一次。附件、显式模型选择和非 idle 输入继续绕过；deadline、取消、竞争输入、turn/end、Provider 移除和 dispose 后恢复原 baseline 且无残留监听。
- **状态口径：** T9 未解除时，总目标只能交付“Web 完整开启、SDK 其余现有能力完整开启，SDK 模型入口路由受阻”，不能宣称全部完成。

## 5. 验证与验收

### 5.1 共同验证规则

- 每个行为修复先加入能复现原故障的 RED 测试，确认它因预期原因失败，再实施修复转为 GREEN；不得用被测实现自己生成预期，也不得删除原有反例。
- 配置验收分四层记录：**插件已安装、Jev 已提问、判断已结算、结果已应用**。真实 Loader 导出只证明第一层；`shadow`、`judged` 字段或一条建议消息不能证明第四层。
- 单元与契约测试尽量只替换模型、网络、时钟等外部边界；真实 Loader 测试验证产品组合；真实 Jev 验证 Provider 身份、协议、隐私和实际响应；无密钥快照验证模型可见及 Session 投影。各层证据不互相替代。
- 涉及 Session 的测试从外部重开日志、重读记录或派生请求，检查原始事件、来源引用、重放和重启；不能只查服务自报状态。
- 保留既有 `off`、隐私拒绝、Provider 不可用、超时、无效答案、`unsure`、取消、stale、dispose 和无触发点分支，验证默认开启没有把这些回退改成强行应用。

### 5.2 每日额度辅助修复

| 测试位置 | RED 输入与独立预期 | 必须保留的相邻行为 |
|---|---|---|
| [llm/tests/service.spec.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm/tests/service.spec.ts#L133-L143) | `token_daily_budget_exceeded` 应识别为配额；单独 `new_api_error` 和 `key_concurrency_limit_exceeded` 不应识别为配额 | 现有 `insufficient_quota` 正例与普通 rate-limit 反例不变 |
| [llm-deepseek/tests/stream.spec.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm-deepseek/tests/stream.spec.ts#L138-L151) | 403 + 每日配额代码应为 `QUOTA`；无 HTTP status 的 SSE 带内配额错误也应为 `QUOTA` | 401 + 配额样正文仍为 `AUTH`；403 空正文和显式认证类型仍为 `AUTH`；429 并发限制仍为 `RATE_LIMIT`；402 仍为 `QUOTA` |
| [llm-deepseek/tests/runtime.spec.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm-deepseek/tests/runtime.spec.ts) | mock HTTP 返回真实结构的 403 JSON，终态 `failure.code=QUOTA`、`status=403`，Provider message 与 request ID 保留 | 不把完整响应或凭据加入 UI 状态，不改变 retry-after 处理 |
| [deepseek-account/tests/account-quota.spec.ts](/home/Project/Harness/APUS-Reflex-Agent/packages/llm/llm-deepseek-account/tests/account-quota.spec.ts#L36-L75) | official 路由为 `QUOTA`，account 路由为 `ACCOUNT_QUOTA` | 401 仍使账号 token 失效；403 配额不删除凭据 |
| 既有 ui-chat 测试，不修改实现 | 重新运行 AUTH 脱敏、QUOTA/ACCOUNT_QUOTA 中立文案和额度通知测试 | AUTH 原文仍清空；UI 仍显示“当前请求的额度已用尽”，不额外展示原始 Provider 正文 |

### 5.3 两项功能的任务级 RED→GREEN

| 编号与测试位置 | RED 输入与独立预期 | 必须保留的行为与禁止副作用 |
|---|---|---|
| M1：`continuum/tests/context.spec.ts` | Session 派生表面已有原任务，新一批只有追问，记录正文等于原任务：当前重复注入，修复后不注入；第一步已持久化 recall，第二步仍选中同记录时不得再追加同记录 recall | 不改原始消息、旧 recall 或 MemoryRecord；不建立进程内“已注入 ID”状态 |
| M1：`context.spec.ts`、`recall-facts.spec.ts` | 同一候选集 A 已存在、B 不存在时只注入 B；原消息和旧 recall 离开当前派生表面后允许重新注入一条；重开同一日志后判断一致 | 只比较当前实际派生表面和本批消息；trace 关闭不多写事件；其他 pre-step consumer 正常执行 |
| M5：`recall-facts.spec.ts` | controller+lexical 报 `disposable_lexical_index`；controller+all 和无 index baseline 均报 `none` | 不因 controller 存在就在 all 分支伪报索引；候选和排序不变 |
| M2：`continuum-jev/tests/admission.spec.ts` | 构建日志、测试失败、文件修改等 executed output 的问题不再要求“about the user or someone in their life”；普通 user-message/compaction 提示逐字不变 | 概率 `<`/`=` 阈值、无过线标签、off、失败和超时分支不变；不用提高接受率作为单元测试预期 |
| M3：`continuum/tests/execution-admission.spec.ts` | admitter 返回 `{id,tags:['work']}`：当前缺 L1；修复后 record、L1、投影 tags、`indexEventRefs` 一致；L1 append 抛错时 record 仍只有一条且状态明确失败 | 已提交 record 不撤销、不重复；user-message 的 `tags:[]/unjudged` 设计不变；从持久日志外部重读，不只看内存投影 |
| M4：`execution-admission.spec.ts`、`admission.spec.ts` | 分别构造零候选、全部拒绝、全部重复、store 失败、record append 失败、部分失败，逐层断言 candidates、decision、result | 不新增事件版本或原因枚举；judge-error、取消、stale 不被重写为正常零写入 |
| D1：`system3/tests/skill-selection.spec.ts` 与真实 chat-completions client 组合 | 当前 Web 32 候选生成 33 选项并被协议拒绝；改默认 25 后，25、26、32 输入的每组含 abstain 均不超过 26 | 通用协议上限、技能选择阈值、弃权、低置信、invalid response 不变 |
| SDK RED：`sdk/server/tests/server.spec.ts` | text-only prompt 当前直接 followup，无入口路由副作用；T9 获准并接通后才要求路由事件、自动选择和实际 request route 一致 | `source={kind:'user'}`、消息 ID、附件、取消和返回结构不变；未获授权前只保留 RED 设计，不改线上行为 |

### 5.4 组合、恢复与真实入口验收

1. **聚焦回归：** 运行 `pnpm exec vitest run`，覆盖 `continuum/tests/{context,recall-facts,execution-admission,admission,durable-admission}.spec.ts`、`continuum-jev/tests/{index,admission,product-bundle}.spec.ts`、System3 的 `skill-selection`、`entry-loader-composition`、`completion-loader-composition`、`loader-composition`、`front-loaded`、`decision-kernel`、`task-frame`、`completion-review`、`reflex-context*`、`prefetch`、`public-runtime`，以及 SDK 的 `server.spec.ts` 和受影响组合测试。保留原命令退出码；测试存在不等于本次已经运行或通过。
2. **真实 Loader 四层：** 对产品 bundle、Web 和 evaluation 分别核对：① effective config、selector/admitter/router/prefetch 已注册且 dispose 后注销；② fake/spy Jev 收到有界请求，隐私拒绝时不发请求；③ settled 回执为真实 `judged`，不是 unavailable、timeout、invalid、unsure 或 shadow-only；④ 出现对应 record/L1/recall、实际 request route、skill invocation、task-frame context、Reflex 投影、prefetch 消息、output fold 或 completion 拒绝。没有触发点的能力记“无触发点”，不伪记 applied。
3. **模型可见与恢复：** 对 execution 提示和默认装配运行所属 keyless `test:snapshot -- -t <场景>`，逐项审查差异，不用归一化掩盖变化。重开 Session 日志核对 record、L1、recall、task frame 和自动选择恢复；模型可见文字必须能由日志重建。
4. **静态检查：** 运行 `pnpm run typecheck` 及受影响包的文档/JSDoc 检查；若只改 YAML 的负载检查可用，也验证默认表达式和显式 `null/false` 两条分支。无需为局部修复默认运行全仓覆盖率或全平台矩阵。
5. **真实 Jev：** 在具备凭据、网络和健康 Provider 的获准环境中运行 Continuum headless e2e 与 SDK/System3 场景，记录实际 Provider ID、协议、路由、每次准备/结算回执及应用结果。分别覆盖真实明确判断、`unsure`、超时、无效响应、隐私拒绝和 dispose；真实接受率、召回质量、时延和成本只报告测量结果，不设无依据的提升承诺。

## 6. 风险、阻塞与交付边界

- **当前状态：** 本计划只完成静态只读调查和实施设计；没有修改业务代码、运行产品测试、调用真实 Jev 或主模型。任何“已修复”“测试通过”或“真实功能已开启”的判断都留待实施与对应测试完成后作出。
- **关键授权阻塞：** T9 所需的 SDK routed-admission 内部调用接缝尚不存在；若实现需要新增公开方法或跨包依赖，须先由用户单独决定。未解除时不得宣称总目标全部完成，也不得把 SDK 消息改成 `user-rpc` 绕过限制。
- **隐私：** 默认远程权限只覆盖现有路由和 `workspace`；不得加入 `sensitive/secret`、提高 cloud approval、发明新 Provider 或把 Loader ID 与 Provider 注册 ID 混用。配置 active 不等于允许发送，原有准入、健康、超时和回退必须先执行。
- **记忆正确性：** 去重依据是当前派生模型表面，不是全量原始日志；L1 是标签条目，词法词条仍由现有 rebuilt 事件承载。不得借修复引入自动 supersede/deactivate、未结算判断续跑或第二套事实来源。
- **配置与效果：** prefetch 的首次生产数值和 execution 新提示都需要快照、组合及真实环境验收；默认全部开启不保证空技能目录出现候选、不相关候选被选中、无 Goal 时出现完成审查，或外部额度、视觉、搜索认证、沙箱和单回答 32K 限制消失。
- **工程保护：** 不触碰现有 ZIP 删除和两份未跟踪日志，不自动提交、推送、部署、重启服务或更新容器。若实施证据要求改变已发布 Session 数据、公开输入域或权限语义，该分支立即停下并请用户决定。

## 7. 需求—修复—验收追踪

| `error.md` 项目 | 任务与验收 | 交付时仍须保留的限制 |
|---|---|---|
| F1 每日额度 403/UI | T4 + 5.2；独立于功能默认开启 | 不改变凭据脱敏、默认重试或外部额度 |
| F2 execution 提示错配 | T3 + M2 + 模型可见快照 + 真实 Jev | 不承诺接受率或任务分数提升 |
| F3 execution 缺 L1/tags | T2 + M3 + 外部持久重读 | 词法索引本来存在，不能写成“所有索引都缺失” |
| F4 lexical 预筛无差异 | T1 只修审计；T6/T7 默认 `candidatePool=all` | 不改子串、停用词、分词或查询算法 |
| F5 召回已运行但历史重复 | T1 + M1 + 重开日志 | 记忆进入请求不等于模型采纳或答案改善 |
| F6 `no-new-facts` 聚合 | T2 + M4，使用现有候选明细和 failed/error | 不新增持久原因枚举；全部拒绝的顶层值可保留 |
| F7 `routes.index` 误报 | T1 + M5 三分支 | all 分支仍须如实报 `none` |
| F8 L1 无词条 | T2 只补缺失的 execution L1；不改词条结构 | L1 本来就不保存词法 terms |
| 共同差距 1：跨步骤累积 | T1 + M1 | 单次注入预算不等于全部历史预算 |
| 共同差距 2：任务状态冲突 | 明确排除自动业务状态修正 | 新旧 active 记录冲突仍可能存在 |
| 共同差距 3—5：资源、候选、官方验收 | T6—T8 只验证现有能力和回退 | 不创造能力，不替代隐藏领域验收，不推定分数变化 |
| 默认 Continuum 与 System3 | T5—T8 + 真实 Loader 四层 | 无触发点、无凭据或无健康 Provider 不得记通过 |
| SDK 入口路由 | T9 解除后执行其 RED→GREEN | 未解除前是总目标唯一已知的实现授权阻塞 |

## 8. 执行留痕

本节记录计划批准之后实际发生的事实，与前三节的“计划”分开阅读。

### 8.1 已实施并部署的版本

T1—T7 已实施，合入本地 HEAD `89efdccced`，并在 gpu004 的 `apus-v1` 容器中运行（源码检出 `/home/ares/autoeval-deploy/apus/workspace`，HEAD 与容器内文件哈希一致）。

真实 run 已验证生效的项：

| 项目 | 证据 |
|---|---|
| E2 execution 提问措辞 | 两次 `continuum/memory-admission` 的 `instructions` 均为“Judge whether it states a fact about the executed task — its requirements, constraints, decisions, or artifacts” |
| E3 execution 标签进 L1 | `continuum/memory-index` 带 `tags: ["work"]`，`attemptResults[].l1Status: "added"` |
| E6 零写入原因 | 全部拒绝时 `candidateResults` 为 `status: "rejected", reason: "judge-rejected"`，未合并成单一原因 |
| E1 每日额度分类 | `llm/tests/service.spec.ts` 与 `llm-deepseek/tests/stream.spec.ts` 共 148 项全部通过 |
| 无限记忆主链 | 同一 Session 五轮：`activeRecords` 0→25，每步 `injectedRecords + alreadyPresentRecords` 与候选数一致，`selection.outcome` 为 `jev` |
| 即时决策 3.2 与 3.3 | `system3/task-frame` 累积 `items`；`system3/skill-decision` 在 cwd=/workspace 下 13 个候选，出现 `low-confidence`、`abstain`、`selected: dsh-ci-test-reliability` |

### 8.2 本期发现的回归：T1 的比对范围过宽

在 gpu004 的容器内跑 `packages/context/continuum/tests/` 与 `packages/experimental/continuum-jev/tests/`，HEAD 得到 25 项失败、413 项通过；在修复基点 `164b767124` 的同一套测试上只有 1 项失败、414 项通过。基点那 1 项（`product-bundle.spec.ts` 的 `denies remote relevance even after its mode is enabled without a data-sharing policy`）在基点已存在，与本批修复无关。

新增的 24 项失败分布：`live-config.spec.ts` 13 项、`composition.spec.ts` 10 项、`durable-admission.spec.ts` 1 项、`product-bundle.spec.ts` 2 项。

共同失败原因是 T1 让 `freshnessFacts()` 把“记录正文等于历史中任一用户消息”都判定为已存在。于是记录正文等于本任务原话时，候选一律被剔除，Jev 选择器从未被调用；依赖选择器或召回消息的既有测试因此超时或断言为空。

这是 T1 与仓库既有产品合同的冲突，不是测试过时：

- `durable-admission` 要求重启后同一记录仍被召回。
- `live-config` 要求配置变更、Jev 卸载等场景下待决召回仍能继续。
- `composition` 要求候选确实送达选择器并留下记录。
- `product-bundle` 要求禁用记忆时 `continuum/memory-recall-decision` 仍逐次记录 `skipped`。

而 error.md F5 的问题是“同一记录被反复注入、历史堆积”，指历史中已存在的**召回消息**被重复追加，不是“原话还在上下文里就不该召回”。T1 把后一种也排除了，超出了 F5 的范围。

因此第 8.3 节的修正方向是收窄比对范围，而不是放宽到回到原缺陷。

### 8.3 执行环境的两个限制（不是代码缺陷）

- **容器内 shell 完全不可用。** `apus-v1` 内 `bwrap` 与 `unshare` 均在，但创建用户命名空间被内核拒绝（`Operation not permitted`），`workspace-write` 沙箱无法启动；`danger-full-access` 需要审批通道，而 SDK 自动化路径没有该通道。因此依赖真实工具输出的验证项（输出折叠、预取、依赖工具产物的技能触发）在当前部署无法验收，记“环境受限”。
- **重启后无法续跑同一 Session。** 容器重启后向已有 Session 提交新 run 返回 `session "tp-a-20261129a" already exists`。SDK 服务端 `getOrCreateSession()` 只在内存注册表里查重，进程重启后注册表为空，随后 `agents.create()` 触达持久化层并因日志已存在而失败。此路径不在本计划的修复范围，记“未验证：跨重启续跑”。

### 8.4 用户裁决与最终修正

8.2 列出的冲突由用户裁决为 **“恢复原合同：不重复注入”**：无论何时，记录正文已作为用户消息出现在当前模型上下文中，就不再注入召回；`durable-admission` 改为断言重启后原话仍在上下文中可读、记录可从日志 fold 恢复，不再要求追加召回消息。据此：

- `src/context.ts` 保持 HEAD 的比对范围，不再收窄。此前设想的“历史侧只取召回消息”会重新引入 F5（同一步之后再注入同一记录），已废弃。
- 24 项失败的成因分两类，都在测试数据侧修正，未放宽任何断言：

| 文件 | 项数 | 实际原因 | 修正 |
|---|---|---|---|
| `continuum/tests/durable-admission.spec.ts` | 1 | 用例要求重启后追加召回消息 | 断言改为原话可读且无召回消息；记录 fold 恢复与 `sourceRefs` 回溯断言保留 |
| `continuum/tests/live-config.spec.ts` | 13 | 种子消息就是记录正文，按原合同记录不再是候选，确认选择器的替身永远等不到调用 | 种子原话用 `surfaceOp: replace` 移出派生上下文（记录与来源仍在日志）；`scope-remount` 分支补 `whenSettled` 并断言新记录已写入，再移出原话 |
| `continuum-jev/tests/composition.spec.ts` | 10 | 同上：记录正文逐字复制种子消息 | 种子改为不含记录正文的句子；两条记录仍由显式调用创建并指向种子事件 |
| `continuum-jev/tests/product-bundle.spec.ts` | 2 | 既有 profile 的 patch 整体替换 `config`，未写 `admission` 时回落到 provider 默认 `compaction`，无 admitter 时 `reflexReady()` 为假、不装控制器，故 0 条 recall-decision | fixture 的既有 profile 分支显式写入 `admission: user-message`；需要 `compaction` 的用例仍传字符串形式 |

`product-bundle` 的疑问由此得到实证：不是 T1 改动导致 0 条事件，而是 patch 的整体替换语义使 `admission` 回落到 `compaction`。

### 8.5 重跑验证结果

在 gpu004 的 `apus-v1` 容器内（工作树 `/workspace`，与本地四个测试文件哈希一致）运行：

```
./node_modules/.bin/vitest run packages/context/continuum/tests packages/experimental/continuum-jev/tests --testTimeout=30000
Test Files  27 passed | 1 skipped (28)
     Tests  438 passed | 1 skipped (439)
```

25 项失败全部转绿，没有剩余失败；基点那 1 项失败来自已被 T6 重写的用例，本次运行中已不存在。`export-write-chain-fixture.spec.ts` 的 1 项跳过是该文件自身的跳过标记，不是本次改动引起的。单文件复核：`live-config.spec.ts` 16/16、`product-bundle.spec.ts` 14/14、`composition.spec.ts` 9/9。

### 8.6 仍未验证的部分

- `system3` 的 D 组与 E 组真实运行验收仍受容器内 shell 不可用限制，8.3 的两条结论不变。
- G 组回退边界已执行完毕（`log/test_plan.md` 第十一节），四项都留下了明确的不执行原因且没有伪造成功记录。但 `unsure`、超时、`judge-error`、无效响应四个分支仍未在真实端点上触发，只覆盖了隐私拒绝、传输不可达、显式禁用和无触发点。
- **快照已重跑，分两类失败，且都不是本次改动引入的。** `vitest run --config vitest.snapshot.config.ts -t continuum` 中 5 个 `continuum-*` 场景失败；同时抽样的 `text-turn`、`multi-turn`、`persistent-tools`、`max-tokens-continue`、`tool-error-details`、`session-title-after-turn` 全部失败，说明整个 SDK 快照集与当前构建脱节，不是 T1 造成的。
  - 共同原因：所有 SDK 夹具最后一次写入是 `ed872a7254`（2026-11-05），而当前 `agent-loop` 会写出 `turn/pre-step`、`tool/catalog-resolved`、`turn/stopping`、`session/flushed` 等事件，夹具里一个都没有。用 `DSH_SNAPSHOT=refresh` 重放 `continuum-task-pages` 生成的 v5 会话从 36 条涨到 49 条，新增的正是这些事件，并被写成 `session.v5.jsonl`（格式版本升级）。已回退，未提交。
  - T1 额外带来的差异只出现在 `continuum-*`：种子消息正文就是记录内容，按新合同第二次提问判为“已在表面”（`alreadyPresentRecords: 2`）而不再注入，夹具仍断言存在 `continuum-memory` 消息。
  - 修法：这些夹具需要按当前产品整体重录或 refresh，属于独立的一批工作（涉及会话格式版本迁移），不在本次“修复已有实现”的授权内自行执行。当前未修，记未验证。
- **已获用户批准，执行整体 refresh 重录 SDK 快照。** 基线 `39 项中 38 失败 1 通过`；`DSH_SNAPSHOT=refresh` 后 `35 通过 4 失败`。产出 43 个 v5 会话夹具（33 个 `session.v5.jsonl`、9 个 `session.1.v5.jsonl`、1 个 `session.2.v5.jsonl`）、22 个更新的 `notifications.expected.jsonl`，以及 `multi-turn/writer.expected.jsonl`。按 `snapshots/AGENTS.md` 的规则，refresh 只写新世代、不删除已提交世代；`multi-turn` 声明了 `sessionFormat.version: 2`，其 `session.v2.jsonl` 未被改写，只更新了 `writer.expected.jsonl`（`preserveReplayInput` 语义），符合规则。
  - 剩余 4 个失败都是**场景自身的断言或种子与新合同冲突**，不是夹具过期：
    - `continuum-tail-recall`：实测 `RECALLFACTS` 为第二轮 `alreadyPresentRecords: 1 / candidateRecords: 1`。原因是记录正文就是完整的 3246 字种子原文（实测记录 `content` 长度 3246、字节 9659），第二轮派生表面仍含这条原文，按“原话仍可读就不重复注入”判定正确。场景原意是验证“长记录尾部可召回”，其构造前提已与新合同冲突。
    - `continuum-partial-recall`、`continuum-relevance` 同因：记录正文逐字等于种子消息。
    - `continuum-source-pages`：`source.seed.json` 声明 `header.version: 4`，当前持久层写出 v5，按 id 找不到匹配日志，`persisted auxiliary source exists` 断言失败。属会话格式版本升级的连带影响。
  - 这 4 个场景需要重新设计种子（让记录正文不出现在派生表面）或显式声明旧世代，属于行为合同层面的夹具重设，不是 refresh 能自动完成的。当前未改，记未完成。
- **已验证 `preserveReplayInput` 路线可行（`continuum-relevance`）。** refresh 写出的 v5 不能作为重放输入：交给回放会让该场景从约 5 秒变成 120 秒超时，因为 v5 已把该发生的召回写成历史，`relevance-fixture.mjs` 的 `assert.equal(requests, 1)` 永远等不到。改用仓库已有的 `preserveReplayInput` 机制（`continuum-partial-recall` 已在用）：在 `SDK_ASSERTIONS` 里给 `continuum-relevance` 加 `preserveReplayInput: true`，删掉误留的 v5，refresh 与回放都通过（1.29 秒 / 3.16 秒）。v4 哈希 `98a573d4…` 前后不变，未再生成 v5，新增 `notifications.current.expected.jsonl` 与 `writer.expected.jsonl` 承载当前输出比较，`notifications.expected.jsonl` 恢复为已提交版本，符合 `snapshots/AGENTS.md` 的“重放输入不可变”规则。
  - 该路线还暴露一处快照工具缺口：`continuum/*` 审计事件里的 `startedAt`/`endedAt` 墙钟耗时没有归零，回放差异是 13 行纯时间戳。已在 `packages/test-support/session-snapshot/src/normalize.ts` 增加 `normalizeContinuumClocks`，对 `continuum/*` 载荷内任意层级的 `startedAt`/`endedAt` 归零，不动其他字段；`tests/normalize.spec.ts` 补 2 项回归（continuum 归零、非 continuum 不动），本地容器内 86 项全过。
  - **尚未完成：** 其余三个场景（`continuum-partial-recall` 已声明该路线但种子未改、`continuum-tail-recall`、`continuum-source-pages`）未按此路线处理；`continuum-source-pages` 的 `source.seed.json` 仍声明 `header.version: 4`，需同步升到 5。全量 SDK 快照回放未做——远端全量回放跑到 39 分钟仍未结束（逐场景超时累积），已手动终止，只在 20:07 前留下基线 38 失败 / 1 通过。
- **三个场景的当前实测基线（2026-11-30 20:20 UTC，含上面的 normalizer 修复）。** 单跑 `-t "continuum-(partial-recall|tail-recall|source-pages)"` 得 `3 failed | 36 skipped`，没有一个通过，且失败原因各不相同：
  - `continuum-partial-recall` 与 `continuum-tail-recall`：`sdk.snapshot.ts:1035` 的 `expect(secondTurnRecall).toHaveLength(1)` 得到 0。实测第一轮用户消息正文与 `continuum/memory-record` 的 `content` 逐字相同（partial 为 8 字 `迁移安排在周五。`，tail 为 3246 字长文，结尾 `Quartzlaunch release code MERIDIAN-731.`），按已裁决的“原话仍在当前派生表面就不重复注入”，第二轮判为已存在，因此不注入。这不是夹具过期，而是场景种子与新合同冲突。
  - `continuum-source-pages`：`persisted auxiliary source exists` 断言失败。`source.seed.json` 声明 `header.version: 4` 且只有 5 条事件（`turn/start`、`step/start`、`user/message`、`step/end`、`turn/end`），`source-fixture.mjs` 用 `sessionPersistence.create(header)` 写入后按 `header.id` 在持久日志里查找；当前持久层写出 v5，找不到匹配日志。属会话格式版本升级的连带影响，不是快照工具问题。
  - 修复方向（已定位、未实施）：两个 recall 场景需重设种子，让记录正文不出现在第二轮派生表面——按合同第二条可用 `surfaceOp: { op: 'replace', startSeq, endSeq }` 把第一轮原话换成摘要检查点（范式见 `snapshots/session/compaction-summary-headroom/session.v4.jsonl` 第 20 行），记录正文保留原文，第二轮追问时即可重新召回；`source-pages` 需把 `header.version` 升到 5 并核对 v5 对 `handle.append` 的事件要求。
  - 本期未动这三个场景的任何文件：本地与远端在这三个目录下 `git status` 均为空。
