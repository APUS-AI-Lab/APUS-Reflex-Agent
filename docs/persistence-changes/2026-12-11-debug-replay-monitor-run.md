---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-debug-replay-monitor-run

English | [中文](2026-12-11-debug-replay-monitor-run.zh.md)

## Summary

Retains the monitor run identity shared by Debug replay and its current prompt.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-debug-replay-monitor-run
baseline: false
changes:
  - root: "event:debug/history-replay-intent"
    previous: "2026-12-11-debug-history-replay-resume"
    after: "863dc788209391fac5ee6a097ec3f238cb1519fc8b9664e80368407db5c2575d"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The replay intent field is optional. Older replay intents do not opt in to a native monitor run.

<a id="verification"></a>
## Verification

SDK and native monitor regression: 156 tests passed. The additional replay interruption test reuses the original monitor and closes only on the current turn.

<a id="dev-note"></a>
## Dev Note

None.
