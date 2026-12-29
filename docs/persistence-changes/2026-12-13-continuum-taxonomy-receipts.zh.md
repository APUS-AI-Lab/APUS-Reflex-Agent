---
description: "记录持久化类型更改及其兼容性确认。"
kind: persistence-change
---

# 2026-12-13-continuum-taxonomy-receipts

[English](2026-12-13-continuum-taxonomy-receipts.md) | 中文

## 概述

Continuum 在判断回执中记录分类版本和批次，L1 索引项可关联具体记录修订及结算回执。

## 目录

- [声明](#declaration)
- [兼容性](#compatibility)
- [验证](#verification)
- [开发备注](#dev-note)

<a id="declaration"></a>
## 声明

```yaml persistence-change
schemaVersion: 1
id: 2026-12-13-continuum-taxonomy-receipts
baseline: false
changes:
  - root: "event:continuum/memory-admission"
    previous: "2026-11-17-recall-prefix-audit"
    after: "fa261b23dace1530a6a4e7c732bfd0d54f080b99ef73c2f35898163031681a52"
    decision: same-version
  - root: "event:continuum/memory-decision"
    previous: "2026-11-17-recall-prefix-audit"
    after: "bd95871cb05b8701a15adb949d45e626f5026ff95226ddecfe06f1be94708ad0"
    decision: same-version
  - root: "event:continuum/memory-index"
    previous: "2026-11-09-continuum-source-facts"
    after: "df6814bce0d1bd31bde334d70c10252754dcaf20d6358aafe2d274e2926bbce1"
    decision: same-version
```

<a id="compatibility"></a>
## 兼容性

新增字段均为可选。旧版仅含索引的条目仍可从来源事件恢复原文。新版索引项不能自行创建记录，也不能给其他修订打标。

<a id="verification"></a>
## 验证

Continuum 和 Jev 相关的 196 项测试通过。另有一项真实产品 Loader 测试使用录制模型和 Jev 替身，核对用户原话的 L1 索引关联到实际结算回执。

<a id="dev-note"></a>
## 开发备注

无。
