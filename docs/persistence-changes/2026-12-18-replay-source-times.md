---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-18-replay-source-times

English | [中文](2026-12-18-replay-source-times.zh.md)

## Summary

Replay intents can retain the original conversation time table. A memory record and its predecessor can also retain the original session, message position, speaker and statement time for each cited source.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-18-replay-source-times
baseline: false
changes:
  - root: "event:continuum/memory-record"
    previous: "2026-12-11-continuum-attachment-derivations"
    after: "09f327214b6c129076dbd0f671eba51166004a016d67f351b7c30954ed8a8be4"
    decision: same-version
  - root: "event:debug/history-replay-intent"
    previous: "2026-12-11-debug-replay-monitor-run"
    after: "246e65a71379464d9476564ddba2c46446825c6e32eae6a0a47b8a68619a33da"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The new historyTimeline and sourceTimes fields are optional. Older logs have no source date unless independently established; readers must not substitute the import time. Older readers can ignore the added metadata without changing message text, source identities or event order. A retry of a timed replay must present the original history and table; a legacy replay keeps its original fingerprint. Neither field establishes when a reported fact took effect.

<a id="verification"></a>
## Verification

The SDK history and recovery tests compare the stored time table with the submitted messages, reject mismatched retries and recover a completed replay from JSONL. Continuum record and persistence tests cover legacy records, source references, immutable snapshots and conflicting creation events. The SDK composition tests exercise serial and concurrent replay, interrupted writes and memory-disabled import.

<a id="dev-note"></a>
## Dev Note

None.
