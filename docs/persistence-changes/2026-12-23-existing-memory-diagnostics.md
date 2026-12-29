---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-23-existing-memory-diagnostics

English | [中文](2026-12-23-existing-memory-diagnostics.zh.md)

## Summary

Describe the existing optional selection checkpoint failure and replay index failures.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-existing-memory-diagnostics
baseline: false
changes:
  - root: "event:continuum/memory-decision"
    previous: "2026-12-21-continuum-evidence"
    after: "89b6a9ca1b31bd1890aaf1066eebe1f98383b69194203ecf67fac87ac53beffe"
    decision: same-version
  - root: "event:debug/history-replay"
    previous: "2026-12-11-debug-replay-attachment-counts"
    after: "0d49a438f59eef7b25a2f4d437a723a47c08b4f34bad019fcbff0284f663c27f"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Older receipts omit both diagnostics. Neither field changes admission or the result of an operation.

<a id="verification"></a>
## Verification

Compared the existing declarations with the recorded inventory. Both differences are optional fields.

<a id="dev-note"></a>
## Dev Note

None.
