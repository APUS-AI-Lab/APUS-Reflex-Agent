# P8b：正式监控挂载与运行事实

阶段：P8b 正式挂载切片，2026-12-12 17:55–18:20 UTC，提前完成本地挂载验收。基线 APUS `f94d851fde`、[P8a 协议](H8a.md) 和 [共用请求视图](H8b-view.md)。

改动：两臂正式评测补丁和 System3 运行补丁、原生监控 `mount.ts` 与 `index.ts`、加载/SDK 监控测试、Python 服务与回归。补丁以 `DSH_MONITOR_EVENT_URL` 为选择目标，发往 `DSH_EVENT_CALLBACK_URLS` 明确批准的目标；无配置时不挂原生监控。启用原生挂载时停用占用同一服务名的旧遥测实现，否则保留旧实现。认证仍由发送器从环境读取，补丁不存凭据。队列同时受字节和条数限制。

接口与行为：原生 `run/start` 从实际 Loader 提供的启动记录读取实例、清单摘要、源提交和工作树状态。只从同一 Session 的 Agent 读取实际已初始化的路线和显式输出预算；实际派发仍以原生请求视图为准。缺清单标 `unverified`。Python 当运行时声明原生监控且正式配置的目标与任务目标不一致时，不发送当前请求，不把任务事件静默送到另一接收端；恢复也采用同一校验。

测试：APUS 根目录，Node 22.20.0。`./node_modules/.bin/vitest run packages/session/session-telemetry-autoeval packages/sdk/server` 28 文件、171 项通过、退出 0；随后补互斥与初始化路线，再跑 Loader 和监控重放两文件 6 项通过、退出 0。`PYTHONPATH=python/sdk/src python3 -m pytest python/sdk/tests/test_service.py python/sdk/tests/test_client.py -o addopts='' -q` 222 项通过、退出 0。三份补丁缺入口、缺互斥、实际运行事实缺失和目标误路由均有改前失败证据。

证据：补丁 RED（本地日志：`H8b-patches-red.log`）、互斥 RED（本地日志：`H8b-owner-red.log`）、启动事实 RED（本地日志：`H8b-runtime-facts-red.log`）、错目标 RED（本地日志：`H8b-route-red.log`）、补丁与启动事实最终复验（本地日志：`H8b-model-facts-final.log`）、Python 最终复验（本地日志：`H8b-route-final.log`）。局部测试发现同名启动事实服务已由真实 Loader 注册，改为使用原服务验证；修正 Python 默认接收端字段名后全组通过。

已知缺口：三份正式补丁解析成功，实际 Loader 测试用隔离配置和回环接收器；未用同版远端制品装配完整正式树。预登记事件缓冲和进程重启后不重跑 Agent 的补发仍需单独闭环；P10 候选、P12 真实证据不在本记录内。没有执行远端联网、部署或重启。
