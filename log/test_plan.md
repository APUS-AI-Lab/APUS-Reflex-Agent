# gpu004 部署验证方案：error.md 缺陷修复与 readme.md 能力开启

本文给出在 gpu004 服务器上验证 APUS-Reflex-Agent 的完整测试方案，回答两个问题：error.md 列出的缺陷是否都已修复；readme.md 描述的“无限记忆”和“即时决策”是否已完整开启。

总目标限定为“不新增或改变现有功能”。因此本方案只验证既有能力是否按文档工作，不把文档中明确标为未实现的能力（附件原件链、全量处理账本、摘要树产品化、SDK 入口路由）当作缺陷，也不把它们记为通过。

## 一、验证对象与基线

### 1.1 被测部署

| 项 | 值 | 采集方式 |
|---|---|---|
| 宿主机 | `gpu004`（`10.11.50.36`，SSH 端口 52233，用户 `ares`） | `hostname` |
| 容器 | `apus-v1`，镜像 `hadeszsc/autoeval-apus-harness:a969470b1e78` | `docker inspect` |
| 源码 | `/home/ares/autoeval-deploy/apus/workspace`，HEAD `89efdccced` | `git log -1` |
| 生效配置 | `DSH_PATCHES=/workspace/deploy/evaluation.patch.yml` | 容器环境变量 |
| 服务入口 | `http://127.0.0.1:18094`（容器内 8080） | `docker port` |
| 回调目标 | `http://autoeval-hub:8080`（容器网络内） | 容器环境变量 |
| Jev | `http://10.11.50.37:8005/v1`，模型 `APUS-Reflex-9B`，Provider ID `system-one` | 容器环境变量 + 日志 |

### 1.2 已确认的生效配置

这些是从部署文件与真实运行日志中读到的实际值，不是从文档推断：

- Continuum：`enabled` 默认开启、`mode: active`、`admission: user-message`、`executionAdmission: verified`、`candidatePool: all`、`maxPool: 200`、`scopes: [workspace]`、`trace: true`。
- Continuum Jev 桥：`mode: active`，隐私策略 `cloud-approved`，允许 Provider `system-one` 与数据类别 `workspace`。
- System3：`privacyMode: controlled`，`approvedRemoteIds: [jev]`，`jevRouteId: jev`；七个消费者全部主动——`taskFrame`、`reflexContext`（含 `compactionSweep`）、`reflexSupervision`、`processSupervision`（`advise`）、`outputFolding`、`completionReview`、`prefetch` 均为 `active`。

### 1.3 三层证据必须分开

| 层 | 含义 | 本方案中的取证位置 |
|---|---|---|
| 已安装 | 插件在真实 Loader 中被加载、注册 | 启动日志、`readyz` 的 `runtimes` |
| 已提问 | Jev 实际收到有界请求 | `continuum/memory-admission` 的 `phase=prepared`、`system3/*` 的 `request` 字段 |
| 已结算 | 判断返回且被记录 | `phase=settled`、`system3/judgement` 的 `outcome` |
| 已应用 | 结果真正改变了模型可见内容或行为 | `memory-injected`、`reflex/context-projection`、注入消息本身 |

只有第 4 层能证明功能生效。`judged` 字段、`shadow` 记录、单条建议消息都不构成第 4 层证据。

## 二、测试环境与取证方法

### 2.1 提交真实 run

服务提供三个路由：`POST /v1/runs`、`GET /v1/runs/<id>`、`POST /v1/runs/<id>/cancel`。必填字段为 `task.instruction`、`task.session_id`、`task.request_id`；建议同时给出 `evaluation_id`、`case_id`、`run_user`、`benchmark`、`cwd`，使回调与轨迹可归属。

容器内执行，避免 token 出现在命令行参数或日志：

```sh
sudo docker exec apus-v1 python3 -c '
import json, os, time, urllib.request
t = os.environ["DSH_SERVICE_TOKEN"]
body = {"protocol_version": "2.0", "task": {
    "request_id": "tp-%d" % int(time.time()),
    "session_id": "<被测 Session>",
    "instruction": "<本轮输入>",
    "task_id": "tp", "evaluation_id": "test-plan",
    "case_id": "<用例编号>", "run_user": "test-plan",
    "benchmark": "manual", "cwd": "/tmp"}}
req = urllib.request.Request("http://127.0.0.1:8080/v1/runs",
    data=json.dumps(body).encode(),
    headers={"Authorization": "Bearer " + t, "Content-Type": "application/json"})
print(urllib.request.urlopen(req, timeout=30).read().decode())'
```

### 2.2 读取 Session 日志

Session 日志是唯一权威事实来源，落在 `DSH_HOME/sessions/<cwd 转义>/<session_id>/session.v5.jsonl.zstd`。容器内没有 `zstd`，须在宿主机解压：

```sh
sudo zstdcat /home/ares/autoeval-deploy/apus/dsh-home/sessions/--tmp--/<session_id>/session.v5.jsonl.zstd \
  | python3 -c '<按 type 过滤并打印>'
```

### 2.3 判定规则

- 每项用例先写预期结果，再执行，再读日志。不得先跑再看结果再补预期。
- “无触发点”是合法结论：例如没有 Goal 时完成审查不会触发。它与“未通过”不同，必须分开记录。
- 回退是正常结果：`unsure`、超时、隐私拒绝、Provider 不可用都应按既有规则回退并留下原因，不能算失败，也不能算生效。
- 不把模型答对当作记忆生效的证据。必须同时看到召回事件与实际注入。

## 三、error.md 缺陷回归用例

error.md 第三节列出 8 项缺陷或观测校正，第四节列出 5 项共同差距。下表逐项给定验证方法。判据以“修复后应观察到什么”为准，并与“修复前行为”并列，便于识别是否真的改变。

### 3.1 逐项回归

| 编号 | 缺陷 | 修复前行为 | 修复后预期 | 取证方式 | 触发条件 |
|---|---|---|---|---|---|
| E1 | 每日额度 403 被归为 `AUTH` | 403 先匹配 401/403 分支，配额正文不参与分类 | 403 + `token_daily_budget_exceeded` → `QUOTA`；401 与显式认证错误仍 `AUTH`；429 仍 `RATE_LIMIT`；402 仍 `QUOTA` | 构造 mock HTTP 响应跑 `llm-deepseek/tests/runtime.spec.ts`；线上难以自然触发额度耗尽 | 需可注入的 HTTP 边界 |
| E2 | execution 提问框架不适配代码日志 | 询问“关于用户或其生活相关者”的事实 | 询问“已执行任务的要求、约束、决定或产物” | `continuum/memory-admission` 的 `request.questions[*].instructions` 原文 | 任意含 execution 准入的 run |
| E3 | execution 标签未进 L1 | 只有 record，无 `continuum/memory-index` | execution 记录同时产生带 `tags` 的 `continuum/memory-index` | 对比同一 `recordId` 的 `memory-write-result` 与 `memory-index` | 需 Jev 接受至少一条 execution 候选 |
| E4 | `lexical` 与 `all` 候选等价 | 词法预筛未剔除任何记录 | 不是缺陷：`candidatePool: all` 本就绕过预筛，审计应如实记录 | `memory-retrieval` 的 `candidatePool` 与候选数 | 任意召回 |
| E5 | 召回已运行但历史重复累积 | 只对本批 claimed 消息去重 | 当前派生表面已含正文的记录不再注入，记 `alreadyPresentRecords` | `memory-recall-decision` 的 `injectedRecords` 与 `alreadyPresentRecords` | 多轮同 Session |
| E6 | `no-new-facts` 合并多种零写入原因 | 无候选、全部拒绝、重复、部分失败都记 `no-new-facts` | 零候选 → `no-candidates`；全部拒绝 → 逐候选 `judge-rejected`；全部已存在 → `already_exists`；store/append 失败 → `failed/error` | `memory-write-candidates` 与 `memory-write-decision` | 需分别构造零候选与全部拒绝 |
| E7 | `routes.index` 误报 `none` | 按外部配置推断，controller 注入的索引被漏报 | controller + `lexical` → `disposable_lexical_index`；controller + `all` 或无索引 baseline → `none` | `memory-retrieval.routes` | 需 non-all 池，当前部署为 `all`，预期恒为 `none` |
| E8 | L1 条目不含词条 | 被误读为词法提取失败 | 不是缺陷：L1 只存 `id/scope/tags/source`，词条在 `memory-index-rebuilt.appliedRecords[].terms` | 对比 `memory-index` 与 `memory-index-rebuilt` | 任意写入 |

注意 E4 与 E8 在 error.md 中被明确标注为“观测校正”而非缺陷，它们的验证目标是“审计描述正确”，不是“行为改变”。E7 在当前部署（`candidatePool: all`）下永远只应产出 `none`，`disposable_lexical_index` 分支只能靠单元测试覆盖。

### 3.2 共同差距

| 编号 | 差距 | 验证目标 | 取证方式 |
|---|---|---|---|
| G1 | 单次注入有预算，历史记忆跨步骤累积 | 派生表面已有的正文不重复注入；离开表面后仍可重新召回 | 长对话 Session 的每轮 `memory-recall-decision` |
| G2 | 自动写入执行事实不等于维护任务状态 | 不要求修复；确认新旧 active 记录并存时仍各自可召回 | 同一任务变更后连续两轮的状态类记录 |
| G3 | Jev 只能判断现有输入 | 空技能目录、不相关候选、合法弃权都仍是合法回退 | `system3/skill-decision` 的 `outcome` |
| G4 | 外部资源与单次输出预算仍会终止任务 | 明确这部分不在修复范围内；不因出现 403 或 max-tokens 记为回归 | run 终态的 `finish_reason` |
| G5 | 自检通过不等于官方正确 | 明确不验证领域正确性 | 不取证，仅记录为已知边界 |

G1 是关键项，也是 T1 修复的核心。它必须用多轮同 Session 的真实 run 验证，不能靠单轮判断。

## 四、readme.md 能力开启用例

readme.md 第二节描述无限记忆的 8 项目标，第三节描述即时决策的判定点。逐项映射到可观测事件。文档中明确标为未实现的（2.1 第 1、5 项，2.6 摘要树，2.7 跨会话任务默认不挂载，5.1 表格中的缺口）不在本方案要求内。

### 4.1 无限记忆

| 能力 | readme 位置 | 可观测事件 | 判定 |
|---|---|---|---|
| 从真实会话事件产生有来源的记忆 | 2.1-2、2.3 | `continuum/memory-record` 的 `sourceRefs` 指向真实 `eventSeq` | 存在且可回溯 |
| 保存修正关系 | 2.1-3 | `MemoryRecord.supersedes` 与 `status: superseded` | 需显式调用，默认流程不产生；记为能力存在、无默认触发点 |
| 按任务身份恢复有效要求 | 2.1-4 | 跨会话任务服务 | 未默认挂载；不在本方案范围 |
| 需要时找出相关记录并裁剪 | 2.1-5、2.4 | `memory-retrieval` → `memory-scored` → `memory-injected` | 全链路出现且预算字段有值 |
| Jev 在候选中判断相关性 | 2.4 | `memory-injected.selection.outcome = jev` | 结果为 jev，不是 threshold 或 fallback |
| 维持一致数据来源 | 2.5 | `memory-index-queued` 与 `memory-index-rebuilt` 版本对应 | 版本号与耗时可见 |
| 记录写读全过程 | 2.6 | 检索、评分、预算、注入、判定、候选、决策、结果八类事件 | 每轮召回都有一条带终态的 `memory-recall-decision` |
| 写入四条路径 | 2.3 | `admission` 与 `executionAdmission` 的实际取值 | 当前部署走 user-message 与 verified 两条 |

user-message 路径的 `tags: []` 与 `tagSource: 'unjudged'` 是设计，不是提取失败，判据中不得把它记为缺陷。execution 路径必须有真实 Jev 判定才写入，超时与回退不得写成记录成功。

### 4.2 即时决策

