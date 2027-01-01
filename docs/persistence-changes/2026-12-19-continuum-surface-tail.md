---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-19-continuum-surface-tail

English | [中文](2026-12-19-continuum-surface-tail.zh.md)

## Summary

Recall queries can reference an unchanged suffix of an earlier scan in the same Session.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Existing queries contain all inspected messages inline. The optional surfaceTail identifies the prior event and the number of unchanged trailing rows; changes in identity, role, source or text are recorded inline. No model input changes.

<a id="verification"></a>
## Verification

58 Continuum tests passed in context.spec.ts and recall-facts.spec.ts, including both detailed and decision-only recording.

<a id="dev-note"></a>
## Dev Note

None.
