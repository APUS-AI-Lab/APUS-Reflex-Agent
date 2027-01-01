---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-11-debug-history-replay-resume

English | [中文](2026-12-11-debug-history-replay-resume.zh.md)

## Summary

Records the identity and durable source progress of SDK history replay.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-debug-history-replay-resume
baseline: false
changes:
  - root: "event:debug/history-replay-intent"
    previous: null
    after: "d26f52552c1d7c5f9d903dab86e50a3146536af3435aa9e96526a49664d01a72"
    decision: same-version
  - root: "event:debug/history-replay-progress"
    previous: null
    after: "d9593ff4844ac55d0ec222534cb86edec569ced5499e15f7528b8549ceaddc5c"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

These two log-only facts are written with the ignorable flag. Existing Session logs need no migration. Current SDK readers can still read a finished replay receipt without an intent.

<a id="verification"></a>
## Verification

SDK Server suite: 112 tests passed, including JSONL restart before the final receipt and inside an open historical turn.

<a id="dev-note"></a>
## Dev Note

None.
