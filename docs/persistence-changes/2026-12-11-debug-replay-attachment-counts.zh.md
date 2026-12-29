---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-debug-replay-attachment-counts

[English](2026-12-11-debug-replay-attachment-counts.md) | 中文

## 概述

记录调试历史重放前核对的附件引用数。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-debug-replay-attachment-counts
baseline: false
changes:
  - root: "event:debug/history-replay"
    previous: "2026-12-10-continuum-history-replay"
    after: "7f560a3585193e381a305ef9d061ee1f4878e3b7b5dc8ae3c42da1f8414aef26"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

附件统计为可选字段。旧回执不提供计数，SDK 不补算。附件核对失败时不能发送当前提问。

<a id="verification"></a>
## 验证

SDK Server 和协议：143 项测试通过。Python SDK 客户端：54 项通过。

<a id="dev-note"></a>
## 开发备注

无。
