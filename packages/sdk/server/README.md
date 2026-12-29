---
description: "The stdio JSON-RPC serving plugin for deployments that let out-of-process SDK clients open sessions and drive agents in a APUS Reflex Harness runtime."
kind: "package-reference"
---

# @deepseek-ai/dsh-sdk-jsonrpc-server

English | [中文](README.zh.md)

## Summary

Mount `dsh-sdk-jsonrpc-server` as `jsonrpc` to drive agents over stdio. The surrounding Loader tree supplies agents, model adapters, persistence and tools. Each `sessionId` identifies one session. Clients can queue prompts, cancel session work, release idle durable sessions and stream every session event and agent status transition. Reserve stdout for JSON-RPC frames; never attach a stdout logger. `shutdown` disposes the root runtime and exits with code 0. The app executable handles EOF and signals.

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

Mount this plugin when a runtime must serve SDK clients: add it to a `cordis.yml` that composes the agent service, boot the runtime, and clients connect over stdio. The common path is explicit — the plugin needs the `agents` service; every other capability comes from the surrounding tree.

### Wiring

The plugin creates one agent per `sessionId` on first use. A registered model adapter wins the route; an unowned `deepseek-official` route mounts the DeepSeek adapter, and any other unowned provider fails initialization. The selected adapter resolves the exact model and optional reasoning effort before initialization succeeds.

### Configuration

| Field | Default | Meaning |
|---|---|---|
| `maxTokensAsSuccess` | `false` | Report max-token turn/subagent termination as a successful SDK result |
| `recordLlmDispatch` | `false` | Record one minimal `llm/dispatch` fact per loop-built model call and serve the read-only request-view methods |
| `debugHistoryReplay` | `false` | Serve `debug/session/replay-history` for new replays and retries; disabled runtimes reject it before creating an Agent |
| `debugHistoryMaxMessages` | `100000` | Maximum historical messages in one replay |
| `debugHistoryMaxBytes` | `67108864` | Maximum UTF-8 bytes of the complete replay params |
| `debugHistoryMaxConcurrent` | `4` | Active replay limit; additional callers wait and are rejected on shutdown |
| `debugHistoryCaseConcurrency` | unset | Embedded server default for one replay; without it, legacy requests admit one turn at a time |
| `nativeReplayPressure` | capability | `native-replay-pressure-v1` is advertised only when debug replay is enabled and a mounted compaction service offers `assessPressure`; without it a replay writes sources but never enforces pressure |

The profile composition owns each root agent's tools. `input`, `output`, and `exit` are runtime-only transport hooks for tests; production uses process stdio and `process.exit`. The generated [configuration catalog](../../../docs/config-catalog.md#deepseek-aidsh-sdk-jsonrpc-server) is the exhaustive source for every accepted field.

### stdout is the protocol

Stdout carries only JSON-RPC frames, so clients can parse every byte; diagnostics belong on stderr. Keep stdout loggers out of the composed tree.

### What SDK clients can do

`initialize` is the runtime-readiness boundary: when the server is mounted by a Loader composition, it waits for the current plugin tree to settle before replying, so async sibling capabilities such as initial MCP tool discovery are visible to the first prompt. The handshake returns the wire-stable identity `deepseek-harness-sdk-runtime`. The server validates the provider/model route and optional non-empty `reasoningEffort` through the selected adapter before it stores them; omission stores no effort, so the model retains its own default. An optional positive `maxTokens` becomes the request output cap of each SDK-created agent and its in-process descendants, while omission applies the selected adapter or provider route default. JSON-RPC requests may dispatch concurrently, so `session/prompt` rejects until one `initialize` has completed successfully; clients must await the handshake before sending prompts. An accepted prompt queues one identified user message and immediately returns `{ messageId }`; the server then streams every durable fact as `session.event` and every whole-agent lifecycle transition as `session.status`. It does not assign an assistant message or `turn/end` to a prompt, and independent requests may enqueue more work on the same session. The ordinary `session/prompt` method accepts only current input and rejects `historyMessages`. The server builds the same native per-turn Session surface for every configuration and does not generate responses for recorded turns. When Continuum is mounted, native historical events reach its configured user-message and execution admission policies; the server does not write records through the explicit `create` path. An existing Session does not accept another history unless its durable replay identity matches. The server rejects the superseded `history` and `messages` fields. `session/cancel` calls the live agent's `cancel({ kind: 'user' })` for one session, awaits `whenIdle()`, then waits for the dispatch recorder's scheduled settlement records, the queued memory admissions and the Session log flush, so it answers only after that session stopped and its facts settled; every other session and the surrounding runtime keep running. A prompt already in flight when the cancel landed is refused instead of starting work; a prompt sent afterwards starts a new turn on the same session. A session with no live agent yet needs no stop, and the in-flight prompt is still refused. Persistence roots and persona come from the surrounding composition. `session/release` is advertised as `session-release/v1` only when session storage, persistence, and session query services are mounted. It rejects active or queued input, waits for settlement, verifies the complete log can be read back, and then disposes the live Agent and Session; the next prompt resumes that durable session. The operation is idempotent for an unknown or already released session.

