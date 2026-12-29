---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-web-session-trace-scope

[English](2026-12-15-web-session-trace-scope.md) | 中文

## 概述

在 Web 手动轮次的原生监控登记中保存可选的会话轨迹归档范围。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-web-session-trace-scope
baseline: false
changes:
  - root: "event:monitor/run-intent"
    previous: "2026-12-12-native-replay-monitor-facts"
    after: "93689148e8a95e20e2dff77c40e2ba640daaa072569c9b23621635b8959a4a47"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

未记归档范围的登记继续按运行归档。恢复时，发送端采用原登记的范围，并保留原运行 ID 与投递序号。

<a id="verification"></a>
## 验证

定向 Vitest 检查通过 68 个测试，涵盖 Web 请求重试、未设置范围的投递，以及通过实际加载器和 HTTP 接收端的恢复。

<a id="dev-note"></a>
## 开发备注

无。
