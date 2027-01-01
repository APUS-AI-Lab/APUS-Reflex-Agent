# LongMemEval v7 开启臂配置

[长记忆评测配置](longmemeval-v7.patch.yml)用于已经启用记忆和即时决策的评测实例。它按插件 ID 替换 Jev 服务、检索工作进程、会话记忆和 Jev 选证器的完整配置，不创建 Web 服务、不注册工具，也不配置回调。不要加载到关闭臂或日常聊天服务。

## Web 与 SDK 的进程分配

同一服务的 Web 和内嵌 SDK 共用 [Python 进程池](../python/sdk/README.zh.md)。不同根会话独占不同的 Node 进程。Web 可以继续操作本服务的 SDK 会话，每条输入按实际入口记录来源。独立评测服务复用同一份代码，不共享会话目录、凭据或容量。

用 `dsh --profile web --patch <配置文件> --no-open` 加载 [Web 桥](web-sdk-bridge.mjs)。桥与 [会话路由](web-session-runtime.mjs)、[事件通道](web-session-events.mjs) 放在同一目录。`pythonPath` 指向同版 Python SDK，`workspaceRoot` 指向同版 CLI、SDK 协议与服务、会话查询、网关、会话控制器、上传和 Web 服务构建产物。不要设置旧的 `DSH_RUNTIME_SOCKET`。主进程按原顺序将补丁传给工作进程，只有主进程监听浏览器端口。启用原生轨迹时，发件箱配置须读取 `DSH_NATIVE_MONITOR_OUTBOX_ROOT`，不能让多个进程共用固定目录。

在隔离的 Linux 容器中，将源码只读挂到 `/checks`，构建树只读挂到 `/workspace`，提供 Node 24、`/opt/venv/bin/python` 和可写临时目录。清空生产环境变量后运行 `python /checks/deploy/tests/web-session-smoke.py`，用回环模型替身检查登录、跨入口续聊、取消、附件、分叉和进程上限。

## 两种入口

- **Web 内嵌 SDK**：先加载现有开启臂 Web 配置，再用 `--patch` 加载本目录的 `longmemeval-v7.patch.yml`。基础配置必须已经注册 `jev`、`continuum-normalization`、`continuum-memory` 和 `continuum-jev`。在原 `web-sdk-bridge` 的 `config` 里加入下面三项，保留工作目录、模型、凭据文件引用和其他已有字段。Cordis 会替换整个 `config`，不要把这三项单独作为覆盖层。
- **独立 SDK**：按顺序设置 `DSH_PATCHES=/workspace/deploy/evaluation.patch.yml:/workspace/deploy/longmemeval-v7.patch.yml`。第二层只对齐四个插件，不会将独立 SDK 改成 Web，也不会改变任务提示或工具集。只加载[通用开启臂配置](evaluation.patch.yml)时，工作记忆和证据检索计划已开启，但不会使用 v7 的大并发配额。

```yaml
debugHistoryCaseConcurrency: 4
debugHistoryMaxConcurrent: 32
enableHistoryTimeline: true
```

[Web 桥](web-sdk-bridge.mjs)把前两项传给内嵌 SDK，分别设置单题默认回放窗口和实例并发上限。第三项向 Python 适配器传入 `DSH_ENABLE_HISTORY_TIMELINE=true`，仍须通过 SDK 握手才能接收带时间表的历史。省略这三项时保留原有 SDK 默认值，不额外开启时间表。

## 启动前核对

每实例按 8 道题配置 `DSH_MAX_RUNTIMES=8`，分别提供 `CONTINUUM_MEMORY_USER_PARTITION` 和独立可写的文件型 `CONTINUUM_MEMORY_INDEX_PATH`。评测只读取本题会话，不能复用 Web 归档或其他实例的索引。通过已有部署环境提供模型与 Jev 的地址、模型名和密钥，设置 `JEV_PROTOCOL=openjev`、`JEV_ENABLE_THINKING=false`、`LLM_CONTEXT_WINDOW=1048576` 和 `LLM_MAX_TOKENS=65536`。这些是 v7 实例参数，不是所有入口的默认值。