When native monitoring is mounted, the handshake advertises `session-monitor-v1`; a host uses it to let that monitor report the run instead of also reporting from the Python service. The handshake reports `runtimeFeatures` for the memory and decision switches. When a mounted plugin supplies its settings, `runtimeConfiguration` also reports its resolved mode, the memory admission and history budget, or the Jev selection and threshold. An omitted plugin section means its settings were not reported. The Jev `enabled` field describes the provider switch, separately from the selector’s configured mode. A booted profile also returns `deploymentFacts`: its instance identifier, source commit, worktree state, verified artifact digest, and history mode. `initializedRoute` describes the route and optional output cap accepted at initialization; use each dispatch’s request view to identify the model and budget that actually ran.

When the host mounts a native monitor, `session/monitor-status` reads the delivery phase and receipt cursors for an exact `sessionId` and `runId`. A mismatch is rejected without opening a Session or sending events. This method does not advertise native monitoring ownership.

An SDK prompt can explicitly supply `monitorContext` for an ordinary or evaluation run. The context must name the same root Session. The server registers it before delivery and refuses the prompt instead of falling back when native monitoring is unavailable. Calls without this context keep their existing path.

Before creating a new evaluation Session, the SDK checks the monitor’s available delivery capacity when the monitor exposes that check. A full queue blocks new evaluations, not the continuation of an accepted replay.

To monitor Debug replay, pass the same `monitorContext` to `debug/session/replay-history` and the separate `session/prompt`. Use `debug-replay` for an ordinary replay and `evaluation` with both evaluation coordinates for a benchmark case. The server starts the native run before writing history and binds only the current message to its terminal turn. After a restart, retry replay with the original parameters if the receipt was not saved. If no current prompt was claimed, the server can continue the existing run. It uses the durable queue cursor and the original Session log to enqueue only the missing suffix, applying the configured redaction policy. Already accepted events are not sent again. It requires a persisted receipt that permits prompting before it sends the current query. If any check fails, it refuses the operation instead of opening another run.

With `history-seed-v1`, a successful replay RPC returns `receiptSeq`, the read-back `debug/history-replay` event sequence, not the session tail. The caller can finish the source session without sending a prompt. Each branch uses independent session and replay IDs and passes this sequence as `sourceThroughSeq`. Without a snapshot request, a fresh branch copies the verified sources together, reuses their admission decisions and checks its own index before accepting a prompt.

Optional `history-snapshot-v1` requires file-backed hybrid indexing, an isolated session index pool and persistence with reference-backed forks. Both source and branch explicitly set `historySnapshot: true`. A branch requires a persistent `settledReuse` reference, never inline events. Its receipt returns the same `snapshotId` as the successful source. The server checks source access, original messages, receipt boundary and read-only index before allowing a prompt. A missing or mismatched base fails without historical judgement or reindexing. Releasing the source leaves its log on disk. Prompts carrying `historySnapshotId` require an existing matching fork. A recovered monitor continues only its own branch’s events.

When `history-reuse-v1` is advertised, a replay may additionally supply `settledReuse`: an independent source Session and replay ID with either a persistence-backed `sourceThroughSeq` or the complete native prefix through the old successful receipt. Without a snapshot request, the SDK writes the new intent and starts monitoring before writing the new sources. It verifies the old writer prefix and receipt, maps each original source to its new native sequence, and asks Continuum to rebind settled write evidence under the target Session's current authorization. Historical admission is fail-closed: a missing settled judgement is an error, not a request to Jev. Old queue/applied receipts are deliberately omitted; ordinary replay admission and index reconciliation must produce new confirmations before `canPrompt` becomes true. The old answer, tool results and score never enter this path.

### Debug history replay

