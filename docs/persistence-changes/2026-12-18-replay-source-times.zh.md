---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-18-replay-source-times

[English](2026-12-18-replay-source-times.md) | 中文

## 概述

重放意图可保存原始会话时间表。记忆记录及其变更前的快照可按来源保存原会话、消息位置、发言角色和陈述时间。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

新增的 historyTimeline 和 sourceTimes 均为可选字段。旧日志没有独立证据时，原始日期仍然未知，不以导入时间代替。旧读取器忽略新增元数据，不会改变消息正文、来源身份或事件顺序。重试带时间表的重放必须沿用原历史和原表；无表旧请求保留原指纹。这些字段不能证明所述事实何时生效。

<a id="verification"></a>
## 验证

SDK 历史与恢复测试核对时间表和提交的消息，拒绝参数不符的重试，并从 JSONL 恢复已完成的重放。记忆记录与持久化测试覆盖旧记录、来源引用、不可变快照和重复创建冲突。SDK 组合测试覆盖串行与并发重放、中断写入和关闭记忆时的历史导入。

<a id="dev-note"></a>
## 开发备注

无。