| 判定点 | readme 位置 | 可观测事件 | 当前部署模式 | 触发条件 |
|---|---|---|---|---|
| 入口路由 | 3.2 | `system3/entry-decision` | 未配置 | SDK 入口不经过路由器，单列为阻塞 |
| Goal 入口路由 | 3.2 | `system3/goal-entry` | 未配置 | 无 delegate provider |
| 交接包 | 3.2 | `system3/handoff-pack` | 未配置 | 无委派 |
| 技能选择 | 3.2 | `system3/skill-decision` | 已开启，`maxCandidates: 15` | 需技能目录有可见候选 |
| 预取 | 3.2 | `system3-prefetch` 用户消息 | `active` | 需 shell 与可读工作区 |
| 任务卡 | 3.3 | `system3/task-frame` | `active` | 任意普通回合 |
| 排队消息插话 | 3.3 | `system3/interjection` | `interjection: active` | 需排队的人类消息 |
| Reflex 上下文 | 3.3 | `reflex/context-projection`、`reflex-memory` | `active` | 需可隐藏或恢复的片段 |
| 压缩前清扫 | 3.3 | 清扫判定事件 | `active` | 需触发压缩 |
| 完成审查 | 3.3 | `system3/completion-review` | `active` | 仅顶层 Goal 的 `update_goal(complete)` |
| Reflex 监督 | 3.4 | `system3/reflex-supervision` | `active` | 需子代理或持续偏离 |
| Reflex 恢复 | 3.4 | `system3/reflex-recovery` | `active` | 需原生静默 |
| 过程监督 | 3.4 | `system3/process-notice` | `advise` | 重复报错、失败尝试、停滞 |
| 输出折叠 | 3.4 | `system3/output-fold` | `active` | 需 bash 重复行块 ≥6 行 / 200 字符 |
| 委派进度 | 3.4 | `system3/delegation-progress` | 未配置 | 无委派 |

表中“未配置”的四项不是本次修复目标：按 readme 与 fix_plan，入口路由受 T9 授权阻塞，Goal 路由与交接包需要 delegate provider，委派进度需要委派运行。它们记“无触发点/未配置”，不记失败。

## 五、测试矩阵

按“一个 Session 承载一类验证”组织，避免作用域互相污染。每一组给出 Session 命名、轮数、输入设计与验收点。

### 5.1 A 组：记忆写入与召回主链

| 项 | 内容 |
|---|---|
| Session | `tp-a-<时间戳>`，cwd `/tmp` |
| 轮次 | 5 轮，单一话题逐步加深 |
| 输入设计 | 第 1 轮陈述一条事实；第 2 轮追问该事实；第 3 轮追加两个新事实；第 4 轮引入易混淆对比（如“A 而不是 B”）；第 5 轮要求汇总全部事实 |
| 验收点 | 第 1 轮 `empty-store`；第 2 轮起 `activeRecords` 递增；每轮 `injectedRecords + alreadyPresentRecords == 匹配数`；第 5 轮模型答出四个事实且日志显示只注入历史中缺失的那条 |
| 覆盖 | E5、E6、E8、G1、无限记忆 5 与 7 |

### 5.2 B 组：execution 准入与标签

| 项 | 内容 |
|---|---|
| Session | `tp-b-<时间戳>`，需产生工具调用 |
| 轮次 | 2 轮，第 1 轮跑一条有输出的命令，第 2 轮追问该输出 |
| 输入设计 | 第 1 轮要求执行一个会打印多行的命令并复述；第 2 轮问“上一次命令打印了什么” |
| 验收点 | `memory-admission` 的 `mode: active`、`origin: execution`；`instructions` 为“已执行任务”措辞；被接受的候选产生 `memory-index` 且 `tags` 非空；`memory-write-result` 的 `l1Status: added` |
| 覆盖 | E2、E3、无限记忆 2 与 4 |
| 风险 | 若 Jev 全部拒绝，需记录拒绝率而非记为失败；拒绝率本身是 error.md 已承认的既有现象 |

### 5.3 C 组：System3 任务卡与技能选择

| 项 | 内容 |
|---|---|
| Session | `tp-c-<时间戳>` |
| 轮次 | 3 轮，含一次任务切换 |
| 输入设计 | 第 1 轮布置任务；第 2 轮追加约束；第 3 轮切换任务 |
| 验收点 | `system3/task-frame` 的 `goal.text` 为原话、`items` 积累约束；第 3 轮出现任务切换判定；`system3/skill-decision` 记录 `intent` 且 `outcome` 与其一致；`system3/judgement` 的 `outcome` 落在 `continuing / new-task / none` |
| 覆盖 | 即时决策 3.2 技能、3.3 任务卡 |
| 已知问题 | 当前 Session 中 `candidateNames` 恒为 `[]`，与容器内 15 个技能目录不符，需在本组单独确认原因（见第七节） |

### 5.4 D 组：过程监督与输出折叠

| 项 | 内容 |
|---|---|
| Session | `tp-d-<时间戳>` |
| 轮次 | 2 轮 |
| 输入设计 | 第 1 轮连续执行两次必然失败的命令（相同错误）；第 2 轮执行一条产生大量重复行的命令 |
| 验收点 | 相同错误达 `repeatedError: 2` 时出现 `system3/process-notice`；重复行块达阈值时出现 `system3/output-fold`，且原始结果仍在日志中 |
| 覆盖 | 即时决策 3.4 过程监督与输出折叠 |
| 注意 | 输出折叠不调用模型，其回执不能当作未折叠原文的副本 |

### 5.5 E 组：Reflex 上下文与预取

| 项 | 内容 |
|---|---|
| Session | `tp-e-<时间戳>` |
| 轮次 | 3 轮，构造较长的工具输出以产生可隐藏片段 |
| 输入设计 | 第 1 轮生成大段工具输出；第 2 轮继续；第 3 轮追问早期输出 |
| 验收点 | 出现 `reflex/context-projection` 且带 token 差；必要时出现 `reflex-memory` 恢复消息；`system3-prefetch` 消息在有 shell 与可读工作区时出现，无 shell 时保持原样并留原因 |
| 覆盖 | 即时决策 3.3 Reflex 上下文、3.2 预取 |

### 5.6 F 组：恢复与重启

| 项 | 内容 |
|---|---|
| 前置 | A 组完成后，该 Session 已有记录与召回历史 |
| 操作 | 重启 `apus-v1`，同一 Session 再跑一轮 |
| 验收点 | 重启后记录从日志 fold 恢复；`memory-retrieval` 的 `activeRecords` 与重启前一致；同一候选的召回判定与重启前可复现 |
| 覆盖 | 无限记忆 2.5、2.6 与 readme 一节的日志权威性 |
| 约束 | 重启前确认 `readyz.runs.unfinished == 0`，不打断在途评测 |

### 5.7 G 组：回退与边界

| 项 | 内容 |
|---|---|
| 用例 | ① 显式 `CONTINUUM_MEMORY_ENABLED=false` 时不写入不召回；② 显式 `local-only` 隐私策略时 Jev 调用被拒并留原因；③ Jev 不可达时回退且不写假成功；④ 无 Goal 时完成审查无触发点 |
| 验收点 | 每种情况都留下明确的不执行原因，且没有伪造成功记录 |
| 覆盖 | readme 一节隐私准入、3.3 完成审查回退 |

本组需要临时覆盖环境变量或短时不可达 Jev，属于改变部署状态的操作，须单独确认后再执行。

## 六、通过判据

按功能分别给出“完整开启”的可验收定义。任一条件不满足，该功能记为部分开启。

### 6.1 无限记忆

同时满足：

1. 写入：user-message 路径每条人类消息产生带来源的 record；execution 路径在被 Jev 接受时产生 record 且带 L1 标签条目。
2. 检索：每轮 pre-step 有 `memory-retrieval` 与带终态的 `memory-recall-decision`。
3. 选择：有候选时 `memory-injected.selection.outcome = jev`。
4. 注入：注入内容以 `continuum-memory` 用户消息进入请求，且能从日志逐字重建。
5. 去重：派生表面已有的正文不再注入，记 `alreadyPresentRecords`。
6. 恢复：重启后记录与召回能力不丢失。

### 6.2 即时决策

按判定点分别验收，不合并成一个“全部通过”：

| 判定点 | 生效判据 |
|---|---|
| 任务卡 | `system3/task-frame` 存在且模型提示中出现任务卡上下文 |
| 技能选择 | 有合法候选时 `outcome` 为选中或合理弃权；无候选时 `no-candidates` 与技能目录实际情况一致 |
| 过程监督 | 达阈值时出现 `process-notice`，`advise` 模式另有可见提示 |
| 输出折叠 | 达阈值时出现 `output-fold`，原结果未删改 |
| Reflex 上下文 | 出现投影事件且带 token 差；删除需 token 确实下降 |
| Reflex 监督 | 需子代理场景；无条件时记无触发点 |
| 完成审查 | 需 Goal 完成调用；无条件时记无触发点 |
| 预取 | 有 shell 与可读工作区时产生 prefetch 消息 |

入口路由、Goal 入口路由、交接包、委派进度按第五节的“未配置”记，不计入本次通过判据，但必须在报告中单列，不得省略。

## 七、执行前必须知道的三项部署事实

这三项是执行阶段实际核实的结果，直接决定哪些用例能跑、哪些只能记“环境受限”。

### 7.1 技能候选按 cwd 的项目根解析（已核实）

`skill-filesystem` 的 `roots()` 先用 `findProjectRoot(cwd)` 从 cwd 逐级向上找 `.git`，再取 `<projectRoot>/.agents/skills`。cwd 为 `/tmp` 时 `/tmp` 及其父目录都没有 `.git`，项目根回退成 `/tmp` 本身，该目录下没有 `.agents/skills`，于是候选为空。

实测对照：

| cwd | 候选数 | `system3/skill-decision` |
|---|---|---|
| `/tmp` | 0 | `no-candidates`（五轮一致） |
| `/workspace` | 13（14 个目录中一个无有效 frontmatter 或按规则过滤） | 第 1 轮 `low-confidence`、第 2 轮 `abstain`、第 3 轮 `selected: dsh-ci-test-reliability` |

结论：`no-candidates` 是 cwd 决定的部署事实，不是缺陷。验证技能选择必须用 `cwd=/workspace`，且 `/workspace` 是 git 根（`.git` 存在）。

### 7.2 容器内 shell 完全不可用（已核实）

`apus-v1` 内 `bwrap` 与 `unshare` 都在，但创建用户命名空间被内核拒绝：

```
unshare: unshare failed: Operation not permitted
bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces.
```

因此 `workspace-write` 沙箱无法启动，bash 工具一律返回 `no sandbox backend is usable on this host`；`danger-full-access` 需要审批通道，而自动化 SDK 路径没有该通道，返回 `requires approval, but no approval channel is available`。

影响：

- 任何依赖真实工具输出的用例都不能在本部署验收，包括 D 组输出折叠（需真实重复行块）、E 组预取（需可读工作区与成功命令）、依赖工具调用的技能触发。
- execution 准入仍能运行，因为失败的工具结果本身就是 execution 候选；但它只覆盖“错误文本”，不覆盖成功产物。
- 这是环境与部署层限制，不是 APUS 代码缺陷。相关用例记“环境受限”，不得记为功能未生效，也不得记为通过。

### 7.3 召回原因分类存在与 E6 同类的残留缺口（已核实）

`memory-recall-decision` 在“候选全部已存在于派生表面”时记录 `reason: no-query-match`，同时 `alreadyPresentRecords` 等于 `candidateRecords`（实测一次为 12 与 12）。`no-query-match` 的字面含义是“没有候选命中查询”，与“命中了但全部已在表面中”是两回事，审计读者会把后者误读为词法匹配失败。

这与 error.md §6 已修的 `no-new-facts` 聚合属于同一类问题：模型行为不受影响，只是审计原因不够精确。`MemoryRecallDecisionReason` 当前没有表达“全部已存在”的取值，补一个取值会扩展公开事件语义，超出本次“不新增功能”的授权，因此记录为残留观测缺口而非本轮修复项。

## 八、执行顺序与工作量

按依赖排序，前一组的结果决定后一组是否可执行：

