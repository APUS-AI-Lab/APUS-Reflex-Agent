# Continuum 排序进程

[English](README.md) | 中文

此包用同一套 Python 算法生成查询和正文的 2–8 阶窗口。中文等 CJK 连续段按字符计数，拉丁文字按单词计数，命中区间使用原文 UTF-16 偏移。每个窗口独立计算 BM25，统计以调用方传入的完整授权语料为准，再融合候选的竞赛名次。分数相同的候选共享名次；全路同分时，只有没有出现在其他路的记录从该路得分。

排序进程通过标准输入接收请求，不读取 Session 日志，不授权候选，也不调用模型。旧 `continuum.rank` 方法接收 `version: 1`、`query`、`corpus`、`candidates` 和 `topK`。语料项含 `recordId`、`revision` 和 `content`，候选只含身份和修订。返回七路名次、融合分及未取得名次的原因。若完整请求超出窗口或帧上限，进程拒绝本次排序，不使用截断后的语料重新估算分数。

hybrid 召回使用 `continuum.indexDocument` 推导单条记录的窗口长度、posting 和原文区间；`continuum.rankStored` 读取调用方指定的派生 SQLite 索引的一份固定快照，返回直接窗口、元数据和可选 L1 路，以及未评分和预算证据；`continuum.fuse` 按同一套名次规则融合传入的各路结果。这些操作使用请求中的授权 scope 和算法版本，不把 Session 或另一份语料加载进进程。

默认情况下，`continuum.rankStored` 只读取 `selector.indexPath` 指向的索引。从历史快照创建分支时，宿主还会提供 `selector.historyBase`、`currentSessionId`、`scopeFingerprint` 和 `snapshotVersion`。排序进程核对只读文件的摘要、数据库结构版本、用户、来源会话和分词版本后，将共享历史与当前分支的私有变更合在一起排序。分支中已失效的旧记录既不参与检索，也不计入统计。校验失败时拒绝查询，不对残缺的语料排序。查询词频和扣除失效记录时，排序进程先确定获准读取的范围，再按词项查索引，避免遍历同一用户的无关词项。

客户端通过 `continuum.normalizerInfo` 确认支持 `indexPages` 后，可对 `continuum.indexDocument` 启用分页。大结果按窗口阶数、词项、词频和成对的起止偏移紧凑传输。`continuum.indexPage` 只允许读取当前结果的下一页。收到其他请求或不匹配的页号时，工作进程丢弃剩余页。总字节上限包含所有响应的协议字段。不启用分页时，仍按原单帧格式返回结果或错误。

调用 `continuum.rankStored` 时，可以同时提供 `selector.scopeFingerprint` 和 `snapshotVersion`。排序进程在同一事务内核对有效记录版本、来源和标签。它先按授权范围选出文档，再对指纹所需的记录排序或查找元数据，避免扫描无关会话。其他范围写入导致用户版本前进时，结果仍保留本次读取开始时的版本号。范围指纹不符或请求版本超前时返回 `-32041`。不传指纹时，指定的版本号仍须完全相等。输入无效、窗口超限、响应过大均返回 `-32602`，`data.reason` 分别为 `invalid-input`、`window-budget`、`response-frame-budget`。输入帧过大或不完整时，进程关闭通信流。

核对混合检索结果时，向 [build_arm_trace](tools/continuum_trace.py) 提供同一 `recallId` 的 SQLite 明细、同一会话的有序事件和对应请求视图。先看 `missingEvidence` 是否包含 `max-posting-rows`，即索引命中行数超限。仅当 `delivery` 为 `records` 时，才按 `installed` 中的标识统计本次实际送入的记忆。空提示（`empty`）、跳过、失败和无法核实要分别统计，之前送入并保留下来的消息不算本次新注入。

源码测试位于 [tests](tests/)。本包需要 Python 3.11 或更新版本，使用 [pyproject.toml](pyproject.toml) 声明的分词依赖。排序进程不会把输入文本写到诊断输出。
