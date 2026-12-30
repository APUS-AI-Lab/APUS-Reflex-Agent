# TerminalBench 自由执行轨迹实施检查点

## 已实现的独立链路

- `TerminalBench/trace_catalog.py` 从多个 TB 版本索引官方任务，以规范化完整题面选择唯一 `(版本, case)`；重复题面要求调用方选择，修改题面不得受理。
- `TerminalBench/trace_service.py` 复用 `/execution-jobs` 底座，只启动任务环境。它不写 evaluation 身份、不调用 verifier、不投递评分；同一请求返回原作业。
- `TerminalBench/trace_remote_agent.py` 向 APUS 发送 `terminalbench-trace`、`trigger_kind=manual` 的普通运行，Session 使用 `trace-*`，不携带 evaluation/case 或事件地址。
- `deepseek_harness/attached_terminalbench_trace.py` 按多版本题面清单、执行地址、回调和 Session 校验准入。`service.py` 对自由执行不继承默认事件地址，并使用独立结果回调凭据。
- `packages/session/session-telemetry-autoeval` 可按 benchmark 排除外部遥测；自由执行的原生 Session 仍由 APUS 持久化。
- `deploy/terminalbench-trace-web.mjs` 提供独立 `/api/terminalbench/trace`，聊天框可提交完整题面、选择重复版本、查询状态、取消并打开对应原生 Session。普通聊天路径未改。

## 已取得的验证证据

- Benchamark 全部相关回归：273 passed、3 skipped（约 82 秒）。
- Harness `test_attached_terminalbench.py`、`test_attached_terminalbench_trace.py`、`test_service.py`：全部通过。
- Web 路由：4 项测试通过；Web 桥语法检查通过。
- 前端支线：5 个定向文件 141 项通过，隔离副本 TypeScript `tsc --noEmit` 通过。
- 遥测支线：7 个测试文件 37 项通过。
- 跨仓公开任务检查：TB40 `ks-solver-cpp` 的 `TraceRemoteAgent` 任务被 Harness 自由执行策略接受，身份为 `manual`、`trace-*`。

## 功能分支与真实联调

- Benchamark 在 `feature/terminalbench-trace` 的本地提交为 `d4fdd64`；Harness 同一功能分支的本地提交为 `0859bc0c40` 和 `b278dc2f8d`。均未提交到 `main`，未 push。
- `trajectorylog001:19220/19221` 分别运行开启、关闭臂的独立执行服务。候选 Web 使用 `gpu004:19600/19603` 和新的空 Session 状态目录，原双臂及原公网中转未改动。
- 开启臂前两次启动验证分别在 `/root/.cache` 和旧容器环境下失败，失败作业保留。重建执行容器后，`091c6b61ea0d4f5e87f141c6e6bffd6b` 对应的原生 Session `trace-faf613a8a74aceb7f988d4d217d79e05` 已可读；关闭臂 `8c31d78a59c440b0808ee6f21a9bb460` 对应 `trace-6a779ffa0055e78e8ce766b6021ec25f` 已可读。两臂都通过真实聊天框提交 TB40 `ks-solver-cpp`，已各记录两条实际 Bash 调用及结果，包括读取 `/app/oracle.hpp` 和检查工作目录。
- 两条当前作业仍在执行，没有运行 verifier，没有生成官方分数；最近 200 条原 Hub 日志中未出现自由执行请求标识。截图保存在 `/tmp/tb-trace-{on,off}-{accepted,session,final}.png`。

## 尚未完成

1. 等当前两臂真实执行到达终态，核对执行结果、容器清理和没有 verifier。
2. 验证取消、冷读恢复以及原 evaluation、Score 和官方作业目录没有新增。
3. 完成真实运行结果归档。方案与本地测试不能替代上述真实环境验收。