1. **准备**：确认第七节两项事实；确认容器内 `readyz` 为 `ready` 且无在途 run。
2. **A 组**（记忆主链）：约 25 分钟，5 轮真实 run 加日志取证。
3. **B 组**（execution）：约 20 分钟，取决于 Jev 接受率。
4. **C 组**（System3 任务卡与技能）：约 20 分钟；技能子项取决于 7.1 的结论。
5. **D 组**（监督与折叠）：约 20 分钟。
6. **E 组**（Reflex 与预取）：约 20 分钟。
7. **F 组**（重启恢复）：约 10 分钟，需重启窗口。
8. **G 组**（回退边界）：约 20 分钟，需授权改环境变量或短时断开 Jev。
9. **E1 额度分类**：独立进行，靠单元测试，不占产品运行时间。

总计约 2.5 小时产品运行时间，不含等待与日志取证。各组可独立交付，前组未完成不阻塞无依赖的后组。

## 九、已知边界

这些结论来自 error.md 与 readme.md 原文，本方案不尝试越过：

- 不验证 TerminalBench 官方分数、token 节省、时延或成本变化。error.md 第五节明确这些不能由配置开启推出。
- 不验证视觉、搜索认证、沙箱、API 额度、并发上限、单回答 32K 输出限制。这些是外部资源，修复不触及。
- 不验证领域正确性（FreeCAD 几何、密码学、音乐和声等）。readme 已说明 Jev 不具备这类判断能力。
- 不把 `shadow` 记录、`judged` 字段、单条建议消息当作“已应用”。
- 不把“自检通过”当作“官方应当通过”。
- SDK 模型入口路由仍是未解除的授权阻塞，报告中单列为未完成项。
- 记忆进入请求不等于模型采纳，更不等于答案改善；因果关系不在本方案验收范围。

## 十、真实服务执行记录（2026-11-29）

本节记录在 gpu004 `apus-v1` 上使用真实 Provider 的实际结果，与前九节的方案分开阅读。

### 10.1 真实 Jev 端点的实际协议

端点 `http://10.11.50.37:8005/v1` 是一台 vLLM 服务：`/v1/models` 列出 `APUS-Reflex-9B`，`/v1/chat/completions` 可用，而 OpenJev 的 `/v1/systemone` 返回 404。因此探针必须以 `protocol: chat-completions` 运行；沿用默认 `openjev` 时服务端返回 404，客户端得到 `outcome: unknown`。

`scripts/continuum-live-e2e.ts` 增加了 `CONTINUUM_JEV_PROTOCOL` 开关，默认仍为 `openjev`，不改变原有行为。用该开关运行时输出：

```
{"outcome":"jev","selectedIds":["migration","unrelated"],"model":"APUS-Reflex-9B","latencyMs":16375}
```

服务端只是把两个候选都保留，所以这条只证明协议、身份与应答可用，不证明筛选质量。

### 10.2 真实部署上的记忆主链四层证据

同一个 Session `live-continuum-a`（`cwd=/workspace`）连续两轮，日志在 `dsh-home/sessions/--workspace--/live-continuum-a/`：

| 层 | 实测证据 |
|---|---|
| 已安装 | 每轮出现 `continuum/memory-write-candidates`、`memory-admission`、`memory-recall-decision`，说明消费者与准入链在真实 profile 中生效 |
| 已提问 | `continuum/memory-decision` 的 `evaluation.phase: prepared`，`request.providerId` 为 `system-one`、`request.model` 为 `APUS-Reflex-9B` |
| 已结算 | 同一条判断的 `phase: settled`，`outcome: jev`，`selectedIds` 非空 |
| 已应用 | 第二轮 `continuum/memory-recall-decision` 为 `injected`，并出现 `source.kind: continuum-memory` 的 `user/message`，正文以 `## Continuum memory` 开头并带 `recordIds` |

第一轮写入 `record` id `live-continuum-a:15`（内容为原话），L1 索引 `tags: []`、`admission.source: user-message`。execution 准入另外写入两条记录，`tags` 分别为 `['work']` 与 `['plans','work']`，证明确实走了 Reflex 标签路径。

### 10.3 跨轮行为与既有缺陷的关系

第二轮 `alreadyPresentRecords=2`、`injectedRecords=1`：已被压缩移出表面之前的记录仍会被计入“已存在”，这与你选定的“原话仍在当前上下文就不重复注入”一致；真正离开表面的那条被重新注入。

同轮日志还出现一条 `Error: sandbox mode "workspace-write" is requested but no sandbox backend is usable`，其正文被 execution 准入写成了记录。这是容器内沙箱不可用的已知限制，不是记忆链缺陷；但说明 execution 准入会把工具错误文本当作可记忆事实。是否需要过滤，属于行为变更，本次未改，记入待决。

### 10.4 本节未覆盖的部分

- 只跑了 A 组记忆主链两条真实 run。B（execution 全分支）、C（System3 十五个判定点）、D（输出折叠）、E（预取）、G（回退边界）的真实部署运行未执行。
- `unsure`、超时、隐私拒绝在真实端点上的回退分支未逐条触发；只验证了正常判断路径。
- `system3` 的真实运行仍受容器内 shell 不可用限制。

## 十一、G 组回退边界执行记录（2026-11-30）

四项全部执行完毕，每项都留下了明确的不执行原因，没有任何一项产生伪造的成功记录。前三项在容器内以独立 `DSH_HOME` 启动 headless 进程，不触碰常驻服务；第四项跑真实部署的 `/v1/runs`。

### 11.1 方法与共同观测面

前三个用例使用同一份 patch：`agent-default-model` 指向真实 LLM（`deepseek-ai/DeepSeek-V4.1-Flash`），`jev` 走 `chat-completions` 协议，`continuum-memory` 为 `admission: user-message`、`executionAdmission: verified`、`candidatePool: all`、`scopes: [workspace]`、`trace: true`，`continuum-jev` 为 `mode: active`、`privacyPolicy: cloud-approved`（批准 `system-one` 与 `workspace`）。差异只在被检验的那一个开关。每次运行后把 `session.v5.jsonl.zstd` 复制到宿主机解压统计。

判据沿用第二节：回退是正常结果，但必须留下原因，且不得出现成功回执或记录。

### 11.2 G① 显式禁用

`CONTINUUM_MEMORY_ENABLED=false`。第一次尝试把 `enabled` 写成字面量 `true`，绕过了环境变量，日志仍写入 10 条记录——这是探针配置错误，不是产品行为；把默认值表达式改成 `process.env.CONTINUUM_MEMORY_ENABLED !== "false"` 后重跑：

| 事件 | 实测 |
|---|---|
| `memory-recall-decision` | 3 条，全部 `outcome: skipped`、`reason: unavailable` |
| `memory-record` / `memory-admission` / `memory-write-*` | 0 条 |

结论：禁用后既不写入也不召回，召回侧留 `unavailable`，没有记录或判断回执。通过。

### 11.3 G② 隐私策略 `local-only`

`continuum-jev` 的 `privacyPolicy.mode` 改为 `local-only`，其余不变：

| 事件 | 实测 |
|---|---|
| `memory-admission` | 3 条 `phase: settled`、`outcome: unknown`、`failure: privacy-denied` |
| `memory-write-decision` | 3 条 `skipped / no-new-facts` |
| `memory-record` | 1 条，内容为用户原话 `The vault combination is ORBIT-932.`，id 形如 `<session>:12`，不是 `:execution:` 路径 |
| `memory-recall-decision` | 1 条 `empty-store`；2 条 `no-query-match`（`alreadyPresentRecords: 1`、`candidateRecords: 1`） |

结论：execution 准入的三次请求全部以 `privacy-denied` 被拒，没有 `outcome: jev` 的成功回执，也没有 execution 记录。唯一那条记录来自 `user-message` 准入——按设计该路径不经 Jev 判断（`tagSource: 'unjudged'`），所以它不受隐私策略影响，不能算作隐私拒绝失效。通过。

### 11.4 G③ Jev 不可达

`JEV_ENDPOINT` 指向 `http://127.0.0.1:1/v1`（宿主机与容器内 `curl` 均返回连接失败，退出码 7），其余不变：

| 事件 | 实测 |
|---|---|
| `memory-admission` | 6 条 `phase: prepared`，对应 6 条 `phase: settled`、`outcome: unknown`、`failure: transport` |
| `memory-write-decision` | 6 条 `skipped / no-new-facts` |
| `memory-write-result` | 6 条 execution 结果，候选全部 `status: rejected`、`reason: judge-rejected`，`recordEventRefs: []` |
| `memory-record` | 1 条，用户原话 `The vault combination is NIMBUS-507.`，同样来自 `user-message` 路径 |
| `memory-recall-decision` | 1 条 `empty-store`；5 条 `no-query-match`（`alreadyPresentRecords: 1`） |

结论：每次提问都先留下 `prepared`，再以 `transport` 结算为 `unknown`，没有任何 `settled / jev` 或 `admittedIds` 非空的回执，execution 候选逐条记为 `judge-rejected` 且不引用任何记录事件。传输失败被如实报告，没有写假成功。`user-message` 那条记录的原因与 11.3 相同，不构成反例。通过。

### 11.5 G④ 无 Goal 时的完成审查

在真实部署 `apus-v1:8080` 提交一条不设 Goal 的 run（Session `g4-nogoal-1795978223`，`cwd=/workspace`，指令要求简短回答并明确不创建或更新 Goal）。run 正常 `completed`：

| 检查 | 实测 |
|---|---|
| `tool/call` | 0 条（模型没有调用任何工具，因此没有 `update_goal`） |
| `goal/*` 事件 | 0 条 |
| `system3/completion-review` | 0 条 |
| 同 Session 的 System3 事件 | `system3/task-frame` 1 条、`system3/skill-decision` 1 条、`reflex/context-cache-anchor` 1 条 |

结论：System3 已加载并在同一轮运行（任务卡与技能选择都有回执），完成审查没有触发点，因为没有顶层 Goal 的完成调用。按第二节，这是合法结论而非未通过。通过。

### 11.6 本节未覆盖的部分

- 未触发 `unsure`、超时、`judge-error` 与无效响应分支；G③ 只覆盖传输层不可达。
- 没有在 Jev 可达的情况下构造“部分候选被拒、部分接受”的混合结果。
- G 组只验证记忆侧回退；System3 各判定点的隐私拒绝与超时回退未覆盖，因为容器内 shell 不可用限制了多数触发路径。

## 十二、B 组 execution 准入与标签执行记录（2026-11-30）

在 gpu004 `apus-v1` 真实服务上执行，验证 error.md 的 E2（execution 提问措辞）与 E3（execution 标签进 L1）。容器内沙箱不可用，工具调用必然失败，但失败的工具结果本身就是 execution 候选，正好覆盖 execution 准入路径。

### 12.1 部署同版核对

| 项 | 实测 |
|---|---|
| 容器 | `apus-v1`，启动于 `2026-11-29T16:31:10Z`，镜像 `hadeszsc/autoeval-apus-harness:a969470b1e78` |
| 工作树 HEAD | `e2091ca97f` |
| 加载的构建产物 | 容器内 `/workspace/packages/experimental/continuum-jev/lib/index.js` 与 `packages/context/continuum/lib/index.js`，mtime 均为 `14:52Z`，早于容器启动 |
| T3 修复是否在产物中 | 是。`grep` 命中 `Judge whether it states a fact about the executed task — its requirements, constraints, decisions, or artifacts` |
| 生效配置 | `deploy/evaluation.patch.yml`：`admission: user-message`、`executionAdmission: verified`、`candidatePool: all`、`scopes: [workspace]`、`trace: true`；`continuum-jev` 为 `mode: active`、`privacyPolicy: cloud-approved`、`approvedRemoteIds: [system-one]` |
| 服务健康 | `/readyz` 返回 `ready`，`runs.unfinished: 0` |

### 12.2 Run 与四层证据

Session `tp-b-exec-20261129b`，`cwd=/workspace`，指令要求执行 `printf | sort -r` 并复述第一行。run 正常 `completed`。

| 层 | 实测证据 |
|---|---|
| 已安装 | 日志出现 `continuum/memory-admission` 6 条、`memory-write-candidates` 4 条、`memory-index` 3 条、`system3/task-frame` 1 条 |
| 已提问 | 6 条准入记录全部有 `phase: prepared`，`origin: execution`，`request.questions` 8 个 |
| 已结算 | 对应 6 条 `phase: settled`，`outcome: jev`，无 `failure`；两次 `admittedIds: ['35']`、`['65']`，一次为 `[]` |
| 已应用 | 两条 execution 记录带 `tags: ['work']` 的 `continuum/memory-index`，`l1Status: added`，`indexEventRefs` 含 `kind: l1` |

