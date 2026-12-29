---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-14-continuum-hybrid

[English](2026-12-14-continuum-hybrid.md) | 中文

## 概述

将 SessionHeader.version 从 5 升到 6，对应 Continuum 混合多路召回写入方，并确认它改动的五个 Continuum 持久化 roots：memory-budgeted、memory-decision、memory-recall-decision、memory-retrieval 和 memory-write-result。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-continuum-hybrid
baseline: false
changes:
  - root: "SessionHeader"
    previous: "2026-11-08-session-format-v5"
    after: "2f59bdc20b513c0b072ce0f0f3d6421bfe88bd6b866dccfbae315090081b2d63"
    decision: version-bump
  - root: "event:continuum/memory-budgeted"
    previous: "2026-11-17-recall-prefix-audit"
    after: "c7cb8181869073311bd4e61d8642d9a07f5bb5ee295c770afe43562418365a69"
    decision: version-bump
  - root: "event:continuum/memory-decision"
    previous: "2026-12-13-continuum-taxonomy-receipts"
    after: "7ded49db3d85af3e663e3d7741b34143068866d030b9c56948a87dc5d6f23a07"
    decision: version-bump
  - root: "event:continuum/memory-recall-decision"
    previous: "2026-12-12-native-replay-monitor-facts"
    after: "f37a97c9118cf9d96bf6e41b23d10a6c00041a35d634699e0f1a56e01593138d"
    decision: version-bump
  - root: "event:continuum/memory-retrieval"
    previous: "2026-11-09-continuum-source-facts"
    after: "278375be88b7be675955b58994ed9549709c6ffddb2b971f92e785c132d250ec"
    decision: version-bump
  - root: "event:continuum/memory-write-result"
    previous: "2026-11-09-continuum-source-facts"
    after: "96c8b7b92b8fcb6b433675f2bc9240524c0d11a3fa6bf0784f8eb1cf11781f38"
    decision: version-bump
```

<a id="compatibility"></a>
## 兼容性

V5 事件经相邻 V5→V6 迁移后语义不变；新增的 candidatePool、routeId、index、drop reason 与 indexStatus 取值只由 V6 写入。fused、snapshot、K1、K2 等可选字段缺失表示未知，不代表 0 分、未评分或已结算。旧代际不重写、不删除，读取方也不回退读取它们。

<a id="verification"></a>
## 验证

pnpm exec vitest run packages/session/session-format-v5-to-v6/tests/migration.spec.ts packages/session/session-format-catalog/tests/catalog.spec.ts packages/session/session-format-catalog/tests/current.spec.ts packages/session/session-format-catalog/tests/preset-migration.spec.ts：44 个测试通过。pnpm run verify-session-format-catalog：通过。

<a id="dev-note"></a>
## 开发备注

无。
