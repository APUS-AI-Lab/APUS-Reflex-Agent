**“助手曾经说过什么，不等于发生过什么”的意思是：助手的历史回答可以作为对话记录保存和查询，但不能直接作为用户经历、用户决策或任务实际执行结果的证明。**

APUS-Reflex-Agent 已经从记忆来源、内容类别、写入条件、使用范围、有效状态等多个维度对记忆进行区分。不过，**记忆能否被保存，与记忆能够证明什么，仍然是两个不同的问题。**

以下分析基于当前本地源码（`0a15c8c091` 及工作区已有改动）。当前源码已经实现了该技术方案中的部分机制，因此需要区分方案编写时的情况和现在的实现。

# 一、怎样理解“助手曾经说过什么，不等于发生过什么”？

## 1. 助手的建议不等于用户的行为

假设有以下历史对话：

> 用户：我想买一台相机，有什么推荐？
> 助手：我推荐索尼 A7M4，价格大约为 15,000 元。
> 用户：好的，我考虑一下。

这段对话中，存在几种性质不同的信息。

| 信息 | 能否从历史对话中确认 |
|---|---|
| 用户有购买相机的意向 | 可以 |
| 助手推荐过索尼 A7M4 | 可以 |
| 助手给出的估价是 15,000 元 | 可以 |
| 用户喜欢索尼 A7M4 | 不能确认 |
| 用户已经购买索尼 A7M4 | 不能确认 |
| 用户实际支付了 15,000 元 | 不能确认 |

当用户再次提问时，同一条记忆的用途也不同。

| 用户现在的问题 | 正确的回答依据 |
|---|---|
| 你上次给我推荐了什么相机？ | 助手的历史回答 |
| 你上次估计这台相机多少钱？ | 助手的历史回答 |
| 我买了什么相机？ | 用户后续确认或实际购买记录 |
| 我买相机花了多少钱？ | 用户提供的实际金额或交易记录 |

因此，助手的回答并非没有记忆价值，而是**它能够证明的事情有限**。

同样的原则也适用于编程任务：

- 助手说“我准备修改配置”，不代表配置已经修改。
- 助手说“测试应该能通过”，不代表测试已经通过。
- 助手说“部署成功”，不能单独替代部署结果和实际运行记录。

## 2. 助手还可能错误地复述用户事实

技术方案中有一个真实的 LongMemEval 案例。

用户明确说自己的通勤时间是：

> 单程 45 分钟。

但是助手随后两次错误地复述为：

> 单程 1 小时。

当用户后来询问自己的通勤时间时：

- 按出现次数判断，会得到 1 小时。
- 按最近一次陈述判断，也可能得到 1 小时。
- 按信息的原始来源判断，应该得到 45 分钟。

助手的两次错误复述并没有提供两份独立证据，更没有改变用户的实际通勤时间。

