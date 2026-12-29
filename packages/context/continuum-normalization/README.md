---
kind: package-reference
description: "Rank Continuum's independent L1 candidates with a managed local Python worker."
---

# Continuum normalization

English | [中文](README.zh.md)

## Summary

Mount this provider to add an independent L1 classification route to Continuum without changing its legacy lexical retrieval. The provider runs the [Python ranking worker](../../../python/continuum-normalization/README.md) locally. The worker receives only the active corpus allowed by the current read; it does not call a model.

## Table of Contents

- [Configuration](#configuration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

<a id="configuration"></a>
## Configuration

Mount `@deepseek-ai/dsh-continuum-normalization` in a profile with a local `subprocess` provider, Continuum, and a taxonomy-aware Jev selector. `python` names a deployment-controlled executable with `dsh-continuum-normalization` installed. Workers start on demand and serve one request at a time. Indexing and queries each wait in arrival order. Shared slots alternate between waiting classes, starting with a query. Cancelling a waiter leaves running work alone. Cancelling an active request or losing its transport stops only the affected worker; a later request can start a fresh one. Disposal cancels queued and running calls and waits for every worker to exit. A snapshot conflict (`-32041`) releases the slot without restarting the worker. Continuum can rebuild the initial local draft once while the read is still authorized. If the draft changes during selection, Continuum discards it rather than repeating the model call or combining versions. The provider does not log the corpus.

Indexing negotiates `indexPages` with the worker. For a large result, the adapter requests up to eight continuation pages at a time from the same worker, in order. It waits for the entire group to settle before releasing the worker, without repeating tokenization or renewing the request deadline. It validates the record revision, page order, window counts, term frequencies and UTF-16 spans before releasing a contribution. All response frames together must fit `maxFrameBytes`. Older workers retain the single-frame protocol. Index errors can carry `indexFailure` with a phase, failure kind, UTF-8 input bytes, observed response bytes when available, and elapsed milliseconds, never the record text.

On Linux, a worker that supports timing reports its monotonic finish time even when diagnostics are off. If the execution timer fires first, Node checks the pipe for an already available reply in one I/O cycle. A late reply needs proof that the worker finished before the execution deadline. Receipt and decoding must still fit the total request budget. A complete response leaves the worker available; an unanswered timeout stops it.

Only a stored read that exceeds its execution limit can retry, once within the remaining request budget, with its original scope, version and inputs. The retry keeps the same admission and byte reservation but queues again. Caller cancellation, queue and startup timeouts, protocol failures and snapshot conflicts do not trigger retries.

| Configuration | Default | Purpose |
| --- | --- | --- |
| `python` | `python3` | Interpreter that loads the installed worker. |
| `maxFrameBytes` | `4194304` | Maximum bytes in each complete protocol frame. |
| `maxGrams` | `250000` | Total windows allowed across one query and its corpus. |
| `workerCount` | `1` | Maximum workers started on demand, from 1 to 1024 including query-only slots and no more than `maxPendingRequests`. |
| `reservedQueryWorkers` | `0` | Slots dedicated to ranking and fusion, fewer than `workerCount`. Reserves the same number of admissions and a proportional share of request bytes. |
| `timeoutMs` | `3000` | Milliseconds per execution after the worker is ready. |
| `startupTimeoutMs` | `timeoutMs` | Milliseconds per worker start and handshake. |
| `requestTimeoutMs` | `queueTimeoutMs + timeoutMs` | Total milliseconds for queuing, startup, execution, receiving and decoding results, including a read retry. |
| `queueTimeoutMs` | `3000` | Milliseconds to wait for a slot. Caller deadlines still cover both stages. |
| `maxPendingRequests` | `1` | Maximum number of active and waiting requests combined. |
| `maxPendingBytes` | `67108864` | Total serialized UTF-8 parameter bytes for active and waiting requests, including a per-request envelope allowance. |
| `untaggedLimit` | `2` | Maximum compensation candidates without comparable tags; `0` disables compensation. |

<a id="model-experience"></a>
## Model Experience

### L1 candidate ranking

#### What the model sees

The main model receives only the final source-backed recall. Jev sees the category questions and the bounded relevance excerpts; the Python worker does not supply model instructions.

#### Token effect

The enabled route adds a category judgement even below the large-pool threshold. The large-pool category filter then uses the deduplicated count, including in `rank` mode. The bounded excerpt uses the original text around a contributing window; the original context budget still applies.

#### KV Cache effect

Mounting the provider adds no text to the system prompt. The per-query recall can change with the selected source records.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Each worker processes requests serially. A full queue, timeout or oversized corpus leaves the affected route unavailable. A failed index write does not produce a completion receipt. The provider does not truncate the corpus or substitute another tokenizer. It needs no invariant companion because the caller owns candidate membership and the process owns its protocol state.

<a id="dev-note"></a>
### Dev Note

With `DSH_HISTORY_DIAGNOSTICS=1`, `DSH_HISTORY_DIAG_RANKER` reports per-attempt queue, startup, round-trip, Node decode and cumulative times, input bytes and slot restarts without logging text. Compatible workers report Python processing time. On Linux, `returnMs` includes response serialization, transport and event-loop wait after Python processing. If the execution timer fires for a timing-capable worker, `timerLagMs` measures how late Node ran the timeout callback. These durations overlap the round trip and must not be added to it. Older workers and responses without frame space omit unavailable metrics.
