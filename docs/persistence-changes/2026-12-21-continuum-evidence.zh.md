---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-21-continuum-evidence

[English](2026-12-21-continuum-evidence.md) | 中文

## 概述

Continuum 在既有准入、索引和选择事件中增加可选的原文区间、写入分类、问题目标、请求批次、集合覆盖情况和证据标注。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-21-continuum-evidence
baseline: false
changes:
  - root: "event:continuum/memory-admission"
    previous: "2026-12-19-continuum-evidence-selection"
    after: "537c5e86181fe09938e1d8fbe8fad445acf35aaf2f7d0b77c501bcbff9cf3aaf"
    decision: same-version
  - root: "event:continuum/memory-decision"
    previous: "2026-12-19-continuum-evidence-selection"
    after: "5adfee092e4cd839fb71651a1a906aac51ef05ef739590e2cb2d2b08eecdd71e"
    decision: same-version
  - root: "event:continuum/memory-index"
    previous: "2026-12-13-continuum-taxonomy-receipts"
    after: "e84848fd0068a6c7d6d03480bb8e46e39a1be96d19ae102b1fb80fc8488cd7ad"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

新增字段均可省略。缺少分类或覆盖信息时按未知处理。单次请求的历史回执继续沿用原有判定题绑定，不要求重新分类。

<a id="verification"></a>
## 验证

准入测试核对了原文区间以及未确认请求在恢复时不会重发。选择器和 Loader 测试核对了多批请求、持久化回执以及主模型实际可见的标注。

<a id="dev-note"></a>
## 开发备注

无。
