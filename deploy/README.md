# LongMemEval v7 开启臂配置

[长记忆评测配置](longmemeval-v7.patch.yml)用于已经启用记忆和即时决策的评测实例。它按插件 ID 替换 Jev 服务、检索工作进程、会话记忆和 Jev 选证器的完整配置，不创建 Web 服务、不注册工具，也不配置回调。不要加载到关闭臂或日常聊天服务。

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