For a fresh replay, active Continuum can overlap user-message and execution judgments within each closed historical turn. The SDK waits for that turn’s admission and durable flush before recording progress. If a failed index blocks the next checkpoint, later messages can still be processed. For a single transient gap, the SDK waits for the next bounded group of messages to settle and requests one targeted readback. A verified repair lets it flush and confirm the contiguous prefix through that group. A second gap, a failed recheck, or a short suffix leaves progress at the last verified turn until final verification and all prompt checks succeed. With one admission slot, without both judgment capabilities, or when resuming a stored prefix, the SDK keeps the existing replay path.

The stored `debug/history-replay` event can include `indexFailures` for up to `maxPendingWrites` affected records. Each entry identifies the record and revision, the first failure stage and category, elapsed milliseconds, input bytes, output bytes when known, and whether the index was recovered. The diagnostic excludes message text and raw exceptions and is not part of the RPC receipt.

`initialize.capabilities` advertises `history-timeline-v1` when native import is available or the debug replay path supports the configured history mode. Active memory requires the source-time binding; native debug replay requires pressure support. Absence of this capability does not authorize a client to discard a supplied table.

Both history methods accept an optional top-level `historyTimeline`. Version 1 binds the unchanged message array to consecutive, zero-based source-session ranges using `historySha256`; `sha256` covers the table without its own digest. Hash compact UTF-8 JSON with sorted object keys. Each range includes its original turn count and sorted omitted positions. Unknown dates remain unknown; day and minute values describe the source session, not the validity of a fact. The table counts toward the input byte limit. Debug replay stores it on the replay intent and includes it in the fingerprint only when present. Neither method inserts dates into the message text.

A native runtime with debug replay disabled advertises `native-history/open-v1`. Before prompting a new Session, clients may call `session/open-native-history` with `sessionId`, ordered `historyMessages`, and optional `cwd` and `agentPreset`. It loads the normal Session history without calling historical models or tools, admitting memory, or writing a debug receipt. It refuses existing sessions, foreign workspaces and unreadable attachment references. It uses the same input and concurrency limits as debug replay. The current query still uses `session/prompt`.

When `initialize` advertises `replay-concurrency-v1`, pass `historyReplayConcurrency` on `debug/session/replay-history` to limit concurrent memory judgements for this request. Use an integer from 1 to 16, or up to 32 when `DSH_MAX_HISTORY_REPLAY_CONCURRENCY=32` is set on the server. The active memory service must admit the requested window. Choose a new replay ID and Session for different settings: a retry must keep the original value or omission. The server rejects unsupported overrides before creating a Session. This does not change `debugHistoryMaxConcurrent` or require a restart. A batching provider can score multiple same-role messages per slot. A window shares the flush before and after its progress records, but keeps one ordered progress record per completed turn. Native pressure checks remain per turn.

With hybrid index overlap and rolling admission, the SDK refills released judgement slots under the same per-case allowance. Unconfirmed source messages are bounded by two collection windows and the serialized byte budget. Consecutive turns with confirmed indexes share one source flush and one progress flush. The SDK still records each turn in order and never waits for a later index to form a group. With `DSH_HISTORY_DIAGNOSTICS=1`, `DSH_HISTORY_DIAG_ROLLING` separates capacity, slot, admission, index and ordered waits. Only the first turn reports the group's `checkpointTurns` and `checkpointMs`; both are zero for subsequent members. An indivisible turn exceeding the rolling budget is rejected without progress. Older providers retain paired windows; restart, pressure checks and one-slot admission retain ordered barriers.

