# 对话内容标准化与 N-gram 词法召回实现方案

## 概述

本方案为 Continuum 增加一个由 Python 实现的对话内容标准化模块，并通过插件内的常驻工作进程接入现有 TypeScript 召回链。模块使用 Python 标准库完成 NFKC、Unicode casefold 和字符类别处理，使用 `regex` 识别文字系统与标点，按相同规则处理记忆正文和查询文本，生成带原始位置映射的词项与 CJK N-gram。

**Python 是标准化算法的唯一实现者，TypeScript 不再实现一套等效算法。** TypeScript 适配包只负责 worker 生命周期、JSON-RPC、输入校验、背压和结果消费，不包含自己的 NFKC、casefold、分词或 N-gram 规则。新算法与旧 TypeScript `memorySearchTerms()` 的输出也不承诺等效：新增规则有意修正旧切词无法处理的字符和 CJK 差异，因此必须通过全量派生索引重建切换，不能要求新旧 posting 逐项相同。

标准化只产生派生检索数据，不改写 Session 原事件、记忆正文或送给主模型的原文。`ftfy` 只作为明确开启的乱码修复选项，不采用整段 ASCII 转写，不引入完整 NLP 框架。本文是实施设计，不表示模块、接口或测试已经实现。

## 目录

- [一、目标与边界](#一目标与边界)
- [二、行业方案调研与选型](#二行业方案调研与选型)
- [三、模块组成与调用关系](#三模块组成与调用关系)
- [四、标准化算法](#四标准化算法)
- [五、接口与进程生命周期](#五接口与进程生命周期)
- [六、Continuum 接入点](#六continuum-接入点)
- [七、验证与验收](#七验证与验收)
- [八、实施顺序](#八实施顺序)
- [九、官方资料](#九官方资料)
- [Dev Note](#dev-note)

## 一、目标与边界

### 1.1 需要解决的问题

当前 [`memorySearchTerms()`](../../../packages/context/continuum/src/memory-index.ts#L149-L155) 只执行小写转换、正则切分、短词过滤和去重；[`scoreRecord()`](../../../packages/context/continuum/src/retrieval.ts#L304-L309) 与 [`prepareContent()`](../../../packages/context/continuum/src/retrieval.ts#L318-L346) 又分别对原文执行小写转换和子串查找。三者没有使用同一份标准化表示，因此以下书写差异可能产生非语义的不匹配：

- 全角与半角、兼容字符、组合与分解 Unicode 形式；
- 大小写及 Unicode casefold 差异；
- 连续空白、空格与无空格、不同标点或有无标点；
- 中文、日文、韩文等没有空格分词习惯的连续文本。

### 1.2 必须保留的行为

- 原始 Session 事件、记忆正文、来源引用和修订号保持不变；标准化结果只用于派生索引、评分和命中定位。
- 拉丁文字必须保留词边界：`folded_text` 将连续空白折叠为一个普通空格，词与词之间仍有一个明确分隔；`compact_text` 只能作为独立辅助比较形式，绝不能作为拉丁文字词级滑动窗口的输入。
- 原文摘录始终从原始正文截取，不从标准化字符串截取，也不把标准化文本伪装成用户原话。
- 授权、`active` 状态、版本一致性和取消检查先于标准化与召回计算。
- 原始记录已创建但标准化或索引失败时，保留原记录并标记派生数据缺项，不静默回退到旧的词法规则。
- 多语言正文不做 ASCII 转写、整段音译、词干改写、停用词删除、同义词扩展或模型摘要；这些能力不属于本模块。

### 1.3 输入边界

JSON-RPC 传输使用 UTF-8。Python 入口接受已经解码的 Unicode 字符串，不对未知字节流猜测字符编码。遇到无效输入、非法 Unicode 或超出配置上限的文本时返回明确错误，不以静默替换字符掩盖数据问题。

Unicode 规范化与乱码修复是两件事：NFKC 处理兼容形式，不能自动修复所有错误解码。只有调用方显式开启 `repairMojibake` 时才允许使用 `ftfy`，并保留修复标记供审计。

### 1.4 实现唯一性与等效口径

本方案区分两种“等效”：

- **跨进程结果等效。** 同一组输入和配置，经 Python 纯函数直接调用与经 TypeScript 适配器、真实 worker 调用后，必须得到相同的 `folded_text`、`compact_text`、词项、原始区间和版本信息。TypeScript 只转发和校验，不重新计算另一份结果。
- **新旧召回行为对照。** 旧 TS 切词与新 Python 算法不要求输出相同词项。只在明确的兼容样例上比较候选集合；新增 Unicode 和 CJK 样例按新规则给独立预期，不用旧实现反推新实现应当相同。

如果未来确实需要一套不依赖 Python 的 TypeScript 备用算法，必须另行制定共享规则、完整测试向量和版本同步机制，不能在本方案中暗中增加第二实现，也不能在 Python 不可用时自动切换到它。

## 二、行业方案调研与选型

调研时间为 2026-12-13。版本来自当日 Python 官方文档、PyPI 注册信息和项目官方仓库；未安装或执行这些第三方包。

| 候选 | 官方证据中的能力与约束 | 本方案决定 |
| --- | --- | --- |
| Python 标准库 `unicodedata` 与 `str.casefold()` | `normalize()` 支持 NFC、NFKC、NFD、NFKD；`casefold()` 比 `lower()` 更完整地处理 Unicode 大小写；`category()` 提供字符类别；`unidata_version` 可报告 Unicode 数据版本。无额外包依赖。 | **采用为核心实现**，覆盖 NFKC、casefold、字符类别和版本指纹。 |
| `regex` 2026.12.10 | 支持 Unicode 文字系统、区块、字符属性和完整 case folding；注册信息显示无运行依赖，当前版本要求 Python ≥3.11。官方许可文件说明新增与修改部分采用 Apache-2.0。 | **采用并锁定版本**，用于识别 CJK 文字系统、字母、数字、附加符号、标点与空白，避免手写不完整的 Unicode 区间表。 |
| `ftfy` 6.3.1 | 官方目标是修复 mojibake 等已损坏 Unicode，而不是把所有输入都转换成另一种文本；依赖 `wcwidth`，Apache-2.0。 | **仅作为可选 extra**。默认不执行修复，只有 `repairMojibake: true` 时调用。 |
| `clean-text` 0.7.1 | 提供 Unicode 修复、标点删除、大小写和空白处理等选项；官方说明只有英语和德语获得完整支持，并提供 ASCII 转写及可选 Unidecode 集成。Apache-2.0。 | **不采用为统一入口**。多语言和标识符场景需要保留原文，不能让通用清理规则决定哪些内容被转写或删除；所需子集由本模块明确实现。 |
| NLTK 3.10.4 | 官方提供 `ngrams`、`bigrams`、`everygrams` 等通用序列接口，但完整包还包含点击命令、任务调度、进度显示等依赖。Apache-2.0。 | **不采用**。连续单位的完整滑动窗口只需很短的确定性代码，引入完整 NLP 包不能消除自有规则或位置映射。 |
| Unidecode 1.4.0 | 提供 Unicode 到 ASCII 的转写，PyPI 标记 GPL。 | **不采用**。整段转写会改变多语言检索表示并可能丢失原文特征，GPL 也不适合作为本模块的默认依赖。 |

最终采用“**标准库＋regex＋可选 ftfy＋自有 N-gram 与位置映射**”的组合。自有代码只负责候选库未直接提供的四件事：标准化流水线、CJK N-gram、原始 UTF-16 区间映射、插件工作进程及 Continuum 接入。

## 三、模块组成与调用关系

### 3.1 总体结构

```text
Session 原文 / MemoryRecord.content
        │
        ├─ 写入、恢复时：Continuum 调用 normalizeBatch
        │
查询文本 ─┴─ 查询前：Continuum 调用 normalize
        │
        ▼
TypeScript Normalizer Service
        │ JSON-RPC 2.0 over stdio
        ▼
Python 常驻 worker
        ├─ unicodedata.normalize / str.casefold
        ├─ regex 文字系统与标点识别
        ├─ N-gram 分词（CJK 字符与拉丁单词）
        └─ 原始 UTF-16 区间映射
        │
        ▼
派生词项、命中类型、原文位置、版本指纹
        │
        ▼
MemoryRecordIndex / scoreRecord / 原文摘录
```

Python worker 不监听网络端口，不调用 Jev，不读取工作区文件，也不接触 Session 持久化后端。TypeScript 插件仍是记录、权限、版本、预算、请求装配和进程生命周期的所有者。

### 3.2 计划新增的 Python 包

在 `python/continuum-normalization/` 新建独立包，避免把后台算法塞进只负责 SDK 回放的 `deepseek_harness.continuum`：

| 计划文件 | 职责 |
| --- | --- |
| `pyproject.toml` | 声明 Python ≥3.11、锁定的 `regex` 依赖及可选 `ftfy` extra。 |
| `src/dsh_continuum_normalization/normalize.py` | 纯函数标准化、词项与 N-gram 生成、UTF-16 位置映射。 |
| `src/dsh_continuum_normalization/models.py` | `NormalizationOptions`、`NormalizedText`、`NormalizedToken`、`SourceSpan` 和版本信息。 |
| `src/dsh_continuum_normalization/worker.py` | 处理 stdin/stdout 的 JSON-RPC 请求，返回结构化结果或错误。 |
| `tests/test_normalize.py` | 字符、空白、标点、CJK、位置映射和逆例测试。 |
| `tests/test_worker.py` | 协议版本、批量限制、错误响应和进程退出测试。 |

纯函数不依赖 Cordis、Session 或 Node，因而可独立测试。worker 只负责协议与输入校验，不复制算法。

### 3.3 计划新增的 TypeScript 适配包

在 `packages/context/continuum-normalization/` 新建插件包：

| 计划文件 | 职责 |
| --- | --- |
| `src/index.ts` | 插件入口与配置校验。 |
| `src/service.ts` | `ContinuumTextNormalizer` 服务：启动 worker、发送请求、关联响应、限制在途数量、处理取消与退出。 |
| `src/types.ts` | 与 Python 对应的规范化结果、配置和错误类型。 |
| `tests/*.spec.ts` | 协议、背压、取消、异常退出、重启及释放测试。 |

服务定义、提供方和 Continuum 消费方必须同时交付。没有 Python 提供方时，不得只在配置中写一个“已启用标准化”的空开关。适配包不得包含 NFKC、casefold、分词、标点归一或 N-gram 算法，也不得在 Python 不可用时用另一套 TypeScript 算法兜底。

## 四、标准化算法

### 4.1 输出数据

每次标准化返回以下逻辑结构；字段名可在实现时按仓库命名规范调整，但语义不得减少：

```python
@dataclass(frozen=True)
class SourceSpan:
    start_utf16: int
    end_utf16: int

@dataclass(frozen=True)
class NormalizedToken:
    text: str
    kind: Literal["cjk", "word"]
    order: int
    unit: Literal["character", "word"]
    source: SourceSpan

@dataclass(frozen=True)
class NormalizedText:
    folded_text: str
    compact_text: str
    tokens: tuple[NormalizedToken, ...]
    algorithm_version: int
    unicode_version: str
    regex_version: str
    repaired_mojibake: bool
```

- `folded_text` 是用于确定性比较的派生形式，不进入模型请求。
- `compact_text` 用于补偿空格、下划线、连字符和标点造成的连接形式差异，只作为粗召辅助匹配，不直接决定最终相关性。
- `tokens` 保存每个词项的类型及原始 UTF-16 区间，供评分和原文摘录使用。
- `algorithm_version` 从 1 开始；规则变化必须递增并触发完整索引重建。

### 4.2 处理顺序

1. **校验输入。** 检查文本类型、UTF-8 解码结果、有效 Unicode、单条及批量上限。
2. **可选乱码修复。** 仅在显式配置时调用 `ftfy.fix_text()`，并设置 `repaired_mojibake`；不得默认改写所有文本。
3. **执行 NFKC。** 使用 `unicodedata.normalize("NFKC", text)` 统一兼容字符、全半角和组合形式。
4. **可选拉丁音调折叠。** 对 Latin 文字系统使用 NFKD、去除指定的组合音调符号，再执行 NFKC；假名浊音、印度文字元音符号等会改变字母的标记不得按同一规则删除。该选项只用于粗召，原文始终保留。
5. **执行 `casefold()`。** 不再使用简单的 `lower()` 代替完整 Unicode casefold。
6. **识别文字与分隔符。** 使用 `regex` 的 Unicode 属性提取字母、附加符号和数字；空白与标点形成分隔，但不修改原文。
7. **生成派生比较形式。** 将分隔符折叠为一个空格得到 `folded_text`，去除分隔符得到 `compact_text`。路径、版本号、账号等标识的原文不变，分隔形式只用于增加粗召机会。
8. **生成词项和原文映射。** 向[N-gram 分词模块](ngram-tokenization.md)提供标准化连续段和原文位置；它按启用阶数生成窗口，每个词项关联原始区间。

算法默认不做词干提取、停用词删除、同义词扩展、ASCII 转写或整段翻译。

### 4.3 书写差异示例

| 输入差异 | 派生处理结果 | 原文处理 |
| --- | --- | --- |
| `Ｈｅｌｌｏ，　Ｗｏｒｌｄ` 与 `hello world` | NFKC、casefold 和分隔符归一后形成相同比较形式 | 两条记录仍分别保留各自原文 |
| `Café` 与 `Café` | 组合／分解形式得到一致结果；开启拉丁音调折叠时可进一步得到 `cafe` | 摘录仍显示原始 `Café` 或 `Café` |
| `straße` 与 `STRASSE` | `casefold()` 后均为 `strasse` | 不改写原词 |
| `hello world`、`hello-world` 与 `helloworld` | 前两者先保留或形成 `hello`、`world` 两个单词，并生成词级 bigram `hello world`；`helloworld` 只有一个单词，不产生词级 bigram。辅助 `compact_text` 可独立为 `helloworld`，但不得作为词级窗口输入 | 命中后按原位置截取连字符、空格或原样文本 |
| `/exports/q7` | 分隔词项包含 `exports`、`q7`，辅助紧凑形式为 `exportsq7` | 不把路径改写成描述，也不删除原路径 |
| `今天天气` | 例如在 2 阶生成 `今天`、`天天`、`天气`，在 3 阶生成 `今天天`、`天天气` | CJK 只切派生词项，不修改汉字 |
| `か` 与 `が` | 不假借“去音调”规则把假名浊音删掉 | 是否相关由后续判断处理，不能因错误折叠制造命中 |

### 4.4 N-gram 的文字单位规则

- 窗口阶数 N 表示计数单位的数量，不是一律表示字符数。CJK 按字符计数，拉丁文字按单词计数；`unit` 与 `order` 必须随词项一起保存。
- CJK 范围使用 `regex` 的 `Script_Extensions=Han/Hiragana/Katakana/Hangul` 属性，并限定为字母、附加符号和数字。同一 CJK 连续段内，以字符为单位生成各启用阶数的完整窗口，标记 `kind=cjk`、`unit=character`。
- 拉丁文字先按 `folded_text` 中保留的空白与标点分隔成单词，再以单词序列生成窗口。二字窗口是 `kind=word, order=2, unit=word`，例如 `hello world` 生成词级 bigram `hello world`，不得生成 `he`、`el`、`ll` 等字母 bigram。
- `hello-world` 等标点分隔形式可得到相同的两个单词；`helloworld` 只有一个单词，不产生词级二字窗口。`compact_text` 只作独立辅助比较，绝不在词级窗口前删除英文词间空格。
- 混合文字按 CJK 与拉丁文字 run 分开处理，不跨两种计数单位生成同一个窗口。
- 查询和记录使用相同算法与阶数配置。每阶只用同阶词项查倒排，按 `recordId + revision` 在本路去重；跨路合并与 BM25 打分由[九路召回方案](多路召回+混合排序优化方案.md)规定。
- 单条记录和单条查询的词项数必须有配置上限。达到上限时记录未处理区间，不能把前缀说成全文已标准化。

九路召回首版生成 2 至 8 阶；具体窗口、位置与覆盖规则由[分词方案](ngram-tokenization.md)定义。1 阶不进入九路融合。

### 4.5 原始 UTF-16 区间映射

Python 字符串位置使用码点，Continuum 当前摘录使用 UTF-16 代码单元，两者不能直接混用。实现必须：

1. 为每个原始码点计算其 UTF-16 长度， astral 字符按 2 个代码单元计算。
2. 在 NFKC、casefold、分隔和 N-gram 过程中保留“派生片段 → 原始片段”的关联。
3. 词项起点取首个组成片段的原始起点，终点取最后组成片段的原始终点；被删除的分隔符只有位于命中区间内部时才随原文一并保留。
4. 对零长度派生片段和连续删除位置使用确定的邻近原始边界，不生成反向区间。
5. 验证所有区间满足 `0 <= start <= end <= utf16_length(original)`，并用原始正文切片验证摘录位置。

标准化命中后，`prepareContent()` 使用这些原始区间，而不是在新的标准化字符串上执行 `indexOf()`。没有正文命中时才使用当前的前缀摘录规则。

## 五、接口与进程生命周期

### 5.1 JSON-RPC 接口

TypeScript 侧复用现有 [`JsonRpcLineTransport`](../../../packages/sdk/protocol/src/transport.ts#L62-L161) 的请求、响应、取消和错误关联机制，但新增内部方法，不把它们混入公共 Session SDK：

| 方法 | 输入 | 成功结果 | 主要错误 |
| --- | --- | --- | --- |
| `continuum.normalizerInfo` | 协议版本 | 算法版本、Python、Unicode 数据、`regex`、可选 `ftfy` 状态 | 协议不兼容、依赖缺失 |
| `continuum.normalize` | `text` 与标准化选项 | 一份 `NormalizedText` | 输入类型、Unicode、文本上限、取消 |
| `continuum.normalizeBatch` | 有界文本数组与选项 | 同顺序结果数组，或明确的逐项错误 | 批量上限、单项失败、取消、进程不可用 |

worker 对每项输入返回完整结果，不把“某条失败”改成一条空正文。批量调用保留输入顺序，调用方根据原始 `recordId + revision` 绑定结果，不能只凭数组位置长期持有身份。

### 5.2 进程创建与释放

TypeScript 服务复用 [`ctx.subprocess.resolveExecutable()`](../../../packages/subprocess/subprocess/src/index.ts#L122-L153) 和 `ctx.subprocess.spawn()`：

- `argv` 显式为 `[pythonExecutable, "-m", "dsh_continuum_normalization.worker"]`，不经过 shell。
- `stdin: "pipe"`、`stdout: "pipe"` 供 JSON-RPC；`stderr` 使用有界收集，供启动失败和异常退出诊断。
- `cwd`、环境覆盖、`graceMs`、请求超时和在途上限均来自经过校验的插件配置。
- 使用现有环境清除规则，不向 worker 隐式转发凭据或 `DSH_*` 部署事实。
- 启动后先调用 `continuum.normalizerInfo`，核对协议和算法版本，再允许第一条业务请求。

`ctx.effect()` 释放时，适配器停止接收新请求，取消或等待当前有界工作，调用 `SubprocessHandle.terminate()` 并等待 `waitForExit()`。意外退出使所有在途请求失败，并把标准化状态标为不可用；不得以旧词法结果伪装为本次标准化成功。

### 5.3 背压与故障处理

`JsonRpcLineTransport` 负责帧关联，不负责业务队列。适配器必须在其外侧实现：

- 最大在途请求数和最大待处理字节数，达到上限时明确背压，不无限写入 stdin。
- 每个请求的超时与取消；迟到的响应按 request id 丢弃，不重新归属到新请求。
- worker 崩溃、协议错误、版本不兼容和输入超限分别记录，不统一压成“无候选”。
- 同一 worker 的顺序写入与响应关联；恢复时先建立新 worker 并重新核对版本，再处理未完成的派生标准化，不重跑模型或工具。

## 六、Continuum 接入点

### 6.1 保持同步检索内部计算，异步准备标准化数据

当前 `retrieveMemoryWorkingSetWithReport()` 和 `ContinuumMemoryController.readWithReport()` 是同步函数。方案不要求它们逐条等待 Python IPC，而是在调用前完成异步准备：

| 时机 | 标准化动作 | 后续同步使用 |
| --- | --- | --- |
| 用户、压缩、执行或显式记忆写入后 | 将新记录正文批量交给 `normalizeBatch`，保存派生结果及版本指纹 | `MemoryRecordIndex` 只接收已经标准化的当前快照 |
| Session 恢复后、首次读取前 | 对折叠出的当前记录执行有界批量标准化和完整索引重建 | 恢复路径不逐条调用模型，也不逐条启动 Python |
| `agent/pre-step` 查询组成后 | 等待 `normalize(query)`，再调用现有同步检索 | 查询与记录使用同一算法版本及词项规则 |

`MemoryRecordStore` 和 Session 仍是事实源。标准化缓存是可丢弃的派生状态，不能成为第二份独立聊天档案。

### 6.2 写入与恢复的对象调整

- [`createAttempt()`](../../../packages/context/continuum/src/service.ts#L517-L563) 继续区分原记录创建、Session append 和派生索引阶段；新增标准化阶段不得把原记录创建回滚成“写入失败”。
- 默认 `user-message` 准入从微任务中的纯同步处理改为进入 Agent 已有的异步准入队列，使下一次 pre-step 能通过 `pendingOf` 等待其标准化完成。
- `projectionFor()` 仍负责同步折叠原事件；新增异步 `prepareNormalization(agent)` 在首次读取前完成派生索引恢复，不把网络或 IPC 藏进同步 fold。
- `ContinuumMemoryController.observe()` 接收已标准化快照，并记录算法版本、Unicode 数据版本和实际应用区间。
- 显式创建与重放写入复用同一个 `normalizeBatch`，不得另建一套简化切词。

### 6.3 索引、评分与摘录的对象调整

| 现有对象 | 目标调整 |
| --- | --- |
| [`recordSearchText()`](../../../packages/context/continuum/src/memory-index.ts#L157-L159) | 不再拼接 `kind/scope/content`；只使用正文的标准化派生表示。kind、scope 留在门禁或元数据索引。 |
| [`memorySearchTerms()`](../../../packages/context/continuum/src/memory-index.ts#L149-L155) | 不再作为唯一标准化实现；改为接收 Python 返回的词项，或保留为旧格式只读适配并明确其旧语义。 |
| [`MemoryRecordIndex`](../../../packages/context/continuum/src/memory-index.ts#L31-L147) | 按 `recordId + revision + normalizationVersion` 保存派生词项和原文区间；版本不一致时完整重建，不混合 posting。 |
| [`scoreRecord()`](../../../packages/context/continuum/src/retrieval.ts#L304-L309) | 九路方案按正文窗口各自计算 BM25，保留重复项与每阶统计，不对原始 `kind/scope/content` 直接执行 `includes()`。 |
| [`prepareContent()`](../../../packages/context/continuum/src/retrieval.ts#L318-L346) | 使用词项携带的原始 UTF-16 区间定位摘录，不再对标准化文本计算原文位置。 |
| [`installContinuumMemoryControllerContext()`](../../../packages/context/continuum/src/context.ts#L300-L472) | 在查询组成和等待准入后异步取得标准化查询，再执行同步候选生成；Jev 仍接收原始候选摘录。 |

直接调用 `retrieveMemoryWorkingSetWithReport()` 的其他消费者也必须改为传入已准备的标准化查询和记录投影，不能由某个参数静默选择“这次跳过标准化”。

### 6.4 配置与版本结算

插件配置至少包含：

- `pythonExecutable`、worker 启动参数与所需依赖检查；
- `requestTimeoutMs`、`maxInFlight`、`maxPendingBytes`、`maxBatchItems`、`maxTextChars`、`maxTokensPerText`；
- `stripLatinDiacritics`、`repairMojibake`；
- 进程终止宽限期及是否允许双功能缺少标准化提供方。

部署变化的值必须是经过校验的 Config 字段，不能藏在 `run()` 内的隐式默认值中。双功能声明必须使用标准化时，缺少 Python、依赖、worker 或版本不兼容应在加载或首次可解析位置明确失败，不能静默使用旧切词。

每次完整或有界索引重建记录：算法版本、Python 版本、`unicodedata.unidata_version`、`regex` 版本、实际处理记录与区间。任何一项不兼容时重建整个派生索引；原 Session 和记忆记录不迁移、不改写。涉及 Session 事件字段或新增事件类型时，先按仓库持久化格式规则完成兼容性评审，再决定事件载荷。

## 七、验证与验收

### 7.1 算法正反例

| 类别 | 正例：应得到一致粗召结果 | 反例或必须保留的边界 |
| --- | --- | --- |
| Unicode 形式 | 全角英文与半角英文、半角与全角假名、组合与分解字符 | `algorithm_version` 不同的索引不得混用 |
| 大小写 | `straße` 与 `STRASSE`、大小写混合查询 | 不以宿主 locale 改变结果 |
| 音调符号 | 开启拉丁折叠时 `résumé` 与 `resume` | `か` 与 `が` 不得因误删假名浊音而强制等同 |
| 空白与标点 | `hello world`、`hello-world`、`hello, world` 可经词项或紧凑形式命中 | 原文中的空格、连字符、路径和标点仍完整保留 |
| 拉丁词级窗口 | `hello world from continuum` 生成 `hello world`、`world from` 与 `from continuum` 三个词级 bigram | 不产生 `he/el/ll` 等字母 bigram；标准化时不得删除词间空格后再切词 |
| CJK | 中文二字词、单字、连续中文中的英文、日文与韩文样例 | 单字未命中不得被解释为无关；首版不产生 trigram |
| 多语言保护 | 中文、日文、 emoji 和非 BMP 字符不发生替代或截断 | 不执行 ASCII 转写，不产生损坏的 UTF-16 区间 |
| 幂等性 | 对派生比较形式再次执行相同规则不改变结果 | 原文与派生形式不得互相替换存储 |
| 原文映射 | NFKC、casefold、分隔删除和 N-gram 后仍切回正确原文 | 区间越界、反向或落在代理对中间均判失败 |

### 7.2 接入与故障验收

- 同一组固定输入分别经 Python 纯函数直接调用和 TypeScript 适配器经真实 worker 调用，逐项比较 `folded_text`、`compact_text`、词项、原始区间及版本信息，结果必须完全一致。
- 记录和查询使用同一算法版本时，带索引与直接扫描产生相同候选集合。新旧实现的词项不要求一致；兼容样例与新增 Unicode/CJK 样例分别使用独立预期。
- 新用户消息在下一次 pre-step 前完成标准化；恢复历史时只在准备完成后开放读取。
- worker 未安装、版本不兼容、启动失败、异常退出、协议错误和超时均有不同错误，不产生伪“无匹配”。
- 超过在途上限时出现明确背压；超时或取消后不接收迟到结果，不无限增长内存。
- 插件释放后 worker 及其后代进程完全退出，等待中的请求被拒绝，原记录仍可恢复。
- 原始记录创建成功而标准化失败时，结果明确标记索引缺项，不把原记录删除，也不宣称记忆已可检索。
- Unicode 数据或 `regex` 版本变化会触发完整派生索引重建，旧索引不继续参与新查询。
- Python 单元测试、TypeScript 适配测试、真实子进程组合测试和 Continuum keyless Session 快照分别覆盖各自层级；真实 Python 包安装和启动属于实施验证，本文不声称已经执行。

### 7.3 效果评估

在带有人工预期的小型多语言样例集上分别比较旧切词和新标准化，至少记录：

- 应命中记录是否进入候选池；
- 不应因元数据或错误折叠而进入的无关记录数量；
- 每种书写差异的命中与原文区间是否正确；
- 单条记录词项数、索引总量、标准化耗时和 worker 在途积压。

这些结果用于调整规则，不预先承诺准确率提升百分比。真实 Jev 质量、长期容量和生产延迟需要另行验收，不能由纯函数测试替代。

## 八、实施顺序

1. **Python 纯函数包。** 先实现标准化、N-gram、UTF-16 映射和独立测试，不启动 worker。
2. **worker 与 TypeScript 适配器。** 复用 `ctx.subprocess` 和 `JsonRpcLineTransport`，完成协议、背压、取消、超时和释放测试。
3. **写入与恢复接入。** 接入批量标准化、版本结算、异步准入和完整索引重建，先验证原记录与派生索引各自结算。
4. **查询与召回接入。** 统一查询标准化、候选评分和原文摘录，更新受影响的直接消费者及 keyless Session 快照。
5. **多语言效果评估。** 用固定样例比较旧新候选集合，再决定 Latin 音调折叠、紧凑形式和各词项类型的默认策略。

每一步只引入下一步所需依赖；Python 包、第三方依赖安装、容器更新和真实部署仍需分别获得执行授权。

## 九、官方资料

以下来源均在本方案调研时通过只读 HTTPS 取得：

- [Python `unicodedata`：Unicode 数据、normalize、category 与 unidata_version](https://docs.python.org/3/library/unicodedata.html)
- [Python `str.casefold()`：完整 Unicode case folding](https://docs.python.org/3/library/stdtypes.html#str.casefold)
- [`regex`：Unicode 属性、文字系统与完整 case folding](https://github.com/mrabarnett/mrab-regex)
- [`regex` 官方许可文件](https://github.com/mrabarnett/mrab-regex/blob/master/LICENSE.txt)
- [`ftfy`：修复 mojibake 等 Unicode 问题](https://ftfy.readthedocs.io/en/latest/)
- [`clean-text`：参数、支持语言与可选转写说明](https://github.com/jfilter/clean-text)
- [NLTK `ngrams` 等序列接口](https://www.nltk.org/api/nltk.util.html#nltk.util.ngrams)
- [PyPI：`regex`](https://pypi.org/project/regex/)、[`ftfy`](https://pypi.org/project/ftfy/)、[`clean-text`](https://pypi.org/project/clean-text/)、[`nltk`](https://pypi.org/project/nltk/)、[`Unidecode`](https://pypi.org/project/Unidecode/)

## Dev Note

- 本方案选择独立 Python 包和插件内常驻 worker，是因为 Continuum 当前 TypeScript 同步检索不能直接导入 Python 函数。现有 `python/sdk` 的 JSON-RPC 风格与 `ctx.subprocess` 提供可复用的协议和进程基础，但没有现成的 Node → Python 标准化服务，适配器与 worker 仍需新增。
- 默认依赖只有 `regex`；`ftfy` 是可选 extra。`clean-text`、NLTK 和 Unidecode 经过官方资料评估后不采用，不代表这些包在其目标场景无效。
- Python 解释器及依赖如何随 APUS 分发、安装目录和版本锁定方式，属于实施阶段的环境设计；当前未安装任何包，也未验证目标容器镜像。
- 本方案没有修改 Continuum 运行代码、配置、依赖或 Session 数据。实际实施前需要固定样例集、Python 环境、持久化兼容评审及受影响调用方清单。
