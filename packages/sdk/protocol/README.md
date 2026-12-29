---
description: "The SDK wire protocol for client and server implementers: the newline-delimited JSON-RPC transport and the named request, result, and notification types spoken between a Harness runtime and its SDK clients."
kind: "package-library"
---

# @deepseek-ai/dsh-sdk-protocol

English | [中文](README.zh.md)

## Summary

`dsh-sdk-protocol` lets a APUS Reflex Harness runtime and its SDK clients exchange JSON-RPC 2.0 messages over newline-delimited byte streams: one transport class plus the named request, result, and notification types both wire ends speak. The serving side is the [`dsh-sdk-jsonrpc-server`](../server/README.md) plugin; the clients are the TypeScript [`dsh-sdk-client`](../client/README.md) and the [Python SDK](../../../python/README.md), which mirrors these shapes without importing them. Use this package when you implement or debug a wire end: framing rules, method names, payload types, and error semantics all live here. It is a pure library — no plugin, no configuration, no registrations.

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

Use this package when you build or debug an SDK wire end — the serving plugin, a client library, or custom tooling that speaks the SDK protocol. It gives you one transport for JSON-RPC 2.0 over caller-owned byte streams and the typed shapes for every SDK method and notification.

### Framing and transport

Wire one JSON-RPC 2.0 message per `\n`-terminated line over byte streams you own. A frame with both `id` and `method` is a request, `id` alone is a response, and `method` alone is a notification; malformed lines are ignored. Requests with no registered handler answer `-32601`, handler failures answer `-32603`, and error responses reject the pending request with `JsonRpcResponseError`, which preserves the wire `code` and optional `data`. `start()` attaches stream listeners and `close()` detaches them and rejects pending requests without destroying the streams.

### The SDK methods

Both wire ends share one method set: seven client-to-server requests and four server-to-client notifications.

