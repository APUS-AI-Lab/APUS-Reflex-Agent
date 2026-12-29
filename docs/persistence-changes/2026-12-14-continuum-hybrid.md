---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-14-continuum-hybrid

English | [中文](2026-12-14-continuum-hybrid.zh.md)

## Summary

Advances SessionHeader.version from 5 to 6 for the Continuum hybrid multi-route recall writer and acknowledges the five Continuum persistence roots it changes: memory-budgeted, memory-decision, memory-recall-decision, memory-retrieval, and memory-write-result.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

V5 events keep their meaning after the adjacent V5-to-V6 migration; the new candidatePool, routeId, index, drop-reason, and indexStatus values are written only by V6. An absent optional fused, snapshot, K1, or K2 field means unknown, not a 0 score, not unranked, and not settled. Older generations are not rewritten or deleted, and readers do not fall back to them.

<a id="verification"></a>
## Verification

pnpm exec vitest run packages/session/session-format-v5-to-v6/tests/migration.spec.ts packages/session/session-format-catalog/tests/catalog.spec.ts packages/session/session-format-catalog/tests/current.spec.ts packages/session/session-format-catalog/tests/preset-migration.spec.ts: 44 tests passed. pnpm run verify-session-format-catalog: passed.

<a id="dev-note"></a>
## Dev Note

None.