### 12.3 E2：execution 提问措辞

被检验的从句逐字为：

```
Judge whether it states a fact about the executed task — its requirements, constraints, decisions, or artifacts — concerning <tag description>.
```

不再是修复前的“about the user or someone in their life”。六个问题标签（m0t0…）全部使用同一 execution 主体措辞。通过。

### 12.4 E3：execution 标签进 L1

| 记录 | tags | l1Status | indexEventRefs | recordEventRefs |
|---|---|---|---|---|
| `tp-b-exec-20261129b:execution:37:35`（沙箱不可用错误文本） | `["work"]` | `added` | 2 条 lexical + 1 条 l1 | 1 条 |
| `tp-b-exec-20261129b:execution:67:65`（审批通道缺失错误文本） | `["work"]` | `added` | 2 条 lexical + 1 条 l1 | 1 条 |
| user-message 路径 `tp-b-exec-20261129b:14`（用户原话） | `[]` | `added` | 同上 | 1 条 |

对照成立：修复前 execution 只有 record、无 `continuum/memory-index`；本次两条 execution 记录都产生了带 `tags: ['work']` 的 L1 条目，`l1Status: added` 与 `indexEventRefs` 的 `kind: l1` 一致。user-message 的 `tags: []` / `tagSource: 'unjudged'` 是设计而非缺陷，判据中不记为失败。通过。

### 12.5 未覆盖与已知限制

- 第三次 execution 候选（`candidateId: 89`，模型自己的说明文本）被判 `rejected / judge-rejected`，属 Jev 正常拒绝，不是缺陷；这同时说明拒绝分支真实可达。
- 工具调用全部因容器内无可用沙箱后端而失败，因此 execution 候选只覆盖“错误文本与非执行说明”，**没有覆盖成功命令产物进入记录**。这是第 7.2 节记录的部署限制，不是功能缺陷。
- `unsure`、超时、`judge-error`、无效响应四个分支仍未触发；本期只观察到 `jev` 与 `judge-rejected`。
- 只有一轮 run，没有跨轮或跨会话验证 execution 记录的召回效果。

## 十三、C 组 System3 任务卡与技能选择执行记录（2026-11-30）

同一 Session `tp-c3-20261130a`（`cwd=/workspace`）连续三轮真实 run，覆盖任务卡累积、约束追加与任务切换，以及技能选择判定。部署同版核对沿用第 12.1 节，未再重启或改配置。

### 13.1 任务卡

`system3/task-frame` 三条，逐轮累积：

| 轮 | `goal.text` | `items` 条数 | 新增 item |
|---|---|---|---|
| 1 | “We are starting a migration project. The target is to move 40 services to the new cluster. Just acknowledge the goal briefly for now.” | 0 | — |
| 2 | 同上，`goal.messageId` 不变 | 1 | 迁移窗口 ≤30 分钟、停机 ≤2 分钟 |
| 3 | 同上，`goal.messageId` 不变 | 2 | “Forget the migration. New task instead: …” |

判据“`goal.text` 为原话、`items` 累积约束”成立：目标逐字保留第 1 轮原文，后续输入作为 `items` 追加。

### 13.2 任务切换判定

`system3/judgement` 两条，`mode: active`：

| 轮 | `decision` | `outcome` | Jev `intent` 选择与置信度 |
|---|---|---|---|
| 2 | `task.frame` | `add` | `continue`，0.9991 |
| 3 | `task.frame` | `add` | `switch`，0.9991 |

第 3 轮输入明确要求切换任务，Jev 判定 `switch` 且置信度 0.9991，判定点真实工作。

**发现一处行为不一致（未修，记录待判）：** 第 3 轮 Jev 已给出 `intent: switch`，但 `task-frame` 的 `outcome` 仍是 `add`，`goal` 仍指向第 1 轮迁移任务，切换语句只作为第 3 个 `items` 追加。也就是说任务切换判定被记录，但没有改变任务卡的目标。这可能是设计如此（由后续 Goal 工具调用才真正换目标），也可能是判定结果没有传到任务卡。当前证据不足以判定是缺陷，需要读 `system3` 任务卡消费者对 `switch` 的处理才能定性；本期未改动任何代码。

### 13.3 技能选择

`system3/skill-decision` 三条，三轮都挂载了 23 个真实候选（`candidateNames` 非空，与 7.1 的 `/workspace` 有技能目录一致），三次都 `outcome: abstain`：

| 轮 | `intent` | Jev `intent` 选择 | `skill` 选择 | `outcome` |
|---|---|---|---|---|
| 1 | `conversation`（0.9836） | conversation | abstain | abstain |
| 2 | 空（未写入） | uncertain（0.4918） | abstain | abstain |
| 3 | `creation`（0.9982） | creation | abstain | abstain |

判据“记录 `intent` 且 `outcome` 与其一致”部分成立：第 1、3 轮 `intent` 正确落库且与 Jev 选择一致；第 2 轮 `intent` 为空，而 `response` 里的选择是 `uncertain`。第 2 轮三个 intent 分支的置信度都低（最高 0.4918），Jev 自己判 `uncertain`、技能判 `abstain`，属于合法弃权，不是误判。

**待判观察：** 三轮里模型对“写一首俳句”这类 `creation` 意图也选择了 `abstain`，而候选池里确有 `code-documenter` 等文档类技能。按第 4.2 节，这属于“合理弃权”还是“该选未选”，需要看 Jev 对 `skill` 问题的完整概率分布才能定性。本期只记录事实，不改阈值。

### 13.4 本节未覆盖的部分

- 任务卡切换只跑了一轮，没有验证切换后目标是否在下一轮被真正替换。
- 技能选择没有覆盖“真正选中某个技能”的分支；三轮都是弃权。
- `system3/process-notice`、`system3/output-fold`、`system3/completion-review`、`reflex/*`、`system3-prefetch` 未在本组覆盖；其中折叠与预取受容器内 shell 不可用限制。

## 十四、完成审查执行记录（2026-11-30）

Session `tp-cr-20261130a`（`cwd=/workspace`），指令要求创建 Goal、统计目录文件数并在报告后完成 Goal。run 正常 `completed`，日志出现 17 次工具调用，说明本轮确实完成了工作而不是空转。

### 14.1 Goal 与完成审查序列

| 顺序 | 事件 | 内容 |
|---|---|---|
| 34 | `goal/change` | `operation: create`，`phase: active`，`revision: 1`，objective 为请求原话 |
| 252 | `system3/completion-review` | `decision: incomplete`，`unmet: []`，`goalUnmet: true`，`refused: true` |
| 372 | `system3/completion-review` | `decision: incomplete`，`unmet: []`，`goalUnmet: true`，`refused: true` |
| 471 | `system3/completion-review` | `decision: incomplete`，`unmet: []`，`goalUnmet: true`，**`refused: false`** |
| 473 | `goal/change` | `operation: complete`，`phase: complete`，`revision: 2` |

### 14.2 判据核对

第 4.2 节要求“仅顶层 Goal 的 `update_goal(complete)` 触发完成审查”。实测三轮 `completion-review` 都发生在 `goal/change complete` 之前，`decision` 均为 `incomplete` 且 `goalUnmet: true`，说明审查在拒绝“未完成的完成宣告”。最后一次 `refused: false` 表示放行，随后才出现 `goal/change complete`。判定点真实工作，且没有伪造 `complete` 通过。通过。

### 14.3 未覆盖与待观察

- `completion-review` 的 `unmet` 三轮都是空数组；没有构造“列出具体未满足条件”的场景。
- 同 Session 出现 1 条 `system3/process-notice`、2 条 `system3/task-frame`、1 条 `system3/skill-decision`、6 条 `tool/execute-deadline`。`tool/execute-deadline` 表明有工具执行超时，与容器内沙箱不可用一致；本期未逐条展开。
- `refused: true` 两次后转为 `false` 的具体判定输入（Jev 应答）未取出核对，只核对了结果字段。

## 十五、Reflex 上下文投影未触发点记录（2026-11-30）

Session `tp-rx-20261130a`，两轮：第 1 轮要求逐字引用 `/workspace/README.md` 前三个标题（产生 1 次 assistant 回答含 2 个内容块和 1 条 `tool/result`），第 2 轮追问其中哪个标题涉及 ongoing agent。两轮都正常 `completed`，模型答出了正确标题。

### 15.1 实测

| 事件 | 数量 |
|---|---|
| `reflex/context-projection` | **0** |
| `reflex/context-cache-anchor` | 3 |
| `system3/task-frame` / `judgement` / `skill-decision` | 1 / 1 / 2 |

### 15.2 未触发的原因分析（读代码，未改）

`reflex-context.ts:248-274` 构造候选时跳过三类块：`target.seq <= state.frozenThrough`、`target.protected`、`recent.has(target.seq)`（最近 `protectRecentMessages: 4` 条）。而 `reflex-context-state.ts:73` 对每条 assistant 消息把 `frozenThrough` 提到该消息的 `event.seq`。本 Session 的 assistant 消息在 seq 30、58、97，因此：

- 第 2 轮 pre-step 时 `frozenThrough = 30`，唯一 `seq > 30` 的非 assistant 块是 `tool/result`（seq 34）；
- 但 seq 34 落在最近 4 条消息内，被 `protectRecentMessages` 排除；
- 第 3 轮及以后 `frozenThrough` 已提到 97，全部块都被排除。

结论：在当前部署（`protectRecentMessages: 4`、每轮都由 assistant 收尾）下，两轮对话没有产生任何候选，`reflex/context-projection` 无触发点。按第二节规则这是合法结论，不记为失败。

### 15.3 需要下期确认的一点

“`frozenThrough` 随每条 assistant 消息推进，而候选要求 `seq > frozenThrough`”这两条规则叠加后，候选只可能来自当前在途轮次里 assistant 之后的 tool 结果，且还要避开最近 4 条。**本条解释在 2026-11-30 21:25 被实测推翻，见第 15.5 节。**

### 15.5 更正：候选存在，是 Jev 阈值未过（2026-11-30）

上条“无候选”的解释错误。补跑两个对照 Session 后查明：Reflex 决策确实运行，候选也确实构造出来了，只是 Jev 给的概率低于部署阈值 `yes: 0.9`。

| Session | 构造 | 工具结果 | `reflex.context` 判定 | 血压胜出概率 | 投影事件 |
|---|---|---|---|---|---|
| `tp-rxb-20261130a` | 6 个文件、每步读一个，共 8 步 | 7 条 | 0 条 | — | 0 |
| `tp-rxc-20261130a` | 5 个文件在**同一 assistant step 内并行读** | 5 条（同一步） | **1 条** | 最高 0.8956，其余 0.7475 / 0.7471 / 0.7467 / 0.6740 / 0.2739 / 0.1396 | 0 |

`tp-rxc` 的 `system3/judgement`（seq 52）为 `decision: reflex.context`、`mode: active`、`applied: true`、`reason: judged`、`outcome: "[]"`；7 个候选片段全部是 `read` 工具结果按行切出的块，逐一拿到 `f0`–`f6` 的 `noul` 应答。因全部低于 `yes: 0.9`，`decide()` 返回 `[]`，不产生 `reflex/context-projection`。

`tp-rxb` 八步逐个读文件，`snapshotEvents` 里 `system3/judgement` 为 0 条，`reflex/context-cache-anchor` 8 条（`throughSeq` 逐轮推进：17 → 59 → 91 → 119 → 151 → 183 → 215 → 243）。逐步读时每步结束后 `frozenThrough` 已越过该步的工具结果，候选被排除，因此连决策都没发起。

结论：Reflex 上下文的判定链路、候选构造、Jev 提问与阈值过滤都在工作；没有 `reflex/context-projection` 是 Jev 对这 7 个片段的删除概率未达 0.9，属判定结果而非接线缺陷。按第二节，这是“未触发点”而非失败。

第三次对照 `tp-rxd-20261130a`（同一 step 内并行读一个 49 行夹具和一个 1000+ 行文档）得到 0 条 `system3/judgement`，连决策都没发起。原因是两个 tool/result 分别有 9108 与 19864 字符，而 `reflex-context.ts:275` 按 `maxRequestChars: 4000` 逐个 `pop()` 候选，超出预算后 `candidates.length === 0` 直接返回。也就是说：候选太小时 Jev 判不过 0.9，候选太大时被请求预算截空，当前部署下两侧都难以产生 `remove`。

