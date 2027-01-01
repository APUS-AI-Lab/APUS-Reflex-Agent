# 工具体调用证据合同

**`tool/body-execution` 只供执行重建，不新增可见 Observation。** `recordBodyEvidence` 默认关闭，关闭时不产生该记录；启用且具备同源提议时，APUS 才记录实际进入、实参快照和返回或异常证据。采集不完整时保留缺证，不能用 `tool/call`、`tool/ptc-dispatch-start` 或 `tool/result` 的值补足，也不据此声明已部署。

| 事实 | 生产端必须提供 | 重建器必须验证 |
|---|---|---|
| 来源与提议 | 同一个原生 Session；`proposalSeq` 指向顶层 `tool/call` 或 `tool/ptc-dispatch-start`；`callId` 与其 `callId` 或 `subCallId` 同值。PTC 还带 `rootCallId` 和 `parentCallId`。 | 使用原生序号，不能借别的会话或相邻事件。同号、同名、正文相同都不够。 |
| 实际进入 | 关联键 `tool/body-execution`，`phase=entered`；每次真实进入有不重复的 `invocationId`。给出来源版本限定的 `symbolRef`、运行时 `receiverId`、实参证据 `arguments`。 | 同一逻辑调用重试时可共用 `callId`，不能共用实际身份。只有实际执行点能记录此事件，不把提议、审批、调度或取消前补记当进入。 |
| 结算 | 同键，`phase=returned`、`threw` 或 `cancelled`；重复 `invocationId` 和原提议身份，带 `outcome`。 | 恰好结算一次；要求进入在前、身份一致。正常返回、异常与取消不互换；日志结果改写和后置提交不属于工具体返回。 |
| 值证据 | `arguments` 或 `outcome` 为 `{status: "recorded", value: …}` 或 `{status: "unavailable", reason: …}`，不要同时保存值和缺证原因。能合法记录的值必须由所有者提供已验证的 JSON，不通过遍历通用对象推测。明确的 `null` 可以是实际值；缺少 `value` 不算 `null`。 | 缺失或无权取得的合法字段不计完整。完整参数包括接收者与实际参数绑定；等待、改写、取消和后置阶段缺证不得用最终日志渲染填空。 |

APUS 在实际调用返回待结算的 Promise 或同步抛出后追加 `entered`，因此同步副作用可能先于该记录。结算记录原始返回或异常，不拿后置取消结果替代。`symbolRef` 当前是注册来源与工具名，不等于已定位的源码定义；值采集不到时应保留缺证原因。

结算可带 `sessionReadSeqs` 和 `sessionWriteSeqs`。前者指向本次工具体实际读取的对象版本，例如目标工具读取的开放轮次，以及 `get_goal` 读取的持久目标版本。目标修订号不变时，一条接纳的 `user/message` 也能推进目标的轮次计数；重建器保留该变化所依据的目标快照和接纳记录。实时激活状态不在此证据内。`sessionWriteSeqs` 指向 `todo_write` 提交的原生待办快照，或 `create_goal`、`update_goal` 从目标服务取得的原生变更回执。两类字段都只保存原生引用，不另存业务值。

重建器核对读取版本属于本次工具使用的开放轮次，写入引用来自提议之后、结算之前的原生状态记录，且必须与工具及其已记录操作相符。旧日志没有写入引用时仍可恢复待办版本，但不能判定写入者。即使工具随后抛错，已提交的写入仍成立。字段缺失不证明没有读写，也不证明已完成磁盘同步或覆盖了工具全部内部副作用。

缺少工具体记录时，只有同源的实际工具结算能精确定位到唯一提议，且有前置拒绝、审批未获准或派发前取消的证据，才登记为未进入工具体。`allow` 本身不是通过：守卫可依据 `decidedBy=guard` 和拒绝原因停止派发。实际结算有 `sourceEventSeqs` 时以它定位提议；调用编号被复用时，不能借另一次提议的工具体证据。缺少可判定证据仍标缺，不推断已经执行，也不生成成功边。

裁剪后的 `tool/result` 是历史替换，`sourceEventSeqs` 指向旧结果，不是新的提议。现行校验尚未为它单列分支，可能将历史替换拒为提议引用不匹配；[工具结果条目](apus_observations.md#event-tool-result)分开说明现状和目标规则。