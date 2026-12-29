---
description: "Queue and retry AutoEval event delivery for registered native Session runs."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-telemetry-autoeval

English | [中文](README.zh.md)

## Summary

You can send one registered root Session's ledger in source order and retry the same batch when receipt evidence is missing. An accepted batch advances the delivery cursor but does not certify inbox storage or trace closure. A run without registration does not produce an AutoEval event.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

A host composition supplies a storage provider, a bounded handoff queue, and a sink. It appends and reads back the native run intent before delivering the first turn and records the business outcome after that run's final ledger event. At the end of the run, the backend drops the callbacks that hold the live Session. The queue can still deliver pending events and confirm receipts. The [backend test](tests/backend.spec.ts) shows this sequence with real Session capture and an isolated sink. `excludedBenchmarks` keeps selected native-only runs out of the external queue without changing their Session persistence; it is empty by default, so existing evaluation delivery is unchanged.

The manual Web queue registers each turn with `traceScope: 'session'`. The sender retains that choice in the run intent and sends `trace_scope: 'session'` with the root Session ID on each report, including during recovery. AutoEval can append turns to the same Session trace while acknowledgements, delivery positions, and terminal outcomes remain per run. The `previous_run_id` field names the preceding registered Web delivery from the same Session, or is `null` for the first ordered run. The producer keeps that identity in the Session log and reuses it when resending after a restart. Ordinary runs omit both fields. For monitored Web turns, the backend also records the exact dispatch and settlement needed to rebuild the model input. The SDK and the monitor share a single recorder on the same Session store.

Leave `summaryRequestBytes` unset unless the approved receiver may receive the model-facing request for a compaction summary. With this byte limit set, the backend attaches a view only for a single observed adapter dispatch whose snapshot passes the mounted redaction rules unchanged. The view can include conversation history and tool schemas. Recovery from the Session log alone cannot restore a missing view.

The host can reopen a persisted send queue by its original root Session and run ID. Recovery checks the original intent. If the delivery index already records a terminal outcome and its timestamp but the queue lacks its end event, recovery enqueues that same outcome before resuming delivery. If the index has no terminal checkpoint, recovery checks the original bound message and its durable turn end. For a root-only run with a verified source cursor, it also reads missing root events from the Session and applies the mounted redaction rules before enqueueing them. Recovery stops at the bound turn end. It does not reconstruct missing child streams, cross another run's intent, or use a synthetic repair or fork end as evidence of a business outcome. Recovery does not run the task again. When a replay claims its current question, the delivery index records the message ID and the first source sequence, not a predicted outcome. With automatic delivery and a delivery index, the monitor flushes the replay and reads back its binding, including the contiguous prefix and original history positions. The current query can then proceed without waiting for previous events to enter the outbox. A failed flush or unverified binding prevents the query.

Automatic delivery is opt-in. On HTTP 4xx or 503 the sender enters cooldown immediately. Otherwise, after `maxAttempts` failures the sender waits for the longer of `retryDelayMs` and `attemptTimeoutMs`, then retries the same batch. It checks closure only after durable acceptance of the final batch and retries a missing receipt without resending accepted events. By default a full queue waits for durable acceptance. With `reserveQueueItems`, an unconfirmed batch or a recovering writer can use that many additional local slots beyond `maxQueueItems`, never beyond `maxQueueBytes`. At the hard limit an automatic writer waits outside the queue lock for space. A writer with no sender, or a single event that cannot fit on its own, fails without advancing the cursor. Run status reports queued bytes and the latest unconfirmed batch’s failure category, HTTP status when available, size and consecutive attempts in this process, never the response body. Finishing releases the Session before waiting for queued writes. `batchItems` limits the number of events; optional `batchBytes` limits the UTF-8 JSON array including brackets and commas. The sender rejects an oversized single event without truncating it and never splits an uncertain batch after a limit change.

