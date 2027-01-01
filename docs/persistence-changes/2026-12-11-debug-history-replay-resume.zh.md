---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-debug-history-replay-resume

[English](2026-12-11-debug-history-replay-resume.md) | 中文

## 概述

记录 SDK 历史重放的身份和已持久化的历史进度。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

两个事件只写入日志，写入时都标记为可忽略。既有 Session 日志无需迁移。当前 SDK 仍能读取没有意图事件的旧完成回执。

<a id="verification"></a>
## 验证

SDK Server 共通过 112 项测试，包括完成回执前中断和历史轮次内中断后的 JSONL 重启续写。

<a id="dev-note"></a>
## 开发备注

无。
