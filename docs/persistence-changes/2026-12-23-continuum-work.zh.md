---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-23-continuum-work

[English](2026-12-23-continuum-work.md) | 中文

## 概述

在消息来源中区分工作提示与真人请求，在历史投影中按需保留工作判定依据。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

原有消息及投影仍然有效。读取方忽略不认识的来源标记，缺少工作依据不表示已经判定。

<a id="verification"></a>
## 验证

通过 Loader 验证主动、只观察和异常响应，并将重建请求与适配器收到的消息逐项对照。

<a id="dev-note"></a>
## 开发备注

无。