With a delivery index and automatic delivery, replay and bound Web and SDK turns queue contiguous root events by log range instead of retaining a second copy of every payload. Before the current question binds, the Loader groups adjacent replay events for up to `replayReadDelayMs` (default 5,000 ms; zero disables waiting). The first event sets the deadline. A full group, another event stream, a summary, binding or completion ends the wait. Direct backend users opt in through `automaticDelivery.replayReadDelayMs`. At turn end the backend starts the final flush before releasing the Session and waits for it before reading the tail. The backend reads and redacts at most the smaller of `pendingHandoffs` and `batchItems` at a time. It verifies each stored shard before committing the group cursor. Child events and compaction summaries still use direct capture.

Each run has one writer. The mounted JSON backend checks for existing files and prepares missing temporary files in parallel within one batch. It publishes each file only after its predecessor is durable; interruption can leave a prefix but no gap. The cursor advances only after parallel readback confirms every payload. The sender can read the committed batch while the writer stages the next one. After the acceptance cursor is durable, the sender removes that batch’s files in parallel and waits for all removals. Recovery uses the same bounded batches and retains the verified prefix if redaction rejects the next event.

The mounted sender reserves a separate encoding worker for finishing and recovering runs. The live worker accepts at most `pendingHandoffs` requests, and the reserved worker at most the smaller of `pendingHandoffs` and `batchItems`. Neither worker receives credentials or the host environment. Each run still sends only one batch at a time.

`localTimeoutMs` limits local batch preparation. By default it allows one `attemptTimeoutMs` per batch slot plus one for the cursor, capped at the timer limit. Storage operations already in progress settle before the sender releases the batch. Encoding and HTTP each get a fresh `attemptTimeoutMs`. Cancellation or expiry before transmission leaves the original batch pending.

With `DSH_HISTORY_DIAGNOSTICS=1`, `DSH_HISTORY_DIAG_MONITOR` measures each live or replayed root range from first capture to outbox settlement. It separates queue, Session flush, read, projection, persistence and capacity waits in milliseconds. `committed` refers to local storage, not Hub acceptance. The record contains a hashed run ID and sequence bounds, not event content. For live runs `DSH_HISTORY_DIAG_MONITOR_END` measures elapsed time from terminal handling to local enqueue (`queued`, with the initial outbox backlog and flush and drain times) and to confirmed Hub closure (`closed`, with the accepted position). An absent `closed` measurement does not establish closure. These timings never replace the terminal event timestamp.

When `maxStartupRecoverySessionBytes` is set, startup recovery checks the on-disk size before opening each Session log. It leaves the queue and index entry intact when the size is unavailable or exceeds the limit, and continues with the other entries. The limit is optional, measures stored bytes rather than decoded bytes, and does not change explicit recovery or delivery for new runs.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Capture and delivery</summary>

[The backend](src/index.ts) uses the existing Session telemetry coordinator. [The queue](src/outbox.ts) persists delivery order and the in-flight batch separately from Session execution. A rejected or uncertain receipt never advances the cursor. A separate receipt lookup can confirm storage or closure for the exact accepted position. It does not resend events. The backend forwards the native event markers with the payload returned by the telemetry redaction policy.

</details>

-----

<a id="model-experience"></a>
## Model Experience

### Capture and delivery

#### What the model sees

The monitor does not change prompts, tools, messages or model routing. When enabled, `summaryRequestBytes` bounds a separate request snapshot for the approved receiver, subject to the configured redaction policy.

#### Token effect

Delivery copies existing records. It adds no tokens to a model request.

#### KV Cache effect

The monitor leaves the request prefix unchanged and does not invalidate cached keys or values.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- The private package has no default profile entry. A host can explicitly mount the `./mount` entry with an approved endpoint, a private queue directory, and validated limits. The host can use the [HTTP transport](src/http.ts) with an explicitly approved events endpoint. The transport does not follow redirects and bounds response bytes and wait time.
- The backend binds newly created subagent Sessions to the run their live parent owns at creation. Existing or restored child Sessions do not inherit a new run. Producer integration and recovery of child bindings are not available through this backend.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers</summary>

None.

</details>
