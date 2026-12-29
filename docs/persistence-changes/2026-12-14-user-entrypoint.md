---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-14-user-entrypoint

English | [中文](2026-12-14-user-entrypoint.zh.md)

## Summary

Adds the optional Web or SDK entrypoint to submitted user messages.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

```yaml persistence-change
schemaVersion: 1
id: 2026-12-14-user-entrypoint
baseline: false
changes:
  - root: "event:agent/inbox/spliced"
    previous: "2026-11-08-session-format-v5"
    after: "ac038999d23983bc159ccc2e6619e1cac759032137d2eca3da4ba2bcc3ddbb3c"
    decision: same-version
  - root: "event:debug/history-replay-progress"
    previous: "2026-12-12-native-replay-monitor-facts"
    after: "2a84629ea51d72c32892d1129ed9825c40706dce4a7be1e9b5dbe0ba9b00d56d"
    decision: same-version
  - root: "event:developer/message"
    previous: "2026-11-08-session-format-v5"
    after: "0d055a6757d3802e891112e08a3b810af78f7eda5066f7817fe3b123662b64e5"
    decision: same-version
  - root: "event:session/title-llm-request"
    previous: "2026-11-08-session-format-v5"
    after: "93cdc18264e7602e8cfdb843ff0688338bbee6dc7d8dc2b8bc9f5202e9960065"
    decision: same-version
  - root: "event:user/message"
    previous: "2026-11-08-session-format-v5"
    after: "33f4650086b92ed673a817058af23b4e45384078e8dbeda8d8a139d9c7a828e7"
    decision: same-version
```

<a id="compatibility"></a>
## Compatibility

Existing records can omit the entrypoint. No Session event or writer format is added. The entrypoint records the trusted producer, not the Session owner.

<a id="verification"></a>
## Verification

The remote Web Host and SDK server suites passed 517 tests, including submission attribution and unchanged time-zone behavior.

<a id="dev-note"></a>
## Dev Note

None.