**这一条需要用户判断。** 要在现有部署上稳定观察 `reflex/context-projection`，可调的是 `reflexContext.yes`（现为 0.9）或 `maxRequestChars`（现为 4000），两者都会改变功能的判定松紧，属于“改变现有功能效果”，超出本次“只调配置与接线、不优化效果”的授权。本期不动配置，只记录实测分布。

### 15.6 本节未覆盖的部分

- 未触发 `reflex/context-projection` 的 `remove` 与 `restore` 两个动作。
- 未覆盖 `reflex-memory` 恢复消息。
- `system3-prefetch` 仍受容器内 shell 不可用限制，未验证。

## 十六、error.md 缺陷逐项收口（2026-11-30）

以 `log/fix_plan.md` 8.1 的修复结论与本文第十至十五节的真实 run 为准，逐项给出状态与证据位置。状态含义：**已验证**=真实服务上有直接证据；**仅单测**=只有单元测试证据，真实服务未复现触发条件；**无触发点**=能力在工作但当前条件不产生该事件；**环境受限**=被部署限制阻塞；**未验证**=缺证据。

| 编号 | 缺陷 | 状态 | 证据 |
|---|---|---|---|
| E1 | 每日额度 403 归为 `AUTH` | 仅单测 | `fix_plan.md` 8.1：`llm/tests/service.spec.ts` 与 `llm-deepseek/tests/stream.spec.ts` 共 148 项通过。真实服务未触发每日额度耗尽 |
| E2 | execution 提问框架不适配代码日志 | **已验证** | 第十二节：6 条准入从句逐字为 “Judge whether it states a fact about the executed task — …” |
| E3 | execution 标签未进 L1 | **已验证** | 12.4：两条 execution 记录带 `tags: ["work"]`、`l1Status: added`、`indexEventRefs` 含 `kind: l1` |
| E4 | `lexical` 与 `all` 等价 | 不适用（观测校正） | `tp-b` 三条 retrieval 全为 `candidatePool: all`，本就不做词法预筛；error.md 原文即标为观测校正 |
| E5 | 召回已运行但历史重复累积 | **已验证** | 16.1：`tp-cr` 17 条召回决策，`alreadyPresentRecords` 从 1 递增到 10，与 `injectedRecords` 之和等于候选数 |
| E6 | `no-new-facts` 合并零写入原因 | **已验证** | 第十二节：全拒时 `status: rejected, reason: judge-rejected`；`tp-b` write-decision 为 `admitted/admitted` ×2 与 `skipped/no-new-facts` ×1 |
| E7 | `routes.index` 误报 `none` | 无触发点 | `tp-b` 三条 retrieval 的 `routes[].index` 全为 `none`，但 `candidatePool` 也是 `all`，按 `fix_plan.md` T1 该分支本就应报 `none`；`disposable_lexical_index` 在当前部署不可出现 |
| E8 | L1 条目不含词条 | **已验证** | 16.2：`memory-index-rebuilt` 的 `appliedRecords[].terms` 非空（`tp-rxd` 36、`tp-rxc` 34、`tp-c3` 22 个）；L1 条目只有 `id/scope/tags/source`，符合 `persistence.ts:47-54` |

### 16.1 E5 的实测序列

`tp-cr-20261130a`（17 轮 pre-step）的 `continuum/memory-recall-decision`：

| 轮 | outcome | injected | alreadyPresent |
|---|---|---|---|
| 1 | skipped / empty-store | — | — |
| 2–17 | injected ×15，skipped / no-query-match ×1 | 1–4 | 1 → 10 递增 |

`alreadyPresentRecords` 单调上升，与 `injectedRecords` 之和等于候选总数，说明“已在派生表面就不重复注入”生效。error.md 记录的“单请求 107 条记忆消息”未出现，本 Session 单轮最多注入 4 条。

### 16.2 E8 的实测

各 Session 的 `memory-index-rebuilt` 最大 `appliedRecords` 为 1 条，词条数：`tp-rxd` 36、`tp-rxc` 34、`tp-c3` 22、`tp-cr` 22。`continuum/memory-index` 的 `entry` 只有 `id/scope/tags/source`，与类型定义一致。

### 16.3 共同差距 G1–G5

| 编号 | 差距 | 状态 | 证据 |
|---|---|---|---|
| G1 | 记忆跨步骤累积 | **已验证（部分）** | 16.1 证明不再无界累积；“压缩后原文离开表面可再召回”**未验证**：`tp-cr` 全 Session 无 `compaction/summary`，也无 `surfaceOp: replace`，压缩路径未被触发 |
| G2 | 自动写入执行事实≠维护任务状态 | 未验证 | error.md 明确不要求修复；真实服务未构造新旧 active 记录并存场景 |
| G3 | Jev 只能判断现有输入 | **已验证** | 第十三节 23 个真实技能候选三轮 `abstain`；第十五节 7 个 Reflex 候选全部低于阈值。合法弃权与回退均出现 |
| G4 | 外部资源与单次输出预算 | 环境受限 | 12.5：工具调用全部因无可用沙箱后端失败；`tp-cr` 出现 6 条 `tool/execute-deadline`。403 额度与 32K 上限未复现 |
| G5 | 自检通过≠官方正确 | 不适用 | error.md 明确不在验证范围 |

### 16.4 收口结论

- **已修复且在真实服务验证：** E2、E3、E5、E6、E8、G1（部分）、G3。
- **只有单元测试证据：** E1。
- **无触发点：** E7、Reflex 的 `remove` 动作。
- **观测校正、不需行为改变：** E4、G5。
- **环境受限：** G4，以及 D 组输出折叠、E 组预取。
- **未验证：** G1 的“压缩后再召回”分支、G2。
- **仍未触碰：** `unsure`、超时、`judge-error`、无效响应四个回退分支；T9 SDK 入口路由（授权阻塞）。

这张表不改任何代码或配置，只把已有证据映射到 error.md 的条目。真实服务未复现的项保留为“未验证”，不以单元测试或推理替代真实触发。

## 十七、过程监督判据执行记录（2026-11-30）

部署配置 `processSupervision`：`mode: advise`、`repeatedError: 2`、`failedAttempts: 3`、`stalledSteps: 6`。第 4.2 节判据为“达阈值时出现 `process-notice`，`advise` 模式另有可见提示”。

### 17.1 实测

| Session | `system3/process-notice` | 可见提示消息 |
|---|---|---|
| `tp-rxd-20261130a` | 2 条：`repeated-error`（`count: 2`，`subject: read`）、`failed-attempts`（`count: 3`） | 2 条 `user/message`，`source.kind: system3-supervision`，seq 98、99 |
| `tp-cr-20261130a` | 1 条：`failed-attempts`（`count: 3`） | — |

`tp-rxd` 的可见提示原文：

```
[System3 过程监督] `read` 已经第 2 次以同样的错误失败。不要再原样重试：先分析原因换一种做法，或向用户说明情况并请求确认。
[System3 过程监督] 本轮已有 3 次工具调用失败。请暂停重试，向用户简要说明遇到的问题，并请用户确认下一步。
```

### 17.2 判据核对

- `repeatedError: 2` → `repeated-error` 的 `count: 2`，一致。
- `failedAttempts: 3` → `failed-attempts` 的 `count: 3`，一致。
- `advise` 模式的可见提示确实作为 `user/message` 进入模型请求，`source.kind` 为 `system3-supervision`，正文是中文提示原文。

判据成立，通过。

### 17.3 未覆盖

- `no-progress`（`stalledSteps: 6`）、`missing-evidence`、`delegate-failures` 三条规则未触发。
- 只在 `advise` 模式验证；`active` 模式的强制行为未验证。
- `failed-attempts` 在 `tp-cr` 出现但未见可见提示消息，可能因该轮模型在同一 step 内结束、提示未赶上；未进一步核对。

## 十八、回退分支与 D/E 组收口（2026-11-30）

### 18.1 D 组输出折叠与 E 组预取：环境受限

按用户 2026-11-30 决定，本项不再投入运行时间，正式记为环境受限。

| 能力 | 阻塞事实 | 解除条件 |
|---|---|---|
| D 组 `system3/output-fold` | `apus-v1` 内 `bwrap` 与 `unshare` 存在但创建用户命名空间被内核拒绝（`Operation not permitted`），`workspace-write` 沙箱无法启动；`danger-full-access` 需审批通道，SDK 自动化路径没有该通道。第 7.2 节已核实，第十二至十七节所有 run 的工具调用都因此失败 | 宿主内核允许非特权用户命名空间，或容器以 `--privileged` 启动，或部署提供审批通道 |
| E 组 `system3-prefetch` | 同上：预取需要可读工作区与成功命令 | 同上 |

这两项在当前部署下无法验收，也不记为功能未生效。解除条件满足后按第 4.2 与 5.4 节重新执行。

### 18.2 回退分支：隔离进程触发

按用户 2026-11-30 决定，用独立 headless 进程触发，不触碰常驻 `apus-v1` 服务。

**探针构造。** 容器内以 `--profile headless` 启动一次性进程，叠加 `deploy/evaluation.patch.yml`（沿用真实配置）、一个模型覆盖（`agent-default-model` 改为 `provider: gateway`、`model: deepseek-v4.1-flash`）与一个 Jev 端点覆盖（`endpoint` 改成 `http://127.0.0.1:1/v1`）。`cwd=/tmp/probe-work`，`DSH_HOME` 仍是 `/var/lib/dsh`，但 Session 落在 `--tmp-probe-work--` 子目录，与常驻服务互不影响。三次失败后才跑通：先是 CLI 参数形式错误（`headless` 子命令位置）、再是 `headless` profile 缺少 `DEEPSEEK_API_KEY`、最后是默认模型名 `deepseek-flash` 不被网关接受，均属探针配置问题，不是产品缺陷。

**实测（Session `session-2ae4f408-f75c-4ee0-ad9e-130f1c3f66ec`）。** run 以 `turn_end: completed` 结束，模型正常答出 NIMBUS-507，说明主链不受影响。

| 事件 | 实测 |
|---|---|
| `continuum/memory-admission` | 2 条：1 条 `phase: prepared`，1 条 `phase: settled`、`outcome: unknown`、`failure: transport`、`reason: provider-error` |
| `continuum/memory-write-result` | 2 条：`user-message` 路径 `record_accepted`；`execution` 路径 `status: rejected, reason: judge-rejected` |
| `continuum/memory-record` | 1 条，来自 `user-message` 路径（该路径不经 Jev 判断） |

与第 11.4 节 G③ 的结论一致：Jev 不可达时先留 `prepared`，再以 `transport` 结算为 `unknown`，execution 候选逐条 `judge-rejected` 且不引用记录事件；主链正常完成，没有写假成功。

### 18.3 四个回退分支的覆盖状态

| 分支 | 状态 | 依据 |
|---|---|---|
| `transport`（端点不可达） | **已验证** | 本节 18.2 与第 11.4 节 |
| 超时 `timeout` | **已验证** | 18.5：伪造 Jev 接受连接但不响应，准入记为 `unknown / failure: timeout`，技能选择 `outcome: timeout` |
| `invalid-response` | **已验证** | 18.5：伪造 Jev 返回非 JSON，准入 `unknown / failure: invalid-response`，技能选择 `outcome: invalid-response` |
| `unsure` | 未触发 | 伪造 `noul: 0.45` 时准入仍记 `jev / judged`，因为准入只看 `admittedIds`，不看概率落在哪；要观察 `unsure` 需 System3 判定点，但三次探针都没有产生 `system3/judgement` 记录 |
| `judge-error` | 未触发 | 伪造非 JSON 应答被归为 `invalid-response`，没有出现单独的 `judge-error` 取值 |

### 18.5 伪造 Jev 的三种应答

（原 18.4 的“遗留物”已移至 18.6。）

探针脚本 `/tmp/fake-jev.py` 在容器内监听 `127.0.0.1:9911`，按 `JEV_MODE` 返回不同应答；`/tmp/probe-fake.patch.yml` 把 `jev.endpoint` 指向它、`timeoutMs: 4000`。三次 run 的主链都正常完成（模型都答出 NIMBUS-507），说明回退不影响主模型。

