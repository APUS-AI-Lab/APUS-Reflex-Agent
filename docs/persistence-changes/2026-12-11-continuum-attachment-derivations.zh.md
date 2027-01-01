---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-continuum-attachment-derivations

[English](2026-12-11-continuum-attachment-derivations.md) | 中文

## 概述

在记忆记录事件中保留调用方提供的附件派生证据。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-continuum-attachment-derivations
baseline: false
changes:
  - root: "event:continuum/memory-record"
    previous: "2026-11-09-continuum-source-facts"
    after: "f431ea8858ecb3a22d21285ae7fabeeb5518782d1b47964bc0a75a2331aa78ad"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

记录和前驱中的派生证据都是可选字段。旧记录缺少证据仍有效，恢复时不会补造。

<a id="verification"></a>
## 验证

Continuum 本地套件 369 项通过、1 项跳过；记录与持久化套件 30 项通过，包括从 JSONL 读回。

<a id="dev-note"></a>
## 开发备注

无。
