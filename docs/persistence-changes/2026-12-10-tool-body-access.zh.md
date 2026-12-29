---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-10-tool-body-access

[English](2026-12-10-tool-body-access.md) | 中文

## 概述

记录一次工具体尝试报告的会话读写位置。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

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
## 兼容性

可忽略的审计事件不进入模型历史。对象读写引用为可选字段，缺失不代表没有读写。

<a id="verification"></a>
## 验证

目标工具引用第一轮关闭后的第二个开放轮次，两次实际待办调用指向不同快照。AutoEval 拒绝过期或错误类型的引用以及多个写入者。

<a id="dev-note"></a>
## 开发备注

无。