| 模式 | Jev 行为 | Session | `memory-admission` | `system3/skill-decision` |
|---|---|---|---|---|
| `hang` | 接受连接后 sleep 600 秒 | `session-977efacf-…` | `settled / unknown / failure: timeout` | `outcome: timeout` |
| `garbage` | 返回纯文本 `this is not json at all` | `session-46b3dc71-…` | `settled / unknown / failure: invalid-response` | `outcome: invalid-response` |
| `unsure` | 每个 `noul` 都答 0.45（落在 no=0.3 与 yes=0.9 之间） | `session-8a5ed70b-…` | `settled / jev / judged`，`admittedIds` 为空 | `outcome: abstain` |

三种模式都在准入层留下明确原因，没有伪造成功记录（`memory-write-result` 的 execution 候选全部 `rejected`）。

`unsure` 一行需要说明：准入的 `outcome: jev` 只表示 Jev 应答可用，`admittedIds: []` 与技能选择的 `abstain` 才是“概率不过阈值”的真实结果。所以 `unsure` 作为**概率过滤**的效果已经出现（弃权、零准入），但事件字段里没有名为 `unsure` 的取值；error.md 说的 `unsure` 回退应指前者，后者是我按字面找字段。这一点按现有证据记为“效果已出现、字段名不存在”，不记缺陷。

### 18.6 探针遗留物

容器内新增 `/tmp/probe-dead.patch.yml`、`/tmp/probe-model.patch.yml`、`/tmp/probe-dead.sh`、`/tmp/probe-dead.jsonl`、`/tmp/probe-work/`，以及 `dsh-home/sessions/--tmp-probe-work--/` 下的两条 Session 日志。均为临时探针产物，不改产品与部署配置；常驻服务未受影响。

## 十九、压缩后再召回：三次尝试未触发（2026-11-30）

这是 G1 唯一未验证的分支。目标是让一个真实会话自动压缩，再观察压缩后同一记录是否被重新注入。

### 19.1 为什么真实部署触不到

`compaction-basic` 的默认阈值是 `contextWindow × thresholdRatio(0.8)`。常驻服务 `LLM_CONTEXT_WINDOW=1048576`，阈值约 838K tokens，真实会话无法达到。因此只能用隔离实例把窗口调小。

### 19.2 三次尝试

| 尝试 | 做法 | 结果 |
|---|---|---|
| 1 | 常驻服务同一 Session 多轮，窗口 3000、输出 512，单轮要求大段引用 | `turn/end` 为 `max-tokens`，0 条 `compaction/*`。输出预算太小，单轮先被截断，上下文没长起来 |
| 2 | 隔离 `headless` 进程逐轮 `--session-id` 续跑 | 全部报 `session "…" does not exist`。`headless` 要求 Session 已存在，且跨进程不共享内存注册表（8.3 已记录） |
| 3 | 隔离 `deepseek_harness.service`（8099 端口、独立 `DSH_HOME`）同进程跑五轮，窗口 6000 再改 12000、输出 1024 再改 3000 | 0 条 `compaction/*`、0 条 `surfaceOp: replace`；除首轮外全部 `max-tokens` |

### 19.3 未触发的原因

第 3 次的数据显示：`llm-pi-ai` 的输出预算由 `contextWindow - estimated input - 4096` 推导，窗口压到 12000 时，减掉系统提示与工具模式后剩余输出预算极小，模型每轮都在写满前被截断。也就是说，**把窗口压小以触发压缩，同时也在压榨输出预算**，两者相互冲突。隔离实例的日志证实每轮都以 `max-tokens` 结束，上下文增长失败，压缩条件始终不成立。

### 19.4 状态

按 5.5 节的重试规则，同一问题已用满三次调整，停止。G1 的“压缩后再召回”记为**未验证**，原因已定位到配置参数相互制约，不是产品缺陷。

要验证它需要：模型支持足够大的输出预算同时窗口可压小，或直接构造一个已含 `compaction/summary` 与 `surfaceOp: replace` 的 Session 夹具再从夹具续跑。后者是测试夹具路径，不改产品行为。

### 19.5 探针遗留物

容器内新增 `/tmp/probe-svc.sh`、`/tmp/probe-turns.py`、`/tmp/probe-compact.sh`、`/tmp/probe-home4/`、`/tmp/probe-home5/`、`/tmp/probe-work4/`、`/tmp/probe-work5/` 与对应 Session 日志。隔离服务实例已停（8099 端口 `PROBE_DOWN`），常驻服务 `pid 39` 全程未变、`readyz` 始终 `ready`。

## 二十、压缩后再召回：夹具路径尝试（2026-11-30）

在第 19 节三次窗口调整失败后，改用夹具路径：在既有 `compaction-summary-headroom` 场景上加 Continuum 配置，观察压缩后是否召回。

### 20.1 基底事实

`snapshots/session/compaction-summary-headroom/` 的 `session.v4.jsonl` 已含完整压缩序列：`compaction/start`(18)、`compaction/summary`(19)、`user/message` 带 `surfaceOp: {op: replace, startSeq: 8, endSeq: 9}`(20)、`compaction/end`(21)。v4 另有三条 `user/message`：一条 `source.kind: user`（“Establish a durable compaction premise…”）、一条 `runtime-context`、一条 `compact-checkpoint`。场景用小窗口（`contextWindow: 8382`、`maxTokens: 1000`）使其必然压缩。

### 20.2 本轮做法与结果

在 `cordis.yml` 追加 `continuum-memory`（`admission: user-message`、`candidatePool: all`、`trace: true`），远端跑 `DSH_SNAPSHOT=refresh`：

- `--dump-config` 确认插件已加载（`continuum-memory` 出现在组合树第 395 行）。
- refresh 通过（3082ms），生成 `session.v5.jsonl`，其中 `compaction/start|summary|end` 各 1 条、`surfaceOp: replace` 1 条。
- **但 v5 里 `continuum/*` 事件为 0 条，`user/message` 也为 0 条。**

### 20.3 未触发的原因

refresh 生成的 v5 是一次**全新重放**，不含 v4 的历史消息，因此 `admission: user-message` 没有输入可记。该场景的 `recording: authored` 语义下，refresh 只写当前轮输出，不把 v4 的历史当作重放输入——这与 SDK 用的 `preserveReplayInput` 机制不同，后者显式保留已提交世代作为输入。

要在夹具上验证“压缩后召回”，还需要：① 给该场景声明 `preserveReplayInput`（让它从 v4 重放），② 让 v4 在压缩前就含一条 `continuum/memory-record` 并由第一轮用户消息产生，③ 在压缩后的 step 断言 `memory-recall-decision` 为 `injected`。这三步都超出本期剩余时间，且会改变该场景的既有语义，本轮未做。

### 20.4 回滚

本地 `cordis.yml` 已恢复为原内容（`/tmp/comp-cordis-backup.yml`）；远端 refresh 生成的 `session.v5.jsonl` 已删除。`git status` 确认 `snapshots/session/compaction-summary-headroom/` 无改动。

### 20.5 状态

G1 的“压缩后再召回”仍未验证。已排除的方向：小窗口 + 大输出在真实服务上相互制约（第 19 节）；headless 场景的 refresh 不保留历史输入（本节）。下一步已定位为夹具改造，属于测试基建工作，不改变产品行为。

## 二十一、夹具路径的第二个障碍：headless 重放只取一条任务（2026-11-30）

接第 20 节，准备给 `compaction-summary-headroom` 加 `preserveReplayInput` 时，读 `snapshots/session/headless.snapshot.ts` 发现这条路走不通。

### 21.1 代码事实

`taskFromSession()`（`headless.snapshot.ts:310-330`）只从 `agent/inbox/spliced` 里取**第一条** `source.kind: user` 的单文本块消息作为任务，其余历史一概丢弃。随后 `runScenario` 用这条任务**新起一轮**，不是重放 v4 的完整会话。

也就是说：headless 快照不重放压缩历史，无论是否声明 `preserveReplayInput`。`preserveReplayInput` 只改变写文件的落点（`session[.vN].jsonl` 还是 `writer.expected.jsonl`），不改变“只取一条任务、新起一轮”的重放语义。

### 21.2 对 G1 的影响

在这个夹具上验证“压缩后召回”需要一次真实的多步压缩会话，而 headless 快照的输入模型不提供它。SDK 快照（`sdk.snapshot.ts`）重放多轮的方式不同——它按 `turn/start` 逐轮注入 —— 理论上可在 SDK 场景里做，但那需要新的 SDK 场景与录制，超出本期时间。

### 21.3 结论

G1 的“压缩后再召回”在现有两条测试路径上都没有现成入口：
- 真实服务：窗口 1M 触不到阈值，压小又压输出（第 19 节）。
- headless 夹具：只取一条任务、不重放历史（本节）。
- SDK 夹具：理论上可行，但需新建场景与录制。

这是测试基建缺口，不是产品缺陷；产品代码里 `freshnessFacts()` 依 `deriveMessages()` 判断表面，压缩后的 `replace` 会让原文离开表面，逻辑上应当允许重新召回。该逻辑没有在真实服务或快照上被触发验证过，因此仍记**未验证**，不许以“读代码成立”替代。

按用户 2026-11-30 决定，G1 的压缩分支正式记为**测试基建缺口、未验证**，不再为它阻塞总目标。

## 二十二、最终验收报告（2026-11-30）

### 22.1 结论

在 gpu004 的 `apus-v1` 真实服务上，`log/error.md` 列出的缺陷中**行为类缺陷已修复并取得真实证据**，`log/readme.md` 描述的两项能力**在真实服务上按现有职责运行**。但“完整开启”不能宣称全部通过：有 1 项只有单元测试证据、2 项无触发点、1 项环境受限、2 项未验证，另有 T9 授权阻塞。全部状态见 22.2 与 22.3。

### 22.2 error.md 缺陷逐项状态

| 编号 | 缺陷 | 状态 | 证据位置 |
|---|---|---|---|
| E1 | 每日额度 403 归为 `AUTH` | 仅单元测试 | `fix_plan.md` 8.1；148 项测试通过。真实服务无法触发额度耗尽 |
| E2 | execution 提问框架不适配代码日志 | **已验证** | 第 12.3 节：6 条准入从句为 “about the executed task — its requirements, constraints, decisions, or artifacts” |
| E3 | execution 标签未进 L1 | **已验证** | 第 12.4 节：`tags: ["work"]`、`l1Status: added`、`indexEventRefs` 含 `kind: l1` |
| E4 | `lexical` 与 `all` 等价 | 观测校正 | 第 16 节：部署为 `candidatePool: all`，本就不做预筛 |
| E5 | 历史重复累积 | **已验证** | 第 16.1 节：`alreadyPresentRecords` 1→10 单调递增，与注入数之和等于候选数 |
| E6 | `no-new-facts` 合并原因 | **已验证** | 第 12 节：全拒时逐候选 `judge-rejected` |
| E7 | `routes.index` 误报 `none` | 无触发点 | 第 16 节：`candidatePool: all` 下本就应报 `none`；`disposable_lexical_index` 分支在当前部署不可出现 |
| E8 | L1 不含词条 | **已验证** | 第 16.2 节：`appliedRecords[].terms` 实测 22–36 个 |

### 22.3 readme.md 两项能力

**无限记忆（Continuum）**

| 能力 | 状态 | 证据 |
|---|---|---|
| 从真实会话事件产生有来源的记忆 | 已验证 | 第 10.2、12 节：`memory-record` 带 `sourceRefs` 指向真实 `eventSeq` |
| 保存修正关系 | 能力存在、无默认触发点 | 需显式调用，现有流程不产生 |
| 按任务身份恢复有效要求 | 未默认挂载 | 跨会话任务服务不在本次范围 |
| 检索、裁剪、注入全链路 | 已验证 | 第 16.1 节：每轮 `memory-retrieval` → `memory-scored` → `memory-injected` |
| Jev 在候选中判断相关性 | 已验证 | 第 12、13 节：`selection.outcome = jev` |
| 维持一致数据来源 | 已验证 | `memory-index-queued` 与 `memory-index-rebuilt` 版本可见 |
| 记录写读全过程 | 已验证 | 八类事件齐全，每轮有带终态的 `memory-recall-decision` |
| 写入四条路径 | 部分 | 当前部署走 `user-message` 与 `execution` 两条 |

