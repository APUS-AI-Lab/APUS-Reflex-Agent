---
description: "Records a persistence type transition and its compatibility acknowledgement."
kind: persistence-change
---

# 2026-12-12-native-replay-monitor-facts

English | [中文](2026-12-12-native-replay-monitor-facts.zh.md)

## Summary

Records pressure replay evidence, missing-selector and capacity facts, producer attribution, and the declared endpoint and job event roots.

## Table of Contents

- [Declaration](#declaration)
- [Compatibility](#compatibility)
- [Verification](#verification)
- [Dev Note](#dev-note)

<a id="declaration"></a>
## Declaration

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
## Compatibility

New fields on history projection, recall decisions, replay progress and monitor intents are optional. Existing logs keep their original bytes; a missing capacity or identity fact does not certify it. The endpoint and job additions are separate event roots.

<a id="verification"></a>
## Verification

The native SDK, query, monitor and Continuum regression passed locally. A controlled native replay produced 36 compactions and one current query, and AutoEval projected its original reports. The generated inventory was checked from the same source checkout.

<a id="dev-note"></a>
## Dev Note

None.
