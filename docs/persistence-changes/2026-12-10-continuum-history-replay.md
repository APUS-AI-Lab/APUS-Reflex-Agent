---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-10-continuum-history-replay

English | [中文](2026-12-10-continuum-history-replay.zh.md)

## Summary

Adds log-only Continuum request-history projections and debug history-replay receipts.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-10-continuum-history-replay
baseline: false
changes:
  - root: "event:continuum/history-projection"
    previous: null
    after: "27bb1c35295ef44c584e4b2ad38fed0d9e9b9881e4763db11e17cca2800db757"
    decision: same-version
  - root: "event:debug/history-replay"
    previous: null
    after: "6b4255e0113d686fcc788a973777582823018652d69a4bb313c6b9d3e9664647"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Both additions are same-version event roots; existing Session logs remain readable. Projection records retain message IDs without replacing their source events. Replay receipts support idempotent recovery only after the replay ID and parameter fingerprint match. Neither event enters model history or rewrites native history events.

<a id="verification"></a>
## Verification

The final SDK, history, request-view, protocol, and client regression run collected 9 files and passed 124 tests. Its real JSONL double-runtime case returned the same durable receipt after restart without registering another Agent or calling a model, and rejected a changed payload under the same replay ID. Persistence and configuration catalog generation checks passed; full project typechecking and remote build remain unrun.

<a id="dev-note"></a>
## Dev Note

None.