| Direction | Method | Payload types |
|---|---|---|
| client→server | `initialize` | `InitializeParams` → `InitializeResult` |
| client→server | `session/prompt` | `SessionPromptParams` → `SessionPromptResult` (enqueue receipt; no persistence flush confirmation) |
| client→server | `session/cancel` | `SessionCancelParams` → `SessionCancelResult` (settlement confirmation) |
| client→server | `debug/session/replay-history` | `DebugHistoryReplayParams` → `DebugHistoryReplayResult` (creation-only recorded history; requires `debugHistoryReplay`; optional `historyReplayConcurrency` requires `replay-concurrency-v1`) | With `history-seed-v1`, a successful response includes `receiptSeq`, the durable receipt event sequence to use as a new branch’s `sourceThroughSeq`.
| client→server | `session/release` | `SessionReleaseParams` → `SessionReleaseResult` (durable session release; requires `session-release/v1`) |
| client→server | `session/dispatches` | `SessionDispatchesParams` → `SessionDispatchesResult` (recorded dispatch facts; requires `request-view/dispatch-v1`) |
| client→server | `session/request-view` | `SessionRequestViewParams` → `SessionRequestViewResult` (one dispatch's rebuilt model input; requires `request-view/dispatch-v1`) |
| client→server | `shutdown` | no params → `{}` |
| server→client | `session.event` | `SessionEventNotification` (every session in the runtime, unfiltered) |
| server→client | `session.status` | `SessionStatusNotification` (whole-agent `running`/`idle` transition, with an optional `settlement` outcome on `idle`) |
| server→client | `subagent.started` | `SubagentStartedNotification` |
| server→client | `subagent.finished` | `SubagentFinishedNotification` (in-process runs only) |

`HarnessSdkRequestMap` and `HarnessSdkNotificationMap` index these shapes by method name; the package root exports them together with the transport.

`DebugHistoryReplayParams` carries the process-local `replayId`, target `sessionId`, ordered source messages, and optional creation settings. `DebugHistoryReplayResult` reports source and admission counts, source/index persistence, history mode, and whether the separate current query may proceed. Runtime authorization and fail-closed behavior belong to the [SDK server](../server/README.md#debug-history-replay). With the `history-reuse-v1` capability, optional `settledReuse` names an independent `sourceSessionId` and `sourceReplayId` plus either `sourceThroughSeq` for a persistence-backed reference or the contiguous native `sourceEvents` through the old successful receipt. The server verifies the messages, timeline, identities and pre-prompt boundary before rebinding settled memory evidence. Old answers, tool results, scores and index confirmations are not reused as new execution facts.

Only `historySnapshot: true` requests `history-snapshot-v1`. On a standalone replay, `snapshotId` in the successful receipt identifies the read-only base. A fork references that base by `sourceThroughSeq` and both source IDs. Clients must match `snapshotId` and pass it as `historySnapshotId` in `session/prompt` to prevent creation of an empty session on restart. Ordinary replay omits the option and creates no snapshot.

### Payload semantics

`SessionPromptResult.messageId` identifies the queued user message; it does not identify a later assistant message, turn ending, or prompt result. `session/cancel` stops one session's active and queued work and returns `SessionCancelResult { sessionId, cancelled: true }` only after the runtime confirmed that session reached quiescence; every other session and the runtime process keep running. A prompt already in flight when the cancel arrived is refused, so the cancelled work never starts; a prompt sent afterwards starts new work on the same session. `SessionStatusNotification.settlement` is optional: `settled` means the runtime waited for the dispatch settlement records, the queued memory admissions, and the Session log flush before sending `idle`; `failed` means one of them rejected or the barrier timed out, so `idle` describes the stopped loop only; a runtime that applies no barrier omits the member. `SessionCancelParams.sessionId` must be a non-empty string; a runtime failure or refusal arrives as a JSON-RPC error response, never as `cancelled: false`. `session/release` is available only when the runtime advertises `session-release/v1`; it refuses a session with active or queued input, confirms the complete log is durably readable, then releases its live Agent and Session. Releasing an unknown or already released session returns the same success result. Without session persistence and query services, the runtime does not advertise this capability. `SdkPromptContentBlock` accepts ordinary durable content plus `SdkEncodedImageBlock { type: "image", data, mimeType }`; the server converts encoded images to durable references before enqueue. `InitializeParams.reasoningEffort` is an optional non-empty adapter-owned identifier for the selected provider/model route; omission preserves that model's default. `InitializeParams.maxTokens` is an optional positive safe integer that caps each conversation-model output for SDK-created agents and their in-process descendants; omission lets the selected adapter's exact-model default apply. The server resolves the exact route during initialization and rejects `session/prompt` until that handshake succeeds, so a missing adapter, unavailable model, or unsupported effort cannot fall back to constructor defaults. `SubagentFinishedNotification.lastAssistantMessage` carries the child's last non-empty assistant message, or its accumulated assistant text when no such message exists; the field is absent when the child produced neither. `serverInfo.name` stays the wire-stable `deepseek-harness-sdk-runtime`. `InitializeResult.capabilities` lists optional capability tokens; absence means no optional surfaces, and `request-view/dispatch-v1` gates the two read-only dispatch methods. `session/dispatches` returns recorded dispatch facts (`dispatchSeq`, `prefixEnd`, `turn`, `step`, optional `settlementSeq`) without any request content. `session/request-view` returns one dispatch's rebuilt `header`, `messages`, `tools`, `toolHistory`, and the `projectionTypes` the rebuild used; it is the loop-level request, not a provider-mapped wire body. A view the runtime cannot produce arrives as a JSON-RPC error whose `data.code` is `SESSION_NOT_FOUND`, `DISPATCH_NOT_FOUND`, `PREFIX_UNAVAILABLE`, or `UNSUPPORTED_PROJECTION` — never as an approximated success. Notification payloads depend on `SessionEvent` (`dsh-session`), `ContentBlock` (`dsh-llm`), and `SubagentStopReason` (`dsh-subagent`), so the session vocabulary is part of the wire contract. `DebugHistoryReplayParams.historyMessages` carries ordered user/assistant messages for a new session; each `content` is either complete text or existing text/image/file blocks carrying durable references; `contentBlocks` on `SessionPromptParams` carry only the separate current user turn. Ordinary `session/prompt` rejects `historyMessages` and the superseded `history` and `messages` fields instead of silently omitting history.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design behind the wire library; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design concept

The package is built on one separation: a single newline-delimited transport class shared by both wire ends, and named types that index the protocol methods. The package root is the only import surface — source modules are not exported as deep imports. It is a pure library with no plugin, config, or registration; the serving plugin and the clients own all behavior around it.

### Source map

| File | Role |
|---|---|
| [`src/transport.ts`](src/transport.ts) | `JsonRpcLineTransport`: line framing, request/response/notification dispatch, error mapping, pending-request bookkeeping |
| [`src/types.ts`](src/types.ts) | Named request/result and notification payload types, indexed by method |
| [`src/index.ts`](src/index.ts) | Consumer interface: the transport and the named wire types |
| — | No runtime invariant companion is published; a pure wire library (transport class + type declarations) with no event stream or mutable data relation of its own; both wire ends own their protocol behavior. |

### Frame dispatch

Incoming lines are parsed one at a time: a frame with `id` and `method` is answered through the request handler (or `-32601`), a frame with `id` alone resolves the matching pending request (an error frame rejects it with `JsonRpcResponseError`), and a frame with `method` alone is handed to the notification handler. `start()` attaches the input listeners; `close()` detaches them and fails every pending request without destroying the streams.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the wire contract is not enough. They move from the serving plugin to the clients and the runnable application.

- [JSON-RPC serving plugin](../server/README.md) — the runtime plugin that serves this protocol over stdio.
- [TypeScript SDK client](../client/README.md) — the client that drives this protocol.
- [Python SDK](../../../python/README.md) — the Python counterpart that mirrors these shapes.
- [SDK application bundle](../../bundle/sdk-app/README.md) — the `dsh --profile sdk` application that boots the server.

-----

<a id="model-experience"></a>
## Model Experience

None, as this is a client-facing wire library; the runtime plugins behind the serving entry own all model-facing behavior.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define what the protocol does not cover or promise. They are current package constraints, not a comparison with other wire formats or a task backlog.

- **No protocol-version negotiation** — the handshake carries only `serverInfo.version` (`0.0.1`, unvalidated by clients); pre-release stance, no compatibility promise.
- **No per-prompt result or cancellation** — `session/prompt` acknowledges inbox admission only; cancellation and release operate on a whole session. A durable session may be released only after it is idle and its log is readable; it can then be resumed from persistence.
- **Server→client requests are a dead capability** — the transport supports them, but the server never sends one; the Python SDK's responder surface exists for future approval flows.
- **Request views are capability-gated and loop-level** — a runtime without `request-view/dispatch-v1` refuses both dispatch methods, and a returned view never describes the provider's mapped HTTP body; provider-level input needs a separate observation.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative — shipped behavior and limits live in the sections above and in the code. This protocol's shapes are mirrored (not imported) by the Python SDK, so changing a method, payload, or the wire-stable `serverInfo.name` here requires updating the Python counterpart and the TypeScript client in the same change. No other unresolved design questions are recorded.

</details>
