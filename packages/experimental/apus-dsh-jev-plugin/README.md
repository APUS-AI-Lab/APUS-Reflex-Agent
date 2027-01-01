---
description: "Profile bundle adding the configurable Reflex decision service and typed System One provider."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-apus-dsh-jev-plugin

English | [中文](README.zh.md)

## Summary

This opt-in profile bundle adds the Reflex decision service. Its `jev` row supplies deployment defaults below user profile patches, so saved model settings apply to new requests. The System3 deployment prepares this bundle in its web profile; standard profiles do not include it. Consumers submit typed questions and retain authority over data sharing and action selection.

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

### Add the profile layer

The shipped System3 service runs [prepare-profile.mjs](../../../deploy/system3/prepare-profile.mjs) before launching its web profile. Preparation adds this bundle once and preserves existing user patches. [cordis.patch.yml](cordis.patch.yml) supplies the `jev` row; profile edits override these defaults without changing the bundle. Keep the key in the Harness credential store or the launch environment referenced by `apiKeyEnv`.

For the built-in `openjev` provider, `ctx.jev.scoreNoulBatch({ model, state, questions }, signal)` sends 1–400 binary questions in one request. Authorize the destination and content first. The body limit is 131,072 bytes; ordinary question splitting does not apply. The gateway must accept the entire batch and return `noul` and positive `yes` and `no` class probabilities for each ID. The client restores request order by ID and checks the model, distributions and usage. Missing or inconsistent results reject the batch without retries. These are not raw vocabulary probabilities.

`ctx.jev.nativeNoulParity` is true only for a built-in `openjev` provider with `strictStructuredDecision` enabled. In that case both ordinary and native requests omit `effort`. Check `sessionScheduling` and `fitsNoulBatch` separately before batching evidence labels.

The built-in `openjev` provider sends `ctx.jev.scoreChoiceBatch` under one permit without applying the ordinary `questionsPerRequest` split. Call `fitsChoiceBatch` to check input budgets first. Results retain full probabilities by question and option ID, with one usage record. This method requires positive probabilities for log ratios. Wrong models, missing scores or invalid usage reject the entire batch. Ordinary `decide()` keeps its single-choice semantics.

`ctx.jev.scorePositions({ instruction, prefill, count }, signal)` is an opt-in internal method for the built-in `chat-completions` provider. Use only after authorizing the destination and the supplied text. The assistant prefill must contain 1–400 ` Answer: No` markers, in order, and the instruction must contain none. One queue slot sends one request with `vllm_xargs.jev_score_v1` and no `prompt_logprobs`. The client caps the complete body at 131,072 bytes; the gateway must enforce the 16,384-token limit after tokenization. `jev_scores` returns raw natural log probabilities for ` Yes` and ` No` at each zero-based target position, not calibrated label decisions. Failure or an incomplete response rejects the call without splitting or retrying. Ordinary `decide()` calls do not use this extension.

### Configure the gateway

Set `JEV_ENDPOINT` and `JEV_MODEL` to your serving endpoint and model. Values are trimmed; when both effective profile fields are absent or blank, the service remains available for settings and explicit connection probes without a configured provider or automatic network requests. A partial configuration or invalid endpoint fails startup. The bundle uses `high` effort and a 15-second timeout. Existing config-only profile overrides remain enabled without environment variables; an explicit `disabled: true` takes precedence. A profile patch can explicitly enable the row and override these values as below.

`JEV_API_KEY_ENV` explicitly names a credential reference; otherwise a nonempty `JEV_API_KEY` binds that reference. With neither, the endpoint is anonymous. A declared but missing credential fails the decision before HTTP dispatch; do not supply a fake key. Environment expressions are evaluated at startup.

```yaml
- id: jev
  disabled: false
  config:
    endpoint: http://127.0.0.1:30135
    model: APUS-OpenJev-v1-9B-5949
    effort: low
    timeoutMs: 30000
    apiKeyEnv: APUS_JEV_API_KEY
```

