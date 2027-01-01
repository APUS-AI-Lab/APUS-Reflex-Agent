---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-21-continuum-evidence

English | [中文](2026-12-21-continuum-evidence.zh.md)

## Summary

Continuum records optional source ranges, admission classifications, query goals, request batches, collection coverage and evidence annotations in its existing admission, index and selection events.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

All additions are optional. Readers treat missing classifications and coverage as unknown. Historical single-request receipts retain their original question bindings and do not require reclassification.

<a id="verification"></a>
## Verification

The admission tests exercised source offsets and replay without resending an unconfirmed request. The selector and Loader tests checked multiple requests, stored responses and model-visible annotations.

<a id="dev-note"></a>
## Dev Note

None.
