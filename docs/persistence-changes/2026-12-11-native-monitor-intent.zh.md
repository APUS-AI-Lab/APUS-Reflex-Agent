---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-11-native-monitor-intent

[English](2026-12-11-native-monitor-intent.md) | 中文

## 概述

在原生运行认领会话事件前记录生产方身份。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-11-native-monitor-intent
baseline: false
changes:
  - root: "event:monitor/run-intent"
    previous: null
    after: "dad4760534b1c2f48b33187be28c07eac5aea80879076ab3e10fbb224f809702"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

此事件仅用于日志，旧代码可以忽略，不改变模型历史。旧日志没有写入登记时，不推断该登记已经存在。

<a id="verification"></a>
## 验证

Session、监控协调器与 AutoEval 后端 604 项测试通过。JSONL 用例核对可读回、无持久存储及重复登记。

<a id="dev-note"></a>
## 开发备注

无。
