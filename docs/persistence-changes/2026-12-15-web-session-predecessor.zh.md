---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-15-web-session-predecessor

[English](2026-12-15-web-session-predecessor.md) | 中文

## 概述

Web 监控在启用有序投递的会话登记中保存前一轮编号。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-web-session-predecessor
baseline: false
changes:
  - root: "event:monitor/run-intent"
    previous: "2026-12-15-web-session-trace-scope"
    after: "64d84390f3a1d60560fa3735c469a4cb9f6331fc80cbdfdde3a1fe8a8fe7c98a"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

会话格式将此字段定义为可选。空值表示有序链的首轮。已有登记缺少字段时仍可读，恢复时保持原投递格式。

<a id="verification"></a>
## 验证

原生监控与 SDK 重放共通过 39 项测试，覆盖 Web 冷重启补发、缺源事件和终态的恢复，以及跳过孤立登记。

<a id="dev-note"></a>
## 开发备注

无。