先用对应入口的 `--dump-config` 核对插件是否各出现一次，确认没有找不到目标 ID 的警告。再检查实际环境覆盖：v7 每实例默认允许 16 个 Jev 请求，每会话最多 8 个；40 个检索工作进程中为查询保留 8 个。若启用额外的 Jev 输入和批次 token 预算，须同时设置两项并将并发降至 8 以内。配置检查不代表已完成真实评测。

## DeepSWE 独立长任务开启臂

每题 3 小时的独立 SDK 使用 [长任务配置生成器](deepswe-memory.mjs)，不要把 Web 实例中的四段插件配置直接当作最后一层。生成器保留 12 秒的工作判断等待时间，但覆盖两个通用预设中的整轮召回限制。每次自动召回或新发起的 `memory_search` 各有 60 秒和 1,024 个判定问题，同一次检索的准备、排队、方向判断、精排及分类共享这两个上限。并发检索分别计时计数；单次用尽不扣减下一次的额度。没有整轮时间池、整轮问题上限或按步补充机制。权限撤销、调用方取消、重复查询保护和提供方故障停发仍然生效。

长任务覆盖层同时启用 System3 的交付检查。时限和预留由宿主提供，默认分别为 180 和 30 分钟。监测从作答轮开始计时，不包括此前的环境准备。长任务配置同时按固定推理步间隔通过模型使用的 shell 工具自动创建本地阶段提交，并在轮次结束前兜底保存一次；自动提交只在题目工作目录执行，不推送远端，也不修改官方采集方式。历史不再受单独的词元额度限制，仍要遵守模型窗口、权限和历史选取规则。

工作总结由新观察和 Jev 的时机判断触发，不设整轮次数、按步释放或时机判断总额。不强制每步调用，单次总结仍受 1,024 个输出词元、60 秒和输入窗口限制。间隔满 5 步且没有新说明时，只有来源不再全部可见的本轮有效解读才有机会补送。补送不调用模型，不替代原始依据，也不延长作答时限。

仅在配套插件构建验证通过、已分配新的独立 SDK 私有目录后，在容器内从 `/workspace` 执行以下命令。容器须已挂载同版 `deploy`、`vendor` 和插件制品，并提供本批独立的 `CONTINUUM_MEMORY_USER_PARTITION`、当前模型和 Jev 配置。`/sdk-state` 不与其他实例共享。每份覆盖层使用新路径，已经存在时拒绝覆盖。

```bash
set -euo pipefail
set -C
umask 077
set -a
. deploy/long-task.env.example
. deploy/long-task-progress.env.example
set +a
export CONTINUUM_JEV_RECALL_CLOCK=per-recall CONTINUUM_JEV_MAX_RECALL_QUESTIONS=1024
: "${CONTINUUM_MEMORY_USER_PARTITION:?需要本批独立的记忆分区}"
export CONTINUUM_MEMORY_ENABLED=true CONTINUUM_MEMORY_MODE=active CONTINUUM_JEV_MODE=active
export CONTINUUM_MEMORY_INDEX_PATH=/sdk-state/index/records.sqlite
export DSH_PROFILE=sdk DSH_PATCHES=/workspace/deploy/evaluation.patch.yml:/sdk-state/deepswe.patch.yml
node deploy/deepswe-memory.mjs render > /sdk-state/deepswe.patch.yml
node apps/cli/lib/bin.js --profile sdk --patch deploy/evaluation.patch.yml --patch /sdk-state/deepswe.patch.yml --dump-config | node deploy/deepswe-memory.mjs verify
```

使用同一环境启动独立 SDK。`verify` 校验长任务开关、分区、索引路径及合成后的五个插件身份和配置结构，并用安装包的配置解析器确认新增选项会拒绝非法值。它不执行来自标准输入的表达式，也不证明运行中的进程已加载新版本。打包前先用 TypeScript 编译当前源码，打包器读取的是 `lib/types`，不能沿用旧的编译结果。合成失败、环境未启用、插件版本或预算字段不符时不投题。首题须再核实际工作日志、派发引用和召回时钟，检查辅助调用没有挤占交付时间；仅有索引或日志文件不算完成。未选择本覆盖层的普通会话和 LongMemEval 不改变预算。
