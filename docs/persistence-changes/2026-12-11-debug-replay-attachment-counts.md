---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-debug-replay-attachment-counts

English | [中文](2026-12-11-debug-replay-attachment-counts.zh.md)

## Summary

Records the attachment references checked before debug history replay.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-debug-replay-attachment-counts
baseline: false
changes:
  - root: "event:debug/history-replay"
    previous: "2026-12-10-continuum-history-replay"
    after: "7f560a3585193e381a305ef9d061ee1f4878e3b7b5dc8ae3c42da1f8414aef26"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Attachment counts are optional. Older receipts do not claim counts, and the SDK does not infer them. Replay will not permit the current prompt when reference verification fails.

<a id="verification"></a>
## Verification

SDK Server and protocol: 143 tests passed. Python SDK client: 54 tests passed.

<a id="dev-note"></a>
## Dev Note

None.
