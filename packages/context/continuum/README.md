---
description: "Experimental Continuum record semantics for revisioned, source-backed memory."
kind: package-reference
---

# Continuum record semantics

English | [中文](README.zh.md)

## Summary

Save original text with exact source references, retrieve bounded excerpts, and retain explicit corrections for audit. The optional task plugin lets a new Session recover inputs from the same persistent task; the memory-record plugin separately supports Reflex selection. Continued work uses a finite model window; complete processing coverage and scale acceptance remain unfinished.

Session events use the existing persistence backend and become durable after `ctx.sessions.flush(session)`. Admission is explicit by default; the opt-in `user-message` and `compaction` modes record human messages with exact Session references. The companion `continuum-jev` service adds Reflex selection, admission, and receipts.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Lifecycle and evaluation](#lifecycle-and-evaluation)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Import `MemoryRecordStore` for deterministic revision semantics. Use `appendMemoryRecordEvent` after a store transition, `foldMemoryRecordEvents` when rebuilding from a Session log, `readMemorySourceEvents` for exact source readback, and `retrieveMemoryWorkingSet` for bounded candidates. A successful append is not a durability promise until the caller completes `ctx.sessions.flush(session)`.

`ContinuumConfigFields` exposes the validated schema fields for profile providers that define their own defaults. Core still defaults to `enabled: false`, `mode: off`, `admission: explicit`, `candidatePool: lexical` and empty scopes. With the Reflex-only switch enabled, `admission: 'user-message'` records every committed human message, and `admission: 'compaction'` indexes the human messages a compaction checkpoint replaces once a mounted Reflex admitter selects them. `candidatePool: all` also offers records that share no term with the input, newest first after every lexical hit, so a mounted selector can judge them; without a selector only records that share a term are injected. A mounted selector receives up to `maxPool` candidates (default `maxCandidates`) with each record's L1 tags, and the recall it selects is kept within `maxTotalBytes`. `trace` defaults to `false`, can be configured independently of `enabled`/`mode`, and only controls the `continuum/memory-retrieval`, `memory-scored`, `memory-budgeted` and `memory-injected` audit events, written for reads that reach the corresponding stage. It never reaches numeric budget validation and does not change which records are injected. `continuum/memory-recall-decision` records every pre-step judgement as one log-only terminal fact — including a rejected proposal, a missing store, an unavailable switch, an empty store, a no-match read, an already-present recall, a stale, cancelled or failed attempt — with its reason and real read counts, independent of `trace`; the decision log gives every absent audit event an explicit reason. A profile that left the feature off installs no controller, so it records no judgement and keeps its log free of Continuum facts. A traced read and its judgement share one `recallId`, which the mounted selector passes to `continuum/memory-decision` so that receipt groups with the read it followed — both its prepared and settled phase; a caller outside a pre-step recall passes none, and the receipt then omits it. The same `continuum/memory-retrieval` event carries the query, retrieval and filter facts: which messages the query composer inspected (native message ids, never array positions), what it settled on and which later sources it left unconsulted, every scored record with its matched terms, every surviving candidate with its UTF-16 excerpt window, each channel that ran, every exclusion with its reason, and — for the freshness filter — the message that proved each already-present record. Because those facts exist only when the read reaches them, the relationship stays truthful: an event emitted before the selector is written before it runs, while selection facts (the path taken, the settled selector receipt, duplicates, unknown ids, byte exclusions, applied order and the rendered byte count) ride on `continuum/memory-recall-decision` once they exist. `memory-injected` repeats the same `recallId`, and the decision names the recall message it appended as `resultMessageId`. The recall query comes from the request's newest user message, then the Session's most recent human message in its current surface, then its current goal objective, then its most recent assistant or tool text. `queryOrigin` names the source the query actually came from; `querySource` is kept for events written before those fallbacks and always reads `latest-user-message`. A record whose complete text already appears verbatim in the current derived user-message surface, the downstream pre-step decision, or the claimed batch is not injected again: the decision reports `no-query-match` with `alreadyPresentRecords` set, because the reason union is part of the persisted event and cannot gain a member without a Session format version bump.

`executionAdmission` defaults to `off` and writes no judgement and no record. `verified` offers each closed step's assistant and tool text — never Continuum's own recall, index or record events, never a turn-cancelled message — to the mounted admitter's `judgeExecution`; without that method nothing is written, and a judgement that is not a real verdict writes no record. One `continuum/memory-write-decision` event records each judged step, and a step that produced no such text, whose turn was cancelled, or whose judgement failed or turned stale writes no record. Each candidate keeps at most 16 384 characters and a step offers at most 32, so a large tool result cannot become an unbounded record. When the candidate limit stops the scan, `continuum/memory-write-candidates` names the in-window assistant and tool sources it never inspected in `unexaminedSourceRefs` and records `sourceWindowComplete`/`candidateListComplete` as false; a step whose window was fully read, including one landing exactly on 32 candidates, keeps both true. A step skipped before any source was read (cancelled turn, no admitter, no scope) writes no candidate and states in `missingEvidence` that its window was not inspected instead of claiming complete coverage. Execution records use `{sessionId}:execution:{stepEndSeq}:{eventSeq}` as their id, so a repeated judgement cannot create a record twice, and each points at the message that carries its text. An accepted execution record is followed by an L1 entry with the admitter's tags; if that append fails, the single record remains intact and the result records `l1Status: 'failed'` and `l1-index-rejected`. A write chain also records what it actually offered and what happened to each candidate. `continuum/memory-write-candidates` states the entry (`user-message`, `compaction` or `execution`), the `writeId`, the triggering event, the scanned window, each candidate with its source events and normalization (`textBlocksOnly`, `joinSeparator`, `trim`, source and candidate UTF-16 lengths, `truncated`), and each inspected source that was not offered with its reason; an explicit caller writes no such event, because it filtered nothing. `continuum/memory-write-result` states each candidate's real destination (`not_offered`, `rejected`, `already_exists`, `not_attempted`, `create_attempted`, `record_accepted`, `failed`, `cancelled` or `unverifiable`), each create attempt's separate store, append, index and L1 status with its failure stage, the accepted record and index event references, the execution decision it settles, and the counts that decision reported beside the observed ones. Each status states what its own evidence supports: `l1Status` is `added` only after the L1 entry was appended and `failed` when that append threw, and a L1 failure also appears in `partialFailures` because the record outlived a stage that did not finish. A rebuilt index reports each applied version with the `terms` that version put in the index, so a reader learns what is searchable without re-tokenizing the record text. The record, L1 and index events themselves carry the same `writeId`, `origin` and — on the single attempt that produced them — `attemptId`, so a reader attributes them without guessing from adjacency; `queued` also records the snapshot `revision`, and `rebuilt` records the versions it applied plus its real work interval. These events are log-only: a failed append is warned about and never fails or reorders the write. The next pre-step read and `agent/turn-stopping` both wait for the Agent's queued judgements through `whenSettled(agent)`, which has no cross-Session barrier and stops waiting when the turn itself is cancelled.

-----

The optional `@deepseek-ai/dsh-continuum/tasks` plugin attaches distinct Sessions to one host-configured task. Its separate JSONL journal has a single writer, durable revision checks, exact request deduplication and complete original text; the business Session list excludes that journal. Configuration fixes `root`, `workspace`, `domainId`, `principalId` and `taskId`. `maxContextBytes` and `maxPageBytes` default to 8192. The host grants one local principal access to the exact canonical workspace; this is not a multi-user authentication service.

Human text is admitted without trimming, item-count eviction or length truncation. Live sources are flushed through their owning Session; cold sources require temporary exclusive write ownership before flush and exact readback. An externally owned source is refused. Domain commits publish only after append, flush and exact readback; uncertain persistence stops further reads and writes until recovery. After each commit the business Session appends a log-only `continuum/task-receipt` naming the journal id, task, request, committed revision and canonical workspace; the isolated journal remains the only authority and the receipt never participates in recovery, authorization, projection or scheduling. The first `continuum/task-binding` also records the journal revision at that point and the retired entries hashed into `retirementDigest`, so the retirement source is readable without recomputing it. Task revisions are serialized with model requests through stream settlement, including downstream middleware, so an in-flight request delays corrections and other admissions. Auxiliary compaction calls retain authority and retirement checks while using their own selected message ranges.

`read_continuum_task` returns byte-bounded JSON pages with source event/block references, SHA-256, task revision and a continuation cursor. A stale cursor must restart from the current first page. `pending` means more active text remains to read; neither reading nor saving means processing or completion. The context snapshot reflects its assembly revision; the current human message is saved before provider dispatch and may advance that revision. Explicit host corrections retire a named predecessor but retain its original text. Shipped profiles retain a lightweight task guard: a bound Session without its matching authority refuses model dispatch. Already-bound Sessions also refuse dispatch after retirement because previous summaries or outputs may contain stale content; a fresh Session uses the current task. Automatic history repair, assistant/tool progress capture, input processing receipts, Reflex ranking of this task projection, and measured window-scale acceptance remain separate work.

See the [cross-session design and acceptance](../../../docs/feat-cross-session-memory/design.html) and [optional profile overlay](../../../apps/cli/config/examples/continuum-task.patch.yml). The task store is durable; its complete in-memory projection is not a claim of constant-memory or unlimited-scale operation.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

`MemoryRecordStore` keeps immutable snapshots and requires the caller's observed revision for superseding or deactivation. `ContinuumMemory` pairs each Agent's controller and record store in one owned projection, restores it from the Agent Session, and persists explicit create/supersede/deactivate calls as `continuum/memory-record`. A supersede or deactivate event also carries the replaced record snapshot and marks that in-flight reads were invalidated. In `user-message` admission mode, a committed human `user/message` is converted after the Session append completes; generated recall messages and non-user sources are ignored. Mounting the service after an Agent already exists uses the current initiating Agent only when it owns the same Session; agentless input and input from another Session are left unadmitted. In `compaction` admission mode, each committed `compaction/summary` queues its shadowed human messages that have text and no record yet; the optional `continuumMemoryAdmitter` returns the IDs to index with their tags, an admitter failure indexes every candidate untagged, and an admitter removed before it runs indexes none. Each kept message becomes a `continuum/memory-record` event followed by its `continuum/memory-index` event: the record event carries the record's complete content, and the index event is an L1 entry with its tags and a pointer to the source event, never the text. The index event also records its admission path and whether Reflex supplied the tags or the admitter failed and the entry was kept untagged. Folding the log restores each record from its record event and takes the tags from the following index event; a record whose index event never arrived still restores without tags, and an older index-only entry still resolves its text from the source event, so the index entry adds no second copy of that text. The content is durable only after the owning Session is flushed. Without a mounted admitter this mode neither admits nor recalls. The next same-step read waits for queued admissions, so records from a compaction that ran before the request are visible to it. Its controller keeps a disposable index current after committed transitions; indexed candidates preserve the same lexical substring matches as direct retrieval; folding applies events without model calls or a second durable source.

-----

<a id="further-exploration"></a>
## Further Exploration

Read the [Continuum architecture and acceptance design](../../../docs/feat-lossless-memory/design.html) for the overall target design and staged acceptance plan.

-----

<a id="lifecycle-and-evaluation"></a>
## Lifecycle and evaluation

`ContinuumMemoryController` owns the Reflex-only switch, exact scope authorization, and a generation token for in-flight reads. Committed enable/mode changes invalidate pending projections, including a disable–reenable cycle. Removing the Jev service invalidates pending reads, even if Jev remounts before selection returns; Jev bindings in another Cordis isolation realm do not invalidate this service's reads. Scope changes remount the service and invalidate its previous projections. Disposing either context consumer or its owner prevents pending pre-step hooks and selector results from injecting recall. Disposing an Agent removes its controller; disposing the service invalidates and releases all its controllers. Rejected configuration edits leave current projections valid. These changes preserve durable records; record deactivation also invalidates pending projections. When Reflex is absent, `resolveContinuumMemorySwitch` resolves to the original path. If the companion selector is mounted, active mode ranks the complete bounded working set through Jev and persists `continuum/memory-decision`; the receipt records the effective selection policy and, when the caller supplies them, the retrieval limits and admission mode, while shadow mode calls Jev but retains baseline order. The consumer preserves selector order, deduplicates IDs, ignores unknown IDs, and supplies a lifecycle check that prevents dispatch after a pending persistence barrier invalidates. `summary` builds a disposable authorized navigation view from the current Session-backed record projection, and `zoom` returns exact source references for one node; neither adds a second fact log. `buildContinuumSummaryTree` provides deterministic scope/kind navigation and `measureContinuumStableCacheLayouts` reports local stable-prefix reuse. The local tree/cache experiment is generated at `docs/feat-continuum-memory/continuum-ablation.json`; it measures retrieval coverage separately from layout reuse and does not claim provider billing or cache hits.

<a id="model-experience"></a>
## Model Experience

### Record semantics

#### What the model sees

When `installContinuumMemoryContext` is mounted, the model sees a bounded `continuum-memory` recall message built from active records and the current user text. Each excerpt is an unchanged window around the first matching term in the record content, or a prefix when only the kind or scope matches. It includes the record ID, revision, source event references, UTF-16 range within the record content, and omitted-side markers. These offsets do not identify positions within the source event. Selector filtering preserves the same metadata. The source event references name the event `history_read` accepts as `event`.

#### Token effect

`maxExcerptBytes` bounds each excerpt; `maxTotalBytes` bounds the complete recall text, including its heading, metadata and separators. Retrieval shortens excerpts to fit or omits a candidate when its metadata and a character cannot fit. The context consumer adds no model call; an optional Jev selector has its own request cost.

#### KV Cache effect

The consumer appends a bounded recall message, so the existing request prefix remains stable until the selected working set changes.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The record projection is process-local; restart recovery requires reading and folding the Session event log. `MemoryRecordIndex` is disposable derived state maintained by the controller; it can still be rebuilt from the projection or drained with a bounded backlog budget.
- The service has no full text index and does not automatically attach the summary tree to lifecycle retrieval. Summary navigation is rebuilt from Session events after restart; it is not a persisted model-summary snapshot. The tree and cache helpers are deterministic, local instrumentation; they do not report provider cache accounting. Records remain source-backed; admission is caller-owned by default and can be enabled for human messages explicitly.
- Automatic user-message admission is deliberately opt-in, uses the first configured scope, and stores message text as a source-backed fact. Deployments handling private or sensitive conversations should keep `admission: explicit` and provide a domain-specific admission caller.
- Compaction admission covers human messages only; assistant answers and tool results stay readable through `history_read` but do not become records. A process that exits while an admission is queued loses that judgement, and the checkpoint is not offered again after restart.

No invariant companion is published because this package exposes no independently owned runtime observation to reconcile with its Session-backed projection.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

The Session event is durable. The system3 runtime patch loads this service and the companion Jev selector with the feature off by default; enabling it remains an explicit protected deployment choice.

</details>
