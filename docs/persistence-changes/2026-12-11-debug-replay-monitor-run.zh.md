---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-debug-replay-monitor-run

[English](2026-12-11-debug-replay-monitor-run.md) | 中文

## 概述

在重放意图中保留 Debug 重放与当前提问共用的监控运行标识。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-debug-replay-monitor-run
baseline: false
changes:
  - root: "event:debug/history-replay-intent"
    previous: "2026-12-11-debug-history-replay-resume"
    after: "863dc788209391fac5ee6a097ec3f238cb1519fc8b9664e80368407db5c2575d"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

新增字段为可选字段。旧重放意图不请求原生监控。

<a id="verification"></a>
## 验证

SDK 与原生监控回归 156 项通过；中断测试验证重用原监控运行，并且只在当前轮次收口。

<a id="dev-note"></a>
## 开发备注

无。
