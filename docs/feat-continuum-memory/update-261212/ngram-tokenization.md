# N-gram 分词模块实现方案

## 概述

本方案在既定 `dsh_continuum_normalization` Python 包中新增独立的 `ngrams.py` 纯函数模块，为 Continuum 提供有边界、有原文位置、可限制数量的 N-gram 生成能力。中文及其他 CJK 文字按字符计窗口，英文及其他拉丁文字按单词计窗口：2-gram 分别是两个相邻字符和两个相邻单词，绝不是两个字母。[九路召回方案](多路召回+混合排序优化方案.md)的正文路固定使用 2 至 8 阶，1 阶只可显式用于诊断或其他调用方，不进入九路融合。模块复用[对话内容标准化与 N-gram 词法召回实现方案](conversation-text-normalization.md)中的标准化输入、Unicode 属性识别、JSON-RPC worker 和 `SourceSpan`，不再新建第二套标准化算法、TypeScript 实现或工作进程。

源码复核没有发现可直接导入的公共 N-gram 模块；`Deepseek-Harness-main` 插件市场存在可借鉴的私有 CJK 二字切词规则。行业包调研显示，通用窗口生成、完整文本特征提取和 Continuum 所需的“CJK 边界＋原始 UTF-16 区间＋索引容量控制”不是同一个问题。因此本方案只在现有 Python 包内实现缺失的轻量模块，不为了简单窗口循环再引入一个依赖。

本文是实施设计，不表示模块已经实现或第三方包已经安装。

## 目录