With `debugHistoryReplay: true`, `debug/session/replay-history` accepts `replayId`, `sessionId`, ordered user/assistant `historyMessages`, and optional creation settings. It persists a replay intent, appends historical source events to the native Session, and records progress after each turn and its queued facts are durable. The replay never regenerates a recorded assistant answer or invokes a tool. When a compaction service with `assessPressure` is mounted and memory is not active, each historical turn also records the real route in a `request/header` inside that turn, reads pressure after the step closes, and — when the threshold is reached — runs the native pressure compaction before the turn closes; the only historical model call this permits is the compaction summary, whose output is `compaction/*` plus a `compact-checkpoint` message, never a replacement `assistant/message`. Progress records carry optional `pressureTokens`, `thresholdTokens`, `pressureOutcome` (`below-threshold`, `compacted`, `failed`), `pressureFailure`, `compactionId`, and `compactionThroughSeq`. A failed assessment, an absent safe range, a failed or non-shrinking summary, or a summary that leaves pressure above the threshold ends the replay with `canPrompt: false` and a failed progress record for that turn; the caller must not send its separate current query, and the same `replayId` retries from that turn once the cause is fixed. On resume, the server reuses a pressure compaction only when its start, summary, surface replacement and successful end agree on the historical turn and the replaced sources. It does not ask for another summary if the previous attempt is incomplete. If a historical turn already closed without a compaction or a progress record, the server records `pressureEvidence: 'inferred-from-closed-turn'` without inventing token counts. The receipt reports source message/turn counts, admitted/deduplicated/rejected/failed candidates, uncovered source count, source and lexical-index persistence, history mode, and `canPrompt`. `canPrompt` is false when durability, index confirmation, candidate settlement, source coverage, or native pressure completion is incomplete. In active mode, every replayed user message needs a user-message write receipt, and every assistant or tool source must be examined by an execution write; a missing receipt or an explicitly unexamined source counts as uncovered. Active mode keeps its Continuum admission and bounded projection and does not run summary pressure compaction. The default-disabled method rejects before Agent creation. Replay `cwd` must equal the initialized workspace; unknown fields and top-level attachment declarations are rejected rather than silently dropped. Ordered text/image/file blocks may cite existing durable references only after the mounted attachment provider verifies each object by readback before Agent creation; a missing provider or unknown object fails closed. Message and complete-JSON UTF-8 limits are enforced before Agent creation, and concurrent replays above the configured limit wait for a slot. `replayId` identifies the intent and final receipt. An exact retry returns the original durable receipt, or resumes the matching intent at its first missing source event. A conflicting replay cannot claim an existing Session. The server rejects the current query until a durable receipt permits it.

A prompt after completed replay checks each original attachment against the current storage provider before delivering the current question. If a file disappeared or fails verification, the prompt rejects; the saved replay receipt and historical events do not change. Repeating the replay returns the existing receipt and does not bypass this check.

After hybrid replay, the SDK checks document sources and settled classifications separately. It repairs confirmed missing projections without repeating Jev decisions. If only a receipt is missing, the service checks the original write identity before recording confirmation. The SDK flushes and rereads any repairs; unresolved identity, authorization, revision or outcome still prevents prompting.

The replay receipt counts attachment references checked before writing history. A missing or unverified reference rejects replay with attachment counts and `canPrompt: false` in the error data. Older receipts have no attachment counts.

### Read-only request views

With `recordLlmDispatch: true`, every actual loop-built model call appends one log-only `llm/dispatch` event carrying the session, the exact committed prefix end the request was derived from, and its turn/step; the assistant settlement that closes the attempt appends `llm/dispatch-settled` naming both seqs. Neither event copies messages or tool declarations, and neither enters the model surface. The handshake then advertises `request-view/dispatch-v1`, and two read-only methods are served: `session/dispatches` lists a session's recorded dispatches, and `session/request-view` rebuilds one dispatch's messages, header, tools, and tool history through the native Session primitives from that exact prefix. Both work for a live or disposed session (a live one is flushed first).

The view is the LOOP-level request. A provider's mapped HTTP body — system-prompt placement, route transforms, transport metadata — is a separate layer and is not reported here. A prefix that needs a message projection the runtime cannot supply is refused with `code: UNSUPPORTED_PROJECTION`; it is never flattened to an approximation. `requestViewProjections` overrides the projection set used for those rebuilds, defaulting to the session store's registered projections.

The SDK server marks current prompts with `source.entrypoint: sdk` in the native user message. It does not assign that channel to imported history.

A host that constructs `HarnessSdkJsonRpcServer` directly may supply `sessionScope` to limit an embedded SDK. The host authorizes root IDs for writes and monitoring, and authorizes durable descendants for request-view reads. Live notifications follow Session parent links to an authorized root. `listenEmbeddedSdk()` binds one adapter at a time to a private Unix socket, uses the Host's fixed route and workspace, and refuses protocol shutdown. Disconnecting settles the SDK-owned sessions without disposing the Host. The listener is opt-in; the Host must supply the scope records and own teardown.

### Shutdown and exit

