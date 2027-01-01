---
description: "V5-to-V6 Session header promotion with released V5 physical framing: no event transformation, V6 current-format admission."
kind: "package-library"
---

# @deepseek-ai/dsh-session-format-v5-to-v6

English | [中文](README.zh.md)

## Summary

Restore supported released V5 Sessions as V6 without rewriting stored generations. The V6 writer changes no event representation: it widens the multi-route recall persistence surface (a hybrid `candidatePool`, a closed route-id and index set that adds `routeId`, `index` and drop reasons, a queued `indexStatus`, and optional fused and snapshot fields). This package owns the header promotion, the untouched body stage, the native V6 codec, and target validation. Persistence owns file reads and successor publication.

## Table of Contents

- [Use this package](#use-this-package)
- [V5-to-V6 specification](#v5-to-v6-specification)
  - [Header and physical framing](#header-and-framing)
  - [Body preservation](#body-preservation)
  - [Inherited cut](#inherited-cut)
  - [Delivery generations](#delivery-generations)
- [Native V6 admission](#native-v6-admission)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use the [catalog](../session-format-catalog/README.md) for complete restoration. Direct imports serve catalog assembly and persistence. No runtime invariant companion is published because this package registers nothing and owns no observable state: decoder, migration-stage, and validation state belong to one caller-owned restore. The package exports the adjacent migration, the released V5 source codec, the V6 codec, the V6 header validator, the artifact restorer, and the relationship checker.

```text
const targetHeader = sessionFormatV5ToV6.migrateHeader(sourceHeader)
```

Every restore creates independent stage state. [JSONL persistence](../session-persistence-jsonl/README.md) owns source reads, preparation, and verified exclusive successor publication.

<a id="v5-to-v6-specification"></a>
## V5-to-V6 specification

This edge promotes the header and forwards every event unchanged. It creates no event, message, or reference and remaps no coordinate. All V5 event semantics remain valid under V6.

<a id="header-and-framing"></a>
### Header and physical framing

| Input | V6 result | Preservation or refusal |
|---|---|---|
| Logical V5 header | `version: 5` becomes `6` | Released V5 header validation runs first; all other logical header fields remain unchanged. |
| V5 physical rows | Released V5 source codec decodes events and compact runs | Source framing and native V5 admission remain owned by the preceding package. |
| V6 physical rows | `releasedV6SessionFormatCodec` reuses released V5 framing and V5 row admission | This edge changes no physical representation. |

<a id="body-preservation"></a>
### Body preservation

The stage emits each source event and compact run unchanged, so sequence numbers, timestamps, payloads, references, and surface metadata stay byte-identical. The V6 payload differences are additive:

- `continuum/recall-facts` retrieval policy widens `candidatePool` to include `hybrid`. A `lexical`, `semantic`, or `all` record written under V5 remains valid under V6 without conversion.
- Route, index, and drop-reason identifiers gain closed-set members (`routeId`, `index`, drop reasons). A V5 record that omits them stays valid because they are optional.
- Index status gains `queued`; optional fused and snapshot fields may be absent. No committed V5 record carries a value that V6 reinterprets.

<a id="inherited-cut"></a>
### Inherited cut

An unseeded artifact has cut zero. A seeded artifact without a source-supplied cut derives it from the last `session/end-seed` event carrying `data.inherited: true`; the stage refuses an unseeded artifact that contains such a marker and refuses a cut that disagrees with a supplied source cut. A missing cut with no marker is refused rather than treated as zero.

<a id="delivery-generations"></a>
### Delivery generations

`session-log-deepseek/delivery-accepted` watermarks name the generation whose coordinates they cover. The V5 checker recognizes only generation-5 markers, so this package validates generation-6 ownership itself: a V6 marker must name the artifact's own Session unless it sits inside a child's inherited prefix. Lower generations remain historical records and are not reinterpreted.

<a id="native-v6-admission"></a>
## Native V6 admission

`restoreReleasedV6Artifact` validates the V6 header, dense coordinates, unknown-required refusal with ignorable payloads retained, the inherited-cut marker agreement, the full V4-owned per-event checks (retired syntax, system-message fields, tool-result role, fork results, developer data, message sources), lifecycle relationships, and V6 delivery ownership. `assertV6Relationships` exposes the per-event and lifecycle portion for callers that already validated envelopes — JSONL persistence uses it after scanning a current-format file.

Every check delegates to the V4 edge rather than restating it. The only V6-specific additions are the header version and the active delivery generation.

<a id="understand-the-implementation"></a>
## Understand the implementation

- `src/migration.ts` — header promotion, untouched body stage, inherited-cut derivation.
- `src/codec.ts` — V6 physical framing over released V5 rows.
- `src/validation.ts` — V6 header validation, restoration, relationship checks, delivery ownership.

<a id="further-exploration"></a>
## Further Exploration

- [Released Session format migrations](../../../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.md) — stage protocol, codec reuse, and publication rules.
- [Session log versioning](../../../.agents/notes/implemented/architecture/2026-08-10-session-log-version-mechanism.md) — when a structural change requires a version step.
- [Version and release status](../../../docs/session-format-status.md) — writer authority and the published-format record.

<a id="model-experience"></a>
## Model Experience

### Session restoration

#### What the model sees

Nothing directly. This package only restores the `SessionEvent` history consumed by request reconstruction; a migrated Session derives the messages already present in its V5 source.

#### Token effect

Zero direct tokens.

#### KV Cache effect

No direct effect; restored history determines cache identity in its consumer.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Converter coverage** — a V5 source whose body this edge cannot forward unchanged fails without publishing a successor or changing the source. Later fixes may widen accepted sources while their V6 output stays compatible.
- **Installed vocabulary** — restoration interprets only event types the installed Session package knows; other required types are refused and unknown ignorable payloads stay opaque.
- **Producer adoption** — the widened multi-route recall payloads are admitted by the V6 writer; producers that emit `hybrid`, new route/index identifiers, or `queued` index status live outside this edge.

<a id="dev-note"></a>
### Dev Note

None.
