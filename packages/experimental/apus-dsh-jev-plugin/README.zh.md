---
description: "为配置方案加入可配置 Reflex 决策服务与类型化 System One 提供方的 bundle。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-apus-dsh-jev-plugin

[English](README.md) | 中文

## 概述

这个可选配置方案 bundle 加入 Reflex 决策服务。其 `jev` 行在用户 profile 补丁下方提供部署默认值，保存的模型设置因此对新请求生效。System3 部署在 web profile 中准备该 bundle，标准 profile 不包含它。消费者提交类型化问题，并保留数据共享和行动选择的最终权限。

## 目录

- [使用方式](#use-this-package)
- [实现说明](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与后续工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用方式

### 加入配置方案层

正式 System3 服务在启动 web profile 前运行 [prepare-profile.mjs](../../../deploy/system3/prepare-profile.mjs)。准备步骤只加入一次此 bundle，并保留既有用户补丁。[cordis.patch.yml](cordis.patch.yml) 提供 `jev` 行；profile 编辑覆盖这些默认值，无需改动 bundle。密钥保存在 Harness 凭据存储或 `apiKeyEnv` 引用的启动环境中。

传输使用 `@typesafe-ai/sdk` 0.6.0，禁用自动重试及 SDK 日志。`protocol: openjev` 发送配置的 effort，`protocol: typesafe` 不发送该扩展。`protocol: chat-completions` 绕过该 SDK：每个问题发一个带 `logprobs` 的 chat 请求，再从模型自己的 token 概率里读裁决——`noul` 取最后一个 `yes`／`no` token，`choice` 取最后一个选项字母，并按末步给出的候选概率归一。回答中没有裁决时按 `invalid-response` 失败，而不是记 0 分，因为 0 会让模型从未判过的候选进入排序。端点可使用 API 根地址或 `/v1` 前缀。超时覆盖凭据解析与响应接收；取消后迟到的凭据不会触发网络调用。网络响应体在交给 SDK 前完整读取，取消保持当前调用的失败，不产生脱离请求的拒绝。state 接受文本、对象、数组和 null。

内置 `openjev` 提供方可通过 `ctx.jev.scoreNoulBatch({ model, state, questions }, signal)` 一次发送 1～400 道二元问题。调用前须授权目标服务和文本。完整请求体最多 131,072 字节，普通决策的拆分设置不影响本调用。网关须支持整批数量，按题号返回 `noul` 及正的 `yes`、`no` 类别概率。客户端按题号还原顺序，同时检查模型、概率一致性与词元用量。缺项或不一致时拒绝整批，不重试。这不是词表原始概率。

只有内置 `openjev` 提供方开启 `strictStructuredDecision` 时，`ctx.jev.nativeNoulParity` 才为真。此时普通请求和原生请求都不发送 `effort`。批量判断证据标签前，调用方还要分别通过 `sessionScheduling` 和 `fitsNoulBatch` 确认会话调度与输入容量。

内置 `openjev` 提供方的 `ctx.jev.scoreChoiceBatch` 用一个名额发送一份选择题请求，不受普通决策的 `questionsPerRequest` 拆组设置影响。调用方可先用 `fitsChoiceBatch` 检查输入预算。按问题和选项 ID 校验完整概率分布，保留选项概率和整批用量。该评分接口要求每项概率大于零，以便计算对数比；模型不符、缺分或用量无效时拒绝整批。普通 `decide()` 的单选语义不变。

`ctx.jev.scorePositions({ instruction, prefill, count }, signal)` 是内置 `chat-completions` 提供方的可选内部方法。调用前须确认目标服务和发送的文本均已获准。助手预填文本须按评分顺序包含 1～400 个 ` Answer: No` 标记，指令中不得包含该标记。一次调用占用一个排队名额，只发送一次带 `vllm_xargs.jev_score_v1` 的请求，不发送 `prompt_logprobs`。客户端将完整请求体限制在 131,072 字节以内，网关须在分词后执行 16,384 词元上限。`jev_scores` 按从零开始的位置返回 ` Yes` 和 ` No` 的原始自然对数概率，不代表已校准的类别判断。调用失败或响应不完整时抛错，不拆单、不重试。普通 `decide()` 不使用此扩展。

<a id="configure-the-gateway"></a>
### 配置 gateway

设置 `JEV_ENDPOINT` 和 `JEV_MODEL` 为自己的服务地址和模型。值会去除首尾空白；profile 最终生效的两个字段均未设置或为空时，服务仍提供设置和显式连接测试，但没有已配置的提供方，也不会自动发送网络请求。只配置一个字段或地址非法时启动失败。bundle 使用 `high` 强度和 15 秒超时。旧版仅覆盖 config 的用户 profile 无需环境变量仍会启用；显式 `disabled: true` 优先。也可以通过下方 profile 补丁显式启用并覆盖配置。

`JEV_API_KEY_ENV` 显式指定凭据引用；否则非空的 `JEV_API_KEY` 自动绑定同名引用。两者均未设置时使用匿名端点。已声明但缺失的凭据会在 HTTP 发送前导致决策失败，不要填入假密钥。环境表达式在启动时求值。

```yaml
- id: jev
  disabled: false
  config:
    endpoint: http://127.0.0.1:30135
    model: APUS-OpenJev-v1-9B-5949
    effort: low
    timeoutMs: 30000
    apiKeyEnv: APUS_JEV_API_KEY
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `enabled` | `true` | 是否运行 Reflex 判定。为 `false` 时，解析或发送判定会抛出 `JevDisabledError`（与未配置提供方相同的 `JevConfigurationError`），不会向网关发送任何请求；System3 的前置判定直接跳过且不留记录，其他判定记录 `provider-unavailable` 并保持原生路径，Continuum 排序在各模式下都保持基线顺序。提供方元数据仍会列出。“设置 → Reflex 配置”将其显示为立即保存的开关；更改对下一次判定生效。`isEnabled()` 读取该值，每次变化都会触发 `jev/enabled`，供 Jev 配置项以外的依赖方监听。`isReady(providerId?)` 同步且无副作用：Reflex 关闭或所解析提供方的可选 `ready()` 返回 false 时为 false，其余情况为 true，包括没有 `ready()` 的提供方以及未配置或未注册的提供方（其失败仍由 `decide()` 报告）；可选的使用方据此跳过判定，而不记录失败 |
| `endpoint` | 空 | HTTP gateway 根 URL 或 `/v1` URL；执行决策前须与 `model` 一同配置 |
| `model` | 空 | 发给 gateway 的模型 id；执行决策前须与 `endpoint` 一同配置 |
| `protocol` | `openjev` | 决策协议：OpenJev（`openjev`）、Typesafe（`typesafe`），或面向任意 OpenAI 兼容端点的 `chat-completions`。后者把每个问题写成文字提问——`noul` 问是非，`choice` 为每个选项给出一个字母——并从 `logprobs` 读取答案 token 的概率；`score` 没有这种问法，会被拒绝 |
| `effort` | `low` | OpenJev 推理 effort：`low` 或 `high`；Typesafe 不发送该扩展 |
| `timeoutMs` | `30000` | 每组发出后适用的服务超时，单位为毫秒。使用 `chat-completions` 时，同组问题依次请求，共用一次计时。调用方的取消信号也覆盖排队时间。 |
| `maxConcurrentRequests` | `48`（保护模式下为 `4`） | 同一实例共用在途名额。有界默认值让持续原生评分并发低于服务端预占重算阈值；显式配置可覆盖。 |
| `maxQueuedRequests` | 在途名额上限的 16 倍 | 限制等待中的请求组数，不含已发出的请求。设为正整数会启用有界调度。等待组数或队列字节任一超限即返回 `rate-limited`。 |
| `maxQueuedBytes` | 在途字节预算的 16 倍，未设在途预算时为 1 MiB | 单独限制队列中预留的输入字节。取得执行名额或取消后归还等待额度。 |
| `maxOnlineBurst` | `4` | 后台有符合条件的请求时，在线请求连续获准次数不超过此值。回放与索引分类按后台优先级排队，普通主题判断、片段判断及其各个拆分请求都保留所属会话和后台优先级，各优先级内按会话轮转。 |
| `maxConcurrentPerSession` | 不设置 | 按本地会话分别排队。每次给一个会话放行一份请求，再轮到其他会话。每个会话的上限和所有会话共用的上限同时生效。 |
| `maxInputTokens` | 不设置 | D3 文本请求的单次预留上限。按完整请求体字节、每个问题重复的状态和每问 256 个额外词元估算，非精确分词；不用于多模态输入。 |
| `maxBatchTokens` | 不设置 | 同一 Jev 实例在途请求的预留总和上限。与 `maxInputTokens` 一起设置，启用 `strictStructuredDecision`。上限不得超过 131,072；每份请求最多 64 问。服务端仍会为每问独立编码。 |
| `maxRequestBytes` | 保护模式下为 `32768` | 按内置提供方实际序列化的 UTF-8 请求体计量，包括问题、模型名、封装和转义。超过上限时在本地拒绝，不触发网关故障保护。不设此项时，默认值不超过在途总上限。 |
| `maxInFlightBytes` | 保护模式下为 `65536` | 同一实例的内置决策和批量评分共用输入预算。按单次请求计量；旧聊天协议逐问串行，按组内最大请求预留。字节数不是模型词元数或显存用量。 |
| `strictStructuredDecision` | `false` | 严格的原生网关只接收模型、状态和问题，不传 `effort`。除完整请求体外，在途预算还为第二个及后续问题各预留一份共享状态的 UTF-8 字节数。该预留不等于服务端实际词元数。 |
| `stopOnProviderFailure` | `false` | 启用此项或指定任一字节限制时，应用表中的保护模式默认上限。只有启用此项时，首次网关报错或响应无效后才会拦截排队及后续的内置决策、批量评分和预热，直到重新加载插件。已发出的请求仍可完成。提供方自身超时或调用方主动取消只结束本次操作。 |
| `apiKeyEnv` | 无 | 每次请求解析的凭据引用 |
| `keepAliveMs` | 无 | 专用直连连接空闲后保留复用的时长；省略时使用进程级传输。经已配置 HTTP 代理的请求始终使用代理的传输 |
| `http2` | `false` | 在专用连接上协商 HTTP/2；需要 `keepAliveMs` |
| `resetAfterFailures` | 无 | 连续这么多次请求没有响应后销毁专用连接池，下一次请求打开新连接；HTTP/2 下所有请求共用一条连接，否则一条卡住的连接会让之后的每次判定都失败。需要 `keepAliveMs`；省略时从不重建连接池 |
| `questionsPerRequest` | 无 | 每组最多包含的问题数（1–16）。各组使用相同的输入状态，在配置的上限内并行请求，按原顺序合并回答。任一组失败会取消其他组，整次判定失败。`chat-completions` 仍为每个问题单独发送一次 HTTP 请求。省略时整次判定不拆组。 |
| `chatTemplateKwargs` | 不设置 | 每次 `chat-completions` 请求都原样作为 `chat_template_kwargs` 发送的 chat template 开关。要求一个裁决词的推理模型会先花预算思考：在同一网关，同一判定开启思考时输出 330 个 token、4.9 秒，设 `enable_thinking: false` 后为 2 个 token、0.17 秒。调用方的期限短于思考时间时永远拿不到判定，因此能关闭思考的部署在这里设置。这些开关属于模型自身，依赖前先确认所服务的 chat template 接受它们 |
| `providerId` | `system-one` | 内置 provider 的 registry id；请求未指定 provider 且未设置 `defaultProviderId` 时选用 |
| `defaultProviderId` | 不设置 | 请求未指定 provider 时选用的 id，例如由其他插件注册的本机 Reflex 引擎（`@deepseek-ai/dsh-experimental-reflex-local`）。修改后下一次判断即切换，不重命名、不重载内置 provider；`enabled: false` 仍会停止所有 provider |

endpoint 可以是本地 SSH tunnel 或受控服务 URL。配置 URL 不以 `/v1` 结尾时，provider 会补上 `/v1/systemone`；只有 `apiKeyEnv` 解析出值时才会发送 Bearer credential。

启用 `DSH_HISTORY_DIAGNOSTICS=1` 后，`DSH_HISTORY_DIAG_JEV` 按调度组记录本地等待、获准后到首次调用传输、获取响应头、读完响应至校验结算的耗时（毫秒），以及队列与在途预留量。`httpInFlightAtSend` 是本组每次发出请求时观测到的本服务实例最大在途请求数。`httpInFlight` 是本组结算时仍未读完响应体的请求数，不计本地已失败或已取消的传输。`httpRequests` 和 `httpResponses` 只计内置推理传输的实际调用与收到的响应头，不代表网关已经接受或模型已编码。`responseMs` 是首次调用至最后一份响应体读完的经过时间，不能与响应头耗时相加。用量仅取服务端返回值；缺失、无完整响应或未提供 `usage.encoded_sequences` 时，相应计数为 `null`。取消排队不算发送。日志不含地址、凭据、会话标识或问题正文。

### 提交类型化问题

Consumer 提供 state 和完整候选集合。此示例假定 Jev 服务已挂载。

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'

declare const ctx: Context

const outcome = await ctx.jev.decide({
  state: { scene: 'route-admission', fact: 'local-first' },
  questions: {
    route: {
      type: 'choice',
      instructions: 'Choose one supplied candidate.',
      criteria: { keep_local: 'Keep local execution', escalate: 'Escalate to remote' },
    },
  },
})
```

默认提供方尚未配置时，解析或执行请求会在读取凭据或发送 HTTP 前抛出配置错误；请求中显式指定模型也不能绕过此要求。此状态下 `warm` 返回 false。`kind: 'unknown'` 会对 transport、timeout、HTTP、credential 和响应校验错误执行 fail-open。调用方继续以确定性的 System3 策略为权威，并可以记录返回的 failure，而不会暴露请求或响应文本。

`providerInfo(providerId?)` 不做 I/O，返回请求将使用的 provider 的元数据（省略 id 时为默认 provider）；Reflex 关闭、该 provider 未配置或未注册时返回 undefined。provider 可以声明 `executionDomain`：请求状态不离开本机时为 `local`（例如本机 Reflex 引擎），否则为 `network`。内置网关 provider 不声明执行域，因为其 URL 可能是通往其他主机的 tunnel；System3 等调用方此时使用自己的部署默认值。

-----

<a id="understand-the-implementation"></a>
## 实现说明

<details>
<summary>实现内部细节——点击展开</summary>

`ctx.jev` 是服务定义和 provider registry。`SystemOneProvider` 是首个 provider 实现，会根据请求中的完整问题集合校验响应，包括候选 key、概率总和、confidence、score 期望值和 usage 计数。网络 I/O 之前会解析 provider，并在返回的 `JevSpec` 中固定生效模型。 缺少部署配置或 provider 未注册时抛出 `JevConfigurationError`；调用方不能将配置错误当成模型不确定性。

本包不拥有 AgentLoop，不选择 LLM 生成路由，不编辑 prompt，不授权 tool，也不持久化 Session receipt。System3 consumer 必须决定调用时机，应用隐私策略并持久化可重放的 receipt。这样 Jev 请求保持显式，provider 也可以替换。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | Provider registry 与 fail-open 决策服务 |
| [`src/client.ts`](src/client.ts) | 凭据解析与 System One HTTP transport |
| [`src/protocol.ts`](src/protocol.ts) | Wire 请求和响应校验 |
| — | 不发布 runtime invariant companion：registry 是唯一的 provider 观察来源，每次 HTTP 操作自行校验响应。 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

以下文档说明 consumer 与部署职责。

- [System3](../system3/README.zh.md)——确定性策略与 Session 决策 receipt。
- [LLM adapter](../../llm/llm-pi-ai/README.zh.md)——通过 OpenAI-compatible gateway 发送生成请求。
- [模型服务 profile](../../../docs/feat-system3-foundation/model-chain.zh.md)——显式的源码 checkout overlay 与凭据引用。

-----

## Reflex 配置

本包也提供标准 profile bundle，承载可编辑的 Reflex 默认值。APUS 部署将该 bundle 放在用户 profile 之下；命令行 overlay 不得重复声明 `jev` 条目，否则配置覆盖机制会按设计拒绝持久化编辑。

表单 schema 只包含可序列化的数据；服务在初次加载和所属 `internal/config` 更新流程中校验地址。非法地址在 profile 写入前被拒绝。

`jev` Loader 条目将服务地址、模型、决策强度、超时、协议和凭据引用作为 volatile 设置提供。“Reflex 配置”专用页面将服务显示为 Reflex，提供 APUS Reflex 限时免费端点或自定义参数，通过 ConfigForms 编辑条目，通过 Credentials 保存 API Key；新请求读取已提交的值，执行中的请求保留已解析的提供方配置。连接池参数由部署管理。

`reflex` Remote 命名空间提供 `readStatus` 和 `testConnection`。OpenJev 连接测试先检查 `/health`，再鉴权访问 `/v1/models` 并确认所选模型，再向 `/v1/systemone` 发送不含用户内容的固定是非判断。Typesafe 跳过 `/health`，检查模型列表后发送不带 effort 扩展的相同判断。测试使用草稿所选协议，接受未保存的配置和可选临时密钥，不持久化它们，只返回脱敏错误类别与耗时，也不会把任务能力标记为已验收。运行时模块通过 `registerCapability` 注册能力状态读取器，并负责释放注册；已安装但被产品开关关闭的能力，其读取器报告 `suspended: true`。

`ReflexCapabilityId` 标识三个能力所有者；`ReflexCapabilityState` 包含安装、启用、实际执行结果及只读部署参数。`ReflexStatus` 汇集这些状态与已配置提供方；首次配置前或清空两个字段后，`provider` 为 `null`。`ReflexConnectionInput` 描述未保存候选及可选临时密钥；`ReflexConnectionResult` 报告测试阶段、脱敏状态及耗时。

目标相关性监督单独报告 `semanticSupervision.enabled` 状态。只有监督模块已安装、处于 active 模式、显式配置语义证据且当前工作区数据策略允许时才启用。该子能力未启用时，操作指纹监督仍可启用；两种状态均不代表已验证执行效果。

<a id="model-experience"></a>
**派发结果不确定时。** `stopOnUncertainDispatch` 默认关闭。开启后同时启用 `stopOnProviderFailure`，已派发的请求超时或响应无效时，停止向本实例的内置网关新增投递。不会取消无关工作，也不控制其他提供方实例。本地拒绝过大请求或调用方主动撤销本身不触发停发。确认恢复并取得授权后才能重新加载，不通过其他入口重试。

## 模型体验

### 类型化 decision sidecar

#### What the model sees

本包不会自动向主 LLM prompt 添加内容。Jev 只接收 consumer 提供的 JSON `state` 和问题。

#### Token effect

Jev 使用自己的 provider 请求，不改变主 LLM 请求的 token budget。Consumer 应发送有界 state 或 evidence 引用，而不是原始敏感文本。

#### KV Cache effect

主生成路由不受影响。Jev gateway 可以有自己的 cache 行为。

## 已知限制与后续工作

<a id="known-limitations-and-deferred-work"></a>

以下限制界定本包当前的职责范围。

- 本包没有自动 AgentLoop hook 或 Session 事件；consumer 负责调用时机、隐私准入与持久化 receipt。
- 内置 provider 当前面向 `/v1/systemone`，不是 OpenAI-compatible 的 `llm-pi-ai` route。
- RunPod gateway 的 `30135` 面向同机进程或受控 tunnel，不应直接公开。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文——点击展开</summary>

无。

</details>
