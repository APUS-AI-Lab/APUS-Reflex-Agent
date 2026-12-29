---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-continuum-attachment-derivations

English | [中文](2026-12-11-continuum-attachment-derivations.zh.md)

## Summary

Preserves caller-supplied attachment derivation evidence in memory record events.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

Both the record and predecessor fields are optional. A legacy record remains valid without derivation evidence; recovery does not invent it.

<a id="verification"></a>
## Verification

Continuum local suite: 369 passed, 1 skipped. The records and persistence suite: 30 passed, including recovery from JSONL.

<a id="dev-note"></a>
## Dev Note

None.
