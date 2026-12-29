---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-10-tool-body-access

English | [中文](2026-12-10-tool-body-access.zh.md)

## Summary

Records the source positions of Session reads and writes reported by a single tool-body attempt.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-10-tool-body-access
baseline: false
changes:
  - root: "event:tool/body-execution"
    previous: null
    after: "94d59b546a149df3a5558d4773e23c30702710559eafc3d6068f077b6dc57a8a"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

The ignorable audit event stays outside model history. Access references are optional; their absence does not establish that no access occurred.

<a id="verification"></a>
## Verification

The goal tool reads the second open turn after the first closes, and two real todo_write invocations refer to distinct snapshots. AutoEval rejects stale or wrong event references and multiple writers.

<a id="dev-note"></a>
## Dev Note

None.