- [一、源码复用结论](#一源码复用结论)
- [二、行业包调研与选型](#二行业包调研与选型)
- [三、模块职责与接口](#三模块职责与接口)
- [四、分词与边界规则](#四分词与边界规则)
- [五、原文位置与索引容量](#五原文位置与索引容量)
- [六、现有链路接入](#六现有链路接入)
- [七、验证与实施顺序](#七验证与实施顺序)
- [八、官方资料](#八官方资料)
- [Dev Note](#dev-note)

## 一、源码复用结论

| 检查对象 | 实际能力 | 能否作为 Continuum 的公共 N-gram 模块 |
| --- | --- | --- |
| `Deepseek-Harness-main` 插件市场 `searchTerms()` | 对 NFKC 文本提取字母、附加符号和数字，连续 CJK 段生成重叠字符对及末字；MiniSearch 的 `processTerm` 再转小写。测试覆盖中文、全角字符、组合与分解形式及半角假名。 | **不能直接复用，但可借鉴边界规则。** 函数是插件市场内部私有实现，没有独立导出，也没有 Continuum 所需的原文位置和容量结算。 |
| `Deepseek-Harness-main` `TextSearchIndex` | 使用 fuzzysort 子序列和前缀、子串档位进行模糊过滤。 | **不是 N-gram 模块。** 子序列可以跳过字符，与连续 N-gram 的语义不同。 |
| 两项目的 Session Query FTS5 `unicode61` | SQLite FTS5 分词与检索。 | **不是 TypeScript/Python N-gram 生成器**，也没有接入 Continuum 的 CJK N-gram 需求。 |
| APUS `memorySearchTerms()` | 小写转换、正则切分、短词过滤和去重。 | **没有 N-gram。** 连续中文通常形成长词项，不能提供二字重叠召回。 |
| 两项目名为 `engram` 的 MCP 配置 | 一个外部记忆服务配置示例。 | **与 N-gram 分词无关。** 不能因名称相似就当作算法实现。 |

结论是“没有可直接导入的公共模块”，不是“没有可参考实现”。新模块可以复用插件市场的 CJK 连续段和重叠二字规则，但必须自己补齐输入类型、原文位置、查询一致性、上限和测试。

## 二、行业包调研与选型

调研时间为 2026-12-13，以下来自 PyPI、官方文档和官方仓库。

| 候选 | 官方能力与限制 | 本方案决定 |
| --- | --- | --- |
| NLTK 3.10.4 `ngrams` | 对任意序列生成 N 元组，支持可选填充；没有 Continuum 的 CJK 文字分类和 UTF-16 原文映射。完整包还带来其他依赖。 | **不采用。** 保留“完整窗口、默认不填充”的语义参考，自有循环已经足以实现。 |
| scikit-learn 1.10.0 `CountVectorizer` | `ngram_range` 支持 N 元范围，`analyzer='char'` 生成字符 N-gram，`'char_wb'` 限定在词边界内；最终生成稀疏 document-term matrix 和词汇表。当前版本要求 Python ≥3.12，并依赖 NumPy、SciPy 等。 | **不采用。** 它面向批量特征矩阵，不适合逐条记忆和查询的轻量分词，也不返回 Continuum 所需的原始区间。 |
| more-itertools 11.2.1 `sliding_window` | 返回宽度为 N 的完整滑动窗口，输入不足 N 时不产出；无运行依赖，MIT 许可，要求 Python ≥3.11。 | **最接近可复用窗口原语，但默认不新增。** 它只能替代很短的一段窗口循环，不能处理文字分类、位置映射、去重和容量；为保持前序方案的最小依赖，在包内实现同等完整窗口。 |
| TextBlob 0.20.1 `ngrams` | 返回连续 N 个单词组成的元组，依赖 `nltk>=3.9`。 | **不采用。** 它解决的是词级 N-gram，不能直接解决无空格 CJK 的字符级切词，也没有新增位置能力。 |

最终采用“**复用官方语义参考＋包内轻量实现**”。默认依赖仍维持前序方案的 `regex`，`ftfy` 仍是可选乱码修复 extra；不新增 NLTK、scikit-learn、TextBlob 或 more-itertools。

## 三、模块职责与接口

### 3.1 文件与所有权

计划在现有 `python/continuum-normalization/` 包中新增：

| 文件 | 职责 |
| --- | --- |
| `src/dsh_continuum_normalization/ngrams.py` | 完整窗口生成、CJK 字符与拉丁单词窗口、参数校验、原文区间和上限结算。 |
| `src/dsh_continuum_normalization/models.py` | 增加 `NormalizedRun`、`NormalizedSegment`、`NGram`、`NGramResult`；复用已有 `SourceSpan`。 |
| `tests/test_ngrams.py` | 窗口、边界、重复字符、位置、容量及多语言正反例。 |

`normalize.py` 负责生成标准化 run 并调用本模块；`worker.py` 继续使用现有 JSON-RPC 方法，不启动第二个进程。TypeScript 只消费返回的词项，不再实现一个等效 N-gram 函数。

### 3.2 输入与输出

```python
@dataclass(frozen=True)
class NormalizedSegment:
    text: str
    source: SourceSpan

@dataclass(frozen=True)
class NormalizedRun:
    script: Literal["cjk", "word"]
    unit: Literal["character", "word"]
    segments: tuple[NormalizedSegment, ...]

@dataclass(frozen=True)
class NGram:
    text: str
    kind: Literal["cjk", "word"]
    order: int
    unit: Literal["character", "word"]
    source: SourceSpan

@dataclass(frozen=True)
class NGramResult:
    items: tuple[NGram, ...]
    complete: bool
    unexamined: tuple[SourceSpan, ...]
```

主要纯函数：

| 函数 | 输入与返回 | 必须保证的行为 |
| --- | --- | --- |
| `iter_complete_windows(segments, n)` | 标准化片段序列、正整数 N，返回完整窗口迭代器 | 不填充；不足 N 时为空；不预先复制整份输入。 |
| `ngrams_for_run(run, orders)` | 一个标准化 run，返回 `NGramResult` | CJK 按相邻字符生成窗口；拉丁文字按相邻单词生成窗口，保留每个原始区间。 |
| `word_units_for_run(run)` | 一个拉丁文字 run，返回按分隔符保留顺序的单词单元 | 只负责取得词级计数单位；不把单词拆成字母，也不删除词间分隔信息。 |
| `validate_ngram_options(orders, limit)` | N 元阶数与总量上限 | 仅接受 1 至 8 的整数阶数；拒绝空列表、重复阶数和非正上限。九路配置须恰好启用 2 至 8。 |

`NGramResult.complete` 为 `false` 时，`unexamined` 必须给出未处理区间，不能把前缀说成完整分词结果。

## 四、分词与边界规则

### 4.1 先标准化，再切 N-gram

N-gram 模块只接收前序标准化流水线产生的 run，不直接读取原始 Session 文本。处理顺序固定为：

```text
原始正文
→ 可选乱码修复
→ NFKC
→ 可选拉丁音调折叠
→ casefold
→ Unicode 文字系统与分隔识别
→ NormalizedRun
→ N-gram
```

因此，全半角、大小写和组合形式在切词前已经统一；N-gram 模块不重复实现这些规则，也不修改原文。拉丁文字的 `folded_text` 将连续空白折叠为一个普通空格并保留词边界，`compact_text` 只作独立辅助比较，绝不能作为词级 N-gram 的输入。

### 4.2 CJK 连续段

- 使用 `regex` 的 `Script_Extensions=Han/Hiragana/Katakana/Hangul` 属性，并限定为字母、附加符号和数字。
- 对每个启用的阶数 N，从同一连续段逐字符滑动，输出 `kind=cjk, order=N, unit=character` 的完整窗口；显式启用 1 阶时才输出单字符词项。
- bigram 必须重叠：`今天天气` 产生 `今天`、`天天`、`天气`，不是非重叠的 `今天`、`天气` 两组后停止。
- 任何阶数的窗口都不跨标点、空白、拉丁文字或其他 CJK 分隔边界。
- 不在首尾添加 `<s>`、`</s>` 或空格占位；连续段短于当前阶数时，该阶无产物。

例如，按九路配置生成的派生词项如下：

| 输入 | 产生的派生词项 |
| --- | --- |
| `今天天气` | 2 阶：`今天`、`天天`、`天气`；3 阶：`今天天`、`天天气`；4 阶：`今天天气`；5 至 8 阶为空。 |
| `支持Markdown预览` | CJK 段各有一个 2 阶窗口 `支持`、`预览`；`Markdown` 只有一个单词，不生成 2 至 8 阶词级窗口，也不跨两种文字。 |
| `か` | 2 至 8 阶为空；显式使用 1 阶时输出原字符，不通过删除浊音制造匹配。 |
| 空 run | 空结果，不写 posting |

### 4.3 拉丁文字词级连续段

- 连续的字母、附加符号和数字形成一个单词；标准化先保留词间分隔，再将文本表示为按顺序排列的单词单元。
- 对每个启用的阶数 N，从同一词串逐词滑动，输出 `kind=word, order=N, unit=word` 的完整窗口；显式启用 1 阶时才输出单词词项。
- `hello world from continuum` 的词级 bigram 是 `hello world`、`world from` 和 `from continuum`，绝不能产生 `he`、`el`、`ll` 等字母 bigram。
- `hello-world` 可按分隔符形成 `hello`、`world` 两个单词；`helloworld` 只有一个单词，不产生词级二字窗口。`compact_text` 只用于独立辅助比较，不得在切词前删除英文词间空格。
- 混合文字按 CJK 与拉丁文字 run 分开处理，不跨两种计数单位生成窗口。
- 不做英文词干、停用词删除、子序列匹配或整段 ASCII 转写。

### 4.4 查询与记录必须使用同一实现

记忆写入、历史恢复和查询都调用同一个 `ngrams_for_run()`。查询和记录使用不同的 `orders` 时，必须显式记录并视为不兼容，不得把不同 N 元规则建立的 posting 混在一起。

重复词项是不同的窗口实例。索引保留真实文档词频和长度，文档频率按记录计一次；查询只在倒排查找时按词项去重，BM25 读取原始序列并按查询词频累加。候选按 `recordId + revision` 去重；保留的原始位置有单独上限，不能拿位置列表长度代替文档词频。

## 五、原文位置与索引容量

### 5.1 原始区间

每个 N-gram 的原始区间取：

```text
start = 第一个组成片段的 source.start_utf16
end   = 最后一个组成片段的 source.end_utf16
```

例如 `天天天` 中的 `天天` 出现两次，原文区间分别为 `[0, 2)` 和 `[1, 3)`。在位置预算内分别保存；摘录按实际选中的原文区间回切，不用标准化结果的下标代替。

区间仍需满足前序方案的 `0 <= start <= end <= utf16_length(original)`。没有正文命中时才使用前缀摘录；跨分隔但应命中的情况由 `compact_text` 提供位置，不伪造跨段 N-gram。

### 5.2 迭代与上限

`iter_complete_windows()` 返回迭代器，避免为每个长 run 同时创建所有中间列表。worker 只在返回前有界收集最终词项。

- 九路召回解析后的 `orders` 为 `(2, 3, 4, 5, 6, 7, 8)`，写入、恢复和查询固定使用同一配置；不由调用方静默删阶或临时改值。
- `maxNgramsPerText` 限制单条文本最终词项数，达到上限时停止并记录未处理区间。
- `maxSourceSpansPerTerm` 限制同一词项保留的命中位置数；超出时保留确定性的前若干位置，并记录位置覆盖不完整。
- `maxBatchItems` 和 `maxPendingBytes` 继续由 worker 适配器统一限制，不能通过一次大批量绕开。

长度为 M 的 run，单一阶数 N 的完整窗口数为 `max(0, M - N + 1)`。启用 2 至 8 阶时，总窗口数为各阶数量之和；绝对数量上限仍对整条文本生效，报告受影响的阶数和未覆盖区间，不能把因预算未生成的窗口当作已检索无重合。

## 六、现有链路接入

### 6.1 与标准化流水线的关系

1. `normalize.py` 在生成 `NormalizedRun` 后统一调用 `ngrams_for_run()`；CJK run 的片段单位是字符，拉丁文字 run 的片段单位由 `word_units_for_run()` 提供单词。
2. 返回的 `NGram` 转为前序 `NormalizedText.tokens` 中的 `NormalizedToken`，共享 `kind` 和 `SourceSpan` 语义。
3. `continuum.normalize` 和 `continuum.normalizeBatch` 继续返回完整标准化结果，无需新增第二个 worker 或第二套协议。
4. `continuum.normalizerInfo` 返回的总体 `algorithm_version` 覆盖 N-gram 规则；规则变化必须递增版本并全量重建派生索引。
5. TypeScript 适配器只验证 `order/kind/source` 的结构和范围，不重新生成 N-gram。

### 6.2 与 Continuum 索引的关系

- `MemoryRecordIndex` 保存 `recordId + revision + algorithmVersion` 对应的词项 posting 与原始位置，不按数组下标长期绑定身份。
- 九路方案的七个正文路各用同阶词项生成候选，同阶无重合不入本路；元数据与 L1 仍独立找候选，不借用旧 `all` 池补入零分记录。
- 每阶按[主方案的 BM25 规则](多路召回+混合排序优化方案.md#ngram-bm25-rrf)保存词频和长度、独立打分；不复用旧 `scoreRecord()` 的唯一词项计数。
- `prepareContent()` 使用 `NGram.source` 回切原文，Jev 仍看到原始候选摘录而非 N-gram 拼接文本。
- 旧索引不直接与新 posting 混用；算法版本变化时全量重建，原 Session 和 MemoryRecord 不变。

### 6.3 不新增的平行实现

- 不在 TypeScript 增加 `ngrams.ts` 作为第二实现。
- 不在 `memorySearchTerms()` 内另写一套 CJK 分支并把它当作同一标准化结果。
- 不用 fuzzysort 子序列替代连续 N-gram。
- 不把 `TextSearchIndex`、MiniSearch 或 FTS5 的名称当成现成模块完成证明。

## 七、验证与实施顺序

### 7.1 必测用例

| 类别 | 输入与预期 |
| --- | --- |
| 窗口边界 | 逐阶检查 2 至 8 的完整重叠窗口；不足 N 返回空。显式请求 1 阶时返回单字或单词；0、9、负数、非整数、空列表或重复阶数均拒绝。 |
| 不填充 | 按九路配置，`今天` 只产生 2 阶 `今天`；更高阶为空，不出现带 `<s>`、`</s>` 或空格的伪词项。 |
| 重复字符 | `天天天` 的 2 阶词项 `天天` 有两个位置，文档词频为 2、文档频率对该记录只计 1 次。 |
| 混合文字 | `支持Markdown预览` 在 CJK 与拉丁文字边界停止滑窗，`Markdown` 是一个单词，不拆成字母窗口。 |
| 拉丁词级窗口 | `hello world from continuum` 产生 `hello world`、`world from` 与 `from continuum`；不产生字母 bigram，单词间空格在原文摘录中保留。 |
| Unicode 前置 | 全角、半角、组合形式先经标准化再切词，模块不重复实现 NFKC 或 casefold。 |
| 非 BMP 与区间 | 原文含 emoji 或其他 astral 字符时，所有区间仍按原始 UTF-16 代码单元计算并可正确回切。 |
| 原文不变 | 输入、Session 和 MemoryRecord 不变，只有派生词项和位置被创建。 |
| 查询一致性 | 同一 run 在写入和查询时生成相同词项；带索引与直接扫描候选集合一致。 |
| 容量结算 | 达到词项或位置上限时停止并报告未处理区间，不能把前缀标记为完整结果。 |
| 跨进程等效 | Python 纯函数直接调用与 TypeScript 经真实 worker 调用的词项、顺序和区间完全一致。 |

### 7.2 实施顺序

1. 实现 `iter_complete_windows()`、参数校验及 `ngrams_for_run()`，先用纯函数测试固定边界。
2. 将 `NormalizedRun/NGram` 接入 `normalize.py` 和现有 `NormalizedText.tokens`，保持协议和 worker 进程不变。
3. 将词项接入 `MemoryRecordIndex`、评分和原文摘录，完成版本结算与全量重建。
4. 运行 Python 单元测试、TypeScript 结构校验、真实 worker 组合测试和 Continuum keyless Session 快照。
5. 用多语言样例比较旧新候选，逐阶核对 2 至 8 的词项、位置、候选和统计量；另验证总数上限不遗漏结算高阶覆盖。

## 八、官方资料

- 对照仓库 `Deepseek-Harness-main`：`packages/boot/plugin-market/src/search.ts` 中的 `searchTerms()` 与 MiniSearch 配置，以及 `packages/boot/plugin-market/tests/market.spec.ts` 中的多语言和 NFKC 用例。源码和用例不在本仓库内。
- [NLTK `ngrams`、`bigrams`、`everygrams`](https://www.nltk.org/api/nltk.util.html#nltk.util.ngrams)
- [scikit-learn `CountVectorizer`：`ngram_range`、`char` 与 `char_wb`](https://scikit-learn.org/stable/modules/generated/sklearn.feature_extraction.text.CountVectorizer.html)
- [more-itertools `sliding_window`：完整窗口与不足 N 时为空](https://more-itertools.readthedocs.io/en/stable/api.html#more_itertools.sliding_window)
- [TextBlob `ngrams`：连续 N 个单词](https://textblob.readthedocs.io/en/dev/api_reference.html#textblob.blob.TextBlob.ngrams)
- [PyPI：`more-itertools`](https://pypi.org/project/more-itertools/)、[`scikit-learn`](https://pypi.org/project/scikit-learn/)、[`textblob`](https://pypi.org/project/textblob/)
- [前序标准化方案](conversation-text-normalization.md)

## Dev Note

- 本方案不引入新的第三方依赖，是因为候选包最多只解决通用窗口生成，不能消除 CJK 分类、原文位置、去重和容量规则。若未来维护者决定采用 `more-itertools.sliding_window`，只能替换 `iter_complete_windows()` 的内部实现，不能改变模块对外语义。
- 首版支持主方案要求的 2 至 8 阶；样例和容量验收覆盖全部七阶，不把分词配置通过当作召回效果已验证。
- 本文没有修改前序方案、运行代码、依赖或 Session 数据，也没有安装或执行候选包。实际编码、依赖安装、容器更新与部署仍需分别授权。