| Field | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Whether Reflex decisions run. When `false`, resolving or sending a decision throws `JevDisabledError`, a `JevConfigurationError` like an unconfigured provider's, and nothing reaches the gateway; System3's front-loaded decisions are skipped without a record, its other decisions record `provider-unavailable` and keep their native path, and Continuum ranking keeps the baseline order in every mode. Provider metadata stays listed. **Settings → Reflex configuration** shows it as a switch that saves at once; changes apply to the next decision. `isEnabled()` reads it, and each change emits `jev/enabled` for dependents outside the Jev entry. `isReady(providerId?)` is synchronous and side-effect free: it is false when Reflex is off or the resolved provider's optional `ready()` returns false, and true otherwise, including for a provider without `ready()` and for an unconfigured or unregistered one, whose failure `decide()` still reports; optional consumers check it to skip a decision without recording a failure |
| `endpoint` | empty | HTTP gateway root or `/v1` URL; required with `model` before decisions |
| `model` | empty | Model id sent to the gateway; required with `endpoint` before decisions |
| `protocol` | `openjev` | Decision protocol: OpenJev (`openjev`), Typesafe (`typesafe`), or `chat-completions` for any OpenAI-compatible endpoint. The last one asks each question in words — yes/no for `noul`, one letter per option for `choice` — and reads the answer token's probability from `logprobs`; `score` questions have no such form and are refused |
| `effort` | `low` | OpenJev inference effort: `low` or `high`; Typesafe omits this extension |
| `timeoutMs` | `30000` | Provider deadline in milliseconds per dispatched group. With `chat-completions`, the questions in a group run sequentially under one timer. The caller’s cancellation signal also covers time in the queue. |
| `maxConcurrentRequests` | `48` (`4` when protected) | All active groups on one instance share permits. The bounded default keeps sustained native scoring bursts below server preemption levels; explicit configuration overrides it. |
| `maxQueuedRequests` | 16 times the active permit limit | Limit waiting groups separately from active requests. This positive integer enables bounded scheduling. Either queue limit can reject a group with `rate-limited`. |
| `maxQueuedBytes` | 16 times the in-flight byte budget or 1 MiB without it | Cap queued input reservations separately from active inputs. Granting or cancelling a request releases its queued bytes. |
| `maxOnlineBurst` | `4` | Grant at most this many consecutive interactive requests before serving an eligible background batch. Replay and indexing use background priority, including ordinary topic and facet decisions and every split group. Sessions rotate within each priority. |
| `maxConcurrentPerSession` | absent | Queue requests per local session and rotate after each grant. Both the session and service limits apply. |
| `maxInputTokens` | absent | D3 text reservation per request. Count body bytes, repeated state and 256 extra tokens per question. This is not exact tokenization and does not price media. |
| `maxBatchTokens` | absent | Total active reservations on this instance. Set both token limits with `strictStructuredDecision`. At most 131,072 units and 64 questions per native batch. The server still encodes each question separately. |
| `maxRequestBytes` | `32768` when protected | Serialized UTF-8 body limit for built-in requests, including questions, model, framing and escaping. Oversize inputs fail locally without tripping the gateway. The default never exceeds the in-flight budget. |
| `maxInFlightBytes` | `65536` when protected | Built-in decisions and batch scores on one instance share this input budget. Sequential chat groups reserve their largest single body. Bytes do not measure model tokens or GPU memory. |
| `strictStructuredDecision` | `false` | Send only the model, state and questions to a strict native gateway, without `effort`. Reserve the body plus the UTF-8 size of the shared state for each question after the first. This reservation is not the actual token count. |
| `stopOnProviderFailure` | `false` | This flag or either byte limit selects the protected defaults above. Only this flag blocks queued and future built-in calls, batches and warmups after a gateway error or invalid reply until plugin reload. Requests already sent may complete. A provider timeout or caller cancellation stops only that operation. |
| `apiKeyEnv` | absent | Credential reference resolved for each request |
| `keepAliveMs` | absent | Idle time a dedicated direct connection stays open for reuse; omission uses the process-wide transport. Requests routed through a configured HTTP proxy always use the proxy's transport |
| `http2` | `false` | Negotiate HTTP/2 on the dedicated connection; requires `keepAliveMs` |
| `resetAfterFailures` | absent | Consecutive requests without a response after which the dedicated pool is destroyed and the next request opens a fresh connection; on HTTP/2 every request shares one connection, so a stalled one otherwise fails every later decision. Requires `keepAliveMs`; omission never reopens the pool |
| `questionsPerRequest` | absent | Maximum questions per provider group (1–16). Groups share the same state, run in parallel up to the configured limit, and return their answers in the original order. The first failing group cancels the others and fails the decision. With `chat-completions`, each question still has its own HTTP request. Omit to keep the decision in one group. |
| `chatTemplateKwargs` | absent | Chat-template switches sent verbatim as `chat_template_kwargs` with every `chat-completions` request. A reasoning model asked for one verdict spends its budget thinking first: on the deployed gateway the same decision took 330 output tokens and 4.9 s with thinking on and 2 tokens and 0.17 s with `enable_thinking: false`. A caller whose deadline is shorter than the thinking time never receives a decision, so a deployment that can switch it off sets it here. The switches are the model's own; confirm the served chat template accepts them before relying on one |
| `providerId` | `system-one` | Built-in provider registry id; selected when a request omits one and `defaultProviderId` is unset |
| `defaultProviderId` | absent | Provider selected when a request omits one, such as the local Reflex engine (`@deepseek-ai/dsh-experimental-reflex-local`) registered by another plugin. Changing it switches the next decision without renaming or reloading the built-in provider; `enabled: false` still stops every provider |

