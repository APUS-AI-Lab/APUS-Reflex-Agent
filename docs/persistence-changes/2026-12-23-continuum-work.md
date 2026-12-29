---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-23-continuum-work

English | [中文](2026-12-23-continuum-work.zh.md)

## Summary

Identify work advice separately from user requests and retain the optional work evidence on history projections.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-23-continuum-work
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-12-14-user-entrypoint"
    after: "484223914f388443c4c950ee0270bddcff8fd588107d5f210beb2170c0b749d7"
    decision: same-version
  - root: "event:continuum/history-projection"
    previous: "2026-12-12-native-replay-monitor-facts"
    after: "e10ba0252d1f4fd94ddee9821f9b15bb0b961f50e5f1d8c2c0f54824c4b2b162"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-12-14-user-entrypoint"
    after: "9ec067a74cb61db51139cdd884ccaaaeda83c06e4a62341a8ae4a82eda2194e9"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-12-14-user-entrypoint"
    after: "a4eba449140ee111232df0956b6dc8eda580bdcfaebb40d11a9f37a7cd6b5ae5"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-12-14-user-entrypoint"
    after: "df2b07aae85ff3c1267bac2088923b084d1602f75407705e79ba7f9d286df895"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing messages and projections remain valid. Readers ignore unknown attribution kinds; the absence of work evidence proves no judgement.

<a id="verification"></a>
## Verification

Exercised active, shadow and malformed responses through the Loader and compared reconstructed dispatches with the adapter messages.

<a id="dev-note"></a>
## Dev Note

None.
