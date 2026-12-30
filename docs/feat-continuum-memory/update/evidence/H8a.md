# P8a：原生监控上下文与触发类型

阶段：P8a，2026-12-12 16:52 UTC 开始。基线 APUS `f94d851fde` 加 [H0](H0-baseline.md)、[H4b](H4b.md)、[H5](H5.md)；完成协议接线与隔离验收。P8b 的实际运行事实和正式部署装配未在本阶段执行。

改动文件：SDK `protocol/src/types.ts`、`server/src/server.ts`、两组 SDK 监控测试；`session-telemetry-autoeval/src/index.ts` 与 `intent.ts`；Python `service.py` 与 `test_service.py`。未改待投递队列、共享请求视图、模型路由或部署配置。

新增或变更接口：`SessionMonitorContext` 仍为版本 1，新增可选 `requestId`、`traceUserIdSource`、`benchmark`、`datasetVersion`；同时保留 P3 接收端核对所需的原始批次用户 `runUser`、数据摘要 `datasetSha256`、执行目标 `harness`。不以 run ID 补缺失 request ID；旧身份缺新字段仍可读。新字段随监控意图持久化，恢复需与原身份一致，开始和结束报文沿用同一值。

触发校验：六类触发共享同一类型；普通 SDK 请求只可提交 `sdk`、`evaluation`、`debug-replay`。有评测坐标必须为 `evaluation` 且两字段齐全；普通请求不得带评测坐标。`manual`、`schedule`、`condition` 留给对应内部生产者登记，SDK 入口拒绝调用方自报。Python 基于已接受评测坐标构造上下文，历史存在与否不改变评测触发类型；SDK 以原生 `source_phase=history_replay` 标历史来源。Python 续作也用同一个身份，原生状态继续经原 run 和 Session 的 `session/monitor-status` 读取。

测试（APUS 根目录）：
- `PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run packages/sdk/server packages/session/session-telemetry-autoeval`：28 文件，168 项通过、0 失败、0 跳过，退出 0。新增加无历史评测、有历史评测、非法触发及缺字段对照。修改前历史评测报文丢字段，1 失败、1 通过、退出 1。
- `PYTHONPATH=python/sdk/src python3 -m pytest python/sdk/tests/test_service.py python/sdk/tests/test_client.py -o addopts='' -q`：221 项通过、0 失败、0 跳过，退出 0。新加的有、无历史两条评测路径改前都在触发类型断言失败；第一次测试夹具误用 `instruction`，改用正式的 `current_user_query` 后才取得有效 RED。第一轮整体回归发现一个旧断言未列新增字段，更新精确预期后通过。

证据：SDK RED（本地日志：`H8a-context-red.log`）、Python RED（本地日志：`H8a-python-identity-red.log`）、SDK 最终（本地日志：`H8a-sdk-final.log`）、Python 最终（本地日志：`H8a-python-final.log`）。

已知缺口：正式执行前仍须从真实运行事实提供方核定制品、模型和预算，P8b 承接；P8c 负责非 SDK 生产者。新增可选的持久意图字段需 P10 登记并重建目录。未对真实 Hub、Langfuse 或远端制品做验收，没有切换正式发送端。

下一阶段可依赖：评测坐标及请求身份不互填；评测带历史时仍是 evaluation；开始与结束共享冻结身份；五个内部生产者可通过现有原生登记接口声明真实触发，SDK 拒绝冒用。
