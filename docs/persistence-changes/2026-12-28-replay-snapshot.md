---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-28-replay-snapshot

English | [中文](2026-12-28-replay-snapshot.zh.md)

## Summary

The replay result can name a verified read-only history index with snapshotId. The RPC response can also return receiptSeq, the exact position of the successful receipt.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-28-replay-snapshot
baseline: false
changes:
  - root: "event:debug/history-replay"
    previous: "2026-12-23-existing-memory-diagnostics"
    after: "4e07f0468ddbec0de4a35ac0efdfbcd816203571bc1328862f7f1486931e6cf0"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both fields are optional. Existing logs without them still use the ordinary replay path. A fork requires a verified snapshot and a matching source receipt; a missing identifier cannot authorize a fork. The server derives receiptSeq on readback, not from the session tail.

<a id="verification"></a>
## Verification

The history-reuse-composition suite exercised the SDK with JSONL, SQLite, the Python ranker and a simulated model. Twenty forks shared source records, kept queries separate, and restored a private write after restarting the runtime.

<a id="dev-note"></a>
## Dev Note

None.
