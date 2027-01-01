---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-native-monitor-intent

English | [中文](2026-12-11-native-monitor-intent.zh.md)

## Summary

Records the producer identity before a native run can claim Session events.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-native-monitor-intent
baseline: false
changes:
  - root: "event:monitor/run-intent"
    previous: null
    after: "dad4760534b1c2f48b33187be28c07eac5aea80879076ab3e10fbb224f809702"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The event is log-only and ignorable. It does not affect model history. Older code can skip it; older logs cannot claim an intent that was not written.

<a id="verification"></a>
## Verification

Session, telemetry, and AutoEval backend tests: 604 passed. The JSONL fixture verifies readback, absence of persistence, and duplicate registration.

<a id="dev-note"></a>
## Dev Note

None.
