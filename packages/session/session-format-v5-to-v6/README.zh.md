---
description: "V5 到 V6 的 Session 头部提升，沿用已发布的 V5 物理框架：不转换事件，按 V6 当前格式准入。"
kind: "package-library"
---

# @deepseek-ai/dsh-session-format-v5-to-v6

[English](README.md) | 中文

## 概述

把受支持的已发布 V5 Session 还原为 V6，而不改写已存储的代际。V6 写入器不改变任何事件表示：它放宽多路召回的持久化结构（`candidatePool` 增加 `hybrid`，路线编号与索引集合收窄并新增 `routeId`、`index` 与丢弃原因，`indexStatus` 增加 `queued`，并新增可选的融合与快照字段）。本包负责头部提升、原样转发的正文阶段、原生 V6 codec 与目标校验。文件读取与后继发布由持久化层负责。

## 目录

- [使用本包](#use-this-package)
- [V5 到 V6 规范](#v5-to-v6-specification)
  - [头部与物理框架](#header-and-framing)
  - [正文保留](#body-preservation)
  - [继承切点](#inherited-cut)
  - [交付代际](#delivery-generations)
- [原生 V6 准入](#native-v6-admission)
- [理解实现](#understand-the-implementation)
- [延伸阅读](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

完整还原请使用[目录](../session-format-catalog/README.zh.md)。直接导入供目录装配与持久化使用。本包不发布运行时 invariant companion，因为它不注册任何内容，也不拥有可观察状态：解码器、迁移阶段与校验状态都属于一次由调用方持有的还原。本包导出相邻迁移、已发布的 V5 源 codec、V6 codec、V6 头部校验器、工件还原器与关系校验器。

```text
const targetHeader = sessionFormatV5ToV6.migrateHeader(sourceHeader)
```

每次还原都会创建独立的阶段状态。[JSONL 持久化](../session-persistence-jsonl/README.zh.md)负责源读取、准备与经过校验的排他后继发布。

<a id="v5-to-v6-specification"></a>
## V5 到 V6 规范

本边提升头部并原样转发每个事件。它不创建事件、消息或引用，也不重映射任何坐标。V5 的全部事件语义在 V6 下继续有效。

<a id="header-and-framing"></a>
### 头部与物理框架

| 输入 | V6 结果 | 保留或拒绝 |
|---|---|---|
| 逻辑 V5 头部 | `version: 5` 变为 `6` | 先运行已发布的 V5 头部校验；其余逻辑头部字段保持不变。 |
| V5 物理行 | 已发布的 V5 源 codec 解码事件与紧凑行 | 源框架与原生 V5 准入仍由前一个包负责。 |
| V6 物理行 | `releasedV6SessionFormatCodec` 复用已发布的 V5 框架与 V5 行准入 | 本边不改变任何物理表示。 |

<a id="body-preservation"></a>
### 正文保留

阶段原样发出每个源事件与紧凑行，因此序号、时间戳、载荷、引用与 surface 元数据保持逐字节一致。V6 的载荷差异都是增量：

- `continuum/recall-facts` 的检索策略把 `candidatePool` 扩展到包含 `hybrid`。V5 下写出的 `lexical`、`semantic` 或 `all` 记录在 V6 下无需转换仍然有效。
- 路线、索引与丢弃原因标识新增闭集成员（`routeId`、`index`、丢弃原因）。省略它们的 V5 记录因这些字段可选而继续有效。
- 索引状态新增 `queued`；可选的融合与快照字段可以缺失。没有任何已提交的 V5 记录包含会被 V6 重新解释的值。

<a id="inherited-cut"></a>
### 继承切点

未播种工件的切点为零。已播种工件若没有源提供的切点，则从最后一个带 `data.inherited: true` 的 `session/end-seed` 事件推导；阶段拒绝含此类标记的未播种工件，也拒绝与源提供切点不一致的切点。没有标记又缺少切点会被拒绝，而不是当作零。

<a id="delivery-generations"></a>
### 交付代际

`session-log-deepseek/delivery-accepted` 水位标记注明其坐标所属的代际。V5 校验器只识别第 5 代标记，因此本包自行校验第 6 代归属：V6 标记必须命名该工件自身的 Session，除非它位于子 Session 的继承前缀内。更早的代际仍是历史记录，不做重新解释。

<a id="native-v6-admission"></a>
## 原生 V6 准入

`restoreReleasedV6Artifact` 校验 V6 头部、密集坐标、未知必需事件拒绝且保留可忽略载荷、继承切点与标记一致、V4 拥有的全部逐事件检查（退休语法、system 消息字段、工具结果角色、fork 结果、developer 数据、消息来源）、生命周期关系以及 V6 交付归属。`assertV6Relationships` 向已完成事件封套校验的调用方暴露逐事件与生命周期部分——JSONL 持久化在扫描当前格式文件后使用它。

每一项检查都委托给 V4 边，而不是重新实现。V6 专属的只有头部版本与当前生效的交付代际。

<a id="understand-the-implementation"></a>
## 理解实现

- `src/migration.ts` — 头部提升、原样转发的正文阶段、继承切点推导。
- `src/codec.ts` — 在已发布 V5 行之上的 V6 物理框架。
- `src/validation.ts` — V6 头部校验、还原、关系校验、交付归属。

<a id="further-exploration"></a>
## 延伸阅读

- [已发布的 Session 格式迁移](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.zh.md) — 阶段协议、codec 复用与发布规则。
- [Session 日志版本机制](../../../.agents/notes/implemented/architecture/2026-08-10-session-log-version-mechanism.zh.md) — 何时需要提升版本。
- [版本与发布状态](../../../docs/session-format-status.zh.md) — 写入器权威与发布格式记录。

<a id="model-experience"></a>
## 模型体验

### Session 还原

#### What the model sees

模型不会直接看到本包。此包只还原供请求重建消费的 `SessionEvent` 历史；迁移后的 Session 推导出的消息仍来自它的 V5 源。

#### Token effect

不直接增加 token。

#### KV Cache effect

没有直接影响；消费方中的缓存身份由还原后的历史决定。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

- **转换器覆盖范围** — 若 V5 源的正文无法被本边原样转发，会失败而不发布后继、不改动源文件。后续修复可以放宽接受的源，同时保持其 V6 输出兼容。
- **已安装词汇** — 还原只解释已安装 Session 包认识的事件类型；其他必需类型会被拒绝，未知的可忽略载荷保持不透明。
- **生产方接入** — 放宽后的多路召回载荷由 V6 写入器准入；发出 `hybrid`、新路线/索引标识或 `queued` 索引状态的生产方在本边之外。

<a id="dev-note"></a>
### 开发备注

无。