The endpoint may be a local SSH tunnel or a controlled service URL. The provider appends `/v1/systemone` when the configured URL does not already end in `/v1`; it sends a Bearer credential only when `apiKeyEnv` resolves to a value.

With `DSH_HISTORY_DIAGNOSTICS=1`, `DSH_HISTORY_DIAG_JEV` reports group timings in milliseconds for queueing, preparation after admission, receiving headers and settling after body reads, plus queued and active reservations. `httpInFlightAtSend` reports the highest number of this service’s built-in requests in progress when this group sent a request. `httpInFlight` counts requests still awaiting a body when the group settles, excluding locally failed or cancelled transports. `httpRequests` and `httpResponses` count built-in inference transport calls and received headers, not gateway acceptance or model encodings. `responseMs` spans the first transport call through the last body read and includes header time. Usage comes only from provider counters; missing counters, incomplete responses and absent `usage.encoded_sequences` yield `null` for the corresponding totals. Cancelling in the queue does not count as sending. Logs omit endpoints, credentials, session IDs and question content.

### Ask a typed question

The consumer supplies the state and complete candidate set. This example assumes a mounted Jev service.

```ts
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-experimental-apus-dsh-jev-plugin'

declare const ctx: Context

const outcome = await ctx.jev.decide({
  state: { scene: 'route-admission', fact: 'local-first' },
  questions: {
    route: {
      type: 'choice',
      instructions: 'Choose one supplied candidate.',
      criteria: { keep_local: 'Keep local execution', escalate: 'Escalate to remote' },
    },
  },
})
```

Resolving or executing a request with an unconfigured default provider throws a configuration error before credential resolution or HTTP; an explicit request model does not bypass this requirement. `warm` returns false in this state. `kind: 'unknown'` is fail-open for transport, timeout, HTTP, credential, and response validation failures. The caller keeps deterministic System3 policy as the authority and may record the returned failure without exposing request or response text.

`providerInfo(providerId?)` returns the metadata of the provider a request would use, the default provider when the id is omitted, without I/O; it returns undefined while Reflex is off or that provider is unconfigured or not registered. A provider may declare `executionDomain`: `local` when request state never leaves this machine, as the local Reflex engine does, or `network`. The built-in gateway provider declares none because its URL may be a tunnel to another host; consumers such as System3 then apply their own deployment default.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

`ctx.jev` is the service definition and registry. `SystemOneProvider` is the first provider implementation and validates the complete response against the exact request question set, including candidate keys, probability totals, confidence, score expectations, and usage counters. A provider is resolved before network I/O and its effective model is pinned in the returned `JevSpec`. Missing deployment configuration or an unregistered provider raises `JevConfigurationError`; callers must not treat that configuration failure as model uncertainty.

The package does not own an AgentLoop, select an LLM generation route, edit prompts, authorize tools, or persist Session receipts. A System3 consumer must decide when to call Jev, apply privacy policy, and persist a replayable receipt. This keeps the Jev request visible and makes the provider replaceable.

