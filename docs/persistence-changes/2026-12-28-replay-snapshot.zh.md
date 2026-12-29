---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-28-replay-snapshot

[English](2026-12-28-replay-snapshot.md) | 中文

## 概述

历史回放结果可用 snapshotId 标识经核验的只读历史索引。RPC 响应还可返回 receiptSeq，指明成功回执的准确位置。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

两个字段均可省略。缺少这两个字段的旧日志仍走原有回放流程。分叉必须核验快照和对应的来源回执，不能凭缺失的标识授权。服务端从实际读回的成功事件取得 receiptSeq，不使用会话末尾序号。

<a id="verification"></a>
## 验证

history-reuse-composition 组合测试使用真实 SDK、JSONL、SQLite、Python 排序器和模拟模型。20 个分支共享历史记录，问题相互隔离，运行时重启后仍能读回分支私有写入。

<a id="dev-note"></a>
## 开发备注

无。