The plugin answers `shutdown`, flushes the response, disposes the root context so SDK-owned agents, subscriptions, and persistence reach quiescence, then exits 0. EOF and signal exits belong to the app bin, which also disposes the root context. Unloading only this plugin stops serving without exiting the process.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the serving plugin; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The plugin is a thin presentation adapter: [`HarnessSdkJsonRpcServer`](src/server.ts) owns the protocol methods and notifications, while the transport and the named wire types come from `dsh-sdk-protocol`, shared with the client SDKs. It subscribes to session, agent, and subagent lifecycle events and forwards them as wire notifications; subagent completions are forwarded only when the service-snapshotted lifecycle `local` flag is true — provider names, child ids, and durable lineage never establish locality.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Plugin entry: `Config` schema, stdio wiring, request dispatch, shared shutdown/exit task |
| [`src/server.ts`](src/server.ts) | `HarnessSdkJsonRpcServer`: protocol methods, per-session agent creation, lifecycle subscriptions, teardown |
| [`src/request-view.ts`](src/request-view.ts) | Dispatch recorder over `llm/stream`, the two log-only dispatch events, and `buildRequestView` over the native Session primitives |
| — | No runtime invariant companion is published; this presentation adapter owns no durable package-local event stream; boundary and replay tests cover its protocol mapping. |

### Request flow

Each protocol method validates its inputs and resolves the owning state before acting — `initialize` stores the SDK route, `session/prompt` resolves the live agent+session pair and queues the message, `session/cancel` marks the session cancelled, stops its live agent, and awaits its idle transition, and `session/release` waits for quiescence, settlement and durable readback before disposing that session; `shutdown` flushes the response and disposes the root context before exit. The dispatch lives in [src/index.ts](src/index.ts) and [src/server.ts](src/server.ts).

### Teardown

`server.shutdown()` disposes only what the server owns — the surrounding context stays running when just this plugin is unloaded. Protocol `shutdown` instead disposes the root fiber so persistence and the whole runtime reach quiescence before the process exits.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the plugin contract is not enough. They move from the wire protocol to the clients and the runnable application.

- [SDK wire protocol](../protocol/README.md) — the methods and payload shapes this plugin serves.
- [TypeScript SDK client](../client/README.md) — the client that drives this plugin.
- [SDK application bundle](../../bundle/sdk-app/README.md) — the `dsh --profile sdk` application that boots this plugin.
- [Python SDK](../../../python/README.md) — the Python client that drives the same server.
- [SDK runtime distribution decision](../../../.agents/notes/implemented/architecture/2026-07-10-single-file-executable-sdk-runtime-distribution.md) — why the packaged runtime serves a closed plugin tree.

-----

<a id="model-experience"></a>
## Model Experience

### SDK user message

#### What the model sees

For each accepted `session/prompt`, text and durable content references enter one user message verbatim. Inline `SdkEncodedImageBlock` values are validated and committed through the composition's attachment store first, so the session log retains content-addressed image references rather than base64 bytes. This package adds no system-prompt prose or tool schema; those come from the other plugins in the composition.

#### Token effect

Data-dependent user-message tokens enter retained session history and are resent on later turns until another package compacts them. The JSON-RPC frames, session notifications, and server bookkeeping add zero model-context tokens.

#### KV Cache effect

Append-only; newly visible content follows the reusable request prefix and does not invalidate existing KV-cache entries.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when the plugin needs special operational care. They are current package constraints, not a comparison with other serving approaches or a task backlog.

- **Cancellation is session-wide and produces no result** — `session/cancel` stops the session's active turn and clears its queued work; there is no per-prompt cancel. Live session resources remain until explicit `session/release` or process shutdown; release is rejected unless persistence and session query services can resume the log.
- **There is no per-prompt result** — `MessageId` identifies inbox admission only; clients that own an automation interval must define and observe that interval themselves.
- **stdout purity is deployment-enforced** — a surrounding config can still load a stdout logger and corrupt the JSON-RPC channel; this plugin does not inspect or veto sibling loggers.
- **Automatic adapter mounting is DeepSeek-specific** — `initialize` can reuse any pre-registered model adapter, but its only fallback mounts the DeepSeek adapter.
- **Request views stop at the loop request** — `session/request-view` reconstructs the loop-built request. The provider's mapped wire body and any adapter-side transform are not reconstructed or claimed; a deployment that needs provider-level input must observe the provider send seam separately.
- **Request views need a durable log** — the rebuild reads the exact prefix through `sessionPersistence`, so a composition that mounts no persistence cannot serve them even for a live session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative — shipped behavior and limits live in the sections above and in the code. The single-executable runtime distribution pairs this plugin with the packaged `jsonrpc-demo` bin; keep the shutdown/exit contract consistent with the app bin, which owns EOF and signal exits. No other unresolved design questions are recorded.

</details>
