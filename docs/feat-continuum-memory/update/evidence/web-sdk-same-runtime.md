# Web 与 SDK 同运行时验证记录

保留现有 `19500` 与 `19503` Web 实例；SDK 必须连接各自正在服务 Web 的 APUS 运行时。Web 默认轨迹用户使用 `账号ID-yyyyMMddHH`，无已确认账号时只用 `yyyyMMddHH`。时间按 UTC 年月日时取值。显式评测用户标识不加时间。

## 当前恢复点

2026-12-14，本地仓库从 `447e6fcd6a` 切换为 `d7302a96c3` 后未提交改动消失。按用户确认，从远端验证副本逐文件恢复 23 个文件，另补回 4 份 SDK 文档。恢复前逐文件比对两个提交；本次范围内的原有内容一致，工作区无待覆盖改动。未切换分支，未提交。原未跟踪的 `修正方案.md` 不在远端副本，未基于猜测重建。

验证目录：`gpu004:/home/ares/apus-web-sdk-check.i5FMuv`。恢复后把 `d7302a96c3` 相对原基线的差异叠加到独享验证副本：`restore-host.log` 记录搭载 Web Session Controller 和 SDK 服务端的 48 个测试文件、517 项通过；`restore-typecheck.log` 的宿主类型检查退出 0。`restore-python.log` 记录 SDK 客户端和 HTTP 服务 231 项通过。未部署、不重启现网、未提交评测。

## 分期证据

| 验证范围 | 结果与定位 |
| --- | --- |
| Web 轨迹用户生成与重试 | `phase1-host-red.log` 记录原代码 3 个定向失败；`phase1-host-green.log` 记录 396 项宿主和监控回归通过。`phase1-client-baseline.log` 记录隔离副本中 8 个客户端套件在原代码也无法加载 Web 应用包，不计入通过。 |
| Python 与 HTTP 适配 | `phase2-red.log`、`phase3-red.log` 分别记录连接能力、运行时复用及任务覆盖配置的定向失败；`phase3-regression.log` 记录修复后 231 项通过，含私有 HTTP 的实际认证。 |
| Node SDK 范围、私有连接和归属 | `phase4-red-verified.log` 记录原代码泄出无关子会话通知；`phase5-regression.log` 记录真实本地套接字测试；`phase6-regression.log` 记录包含冷 Web 会话拒绝和归属重开在内的 155 项通过。 |
| Web 会话与投影流 | `phase7-red.log` 验证旧版 Web 仍能直接读取私有会话且没有创建互斥；`phase7-regression.log` 记录 363 项通过。`phase8-red.log` 记录全量投影流仍包含私有根和子会话；`phase8-green.log` 记录补上过滤后 32 项通过。 |

## 当前 Web 权限与轨迹要求

2026-12-14 用户明确保留现有 Web 权限，允许已认证的 Web 用户访问和操作 SDK 会话。此前要求隐藏 SDK 会话、收紧 Web 文件或执行权限的方案不再适用；SDK 机器鉴权与防误认领仍保留。会话归属、评测批次用户和实际操作入口是三项不同的事实，轨迹须分别记录。出自 Web 的操作不能因为发生在 SDK 会话中而标为 SDK。

在 `d7302a96c3` 上移除了 Web 隐藏与拒绝逻辑，保留 Web 与 SDK 并发创建时的防误认领逻辑。`web-sharing-red.log` 记录旧代码会屏蔽 SDK 会话；`web-sharing-green.log` 记录 26 个文件、363 项通过，覆盖 Web 列表、检查、实时通知、投影和取消 SDK 会话；`web-sharing-typecheck.log` 对应命令退出 0。上述仍是远端隔离测试。

## Web 与 SDK 提交来源

Web 和 SDK 在接纳当前用户消息时分别写入 `source.entrypoint: web`、`source.entrypoint: sdk`。旧记录及导入历史不补标。`entrypoint-red.log` 记录两条入口用例在旧版均缺失字段；`entrypoint-green.log` 最终 48 个文件、517 项通过，`entrypoint-typecheck.log` 对应命令退出 0。旧的时区断言曾因额外字段失败，对齐后保留时区和原字段的精确断言。持久类型兼容记录为 [2026-12-14-user-entrypoint](../../persistence-changes/2026-12-14-user-entrypoint.md)，不新增原生事件。尚未验证其他控制操作的来源、Langfuse 读回、两套现网装配或真实评测。
