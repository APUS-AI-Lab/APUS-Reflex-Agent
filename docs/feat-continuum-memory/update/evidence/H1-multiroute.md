# P1：Python 文档索引、SQLite 读取评分与通用 RRF

阶段：P1；原期 2026-12-14 03:43:16–04:13:16 UTC，补缺期至 04:48 UTC。本记录只陈述实际运行结果。

## 基线

- HEAD `447e6fcd6a167f76f371f7091d9b2d95d2ec9443`；P0 基线 `.artifacts/multiroute/H0/`。
- 补缺接回：`SnapshotSelector` 新增必需 `indexPath`，`bm25-types.ts` SHA-256 `f356ff189f5c32e5a6aace15409223668956011ca278a73662c3d9cba507262b`；原哈希为变更基点。
- 环境：系统 `python3` 3.12.15 + pytest 9.2.0；`regex` 取自 `/tmp/lm-judge-venv`（2026.12.2），未安装依赖，与 `pyproject.toml` 锁定的 2026.12.8 不同。

## 实际改动文件

- `ngrams.py`：保留 `ngrams()` 严格签名；新增 `document_windows()` → `DocumentWindows(lengths, postings, complete, unexamined)`。
- `ranking.py`：新增 `route_contributions()`、`fuse_records()`、`score_windows(total_lengths, idf)`；`fuse_routes()` 支持任意路 ID、`top_k` 名次深度与 `max_items` 条数上限；`rank_documents()` 复用 `score_windows()`，旧输出不变。
- `sqlite_reader.py`（新增）：`SqliteSnapshotReader.read()` 单读事务汇总 `bm25_users` 版本、`bm25_corpus` 的 `total_len_2..8`、`bm25_documents` 的 `len_2..8`、`bm25_doc_freq`、`bm25_postings`；`idf()` 懒算有界缓存；`_read_metadata()` 取 `bm25_sources`，`_read_l1()` 取同版 `bm25_tags` 与无标签补偿；`draft()` 返回冻结 `HybridDraft`；`rank()` 保留七路对照入口。
- `worker.py`：`continuum.indexDocument` 接受 `{version,recordId,revision,content}`，返回单个 `DocumentContribution`（`lengths` 含 2..8 全键）；`continuum.rankStored` 接受 `{version,selector,query,candidateGroups,limits}`，用 `selector.indexPath` 读库；`continuum.fuse` 接受 `{version,selector,routes,limits}` 返回 `FusionResult`；`normalizerInfo` 增 `algorithmVersion='bm25-rrf-v1'`；旧 `continuum.rank` 未改。
- 测试：四个文件，测试内自建小型 SQLite 夹具（临时目录），按最终物理字段 `total_len_N`/`len_N` 建表。

## 接口

`document_windows(text, orders, *, max_grams, max_source_spans=None)`；`score_windows(query, *, total, lengths, document_freq, postings, eligible, k1, b, total_lengths, idf)`；`fuse_records(routes, *, top_k, max_items, k, weights) -> (rows, contributions)`；`SqliteSnapshotReader(path, *, max_variables, cache_entries)` 的 `read/rank/draft/idf`。SQL 一律带 `user_id`、`algorithm_version` 与获准 `scope`；posting 与 `bm25_documents` 按 `revision` 和 `status='active'` 联结，停用版本不计分。

## 测试命令与实际结果

工作目录 `python/continuum-normalization`：

```
PYTHONPATH=python/continuum-normalization/src:/tmp/lm-judge-venv/lib/python3.12/site-packages \
python3 -m pytest python/continuum-normalization/tests/test_ngrams.py \
python/continuum-normalization/tests/test_ranking.py \
python/continuum-normalization/tests/test_worker.py \
python/continuum-normalization/tests/test_sqlite_reader.py -q
```

实际结果：**39 collected，39 passed，0 failed，0 skipped，退出码 0**。

覆盖分支：2–8 独立统计、qtf、空查询/空语料、超 `maxGrams` 未处理区间、span 上限、超变量分块、读写交错（读后并发提交仍用完整旧快照）、全同分独有贡献、多路全同分无贡献、边界并列、附录 A/C 数值（A/C≈0.0163934 并列第 1、B≈0.0161290 第 3）、metadata 并集与容量排除、L1 同版标签与无标签补偿、`bm25_checkpoints` 未结算、`snapshotVersion` 不符拒绝、停用文档排除、`indexPath` 读库、旧 `continuum.rank` 兼容。

## 与 P2 互读依据

`bm25_corpus` 每 scope 一行含 `total_len_2..8`；`bm25_documents` 含 `len_2..8`；`bm25_postings` 主键含 `revision` 与 `spans_json`；`bm25_sources` 含 `session_id/event_seq/time/turn/step/root_session_id/partition`；`bm25_tags` 含 `taxonomy_hash/taxonomy_version/tags_json/complete`。未做 `lengths_json` 或逐窗口 corpus 行兼容。

## 流程与失败

- 本期补缺按单文件先跑红测再修：`test_sqlite_reader.py` 首次 10 failed/2 passed，修正夹具与内部路排序后转绿；`test_worker.py`+`test_ranking.py` 首次 2 failed，修正 `key` 解析与预算原因后转绿。
- 原期未逐行为 RED→GREEN（先实现后批量测试），已记入失败历史，不冒充红绿完成。
- 开发中出现三处测试预期错误（同分路贡献键、`matchedTerms` 元组形状、metadata 路排序）；均按实现语义改正，未改动实现去迎合错误预期。

## 主 Agent 联调结果与未集成项

- 主 Agent 已用真实 Python worker 分词、P2 store 写入真实 SQLite，再由 P3 ranker 调回同一 worker 固定快照召回与融合；两条记录的真实用例通过。联调发现 `rankStored`/`fuse` 响应漏 `version`，已在 `worker.py` 补齐并保留本包 39 项全绿；测试与日志为 `packages/context/continuum-normalization/tests/sqlite-worker.spec.ts`、`.artifacts/multiroute/main-real-worker-final.log`。
- `metadataRoute` 的 `matchedTerms/sourceSpans` 来自正文打分，来源位置明细未单列。
- `unsettled` 只从 `bm25_checkpoints` 非 committed 行读取，未覆盖 Session 级范围回填。
- `limits` 中 `maxQueryTermsPerStatement` 用作变量分块、`queryCacheEntries` 用作缓存上限；`maxPostingRows` 未作为 posting 行数硬上限。
- 未运行全仓测试、类型检查、构建、真实数据集或部署；未提交、未推送。

## 恢复核对（2026-12-14 08:27 UTC）

- 工作树已含 `rankStored`/`fuse` 响应的 `version: 1`（`PROTOCOL_VERSION`）及 `test_worker.py` 两处 `assertEqual(result['version'], 1)`；未另做代码改动。
- 当前 HEAD `2df4da33af3d`；九个目标文件与 `.artifacts/multiroute/recovery-20261214/P1/` 备份逐文件一致，备份含原始输出 `pytest-four-files.log` 与 `MANIFEST.txt`。
- 复跑四文件：39 passed，0 failed，0 skipped，退出码 0。未触碰工作树中其他会话的改动。
