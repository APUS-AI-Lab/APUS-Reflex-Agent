---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-19-continuum-evidence-selection

English | [中文](2026-12-19-continuum-evidence-selection.zh.md)

## Summary

Record optional failure stages, HTTP status codes and evidence selection in Continuum decision and admission receipts.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Readers accept earlier receipts without these fields. Missing status is not success. Only settled judgements may supply active evidence; source text and session format version are unchanged.

<a id="verification"></a>
## Verification

Remote isolated Vitest runs exercised the original profile, failed HTTP requests with status readback, source permissions and final selected excerpts.

<a id="dev-note"></a>
## Dev Note

None.
