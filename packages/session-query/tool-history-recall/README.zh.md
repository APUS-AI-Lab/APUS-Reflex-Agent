---
description: "面向模型的工具：按检查点或来源事件读回并搜索当前会话的原始对话，供需要无损长会话的智能体开发者使用。"
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-history-recall

[English](README.md) | 中文

## 概述

这两个只读工具从现有日志找回未进入请求的对话。`history_read` 分页读取压缩检查点对应的原文或获准访问的来源消息。`history_search` 默认搜索当前会话的可读消息，指定 `checkpoint` 时只搜索该检查点。两个工具都不改写历史。

`history_read` 在页面预算内核验附件，报告 `readable`、`missing`、`unsupported` 或 `unverified`。续页偏移量仍指向原始对话记录。不返回文件字节，也不生成派生文本。摘要和 OCR 不能替代已存储的原始字节。`history_search` 不打开附件。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当长会话在压缩后仍须让所有早期细节可达时，把本包与压缩后端和 `ctx.sessionQuery` 一起挂载。

### 何时选择

任务超出上下文窗口、且后续步骤依赖摘要可能改写或遗漏的早期精确值、路径或错误字符串时选择它。压缩后端未开启 `recallFooter: true` 时，模型没有检查点 id，但仍可从召回的 Continuum 记忆的来源事件开始读取，或者搜索。[Continuum Reflex 集成](../../experimental/continuum-jev/README.zh.md)在 Reflex 开启期间自行挂载本插件。

### 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `pageChars` | `24000` | 一次 `history_read` 返回的字符数 |
| `maxMatches` | `20` | 一次 `history_search` 返回的最大匹配数 |
| `snippetRadius` | `160` | 匹配两侧各显示的上下文字符数 |

### 模型可以做什么

| 工具 | 模型得到的内容 |
|---|---|
| `history_read` | 检查点原始区间或单个来源事件的一页，按 `User:`、`Assistant:`、`Tool result:` 渲染并带事件序号，外加下一页偏移或结束标记。用 `event` 时，若该事件属于检查点，就从其在检查点中的位置开始；否则直接读取该事件。两者都给或都不给会报错 |
| `history_search` | 不区分大小写的字面匹配片段。默认标注来源事件序号与偏移；指定检查点时标注检查点 id，并只扫描其原文。结果包含扫描、命中和截断计数 |

替换了更早检查点的检查点会连同其脚注一起渲染那个更早的检查点，因此更早的区间仍可经由它到达。推理块被省略，因为提供方不会把它们作为对话重发。

### 失败与恢复

未知检查点 id 以 `HISTORY_RECALL_UNKNOWN_CHECKPOINT` 失败并列出已知 id。偏移越界或为负以 `HISTORY_RECALL_INVALID_OFFSET` 失败，空查询以 `HISTORY_RECALL_INVALID_QUERY` 失败，无智能体的调用以 `HISTORY_RECALL_NO_AGENT` 失败。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

### 设计

会话日志保存了被替换事件，每个 `compaction/summary` 记录 `shadowedSeqs`；来源事件渲染还覆盖没有被检查点替换的可渲染消息。召回是该日志的纯函数：没有新存储、索引或模型调用，因此无密钥回放保持确定。偏移指向渲染后区间的字符位置，相同日志渲染结果相同。设计遵循[可召回压缩提案](../../../.agents/notes/proposed/feature/2026-07-06-recallable-compaction.zh.md)；其中冻结索引存根与独立状态检查点未在此实现。

### 源码地图

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | 插件入口：配置、提示段、两个工具、分页与搜索操作 |
| [`src/transcript.ts`](src/transcript.ts) | 检查点列举、来源事件定位与对话渲染 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [dsh-compaction-basic](../../compaction/compaction-basic/README.zh.md) — 其 `recallFooter` 选项为检查点命名的后端。
- [dsh-session-query](../session-query/README.zh.md) — 这些工具读取所经的服务。
- [dsh-tool-session-query](../tool-session-query/README.zh.md) — 跨会话的搜索与读取工具。

-----

<a id="model-experience"></a>
## 模型体验

### 系统提示词

#### 模型看到什么

模型收到一个固定的召回指引段。

##### 召回指引

```markdown
The session log preserves original conversation behind checkpoints and source-event views. Use history_read with a checkpoint id or an authorized source event to page through the original message, or history_search to find a literal string, value, path, or error across the session history; pass checkpoint to limit the search to one checkpoint. Read originals before relying on details omitted from a summary or the current request view.
```

#### Token 影响

插件挂载期间，每次请求带一个固定的简短段落。

#### KV Cache 影响

插件与指引文本不变时前缀稳定。

### 工具 schema

#### 模型看到什么

模型看到生成的 [`history_read` 与 `history_search` schema](../../../docs/tool-catalog.zh.md#deepseek-aidsh-tool-history-recall)。

#### Token 影响

可见期间每次请求发送两个固定的只读 schema。

#### KV Cache 影响

工具可见性与定义不变时前缀稳定。

### 工具结果

#### 模型看到什么

每次成功调用输出一个纯文本块：带标题与续读标记的一页，或带覆盖计数的片段列表。

#### Token 影响

`pageChars` 限制一页大小，`maxMatches` 与 `snippetRadius` 限制搜索结果；结果在压缩前留在已记录的工具历史中。

#### KV Cache 影响

召回文本位于请求尾部，不会使更早的缓存条目失效。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- **会话范围** — 默认只读当前会话。仅在插件启动时设置 `CONTINUUM_CROSS_SESSION_MEMORY=true` 才允许指定其他 `session_id`，仍需通过工作区授权。即使开启共享，Continuum 仍可将原文回读限制在当前会话。
- **整份日志读取** — 每次调用通过 `ctx.sessionQuery.readSession` 读取完整会话日志，耗时与日志长度成线性。
- **字面搜索** — 匹配为不区分大小写的字面文本，不支持正则或语义匹配。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>

**运行时不变量：** 不发布伴随模块。这个只读模型适配器除已校验注册的注册表外，不拥有任何事件或可变数据关系。
