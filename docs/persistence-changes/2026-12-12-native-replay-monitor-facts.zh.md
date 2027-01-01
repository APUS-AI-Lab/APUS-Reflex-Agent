---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-12-native-replay-monitor-facts

[English](2026-12-12-native-replay-monitor-facts.md) | 中文

## 概述

登记压力重放、选择器缺失与容量、监控生产者身份，以及已有声明的执行端点和作业事件。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-12-native-replay-monitor-facts
baseline: false
changes:
  - root: "event:continuum/history-projection"
    previous: "2026-12-10-continuum-history-replay"
    after: "effbc9557a4a342a10a5d6d263723db0bd26ab018a865912fad2c6ee5496fd92"
    decision: same-version
  - root: "event:continuum/memory-recall-decision"
    previous: "2026-11-09-continuum-source-facts"
    after: "a32ff7b03a0c316e5008f1d790e257473e470ba6923f679097ba5ee6cd92ff32"
    decision: same-version
  - root: "event:debug/history-replay-progress"
    previous: "2026-12-11-debug-history-replay-resume"
    after: "c619ae828f6e46eb6a0e1c61da0715659a50882ae7d8093ab02fb872ff9d8540"
    decision: same-version
  - root: "event:exec/endpoint"
    previous: null
    after: "45313cf8af8118a9a541e92c59296fc1d9f83334dbae5b37b458fd6a89c0e7fe"
    decision: same-version
  - root: "event:job/registered"
    previous: null
    after: "71913ccb3bbce68c93c17840f457c4ec9c48aae67a344a13bdd1f2d0bf4b2528"
    decision: same-version
  - root: "event:monitor/run-intent"
    previous: "2026-12-11-native-monitor-intent"
    after: "6a08a51773ef1d20ed7b8a994663ab4c3cca66083ec16ab0e61f262f487ba2ef"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

历史投影、召回决策、重放进度和监控意图只增加可选字段。既有日志保留原字节；缺少容量或身份字段时，不据此认定已经核实。端点与作业属于独立的事件类型。

<a id="verification"></a>
## 验证

原生 SDK、会话查询、监控和 Continuum 的相关本地回归已通过。受控重放产生 36 次压缩和一次当前问题，AutoEval 投影了实际原生报文。从同一源码检查生成目录。

<a id="dev-note"></a>
## 开发备注

无。