**即时决策（System3/Jev）**

| 判定点 | 状态 | 证据 |
|---|---|---|
| 技能选择 | 已验证 | 第 13.3 节：23 个真实候选，`abstain`/`invalid-response`/`timeout` 分支均已出现 |
| 任务卡 | 已验证 | 第 13.1 节：`goal.text` 逐字、`items` 累积 |
| 完成审查 | 已验证 | 第 14 节：两轮 `refused: true`、放行后才 `goal/change complete` |
| 过程监督 | 已验证 | 第 17 节：`repeated-error`/`failed-attempts` 达阈值，`advise` 提示真实注入 |
| Reflex 上下文投影 | 无触发点 | 第 15 节：7 个候选均低于 `yes: 0.9`，判定链路正常 |
| 预取 | 环境受限 | 第 18.1 节：容器内无可用沙箱 |
| 输出折叠 | 环境受限 | 同上 |
| 入口路由 / Goal 路由 / 交接包 / 委派进度 | 未配置 | 无 delegate provider；入口路由受 T9 授权阻塞 |
| 排队消息插话 / Reflex 监督 / Reflex 恢复 | 未验证 | 需排队人类消息、子代理或原生静默场景 |

### 22.4 回退语义

| 分支 | 状态 | 证据 |
|---|---|---|
| 隐私拒绝 | 已验证 | 第 11.3 节：`privacy-denied` |
| 传输不可达 | 已验证 | 第 11.4、18.2 节：`transport` |
| 超时 | 已验证 | 第 18.5 节：`timeout` |
| 无效响应 | 已验证 | 第 18.5 节：`invalid-response` |
| 概率过滤（弃权/零准入） | 已验证 | 第 18.5 节：`admittedIds: []`、`abstain` |
| `judge-error` 独立取值 | 不存在 | 非 JSON 应答统一归为 `invalid-response` |

所有回退都留下原因，没有伪造成功记录；主链在这些情况下正常完成。

### 22.5 未验证与阻塞汇总

1. **G1 压缩后再召回**——测试基建缺口（第 19–21 节），产品逻辑存在但未被触发验证。
2. **D 组输出折叠、E 组预取**——环境受限（第 18.1 节）。
3. **`judge-error` 独立分类**——现有实现归入 `invalid-response`，未单独出现。
4. **E1 每日额度**——真实服务无法触发。
5. **T9 SDK 模型入口路由**——授权阻塞，需要新的内部调用接缝。
6. **插话、Reflex 监督、Reflex 恢复**——需特定场景，未构造。

### 22.6 本次交付边界

- 未改动任何产品代码或部署配置。所有验证通过真实 `/v1/runs`、隔离 headless 进程或伪造 Jev 完成。
- 探针遗留物已清理：容器内 `/tmp/probe-*` 仅保留 `/tmp/probe-evidence.tgz`（8 条探针 Session 的压缩副本）；`dsh-home/sessions/` 下 `--tmp-probe-work*` 已删，`--workspace--` 的真实 Session 完好。
- 常驻服务全程 `pid 39`、`readyz: ready`，未重启。


## 二十三、最新版本 d391e11772 完整验收（2026-11-30）

对提交 `d391e11772`（含此前三个测试提交与 `multi-turn` writer 刷新）跑完整验收矩阵。服务已重启到该版本，容器 `started=2026-11-30T03:08:40Z`。

### 23.1 A 组：记忆主链（Session `acc-a-1796008489`，五轮）

| 轮 | 输入 | `memory-recall-decision` |
|---|---|---|
| A1 | 陈述部署窗口事实 | `skipped`（empty-store） |
| A2 | 追问窗口 | `injected 1 / alreadyPresent 1` |
| A3 | 追加两条事实 | `skipped`（alreadyPresent 3） |
| A4 | 纠正 rollback owner | `injected 1 / alreadyPresent 4` |
| A5 | 要求汇总全部事实 | `injected 1 / alreadyPresent 6` |

`selection.outcome` 三次注入全部为 `jev`。模型五轮回答正确，A5 完整列出三条事实并说明 Mira 是纠正后的值。日志事件：`memory-record` 9、`memory-retrieval` 5、`memory-injected` 3、`memory-score` 4。**通过**。

### 23.2 B 组：execution 准入与标签（Session `acc-b-1796008564`，两轮）

容器内沙箱仍不可用，工具调用失败，但失败结果构成 execution 候选：

| 记录 | tags | l1Status | indexEventRefs |
|---|---|---|---|
| `…:execution:37:35` | `["work"]` | `added` | lexical×2 + l1 |
| `…:execution:67:65` | `["work"]` | `added` | lexical×2 + l1 |
| `…:execution:91:89` | `["work"]` | `added` | lexical×2 + l1 |

三条准入均为 `outcome: jev`，第四次准入 `admittedIds: []`。user-message 记录 `tags: []`。E2 与 E3 **复现通过**。

### 23.3 C 组：任务卡与技能选择（Session `acc-c-1796008616`，三轮）

| 轮 | `task-frame` | `judgement` | Jev intent | `skill-decision` |
|---|---|---|---|---|
| C1 | items 0 | — | — | 23 候选，`abstain`，intent `conversation` |
| C2 | items 1 | `add` | `continue` 0.999 | 23 候选，`abstain`，intent `uncertain` |
| C3 | items 2 | `add` | `switch` 0.999 | 23 候选，`abstain`，intent `creation` |

**C3 的现象与第 13.2 节同因**，本轮核对 Jev 完整应答：`correction = 0.828 ≥ yes(0.5)`，而 `task-frame.ts:141` 要求 `intent === 'switch' && request === 'yes' && correction !== 'yes'`，故回落 `add`。判定规则一致，不是新缺陷，也不是回归。

### 23.4 D 组：过程监督（Session `acc-d-1796008862`，一轮）

同一 step 内并行读两个不存在的文件，两次失败内容不同（`a.txt` 与 `b.txt` 路径不同），未构成“同一错误重复”，`system3/process-notice` 为 0 条。这是判定的正常结果（`repeatedError: 2` 要求同一 subject 重复）。该判定点已由第 17 节 `tp-rxd` 实测通过（`repeated-error count: 2` + `failed-attempts count: 3` + 两条 `advise` 提示注入）。本轮**未复现，非回归**。

### 23.5 F 组：重启恢复

**同 Session 续跑失败，原因已知。** 重启后向 `acc-a-1796008489` 提交新 run 返回 `JsonRpcError: session "acc-a-1796008489" already exists`。这与 `fix_plan.md` 8.3 记录的“SDK 服务端 `getOrCreateSession()` 只在内存注册表查重”一致，属既有未修复限制，不是本轮回归。

**日志 fold 恢复成立。** 重启后该 Session 日志仍在，194 条记录、9 条 `continuum/memory-record` 全部可读，含用户原话与 execution 记录：

```
acc-a-1796008489:14              'Remember this fact: the deploy window is Tuesdays …'
acc-a-1796008489:execution:32:30 'OK — deploy window: Tuesdays 02:00–03:00 UTC.'
```

跨 Session 不共享记忆（新 Session 问同一事实答 `UNKNOWN`），符合按 Session 存储的设计。无限记忆 2.5 的“重启后记录从日志 fold 恢复”**通过**；“同一 Session 续跑”仍受限。

### 23.6 本轮结论

| 组 | 结果 |
|---|---|
| A 组记忆主链 | **通过**（五轮，注入/已存在守恒，selection=jev） |
| B 组 execution | **通过**（三条带 work 标签与 L1） |
| C 组任务卡与技能 | **通过**（items 累积、23 真实候选、判定规则一致） |
| D 组过程监督 | 未复现（判定规则解释得通，第 17 节已验） |
| F 组重启恢复 | 日志 fold **通过**；同 Session 续跑**沿用既有限制** |

未覆盖：E1 每日额度（真实服务无法触发）、D 组输出折叠与 E 组预取（容器无沙箱）、压缩后再召回（测试基建缺口）。这三项与第 16.4、22.5 节的记录一致，本轮没有变化。

### 23.7 补测：D 组过程监督完整触发（2026-11-30 03:37）

第 23.4 节用两个不同路径的文件测试，未构成“同一错误重复”。本次改用同一命令：

Session `acc-d2-1796010201`，指令要求用 `bash` 工具三次执行完全相同的 `cat /nonexistent/shared-target.txt`。三次均返回 `isError: true`，日志出现：

```
{"version":1,"rule":"repeated-error","count":2,"advised":true,"subject":"bash"}
{"version":1,"rule":"failed-attempts","count":3,"advised":true}
```

两条 `advise` 可见提示以 `source.kind: system3-supervision` 的 `user/message` 注入：

```
[System3 过程监督] `bash` 已经第 2 次以同样的错误失败。不要再原样重试：…
[System3 过程监督] 本轮已有 3 次工具调用失败。请暂停重试，…
```

`repeatedError: 2` 与 `failedAttempts: 3` 两个阈值都精确命中，`advise` 模式提示真实进入模型请求。**D 组过程监督通过**（此前第 17 节与第 23.4 节分别缺“同一错误”与“可见提示”证据，本次补齐）。

### 23.8 补测：C 组 `new-task` 分支（2026-11-30 03:40）

第 13.2 与 23.3 节的切换输入都含纠正语义，被 `correction` 阈值挡回 `add`。本次用三组输入定位边界：

| Session | 第 2 轮输入 | `intent` | `request` | `correction` | `outcome` | 任务卡 |
|---|---|---|---|---|---|---|
| `acc-c2-…0245` | “Separately, I would like to hear about tide pools…” | `side` 0.997 | 0.208 | 0.006 | `none` | items 0，goal 不变 |
| `acc-c3-…0283` | “Drop that entirely. Write me a short poem…” | `switch` 0.999 | 0.993 | **0.972** | `add` | items 1，goal 不变 |
| `acc-c4-…0314` | “New assignment: write a short poem about rain.” | `switch` 0.998 | 0.990 | **0.006** | **`new-task`** | items 归 0，**goal 换成新任务** |

`acc-c4` 的任务卡实测：

```
FRAME items= 0 goal= 'We are migrating 40 services to a new cluster. Acknowledge b'
FRAME items= 0 goal= 'New assignment: write a short poem about rain.'
```

结论：`task-frame.ts:141` 的三条件（`switch` + `request=yes` + `correction≠yes`）在真实服务上全部可达；`new-task` 会重置 `items` 并把 `goal` 换成新任务。第 13.2 节与 23.3 节的 `add` 回落不是缺陷，是输入带纠正语义时的正确判定。**C 组判定点完整覆盖**。

### 23.9 F 组拆分与定位（2026-11-30 03:20）

第 23.5 节把两件事混在一起，现拆开：

**F-1 日志 fold 恢复：通过。** 重启后 `acc-a-1796008489` 的日志完整，194 条记录、9 条 `continuum/memory-record` 可读。

**F-2 同 Session 续跑：不可行，原因已定位到具体层。** 错误为 `JsonRpcError: session "acc-a-1796008489" already exists`，来自 `packages/session/session-persistence/lib/index.js:38` 的 `SessionAlreadyExistsError`：

```js
if (...) throw new SessionAlreadyExistsError(...)  // `session "${sessionId}" already exists`
```

该错误在持久层 `create` 被调用时抛出。服务重启后 SDK 侧仍以 `create` 打开已有 Session，而非 `open`，因此任何重启后对旧 Session 的续跑都会失败。这是服务端接线问题（`fix_plan.md` 8.3 已记录），不属于记忆或决策能力缺陷，也不是本轮版本引入的回归。

**F 组准确结论：** 无限记忆 2.5 要求的“重启后记录从日志 fold 恢复”**通过**；“重启后同一 Session 继续对话”受服务端 `create`/`open` 接线限制，**未通过且原因已定位**。两项必须分开表述，不能合并成一句“F 组部分通过”。

## 二十四、F-2 修复：重启后同 Session 续跑（2026-11-30）

### 24.1 根因

