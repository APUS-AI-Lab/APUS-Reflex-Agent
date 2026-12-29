---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-23-existing-memory-diagnostics

[English](2026-12-23-existing-memory-diagnostics.md) | 中文

## 概述

登记原有的选择检查点失败阶段和回放索引失败明细。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-existing-memory-diagnostics
baseline: false
changes:
  - root: "event:continuum/memory-decision"
    previous: "2026-12-21-continuum-evidence"
    after: "89b6a9ca1b31bd1890aaf1066eebe1f98383b69194203ecf67fac87ac53beffe"
    decision: same-version
  - root: "event:debug/history-replay"
    previous: "2026-12-11-debug-replay-attachment-counts"
    after: "0d49a438f59eef7b25a2f4d437a723a47c08b4f34bad019fcbff0284f663c27f"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧回执可以不含这两项诊断。它们不改变准入条件或操作结果。

<a id="verification"></a>
## 验证

用原有声明对照已登记目录，两处差异都是可选字段。

<a id="dev-note"></a>
## 开发备注

无。
