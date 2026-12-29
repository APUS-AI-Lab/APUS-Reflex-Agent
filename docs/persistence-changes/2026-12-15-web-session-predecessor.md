---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-web-session-predecessor

English | [中文](2026-12-15-web-session-predecessor.zh.md)

## Summary

The Web monitor stores the preceding registered run in each new ordered Session intent.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-web-session-predecessor
baseline: false
changes:
  - root: "event:monitor/run-intent"
    previous: "2026-12-15-web-session-trace-scope"
    after: "64d84390f3a1d60560fa3735c469a4cb9f6331fc80cbdfdde3a1fe8a8fe7c98a"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The field is optional in the Session format. A null value starts an ordered chain. Existing intents without this field remain readable and keep their original delivery format during recovery.

<a id="verification"></a>
## Verification

The native monitor and SDK replay suites passed 39 tests, including cold Web resend, missing source and terminal recovery, and skipped orphan intents.

<a id="dev-note"></a>
## Dev Note

None.
