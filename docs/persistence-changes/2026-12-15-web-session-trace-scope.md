---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-15-web-session-trace-scope

English | [中文](2026-12-15-web-session-trace-scope.zh.md)

## Summary

Records the optional Session trace scope in a manual Web turn's native monitor intent.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-15-web-session-trace-scope
baseline: false
changes:
  - root: "event:monitor/run-intent"
    previous: "2026-12-12-native-replay-monitor-facts"
    after: "93689148e8a95e20e2dff77c40e2ba640daaa072569c9b23621635b8959a4a47"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

An intent without a scope retains per-run trace behavior. The sender uses the persisted scope when resuming delivery and keeps its original run ID and sequence.

<a id="verification"></a>
## Verification

Focused Vitest run: 68 tests passed, including Web prompt retry, unscoped delivery, and recovery through the actual Loader and HTTP sink.

<a id="dev-note"></a>
## Dev Note

None.