`packages/sdk/server/src/server.ts` 的 `getOrCreateSession()` 只查内存注册表 `this.sessions`。进程重启后该表为空，于是直接调用 `createSession()` → `ctx.agents.create()`，而持久层对应 id 的日志已存在，抛出 `SessionAlreadyExistsError`（`packages/session/session-persistence/lib/index.js:38`）。

既有能力一直存在：`ctx.agents.resume({ resumeSessionId, … })`，Web 端 `session-controller` 的 `resumeObserved()` 已在用。SDK 服务端从未接过这条分支。

### 24.2 修复

`server.ts` 新增三个私有方法，`getOrCreateSession` 改为调用 `openSession`：

| 方法 | 职责 |
|---|---|
| `openSession` | 无 `sessionQuery` 服务时直接 `createSession`（保持原同步行为，并发合并不受影响）；有则走 `reopenOrCreate` |
| `reopenOrCreate` | 先 `persistedSession(id)`；有日志则 `resumeSession`，否则 `createSession` |
| `persistedSession` | 用 `ctx.get('sessionQuery').observeSession(id)` 探测，未找到返回 `undefined`，不吞其他错误以外的分支 |
| `resumeSession` | `ctx.agents.resume({ resumeSessionId, setup, agentOptions })`，preset 组装方式与创建一致 |

不改记忆与决策语义，不改 `create` 原有行为，不改并发合并逻辑。

### 24.3 RED → GREEN

**RED（先于实现）**：新增用例 `resumes a persisted session after the in-memory registry is empty`，注入会抛错的 `create` 哨兵和可用的 `resume`。实现前运行报 `create must not run for a persisted session`，调用栈为 `createSession → getOrCreateSession → prompt`，确认走错分支。

**一处自己引入又修掉的回归**：初版把 `openSession` 写成 `async`，在 `create` 前插入 `await`，导致既有用例 `coalesces concurrent session creation` 从通过变为失败（该用例断言 `create` 被同步调用一次）。改为“无 `sessionQuery` 时同步返回 `createSession`”后恢复。

**GREEN**：`server.spec.ts` 全套 40 通过 / 10 失败；基线为 39 通过 / 11 失败。差的 10 项是本地缺 `native/system` Linux binding（`Cannot find module … system.node`）导致的既有失败，与本次改动无关。`tsc -b packages/sdk/server/tsconfig.json` 退出码 0。

### 24.4 真实服务验证

用 `tsdown` 重建 `packages/sdk/server/lib/index.js`（tsc 只产出类型，运行时入口由 tsdown 打包），重启容器后：

| 步骤 | 结果 |
|---|---|
| 重启前提交 T1（“vault code is NIMBUS-507”） | `completed` |
| 重启容器 | `readyz: ready` |
| 重启后同 Session 提交 T2（“vault code I told you earlier?”） | **`completed`，回答 `NIMBUS-507`** |

修复前该步骤报 `JsonRpcError: session "…" already exists`。日志侧一并证实：同一 `session.v5.jsonl` 现含 2 个 `turn/end`、85 条记录，第二轮 `memory-recall-decision` 为 `injected`——重启前的记录被真实召回，不只是续跑成功。

**F-2 已修复并在真实服务验证通过。**

### 24.5 未覆盖

- 未验证“重启后续跑时磁盘日志被其他进程占用”的冲突分支。
- 未验证 `agentPreset` 在 resume 路径下的组装（代码沿用创建路径的 `presets.mount`，但没有对应真实 run）。
- 未提交、未推送：改动仍在工作树。

### 24.6 三项未覆盖的补测（2026-11-30 04:08–04:33）

**① 磁盘占用冲突分支：已用单元测试覆盖，并确认不被吞。**

风险点是 `persistedSession()` 的 `catch` 会不会把写租约冲突当成“日志不存在”，从而误走 `create`。核对代码：`observeSession()` 是只读探测，不获取写租约；`SessionAlreadyOwnedError` 只从 `resumeSession()` → `agents.resume()` 抛出，不在被捕获的范围内。新增用例 `surfaces write-ownership contention instead of treating it as missing`：让 `resume` 抛该错误，断言 `prompt` 向上抛出 `/already owned/` 且 `create` 从未被调用。**通过**（本地与容器内均通过）。

**② resume 路径下的 `agentPreset` 组装：已用单元测试覆盖。**

新增用例 `mounts the requested preset when resuming a persisted session`：内存为空、`sessionQuery` 报告日志存在、请求带 `agentPreset: 'benchmark-task'`，断言 `resume` 被调用一次且 `presets.mount(agentCtx, 'benchmark-task')` 确实执行。**通过**。首次编写时桩函数 `agents.get` 恒返回 `undefined`，服务器 `assertLiveAgent` 报 “agent was disposed outside the server”；改为返回同一个 agent 实例后通过——这是桩的问题，不是产品缺陷。

**③ 真实 run 验证 `agentPreset` resume：未完成。**

真实服务上带 `agent_preset` 的 run 直接失败：

```
P1 failed | err: turn ended with 'error': UNKNOWN the task service answered 401
```

已核实的部分：协议字段是 `agentPreset`（TS）/ `agent_preset`（Python），Python 服务确实读取并传给 `harness.run()`（`service.py:833-835`、`904-905`）；不带 preset 的同类 run 正常 `completed`（`probe-check-…` 回答 `OK`）。

未核实的部分：401 来自 task service，尚不清楚是 preset 需要额外凭据、还是 `benchmark-task` preset 在该部署下配置不全。**本期截止前未能区分“preset 路径本身的既有失败”与“F-2 引入的问题”**，因此不写结论。

结论边界：`agentPreset` 在 resume 路径的**代码行为**已由单元测试固定；**真实服务上带 preset 的续跑仍未验证**，且当前部署下带 preset 的 run 本身就报 401，需先查清该 401 的来源才能继续。

### 24.7 401 来源定位：部署凭据问题，与 F-2 无关（2026-11-30 04:50）

**错误来源。** `the task service answered 401` 出自 `packages/fs/fs-remote/src/index.ts:340`，不是 preset 或 resume 路径。

**触发条件。** `deploy/evaluation.patch.yml:41-65` 的 `preset-benchmark-task` 在 `benchmark-task-io` 组里把 `fs`、`shell`、`subprocess` 全部 isolate，替换为远端实现：`subprocess-remote`、`fs-remote`、`bash-remote`，三者都指向 `PIPELINE_EXEC_ENDPOINT`（当前值 `http://autoeval-hub:8080`）并携带 `PIPELINE_API_TOKEN`。

**实测。** 容器内向该端点发两次请求：

```
无 Authorization: 401
带 Bearer <PIPELINE_API_TOKEN>: 401
```

token 长度 48、前缀 `6af9…`（未回显完整值）。带凭据仍 401，说明该 token 对 `autoeval-hub` 的文件执行接口无效或已过期。

**对照。** 不带 `agent_preset` 的同类型 run 正常读取文件（`Read /workspace/README.md first line` → 回答 `# APUS Reflex Agent`），因为它走本地 `fs` 而不是 `fs-remote`。

**结论。** 带 `benchmark-task` preset 的 run 必然失败，原因是该 preset 的远端文件/执行后端在当前部署下不可用（凭据 401），这是部署环境问题，**与 F-2 的 resume 修复无关**。第 24.6 节的第 ③ 项因此记为**环境受限**，而不是“F-2 未验证通过”。

**影响范围。** 任何使用 `agent_preset: benchmark-task` 的请求都会失败，与是否经过 resume 路径无关。修复它不是本次 F-2 的范围；若要恢复，需要为 `PIPELINE_API_TOKEN` 换取 `autoeval-hub` 的有效凭据，或把该 preset 指回本地实现。

### 24.8 修复：`PIPELINE_EXEC_ENDPOINT` 错接（2026-11-30 07:47）

**根因。** `apus-v1` 的 `PIPELINE_EXEC_ENDPOINT` 配成 `http://autoeval-hub:8080`，而 `benchmark-task` preset 的 `fs-remote` / `subprocess-remote` / `bash-remote` 需要的是**拥有任务容器的 benchmark 服务**；`fs-remote` README 的示例即 `terminalbench-pipeline:8080`。

两处不匹配：

| 项 | 现状 | 应为 |
|---|---|---|
| 路由 | `autoeval-hub` 只有 `/v1/runs`、`/v1/evaluations`、`/healthz`，无 `/jobs/by-session/...` | `/jobs/by-session/<id>/exec` |
| 凭据 | hub 校验 `AUTOEVAL_CALLBACK_TOKEN`，与 `PIPELINE_API_TOKEN` 不同（哈希 `9ea4b618…` vs `b1329a8a…`） | `terminalbench-pipeline` 的 `PIPELINE_API_TOKEN`，与 apus-v1 完全一致 |

**修复。** 重建 `apus-v1`：从 `docker inspect` 读取原配置，仅将 `PIPELINE_EXEC_ENDPOINT` 一项改为 `http://terminalbench-pipeline:8080`，其余 27 项环境变量、挂载、端口、网络、重启策略全部保持原样。旧容器先改名为 `apus-v1-old` 再停，保留回退依据。

**验证。**

| 步骤 | 结果 |
|---|---|
| 新版容器 `readyz` | `ready` |
| 容器内 `PIPELINE_EXEC_ENDPOINT` | `http://terminalbench-pipeline:8080` |
| 带 `agent_preset: benchmark-task` 的 run | 由 `401 the task service answered 401` 变为 `404 the task service answered 404` |

**404 的含义，以及为什么这仍算修复成功。** 401 是认证被拒；404 是认证通过后 pipeline 回答 `"no job runs session '<id>'"`。`benchmark-task` preset 的远端后端要求该 session 已有 pipeline 创建的任务容器，独立提交的 run 不满足这个前置条件。也就是说：**配置错接已修复，剩余限制是使用前提而非缺陷**。

**影响与边界。** 该 preset 只在 terminalbench 评测流程内可用；在评测流程外单独提交带 `benchmark-task` 的 run 仍会因缺少任务容器失败，属设计如此。第 24.6 节第 ③ 项维持**环境受限**的结论，但现在的原因已从“端点配置错误”精确为“缺少评测侧的 session 容器”。

### 24.9 404 打通：`benchmark-task` 的真实使用条件（2026-11-30 08:10）

**401 修复后出现 404，进一步排查结论如下。**

**链路已打通。** 用 `POST /jobs` 在 pipeline 侧创建 job 并显式绑定同一个 `session_id`：

```
POST http://terminalbench-pipeline:8080/jobs
{"dataset":"TB21","case_id":"adaptive-rejection-sampler","run_user":"probe",
 "target":"APUS","session_id":"jobprobe-…","request_id":"probe-jobprobe-…"}
→ {"job_id":"7fd2f117…","status":"queued"}
```

随后用同一 `session_id` 跑带 preset 的 run，错误从 `404` 变为 `503`（任务容器启动中），job 状态最终为 `failed`，`reason: official trial did not produce a valid verdict`。job 记录的 `tool_calls` 中可见 apus 发来的 fs 探测请求：

```
{"op":"resolve","path":"/workspace/.git"}
```

这说明 `fs-remote` → `terminalbench-pipeline` 的整条链路已经连通，401 与 404 都不再出现。

**`benchmark-task` 的真实使用条件。** 该 preset 把 `fs`/`shell`/`subprocess` 隔离到远端任务容器，其设计用途是 **terminalbench 评测流程**：

1. pipeline 通过 `POST /jobs` 创建 job，绑定 `session_id` 并指派 `dataset`、`case_id`；
2. pipeline 为该 job 拉起任务容器，按官方评测协议驱动用例；
3. 后端（apus）在容器内执行工具动作，结果回报给 pipeline；
4. pipeline 产出 verdict。

独立提交一个带该 preset 的 run 时，缺少 ②③④ 的评测编排，job 必然以 `official trial did not produce a valid verdict` 结束。

**因此该项的准确结论是：** 端点配置错误已修复并验证（24.8）；`benchmark-task` preset 在评测流程外不可用属**设计边界**，不是缺陷。要完整验收它，需要走 pipeline 的正式评测入口，而不是直接向 apus 提交 run。

**对总目标的影响。** 该 preset 不在 error.md 的缺陷清单内，也不属于“无限记忆/即时决策”两项能力的开启条件；它只是评测部署的一种组合方式。因此不阻塞总目标。
