---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-13-continuum-taxonomy-receipts

English | [中文](2026-12-13-continuum-taxonomy-receipts.zh.md)

## Summary

Continuum records classification versions and batches in judgement receipts. L1 entries can identify the exact record revision and settled judgement.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

All added fields are optional. Historical index-only entries can still read their source event. A versioned entry cannot reconstruct its own record or label a different revision.

<a id="verification"></a>
## Verification

196 focused Continuum and Jev tests passed. A separate product Loader test passed with a recorded primary model and a substitute Jev provider; it checks that user-message L1 entries point to their settlements.

<a id="dev-note"></a>
## Dev Note

None.