案例来源：[118b2229 通勤时间问题](Project/Harness/APUS-Reflex-Agent/docs/feat-continuum-memory/update-261217/cases/cards-04.md#L117-L127)。

## 3. 但有些问题必须依靠助手的历史回答

另一个真实案例中，用户询问：

> 你之前给我列出了 100 个可以控制模型输出的参数，第 27 个参数是什么？

正确答案是第 27 项 `Sound effects`（音效）。

这个答案来自助手过去生成的清单，而不是用户自己提供的信息。

如果记忆系统只保留用户陈述，或者只保留已经执行的任务事实，那么这道题所需的信息就可能丢失。

案例来源：[8752c811 清单第 27 项](Project/Harness/APUS-Reflex-Agent/docs/feat-continuum-memory/update-261217/cases/cards-23.md#L21-L31)。

这也解释了[技术方案第 13 行](Project/Harness/APUS-Reflex-Agent/docs/feat-continuum-memory/update-261217/technical-plan.md#L13)中的统计：

- 56 道助手来源题中，54 道的核对材料包含助手原文。
- 另外 2 道的核心事实来自用户。
- 全部题型中有 67 道题的核对材料引用了助手消息，其中包含错误复述等反例。

**引用助手消息，不等于应该采信助手消息，更不等于这 67 道题都发生了记忆写入失败。**

# 二、APUS-Reflex-Agent 对记忆做了哪些区分？

从当前源码来看，APUS 并没有只采用一种记忆分类方式，而是从以下几个相互独立的维度描述一条记忆。

| 区分维度 | 回答的问题 |
|---|---|
| 记忆来源 | 这是谁说的，还是工具返回的？ |
| 记忆记录类型 | 保存的是事实、任务还是决策？ |
| 记忆内容类别 | 这条信息描述的是什么？ |
| 记忆写入方式 | 什么情况下允许把它保存为记忆？ |
| 记忆共享范围 | 哪些会话、任务或用户可以使用它？ |
| 记忆有效状态 | 这条记录是否仍然有效？ |
| 记忆时间 | 什么时候说的，什么时候发生的？ |
| 记忆的保存与使用 | 原文是否存在、能否检索、模型是否看到了？ |

这些维度可以同时存在于同一条记忆上，并不是互相排斥的分类。

## 1. 按来源区分：用户、助手和工具

这是理解技术方案第 13 行最重要的区分。

| 来源 | 典型内容 | 当前处理方式 |
|---|---|---|
| 用户消息 | 个人经历、需求、偏好、约束、提问 | 在用户消息自动写入模式下，先保存原文，再进行分类 |
| 助手消息 | 回答、建议、分析、计划、执行结论 | 在执行事实准入开启时，先交给即时决策判断，再决定是否保存 |
| 工具结果 | 命令输出、文件内容、测试结果、执行状态 | 同样经过执行事实判断，不是所有输出都保存 |
| 系统注入的上下文 | 运行环境、召回的历史记忆等 | 不作为用户本人提供的新信息自动写入 |

### 用户消息：先保存，再分类

源码会检查消息不仅具有用户角色，而且来源确实是 `source.kind === 'user'`。

这是因为系统注入的上下文和历史记忆也可能借用用户消息的格式传给模型，但它们不是用户本人的新陈述。

满足写入条件后，系统：

1. 提取用户原始文本。
2. 创建记忆记录。
3. 建立初始索引。
4. 再调用即时决策进行分类。

分类没有命中标签，并不意味着原始记录应被删除。

源码：[service.ts:3001–3123](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L3001-L3123)。

### 助手和工具：先判断，再保存

在 `executionAdmission: verified` 配置下，系统从已经结束的执行步骤中提取助手消息和工具结果，排除中断的助手输出，并交给 Jev 即时决策判断。

当前评测配置使用的常规分类策略要求识别：

- 明确的任务要求和约束；
- 已经复现的问题；
- 有依据的根因；
- 实际产生的文件或代码变更；
- 测试、构建等执行结果。

同时要求排除猜测、拟议的下一步以及没有得出有效结论的原始输出。

源码：

- [persistence.ts:862–893](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L862-L893)：提取助手和工具候选。
- [service.ts:3292–3320](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L3292-L3320)：识别候选来源。
- [continuum-jev/index.ts:1434–1451](Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L1434-L1451)：执行事实的判断标准。

这里需要特别注意：**`verified` 表示经过准入判断，不代表系统已经独立验证了消息描述的现实事件。** Jev 判断的是给定文本是否符合保存标准，不是重新执行任务来验证文本真假。

## 2. 按记录类型区分：事实、任务、决策

APUS 的核心记忆数据结构 `MemoryRecord` 明确定义了三种记录类型。

| 类型 | 源码标识 | 示例 |
|---|---|---|
| 事实 | `fact` | 用户说自己住在上海 |
| 任务 | `task` | 当前任务需要完成记忆模块改造 |
| 决策 | `decision` | 已决定采用某种技术方案 |

源码：[records.ts:71–85](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/records.ts#L71-L85)。

但要注意，**数据结构支持三种类型，不代表自动写入时已经对所有消息完成了这三类语义判断。**

当前源码中，以下三条自动写入路径创建的记录都是 `kind: 'fact'`：

| 自动写入路径 | 源码 |
|---|---|
| 用户原话 | [service.ts:3075–3078](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L3075-L3078) |
| 助手或工具执行输出 | [service.ts:2802–2808](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L2802-L2808) |
| 上下文压缩时提取的原始用户消息 | [service.ts:2508](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L2508) |

这意味着，即使用户说的是：

> 我打算下个月购买一台相机。

这条消息也可能被保存为 `fact` 类型。

这里能够确认的事实是“用户表达了购买计划”，而不是“用户购买了相机”。

**`fact` 是记忆记录的类型，不是对记录中所有陈述真实性的认证。**

## 3. 按内容区分：六种记忆主题

APUS 在记忆共享模块中进一步定义了六种内容类别。

| 内容类别 | 源码标识 | 示例 |
|---|---|---|
| 用户基本信息 | `profile` | 我是软件工程师，我住在上海 |
| 用户偏好 | `preference` | 我喜欢使用 Python |
| 事件与经历 | `event` | 我昨天购买了一台电脑 |
| 知识 | `knowledge` | 本项目使用 TypeScript |
| 任务执行信息 | `execution` | 当前任务已经完成数据库迁移 |
| 会话上下文 | `context` | 假设场景、角色扮演、临时信息及难以确定类别的信息 |

源码：[sharing.ts:5–14](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/sharing.ts#L5-L14)、[sharing.ts:68–99](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/sharing.ts#L68-L99)。

这套分类主要用于确定记忆的适用范围。

例如：

- 用户偏好可以在获得授权后跨会话使用。
- 项目知识可以在对应项目内共享。
- 临时假设通常只保留在当前会话的使用范围内。
- 自动写入的助手和工具执行信息默认归入当前会话的执行类记忆。

它与 Jev 用于检索的 **L1 主题标签**也不是同一套分类。L1 标签还会区分计算机与信息技术、医药卫生、交通运输、生活与家政等具体主题，用于帮助检索相关记忆。

参见：[L1 分类配置](Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/config/l1-memory-tags-interface-children.json)。

## 4. 按写入方式区分：四种来源路径

源码中的 `MemoryWriteOrigin` 定义了四种写入来源。

| 写入方式 | 标识 | 含义 |
|---|---|---|
| 显式写入 | `explicit` | 调用方明确要求创建记忆 |
| 用户消息写入 | `user-message` | 用户消息提交后自动创建记录 |
| 压缩时写入 | `compaction` | 上下文压缩时，从被压缩覆盖的原始用户消息中选择记录 |
| 执行结果写入 | `execution` | 执行步骤结束后，从助手和工具输出中选择记录 |

源码：[persistence.ts:500](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/persistence.ts#L500)。

其中，执行结果写入是独立控制的，可以和用户消息写入同时启用。

当前仓库中的评测配置默认采用：

```yaml
admission: user-message
executionAdmission: verified
```

也就是用户消息自动保存，助手和工具输出经过判断后保存。

配置来源：[evaluation.patch.yml:142–177](Project/Harness/APUS-Reflex-Agent/deploy/evaluation.patch.yml#L142-L177)。

## 5. 按共享范围区分：五种可见范围

APUS 将记忆的内容类别与允许使用它的范围分开定义。

| 范围 | 源码标识 | 使用限制 |
|---|---|---|
| 会话级 | `session` | 当前会话 |
| 任务级 | `task` | 获准访问同一任务的会话 |
| 项目级 | `project` | 获准访问同一项目的会话 |
| 用户级 | `user` | 同一授权用户的相关会话 |
| 共享级 | `shared` | 宿主明确授权的共享范围 |

源码：[sharing.ts:101–150](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/sharing.ts#L101-L150)。

例如：

> 我喜欢使用 Python。

其内容类别可以是 `preference`，允许使用的范围可以是 `user`。

而：

> 这次任务暂时使用 Python 进行验证。

描述的是当前任务的要求，不应该因此推断用户长期偏好 Python。

此外，在采用会话隔离或分范围共享的路径下，助手和工具产生的执行记录默认限制在当前会话；缺少相应授权时，也不会自动扩大记忆可见范围。

源码：[service.ts:2367–2383](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L2367-L2383)。

LongMemEval 的仓库评测配置采用 `sharing: session`，一道题的多段历史放在同一个原生会话内，不允许不同题目互相借用记忆。

## 6. 按有效状态区分：有效、已被替代、已停用

每条记忆都有版本号和状态。

| 状态 | 标识 | 含义 |
|---|---|---|
| 有效 | `active` | 当前可以参与记忆检索的记录 |
| 已被替代 | `superseded` | 已有新的记录对它进行修正或替代 |
| 已停用 | `deactivated` | 不再作为有效记忆使用，但保留原始来源 |

源码：[records.ts:112–165](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/records.ts#L112-L165)。

例如：

> 3 月：我住在北京。
> 6 月：我搬到了上海。

两条陈述可能都是真实的，只是适用时间不同。

APUS 的冲突处理模块还区分重复陈述、可以同时成立的事实、纠正、更新和无法解决的冲突等关系。

源码：[conflict.ts:98–113](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/conflict.ts#L98-L113)。

不过，普通新消息的写入并不会自动替代旧消息。记录状态变更和冲突判断是另外的机制，不能理解成“最新消息永远覆盖旧消息”。

## 7. 按时间区分：陈述时间、发生时间和写入时间

这三种时间具有不同的含义。

假设用户在 6 月 10 日说：

> 我上个月买了一台电脑。

系统在 12 月 17 日导入这段历史。

| 时间 | 日期 | 含义 |
|---|---|---|
| 事件发生时间 | 5 月 | 用户购买电脑的时间 |
| 用户陈述时间 | 6 月 10 日 | 用户说出这句话的时间 |
| 系统写入时间 | 12 月 17 日 | 系统导入或保存该消息的时间 |

APUS 的 `sourceTimes` 可以记录原始会话的陈述时间、时间精度、消息位置和说话人。

源码：[records.ts:43–69](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/records.ts#L43-L69)。

即时决策的相关性判断也明确要求，不要将陈述时间直接当成事件发生时间。

源码：[continuum-jev/index.ts:1414–1426](Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L1414-L1426)。

但这并不意味着当前系统已经能够将所有自然语言描述的事件时间完整提取为独立的结构化字段。事件发生时间仍可能需要结合原文判断。

# 三、APUS 还区分了原始历史、记忆记录和模型实际看到的内容

这一点与第 13 行直接相关。

APUS 中至少有以下四种不同的对象：

| 对象 | 保存或提供什么 | 主要用途 |
|---|---|---|
| 原始会话日志 | 用户消息、助手回答、工具调用和结果等原始事件 | 保留原始历史，支持回查 |
| 记忆记录 | 从原始事件中选取的文本、来源引用、版本等 | 保存可供后续使用的记忆 |
| 记忆索引 | 词项、分类标签、记录位置等 | 快速找到可能相关的记忆 |
| 本次模型上下文 | 预算内的近期历史、召回的记忆摘录等 | 供主模型回答当前问题 |

对应源码：[request-history.ts:145–256](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/request-history.ts#L145-L256)、[context.ts:779–891](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/context.ts#L779-L891)。

这四者之间存在明显区别：

**原始历史中存在，不等于已经写入记忆；已经写入记忆，不等于本次能够召回；能够召回，也不等于关键原句最终进入了模型上下文。**

以之前的 100 个参数清单为例：

1. 原始会话中保存了助手完整的回答。
2. 这条回答可能没有通过执行事实准入。
3. 即使通过准入，过长的回答也可能只保存首尾摘录。
4. 即使找到了对应记忆，第 27 项也可能恰好位于被省略的中间部分。
5. 如果没有其他原文读取途径，模型仍然无法正确回答。

当前执行记录正文的保存上限为 2,048 个 UTF-16 代码单元，超出后保留首尾，而不是完整保存所有正文。

源码：[source-excerpt.ts:10–29](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/source-excerpt.ts#L10-L29)。

# 四、当前源码是否已经区分了“历史说法”和“实际事实”？

**已经部分实现了，但还不能说两者已经在整个记忆系统中完全分离。**

当前源码比技术方案编写时更进一步，主要体现在以下几个方面。

### 1. 判断记忆相关性时，已经明确区分说话人

即时决策的提示词中直接写明：

> An assistant statement does not establish a user action or preference.

即：

> 助手的陈述不能证明用户采取了某项行动，或者具有某种偏好。

同时还要求区分计划、建议和已经完成的行为。

源码：[continuum-jev/index.ts:1414–1426](Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/index.ts#L1414-L1426)。

### 2. 已经能够针对问题判断助手原话的证据用途

当前的证据检查模块会识别用户是否在询问助手过去说过的话。

对于助手来源的材料，其核心判断是：

```ts
if (item.role === 'assistant') return {
  words: all,
  direct: history || !personal,
  note: 'Historical assistant statement, not confirmation of a user action.',
}
```

这意味着，在识别为询问助手历史回答的问题中，助手原话可以作为直接依据；对于询问用户个人行为的问题，助手原话不能单独作为直接确认。

源码：[coverage.ts:16–40](Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/coverage.ts#L16-L40)、[coverage.ts:276–310](Project/Harness/APUS-Reflex-Agent/packages/experimental/continuum-jev/src/coverage.ts#L276-L310)。

### 3. 已经具备回到助手原文读取中间片段的能力

当前代码能够根据记忆记录的来源引用，找到对应的助手原始回答，并核对：

- 是否属于当前会话；
- 是否来自已经结束的执行步骤；
- 助手回答是否被中断；
- 记录及其来源是否一致；
- 当前保存的首尾摘录能否从原文重新生成；
- 用户询问的具体序号或文本位于什么位置。

验证通过后，可以提取原来被省略的中间内容。

源码：[source-excerpt.ts:49–94](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/source-excerpt.ts#L49-L94)、[source-excerpt.ts:181–203](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/source-excerpt.ts#L181-L203)。

但是，这条自动恢复路径依赖已经获得准入的助手记忆，不能直接恢复所有被拒绝写入的回答。对于未进入记忆记录的原话，另有授权范围内的 `history_read` 和 `history_search` 历史查询工具。

### 4. 这些增强能力并非全部默认生效

当前源码中的证据覆盖检查配置 `evidenceCoverageMode` 默认为 `off`。

只有设置为 `active` 并满足相应启用条件时，自动恢复助手原文、整组证据检查及附加回答提示等机制才会实际影响模型输入。

源码：[service.ts:207–224](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L207-L224)、[service.ts:919–938](Project/Harness/APUS-Reflex-Agent/packages/context/continuum/src/service.ts#L919-L938)。

仓库中的[评测配置](Project/Harness/APUS-Reflex-Agent/deploy/evaluation.patch.yml#L142-L192)虽然开启了证据召回和证据选择，但没有在该文件中显式开启上述证据覆盖检查。三者不能混为一谈。

# 五、这个技术方案真正想解决的是什么？

我认为，这一段的核心并不是要减少助手记忆，也不是要把所有助手回答都纳入事实记忆，而是要把以下三个问题分开处理：

| 判断 | 需要解决的问题 |
|---|---|
| 是否允许保存 | 这段历史是否可以留存？是否允许以后查询？ |
| 是否值得召回 | 这段历史与当前问题是否相关？ |
| 是否足以证明 | 这段历史究竟能够支持什么结论？ |

例如，助手曾经推荐过一款相机：

- **保存**：可以在授权范围内保留这段回答。
- **召回**：用户再次询问相机时，可以找到这段回答。
- **使用**：可以证明助手曾经推荐过它，不能凭此证明用户购买了它。

所以，从记忆系统的设计角度，我会将原文改述为更具体的一句话：

> **记忆系统既要记住用户和助手曾经说过什么，也要区分哪些是建议、计划、推测、用户确认和实际执行结果。回答问题时，应根据问题所询问的事实，选择能够证明该事实的原始记录，而不能仅凭一段文字曾经出现过，就把它描述的事情当作已经发生。**

这也是 APUS 当前记忆机制中，**保存对话历史与判断事实依据之间最重要的区别**。

---

本次已完成当前工作树中相关记忆写入、来源识别、分类、共享、召回及证据判断路径的只读核对。未修改文件，未运行评测或检查线上部署；上述实现结论以本地源码及配置为准，不代表线上已经启用全部能力，也不代表实际答题效果已经验证。此次答疑无剩余调查事项，不再开下期。
