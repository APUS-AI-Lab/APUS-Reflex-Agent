# P0：三仓开工基线

阶段：P0；2026-12-12，14:54 UTC 开始，15:14 UTC 截止；提前完成。此期只固定实施基线，不验证产品行为。

基线：[逐文件工作树、暂存区与 SHA-256](H0-worktrees.json) 保存三个工作目录和完整 HEAD。开工时 APUS `f94d851fde` 有 215 条变更，Benchamark `8e47b43` 有 12 条，AutoEval `02792b2` 有 20 条；三仓均无已有暂存。文件指纹覆盖计划涉及的源码、测试、配置和资料。文件已有修改或删除时，以当前工作树为起点，不从 HEAD 恢复整文件。

改动文件：仅本记录与 H0-worktrees.json；产品代码、部署配置、索引和既有记录未改。证据目录未跟踪，不纳入任何后续暂存。

新增或变更接口：无。冻结 [C1–C12](../执行方案.md#contracts-c1-c12)，编号与含义以原计划为准。APUS 持有 run、Session 和重放事实；Benchamark 持有 job、输入与官方判分；AutoEval 持有接收、投影、轨迹和分值读回。三个系统的身份不互填，旧证据不重写。

## 文件归属与验收入口

下表固定 [文件所有权与共享时段](../执行方案.md#file-ownership) 的写入归属。对应测试和详细允许路径见 [P 系列工作单](../执行方案.md#work-orders)。Node 测试先用 `export PATH=/opt/node22/bin:$PATH`，实际版本为 22.20.0；系统默认 Node 20 不满足项目要求。测试使用现有依赖；本机不另做产品构建或编译。

| 阶段 | 仓库与独占范围 | 验收入口 |
|---|---|---|
| P1 | APUS Continuum、Continuum Jev 与 P1 列出的补丁配置，包括 AutoEval 配置文件 | `./node_modules/.bin/vitest run packages/experimental/continuum-jev packages/context/continuum` |
| P2 | Benchamark 响应客户端、job 服务、V2 批次与相应测试 | `python3 -m pytest` 分别执行 P2 的三个测试文件 |
| P3 | AutoEval `event_sink.py`、`evaluation_results.py`、`hub_server.py` 与对应测试 | `.venv/bin/python -m pytest` 分别执行 P3 的三个测试文件 |
| P4a | APUS 主执行者独占 SDK `server.ts`、`history.ts`、压缩事务 `region.ts` | `vitest run` 执行 P4a 三个重放与压力用例文件 |
| P4b | APUS 主执行者独占 SDK Server 与 Continuum 准入恢复 | `vitest run packages/sdk/server packages/context/continuum` |
| P5 | APUS Python SDK 服务、API、客户端和测试 | `python3 -m pytest python/sdk/tests/test_service.py python/sdk/tests/test_client.py` |
| P6 | APUS Node outbox 与存储后端、JSON/SQLite 单条记录相关实现和测试 | `vitest run packages/session/session-telemetry-autoeval packages/storage/storage-json` |
| P7 | AutoEval 接收、持久投影及测试，不重写 P3 身份判断 | `.venv/bin/python -m pytest` 分别执行 P7 的四个测试文件 |
| P8a | APUS 主执行者独占协议、SDK Server、监控映射和 Python 小接线 | `vitest run packages/sdk/server packages/session/session-telemetry-autoeval` 与 P5 Python 命令 |
| P8b | APUS 主执行者独占 SDK Server、监控后端、请求视图共用实现、部署补丁和构建入口 | `vitest run packages/session/session-telemetry-autoeval packages/session-query/session-query packages/sdk/server` |
| P8c | APUS headless、Web session-controller、ACP、schedule、webhook 入口 | `vitest run packages/bundle/headless packages/api/session-controller packages/acp/acp packages/schedule/schedule packages/webhook/webhook` |
| P9 | APUS Continuum 的记录、持久化与 `tool-history-recall`；只读 SDK 附件入口 | `vitest run packages/context/continuum packages/session-query/tool-history-recall` |
| P10 | 三仓集成回归、事件注册、文档、快照及候选清单；测试执行者不写产品代码 | 第 5 节 P10 和第 8 节 L1–L21 |
| P11 | 主执行者核三仓累计差异、接口和候选清单 | 第 5 节 P11，按影响复验第 8 节本地项 |
| P12 | 仅主执行者实施外部动作；须有单独授权 | 第 8 节 R1–R8，必须用同版运行实例核证 |

P1/P2/P3/P4a 可同波；P1 不改 AutoEval 源码，P3 不改其部署配置。P4b 先于 P9 使用 Continuum 范围；P3 交回后才启动同文件的 P7；P6 交回后才允许 P8b 动监控后端；P5 交回后才允许 P8a 动 Python 监控接线。并行期间若产品文件摘要偏离分工记录，只停冲突范围，保留现状。

测试：P0 不运行产品测试；收集、通过、失败和跳过均不适用。三仓 `git status --porcelain=v1 --untracked-files=all`、`git diff --cached --name-status`、文件摘要采集与两套 pytest 的版本查询已执行。APUS 工作目录运行 `git diff --no-index -- deploy/evaluation.patch.yml deploy/evaluation-cjoff.patch.yml`，退出 1 表示文件有差异；非注释差异仅 Jev/Continuum 启用配置及召回模式和选择策略。两臂均设置 `debugHistoryReplay: true`；`debugHistoryMaxBytes` 的环境键和缺省值同为 `DSH_DEBUG_HISTORY_MAX_BYTES` 与 `201326592` 字节。没有实际部署的解析配置证据。

已知缺口：P1–P11 尚未验收；P12 未授权。P1、P4a 等范围已有未提交改动，写入前须核本阶段目标文件指纹并保留可分离的局部变更。

下一阶段可直接依赖：三仓位置和内容指纹已保存；四个首波阶段的写入范围已隔离；使用受支持的 Node 与现有测试入口；禁止联网安装、提交、推送、部署、重启或真实评测。
