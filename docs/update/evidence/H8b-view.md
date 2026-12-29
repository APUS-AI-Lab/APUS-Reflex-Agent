# P8b：SDK 与原生监控共用请求视图

阶段：P8b 请求视图切片，2026-12-12 17:43–18:03 UTC，提前完成。基线 APUS `f94d851fde`、[H4b](H4b.md)、[H8a](H8a.md)、[清单切片](H8b-manifest.md)。

改动：会话查询包新增 `src/request-view.ts` 并导出 `buildRequestView()` 和相关类型；SDK 原路径保留派发记录器和适配导出。原生监控调用同一读取器。两个调用方的包依赖、TypeScript 引用和锁文件链接同步。改动对应 SDK 的请求视图与重放监控测试；未切换真实发送端。

契约：公共读取器按实际 Session、派发序号和前缀重建请求，拒绝另一会话的派发和不合法前缀。原生监控只在 `llm/dispatch-settled` 已知实际结算位置后附 `request_view`；原始事件与重建结果的结算不一致或读取失败时附 `request_view_status: 'unverified'`，不从累计消息猜测。SDK RPC 与监控在同一 Session 可得到相同的原生请求内容。

验证：APUS 根目录、Node 22.20.0，`./node_modules/.bin/vitest run packages/sdk/server packages/session-query/session-query packages/session/session-telemetry-autoeval`，34 文件、336 项通过、0 失败、0 跳过，退出 0。改前依次复现公共读取不存在、两种历史监控缺视图、外部会话派发被接受；各相关入口改后同版通过。

证据：公共入口 RED（本地日志：`H8b-shared-view-red.log`）、监控 RED（本地日志：`H8b-monitor-view-red.log`）、归属 RED（本地日志：`H8b-view-ownership-red.log`）、最终回归（本地日志：`H8b-shared-view-final.log`）。测试用同一真实原生 Session 与隔离适配器比对读取值和模型输入。

已知缺口：压缩摘要的发送端尚不记录可核对的实际摘要派发，普通模型调用视图不能冒充摘要视图。P8b 正式挂载、运行事实、预登记缓冲和重启后缀仍未验收。不跑本机构建，不向真实服务发送数据。