The transport uses `@typesafe-ai/sdk` 0.6.0 with automatic retries and SDK logging disabled. `protocol: openjev` sends the configured effort; `protocol: typesafe` omits that extension. `protocol: chat-completions` bypasses that SDK: it posts one chat request per question with `logprobs`, then reads the verdict from the model's own token probabilities — the last `yes`/`no` token for `noul`, the last option letter for `choice`, normalized over the options the final step ranked. A reply with no verdict fails as `invalid-response` rather than scoring 0, because 0 would silently rank a candidate the model never judged. Endpoints may name the API root or its `/v1` prefix. The timeout includes credential resolution and response delivery; cancellation prevents late network dispatch. The transport drains the network body before SDK handoff, keeping cancellation attached to the request rather than leaving a detached rejection. State accepts text, objects, arrays and null.

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Provider registry and fail-open decision service |
| [`src/client.ts`](src/client.ts) | Credential resolution and System One HTTP transport |
| [`src/protocol.ts`](src/protocol.ts) | Wire request and response validation |
| — | No runtime invariant companion is published: the registry is the only provider observation, and each HTTP operation owns its response validation. |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

These pages cover the consumer and deployment responsibilities.

- [System3](../system3/README.md) — deterministic policy and Session decision receipts.
- [LLM adapter](../../llm/llm-pi-ai/README.md) — generation requests through OpenAI-compatible gateways.
- [Provider profile](../../../docs/feat-system3-foundation/model-chain.md) — explicit source-checkout overlays and credential references.

-----

## Reflex configuration

The package also supplies a standard profile bundle with editable Reflex defaults. APUS deployment prepares that bundle below the user profile; command-line overlays must not repeat the `jev` row, because such overrides intentionally prevent persisted edits.

The form schema contains only serializable data. The service validates endpoints on initial load and in its own `internal/config` update hook; invalid endpoints are rejected before the profile is written.

The `jev` Loader entry exposes its endpoint, model, effort, deadline, protocol and credential reference as volatile settings. The dedicated **Reflex configuration** page presents the service as Reflex and offers the APUS Reflex limited-time free endpoint or custom parameters; it edits this entry through ConfigForms and writes API keys through Credentials; new requests read the committed values while requests already in flight retain their resolved provider. Pool parameters remain deployment-owned.

The `reflex` Remote namespace exposes `readStatus` and `testConnection`. An OpenJev connection test checks `/health`, authenticates `/v1/models`, confirms the selected model, and submits a fixed non-user yes/no proposition to `/v1/systemone`. Typesafe skips `/health` and checks the model list before submitting the same decision without the effort extension. The test uses the draft’s selected protocol, accepts unsaved values and an optional transient key without storing them, returns only sanitized failure classes and elapsed time, and never marks task capabilities verified. Runtime owners register capability readers through `registerCapability` and own their disposers; a reader reports `suspended: true` for an installed capability that a product switch turned off.

`ReflexCapabilityId` names the three capability owners; `ReflexCapabilityState` carries installation, enablement, observed outcomes and read-only deployment limits. `ReflexStatus` combines those states with the configured provider; its `provider` is `null` before configuration and after both fields are cleared. `ReflexConnectionInput` describes the unsaved candidate and optional transient key; `ReflexConnectionResult` reports the tested stage, sanitized status and duration.

Goal-relevance supervision has an independent `semanticSupervision.enabled` status. It is enabled only when the supervision module is installed, active, explicitly configured for semantic evidence and admitted by the current workspace-data policy. Fingerprint supervision may remain enabled when this sub-capability is disabled; neither state claims a verified outcome.

<a id="model-experience"></a>
**Uncertain dispatch.** `stopOnUncertainDispatch` defaults to `false`. Enabling it includes `stopOnProviderFailure` and stops new calls to this instance’s built-in gateway after a dispatched timeout or invalid response. It does not cancel unrelated work or stop other provider instances. A local size refusal or caller withdrawal alone does not trip the gateway. Verify recovery and obtain authorization before reloading. Do not retry through another route.

## Model Experience

### Typed decision sidecar

#### What the model sees

Nothing is added to the main LLM prompt automatically. Jev receives only the JSON `state` and questions supplied by the consumer.

#### Token effect

Jev uses its own provider request and does not change the main LLM request token budget. Consumers should send bounded state or evidence references instead of raw sensitive text.

#### KV Cache effect

None in the main generation route. The Jev gateway may have its own cache behavior.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

These limits define the package's current scope.

- The package has no automatic AgentLoop hook or Session event; its consumer owns invocation timing, privacy admission, and durable receipts.
- The built-in provider currently targets `/v1/systemone`; it is not an OpenAI-compatible `llm-pi-ai` route.
- RunPod gateway port `30135` is intended for a same-host process or controlled tunnel. Do not publish it directly.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

None.

</details>
