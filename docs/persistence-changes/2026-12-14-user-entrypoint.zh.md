---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-14-user-entrypoint

[English](2026-12-14-user-entrypoint.md) | 中文

## 概述

用户消息可记录由 Web 还是 SDK 入口接纳。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

旧记录可以没有入口字段。不新增 Session 事件，也不改变写入格式。入口由接纳请求的服务端记录，与会话归属无关。

<a id="verification"></a>
## 验证

远端 Web 宿主和 SDK 服务端共 517 项测试通过，覆盖入口归属和原有时区行为。

<a id="dev-note"></a>
## 开发备注

无。
