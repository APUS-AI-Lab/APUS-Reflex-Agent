# P8c：五个非 SDK 生产者的监控登记

阶段：P8c；2026-12-12 17:07 UTC 开始，17:32 UTC 截止。基线 APUS `f94d851fde`、[H0](H0-baseline.md) 和 [H8a](H8a.md)。旧 Web、ACP、调度和 webhook 有登记入口，headless 没有；旧入口登记失败后仍可投递。

改动文件：headless `src/index.ts`、`tests/headless.spec.ts`；Web session-controller `src/commands.ts`、`tests/prompt-router.host.spec.ts`；ACP `src/session.ts`、`tests/bridge.spec.ts`；调度 `src/runtime.ts`、`tests/native-monitor.spec.ts`；webhook `src/session.ts`、`tests/session.spec.ts`。未改 SDK、协议、监控后端或部署配置。

接口与行为：实际投递前 headless、Web 和 ACP 登记 manual，调度登记 schedule，webhook 登记 condition。Web 原请求键向监控原样传递，steer 不另开 run；调度仍为同批次一次消息、同一个 run。webhook 保留消息的规则 ID 和送达 ID。子 Session 继续由根登记归集，不从子 Session 再登记一个根 run。配置了监控时，登记失败阻止投递；成功登记后因取消或同步投递失败，执行既有监控收尾。未配置监控时保留既有投递和回退路径。

测试：APUS 根目录，`PATH=/opt/node22/bin:$PATH ./node_modules/.bin/vitest run packages/bundle/headless packages/api/session-controller packages/acp/acp packages/schedule/schedule packages/webhook/webhook`，85 文件、2078 项通过、0 失败、0 跳过，退出 0。随后将调度同步拒绝投递的收尾限定在尚未投递的分支；调度单包复验 21 文件、849 项通过，退出 0，其余文件未变。编写 headless、webhook 与调度反例后，改前 4 失败、77 通过、退出 1；Web 与 ACP 的新拒绝用例在此基础上补验。

证据：失败基线（本地日志：`H8c-red.log`）、五入口回归（本地日志：`H8c-final.log`）、调度最后复验（本地日志：`H8c-schedule-settlement.log`）。已有调度合成入口走运行时监控；其他入口分别在现有 Agent 或 RPC 夹具核对登记与实际投递。未取得真实服务下五入口逐一的 run/start、run/end 读回，不把夹具等同正式验收。

已知缺口：P8b 的预登记缓冲与正式装配仍未接入，本期不验证已排队 Web 请求在该正式配置下的迟到收尾；真实六类触发与跨入口 lineage 的收口待 P10/P12。只做本地变更并保留锁定的历史状态。

下一阶段可依赖：各入口按真实触发登记；已配置监控时若登记失败，没有模型投递；监控挂载、运行事实与共享请求视图独立由 P8b 负责。
