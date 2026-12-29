# 评测部署：先核对单题，再放行批次

[English](evaluation-deployment.md) | 中文

用同一道已获准的题核对受理、执行、轨迹和判分。任务被受理不代表模型已经作答；部分事件到达也不代表评分已经保存。保留原始运行标识，避免为查找缺失的回执而重发任务。

## 核对四条请求路径

| 路径 | 发送方 | 接收方及校验凭据 |
|---|---|---|
| `/v1/events` | APUS | Hub：`AUTOEVAL_CALLBACK_TOKEN` |
| `…/backend-result` | APUS | 流水线：`PIPELINE_API_TOKEN` |
| `/v1/evaluations/<id>/results` | 流水线 | Hub：`AUTOEVAL_CALLBACK_TOKEN` |
| `/v1/runs` | 流水线 | APUS：`DSH_SERVICE_TOKEN` |

逐条核对发送地址和两端凭据是否匹配，只报告比对结果。向 Hub 发送的两条请求用同一回调凭据，不要误用流水线的凭据。未认证请求返回 401 只能证明端点可达，不能证明授权或交付成功。

## 分别读回轨迹和分数

从调用方容器确认 `LANGFUSE_BASE_URL` 可达。不同 Docker 网络不一定能解析彼此的主机名，地址错误可能到写分时才报 `ConnectTimeout`。对启用事件存储的 Langfuse v4，按轨迹标识分页读取 `/api/public/v2/observations`，再用 `/api/public/v3/scores` 核对分数及归属；必要时查 ClickHouse 的 `events_full` 和 `scores`。不要根据旧接口的 404 认定轨迹丢失。

若已关闭的轨迹缺少事件，保留该次记录并查明原因。不得补造事件或改写原判分。修复后如需重跑，先取得授权，再使用新的执行身份。

## 保留预算和两臂设置

重建容器前核对启动参数、环境文件和挂载。遗漏 `DSH_MAX_RUN_REQUEST_BYTES` 曾使单次上限从 64 MiB 降至默认的 4 MiB，8 个作业报告 `HarnessAcceptanceUnconfirmed`，而非直接返回 413。重建后核对 `/v1/capabilities`、上述四条请求路径、`DSH_PATCHES` 和实际加载的文件。

单次请求上限不能超过 `DSH_MAX_READING_RUN_BYTES` 和 `DSH_MAX_PENDING_RUN_BYTES` 中较小的值。三个上限各自不得超过 1 GiB。比较两臂时核对 `pendingHandoffs`、预算、超时和并发。记录预先约定的差异，不把配置不一致产生的效果归因于记忆开关。

## 核实运行版本和诊断证据

先从 `mount.js` 确认实际导入的模块。修改 `lib/types/index.js` 不会改变已经打包到 `lib/types-<hash>.js` 的实现。在只读目录中更新带哈希的产物时，保证入口引用与挂载位置一致；按旧文件名挂载前核对接口和依赖。使用远端 Node 24 环境完成构建和测试，避免本机 Node 20 缺少所需的 Zstandard 支持。

若适配器只保留最近 400 行标准错误输出，容器日志可能不包含运行时错误。检查已有会话事件、状态文件或配置的 `DSH_DIAG_*_FILE`，在隔离环境触发一次预期失败，确认能读到诊断。`status().pending` 表示待投递事件数，不是剩余写入槽位。诊断不得更改判定。

## 结束监护

每次轮询检查最新回执。确认终态后结束本次创建的监护进程，不取消真实任务。状态不明时沿原标识继续查证，保留原等待预算。
