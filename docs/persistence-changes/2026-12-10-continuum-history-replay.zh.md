---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-10-continuum-history-replay

[English](2026-12-10-continuum-history-replay.md) | 中文

## 概述

新增仅作日志记录的 Continuum 请求历史投影和 debug 历史重放回执。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-10-continuum-history-replay
baseline: false
changes:
  - root: "event:continuum/history-projection"
    previous: null
    after: "27bb1c35295ef44c584e4b2ad38fed0d9e9b9881e4763db11e17cca2800db757"
    decision: same-version
  - root: "event:debug/history-replay"
    previous: null
    after: "6b4255e0113d686fcc788a973777582823018652d69a4bb313c6b9d3e9664647"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

两个新增事件根均允许沿用当前版本，已有 Session 日志仍可读取。投影记录保存保留消息的 ID，不替换来源事件。重放回执只有在 replay ID 和参数摘要都匹配时才用于幂等恢复。两类事件都不进入模型历史，也不改写原生历史事件。

<a id="verification"></a>
## 验证

最终版本的 SDK、历史、request-view、协议和客户端回归共收集 9 个测试文件，124 项通过。其中真实 JSONL 双运行时 case 在重启后返回同一持久化回执，未重新注册 Agent，也未调用模型；同一 replay ID 携带不同消息时被拒绝。持久化与配置目录生成检查通过；完整项目类型检查和远端构建仍未运行。

<a id="dev-note"></a>
## 开发备注

无。
