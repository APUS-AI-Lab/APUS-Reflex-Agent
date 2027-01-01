---
description: "Model-facing tools that read and search original conversation by checkpoint or source event in the current session, for agent developers enabling lossless long sessions."
kind: "package-reference"
---

# @deepseek-ai/dsh-tool-history-recall

English | [中文](README.zh.md)

## Summary

Recover omitted conversation from the existing log. `history_read` pages through checkpoint originals or an authorized source message. `history_search` scans readable messages in the current Session by default; `checkpoint` restricts it to one checkpoint. Neither tool rewrites history.

`history_read` reports attachment checks as `readable`, `missing`, `unsupported` or `unverified` within the page budget. Offsets refer to the original transcript. It returns neither file bytes nor derived text. Summaries and OCR never replace stored bytes. `history_search` never opens attachments.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount this package beside a compaction backend and `ctx.sessionQuery` when long sessions must keep every earlier detail reachable after compaction.

### When to choose it

Choose it when tasks run past the context window and later steps depend on exact earlier values, paths, or error strings that a summary may paraphrase or drop. Without `recallFooter: true` on the compaction backend the model has no checkpoint id; it can still start from the source event of a recalled Continuum memory, or search. The [Continuum Reflex integration](../../experimental/continuum-jev/README.md) mounts this plugin itself while Reflex is enabled.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `pageChars` | `24000` | Characters returned by one `history_read` page |
| `maxMatches` | `20` | Maximum matches returned by one `history_search` call |
| `snippetRadius` | `160` | Characters of context shown on each side of a match |

### What the model can do

| Tool | What the model gets |
|---|---|
| `history_read` | One page of a checkpoint's original span or one source event, rendered as `User:`, `Assistant:`, and `Tool result:` entries with event seqs plus a continuation offset or end marker. If `event` belongs to a checkpoint, reading starts at its position there; otherwise it reads that event directly. Naming both or neither is an error |
| `history_search` | Case-insensitive literal snippets. By default it labels source-event seqs and offsets across the Session; with `checkpoint`, it labels that checkpoint and scans only its originals. Results include scanned, matched, and truncated counts |

A checkpoint that replaced an earlier checkpoint renders that earlier checkpoint with its footer, so older spans stay reachable through it. Reasoning blocks are omitted because providers do not resend them as conversation.

### Failures and recovery

Unknown checkpoint ids fail with `HISTORY_RECALL_UNKNOWN_CHECKPOINT` and list the known ids. An offset past the end or below zero fails with `HISTORY_RECALL_INVALID_OFFSET`, a blank query with `HISTORY_RECALL_INVALID_QUERY`, and a call without an agent with `HISTORY_RECALL_NO_AGENT`.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

### Design

The session log stores shadowed events, and each `compaction/summary` records `shadowedSeqs`; source-event rendering also covers readable messages no checkpoint replaced. Recall is a pure function of that log: no new storage, index, or model call, so keyless replay stays deterministic. Offsets address characters of the rendered span, which is identical for identical logs. The design follows the [recallable compaction proposal](../../../.agents/notes/proposed/feature/2026-07-06-recallable-compaction.md); its frozen index stubs and separate state checkpoint are not implemented here.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: config, prompt section, both tools, page and search operations |
| [`src/transcript.ts`](src/transcript.ts) | Checkpoint listing, source-event lookup, and transcript rendering |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [dsh-compaction-basic](../../compaction/compaction-basic/README.md) — the backend whose `recallFooter` option names checkpoints.
- [dsh-session-query](../session-query/README.md) — the service these tools read through.
- [dsh-tool-session-query](../tool-session-query/README.md) — search and read tools across sessions.

-----

<a id="model-experience"></a>
## Model Experience

### System prompt

#### What the model sees

The model receives one fixed recall guidance section.

##### Recall guidance

```markdown
The session log preserves original conversation behind checkpoints and source-event views. Use history_read with a checkpoint id or an authorized source event to page through the original message, or history_search to find a literal string, value, path, or error across the session history; pass checkpoint to limit the search to one checkpoint. Read originals before relying on details omitted from a summary or the current request view.
```

#### Token effect

One fixed concise section is present on each request while the plugin is mounted.

#### KV Cache effect

Prefix-stable while the plugin and guidance text are unchanged.

### Tool schemas

#### What the model sees

The model sees the generated [`history_read` and `history_search` schemas](../../../docs/tool-catalog.md#deepseek-aidsh-tool-history-recall).

#### Token effect

Two fixed read-only schemas are sent on each request while visible.

#### KV Cache effect

Prefix-stable while tool visibility and definitions are unchanged.

### Tool results

#### What the model sees

Each successful call emits one plain-text block: a page with a header and continuation marker, or a list of snippets with coverage counts.

#### Token effect

`pageChars` bounds a page and `maxMatches` with `snippetRadius` bound a search result; results stay in logged tool history until compaction.

#### KV Cache effect

Recalled text lands at the request tail and does not invalidate earlier cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- **Session scope** — default to the current session. Only `CONTINUUM_CROSS_SESSION_MEMORY=true` at plugin startup allows a different `session_id`, subject to workspace authorization. Continuum may restrict raw history to the current session even when sharing is enabled.
- **Whole-log reads** — each call reads the complete session log through `ctx.sessionQuery.readSession`, which costs time linear in log length.
- **Literal search** — matching is case-insensitive literal text, without regex or semantic matching.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>

**Runtime invariant:** No companion is published. This read-only model adapter owns no event or mutable data relationship beyond the registries that already validate registration.
