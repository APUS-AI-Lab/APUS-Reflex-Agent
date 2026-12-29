---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-19-continuum-evidence-selection

[English](2026-12-19-continuum-evidence-selection.md) | 中文

## 概述

在记忆选择和准入回执中增加可选的失败阶段、HTTP 状态码及选证信息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-19-continuum-evidence-selection
baseline: false
changes:
  - root: "event:continuum/memory-admission"
    previous: "2026-12-13-continuum-taxonomy-receipts"
    after: "e314c0ff11f11949c1aeafbe8b31191dc7ec219f32cb045e76a7aaa5b6862f4e"
    decision: same-version
  - root: "event:continuum/memory-decision"
    previous: "2026-12-14-continuum-hybrid"
    after: "9ea7328b827d4c8dd37bb403e0325a34519f68488bc38e7fc60e1687d5f64a43"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

仍可读取没有新字段的旧回执，缺少状态码不代表成功。主动模式只能使用已结算的有效判定，不改写原文或会话格式版本。

<a id="verification"></a>
## 验证

已在远端隔离环境中用 Vitest 检查原有配置、HTTP 错误状态读回、来源权限和最终选中的摘录。

<a id="dev-note"></a>
## 开发备注

无。
