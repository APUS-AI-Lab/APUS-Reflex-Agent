# Web 附加 TerminalBench 评测

每个 Web 实例在启动时选择一个 TerminalBench 数据版本和一组获准题目。Benchamark 流水线负责从该版本取题、在 Harbor 任务容器中执行工具和运行官方判分器；APUS 使用现有 Web 运行时生成会话事件。普通 Web 聊天不使用 Harbor 远程工具。

主线使用[统一进程池](README.md)，Python 服务直接加载题目准入规则。下文的副本补丁仅用于仍附着在单个 Web 进程上的旧部署，不应叠加到主线。迁移前须核对旧部署的 CAD 特例和批准清单，不可用放宽工作目录或工具地址限制代替。

## 启动配置

| 变量 | 用途 |
| --- | --- |
| `DSH_ATTACHED_TB_VERSION` | 已挂载的 TerminalBench 版本，例如 `TB40`、`TB41`。必须与流水线配置一致。 |
| `DSH_ATTACHED_TB_EXEC_ORIGIN` | 当前实例已批准的流水线地址，必须为 `http://127.0.0.1:<port>`。Web 的 `benchmark-task` 预设和 Python 桥必须读取同一个值。 |
| `DSH_ATTACHED_TB_CASE_MANIFEST` | 只读清单的绝对路径。清单将 case ID 映射到 Harbor 实际交给 Agent 的题面文本的 SHA-256；计算前去掉首尾空白。 |

使用流水线预检产出的清单，不要对原始 `instruction.md` 直接做文件哈希：Harbor 可能去掉开头的 canary 标记或附加说明。配置文件只由部署方写入。`DSH_RESULT_CALLBACK_BASES` 必须包含选定的流水线地址；服务令牌、事件地址和结果回调白名单仍按原配置管理，不交给浏览器。

## 兼容现有两臂

已部署两臂的 Python SDK 是附加模式的部署副本，不是当前仓库中的普通 HTTP 服务。更新该副本时，先在副本上以零模糊匹配检查 [接线补丁](attached-terminalbench-sdk.patch)，再应用；将 [版本与题目校验模块](../python/sdk/src/deepseek_harness/attached_terminalbench.py) 放入该副本的 `deepseek_harness` 包。现有 [远程工具配置](tb41-cad-web.patch.yml) 保留文件名，但改用 `DSH_ATTACHED_TB_EXEC_ORIGIN`，不再限于 CAD。

将旧 `DSH_ATTACHED_CAD_ORIGIN` 替换为上表配置。若仍需运行 `TB41 / cad-model`，用同一机制重新生成该题的清单。三项新配置全未设置时禁用附加评测；只设置部分配置时，Python 桥拒绝启动。请求改变版本、题面、模型、任务工作目录、工具执行地址或作业回调地址时，不能进入 Harbor 专用会话。

## 接入其他 Harbor 官方评测

SWE-bench 等官方评测由 AutoEval 提交，不新增 Web 聊天模式。附加式 SDK 通过 [Harbor 评测补丁](attached-harbor-evaluation-sdk.patch) 读取独立的题目准入配置。该补丁针对仍使用 `DSH_ATTACHED_CAD_ORIGIN` 的部署副本，不替换已有 CAD 准入。五个变量全未设置时不启用这项能力；只设置部分变量时，Python 桥拒绝启动。

| 变量 | 用途 |
| --- | --- |
| `DSH_ATTACHED_HARBOR_BENCHMARK`、`DSH_ATTACHED_HARBOR_VERSION` | 对应本次正式评测的基准名和数据版本，例如 `swebench` 与流水线实际使用的数据版本。 |
| `DSH_ATTACHED_HARBOR_CWD` | Harbor 任务环境的工作目录，例如 SWE-bench 的 `/testbed`。 |
| `DSH_ATTACHED_HARBOR_EXEC_ORIGIN` | 本臂专用流水线的回环地址。将它加入本臂已批准的结果回调地址，并保持原有令牌鉴权。 |
| `DSH_ATTACHED_HARBOR_CASE_MANIFEST` | 本臂只读清单的绝对路径。清单沿用上文的题号与实际题面摘要格式。 |

[远程工具配置](tb41-cad-web.patch.yml) 仍不修改普通 Web 会话的默认预设。验收时同时核对 Harbor 记录的实际被测地址、官方验证器判决，以及 AutoEval 读回确认的 Score。只看到作业已受理不算完成。

## 从聊天框运行

在 Web SDK 桥的插件配置中设置 `terminalBench: true`，并在桥的环境文件中加入 `DSH_WEB_TB_HUB_ORIGIN`，指向该臂接收事件和评分的 AutoEval Hub。更新现有两臂时，对已部署桥使用 [Web 接线补丁](attached-terminalbench-web-bridge.patch)，并将 [请求处理模块](terminalbench-web.mjs) 放在同目录；保留现有运行时配置。Web 进程环境与桥的环境文件必须使用相同的流水线地址和令牌。清单内不得有两题共用同样的题面，否则无法仅凭输入判断要跑哪一道。建议同时为专用流水线设置 `PIPELINE_MAX_PENDING_JOBS`，避免堆积长时试验。未启用时，页面不显示 TerminalBench 模式。

在现有聊天框切换到 TerminalBench 模式，粘贴获准的官方题面后提交。服务只用题面定位 case，实际试验仍读取 Harbor 的官方题面。提交后页面等待作业自己的会话出现，再打开该会话；工具调用和执行结果由现有会话界面呈现。页面失败时不要把普通聊天当作另一种评测入口。

`GET /api/terminalbench` 返回当前版本。`POST` 接收 `query` 和 `requestId`，受理时返回 `jobId` 和 `sessionId`；同一次提交重试使用原 `requestId`。带 `jobId` 的 `GET` 只返回会话能否打开，不返回任务状态文件或服务令牌。三个操作使用现有 Web 会话鉴权。
