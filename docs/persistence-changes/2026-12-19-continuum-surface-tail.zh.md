---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-19-continuum-surface-tail

[English](2026-12-19-continuum-surface-tail.md) | 中文

## 概述

召回查询可引用同一会话中上一次扫描未变化的末尾消息。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-19-continuum-surface-tail
baseline: false
changes:
  - root: "event:continuum/memory-recall-decision"
    previous: "2026-12-14-continuum-hybrid"
    after: "a60b6a4665755cf2cc984f7d1c37decfb847abc18795bb0b4b0dc66e1d0a7d1e"
    decision: same-version
  - root: "event:continuum/memory-retrieval"
    previous: "2026-12-14-continuum-hybrid"
    after: "c934f56378e408ed2e1343d4630c505baeddc006e0e61af9c2f6c3ace64f49d3"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

旧查询仍按完整消息读取。可选的 surfaceTail 标明来源事件和沿用条数。消息身份、角色、来源或正文有变化的部分保留原文，模型输入不变。

<a id="verification"></a>
## 验证

远端运行 context.spec.ts 和 recall-facts.spec.ts 共 58 项通过，覆盖详细追踪和仅记录决策两条路径。

<a id="dev-note"></a>
## 开发备注

无。
