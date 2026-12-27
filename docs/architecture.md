# APUS Reflex Harness Architecture

English | [中文](architecture.zh.md)

Before changing `packages/`, review this map. New to Cordis? Start with the [primer](cordis-primer.md) or [tutorial](cordis-tutorial/index.md).

An agent can help trace these components in the codebase.

## Cordis

[Cordis](cordis-primer.md) plugins share a context for services, typed events and reversible effects. Configuration can replace any component, including model adapters, the tool registry, session log and agent loop.

Extend dsh by mounting another plugin, not patching a kernel. Unloading it reverses its registrations.

## Profiles and bundles

At boot, `dsh` builds a plugin tree from ordered layers.

A **profile** in the Harness home names the bundles, holds external plugins and stores the user’s `cordis.patch.yml`. Shipped templates: `web`, `headless`, `sdk`, `sdk-minimal`, `acp`.

A **bundle** distributes Cordis configuration rows and their code. Later layers can patch those rows.

In `package.json`, `dsh.profile` lists bundles; `dsh.bundle` identifies the bundle patch.

[`dsh-base`](../packages/bundle/base/README.md) is the shared first layer of the `web`, `headless`, `sdk`, and `acp` profiles: model adapters, tools, persistence, sandbox and approval policy, settings, credentials, telemetry. [`dsh-web-app`](../packages/bundle/web-app/README.md) adds the browser application, [`dsh-headless`](../packages/bundle/headless/README.md) adds a one-shot runner with no server, [`dsh-sdk-app`](../packages/bundle/sdk-app/README.md) adds the SDK JSON-RPC server, and [`dsh-acp-app`](../packages/bundle/acp-app/README.md) adds the automation-only ACP server. [`dsh-sdk-minimal`](../packages/bundle/sdk-minimal/README.md) is the deliberate exception: one bundle owns its complete explicit SDK tree and does not apply `dsh-base`.

Starting empty, apply bundles in order, then profile and home `cordis.patch.yml` files, then `--patch` overlays. Patches insert rows or replace an entire config by id.

YAML controls HMR: base enables config-only `dsh-hmr`; headless, SDK and ACP disable it; `sdk-minimal` omits it. Profile patches override these defaults. HMR coordinates watching and reloads; the launcher provides profile data and readiness.

Base includes [Plugin Manager](../packages/boot/plugin-manager/README.md) for Web and agents.

To see the tree your machine boots:

```sh
dsh --profile web --dump-config
```

Any row it prints can be replaced by a patch of your own.

Composition mechanics are in [app-boot](../packages/boot/app-boot/README.md#profiles); config fields are in the generated [config catalog](config-catalog.md).

## Application launch

Launch Node applications with `dsh --profile <name>` or `dsh <name>`. Use `--profile plugin` to distinguish a profile from the management command. The TypeScript SDK selects `sdk` through its matching `dsh` version. Customize profiles with ordered patches, not executables or inline trees. Even standalone `sdk-minimal` uses the same launcher and a repository-owned bundle.

[`verify-application-entrypoints`](../scripts/verify-application-entrypoints.ts) classifies package bins, executable sources, root demos, `start:web` and `dev:web`, rejecting Node application launches outside `dsh`. Vendored CLIs, build/test executables, in-process mounting and private WebWorker previews are not application launchers.

The Python runtime wheel ships `dsh` as `deepseek-harness-sdk-runtime-<platform>-<arch>`. Clients default to `dsh --profile sdk` with an explicit Harness home. The minimal example selects `sdk-minimal`. Python accepts profiles and ordered patches, not complete trees. Install persistent plugins with `dsh plugin`. There is no direct-config compatibility binary or fallback parser.

## Desktop application

The [Electron app](../apps/desktop/README.md) ships its matching runtime in signed resources. Only Desktop manages `$DSH_HOME/profiles/desktop`. Shared helpers initialize the profile and resolve bundles and dependencies without replacing pnpm-managed packages. CLI and Desktop share product data, not executables, activation settings or lockfiles.

Electron runs the private Host in Node mode, using the CLI profile runner and full Web app. The window loads packaged assets immediately, then activates plugins after boot injection. Web handles RPC and streams; Desktop connects the page to the authenticated Host. Node IPC carries injections, readiness, fatal errors and shutdown. The profile can override port `19387`. Desktop uses bundled pnpm with normal user and profile settings for plugin transactions.

## Core packages

Here are some core packages that contribute to the Cordis tree.

| Package | Owns | `ctx` key |
|---|---|---|
| [`core/session`](subsystems/session.md) | The append-only `SessionEvent` log and in-memory store | `ctx.sessions` |
| [`core/system-prompt`](subsystems/system-prompt.md) | Prompt-section and tool-schema assembly | `ctx.systemPrompt` |
| [`core/tools`](subsystems/tools.md) | The scoped tool registry and guarded execution pipeline | `ctx.tools` |
| [`core/agent`](subsystems/core.md) | The `Agent` interface, live registry, and `agent/*` events | `ctx.agents` |
| [`core/agent-loop`](subsystems/core.md) | The default driver implementing that interface | `ctx.agentLoop` |
| [`core/scope`](subsystems/scope.md) | The per-agent scoped-registration primitive | library, no key |
| [`llm/llm`](subsystems/llm-streaming.md) | Message and stream vocabulary plus the adapter seam | `ctx.llm` |
| [`webhook/webhook`](subsystems/webhook.md) | Authenticated-delivery dispatch and Workspace Session creation | `ctx.webhookRuntime` |

## Events

Events are the extension points, and picking the right domain is the first decision in most changes.

- **Session events** are durable facts appended to the log and broadcast through `session/event`. Use one when the fact must survive a reload.
- **Agent events** (`agent/*`) carry a live `Agent`: inbox, step, status, request, validation, continuation. Use one to observe or intercept work in flight.
- **Capability events** attach policy and adapters to a seam (`fs/*`, `tools/*`, `telemetry/*`) without importing the loop.

AgentLoop awaits serial `agent/created` initialization before starting queued work. Initialization failure rolls back creation; [agent-loop](../packages/core/agent-loop/README.md#understand-the-implementation) defines teardown ordering.

The [event map](event-producer-consumer.md) lists every event's producers and consumers.

## Turn flow

A **step** is one model request plus the tools it calls. A **turn** is zero or more steps: it opens before its first input is claimed and closes once nothing is owed.

```text
turn/start
  claim next-step input plus one queued message
  assemble prompt sections + tool schemas; project runtime context
  -> agent/pre-step                   reject | enter(messages, startsRequestSeries?)
     reject, or a first enter rewritten empty -> close the turn with no step
     step/start
     agent/request -> prepareCall (cancellation commits neither system nor users)
     reconcile system/message using the prepared call capability
     append entered messages as user/message; log request/header and request/context as needed
     derive and freeze model history from the log
     stream the bound prepared call -> llm/stream -> agent/assistant-stream start
       agent/assistant-stream chunk*
       assistant/message | assistant/attempt -> agent/assistant-stream end
     tool/call* -> tools/pre-execute -> tools/execute -> tools/post-execute -> tool/result*
     step/end
     tools owe another request, or next-step input arrived -> claim -> next step
  -> agent/turn-stopping
turn/end
```

`turn/*`, `step/*`, message-producing events, and `tool/*` are durable; the rest are live extension points. `agent/assistant-stream` publishes process-local start, chunk, and end frames. The loop commits the complete stream as one message or log-only attempt before the end frame. `agent/pre-step`, `agent/request`, `llm/stream`, and the three `tools/*` events are waterfalls, whose listeners must call `next()` to delegate; `agent/turn-stopping` is serial and has no `next()`.

Log-only records appended at their commit points never enter derived history: the loop's `turn/pre-step`, `turn/end.blockedReason`, plus `request/header.configRewrites`/`omittedSections`, `request/context.sections`/`toolSchemaDigest`, `tool/result.pluginOwner`/`executionBackend`, `tool/catalog-resolved`, `tool/pre-execute-decision`, `tool/pipeline-error`, `tool/result-rewrite`, `turn/stopping`, `agent/inbox/cancelled`, `approval/unavailable`, and Continuum's `continuum/task-receipt`.

One inbox feeds the driver; injected context waits for a waking message. AgentLoop’s durable `inbox` projection exposes pending input without live Agents.

`agent/pre-step` decides the accepted input. Listeners may rewrite or reject claimed messages; a rejected or empty first claim closes a durable turn without a step. An enter decision may set `startsRequestSeries`: the loop logs a fresh `request/header` (reason `series`, or `change` with `startsSeries: true` when the envelope also changed). Wrapping listeners preserve that declaration with `{ ...decision, messages }`. After assembly and `step/start`, `agent/request` and `prepareCall()` resolve the actual route before the system prompt and accepted users are committed; cancellation during either async phase commits neither. Prepared call capabilities govern prompt admission, not preceding `request/context`. Every attempt synchronously reconciles the same rendered assembly, appends users only on the first attempt, logs header/context as needed, and derives and freezes the request before streaming the bound call. Retries do not repeat assembly or `agent/pre-step`. Surface replacements and image-offload decisions after attachment start a new request series, including during the first resumed pre-step; unchanged resume continues the series. The first admitted step reserves the system head before user messages even for an empty prompt (no wire message). The prompt travels only as `system/message` history: an empty rendering clears all active system nodes, leaving no old prompt model-visible; capable routes append non-empty updates after cached history, including supported tool updates; incapable routes and new request series consolidate non-empty prompt text at the first system node, with logged empty replacements for non-empty later system nodes ([decision](../.agents/notes/implemented/architecture/2026-09-02-system-prompt-as-surface-node.md); [decision rule](../packages/core/agent-loop/README.md#understand-the-implementation)).

The loop sends immutable requests with live cancellation and reuses freeze evidence; [agent-loop](../packages/core/agent-loop/README.md) owns construction and cancellation causes.

Details: the [sequence diagram](agent-lifecycle.md), the [tool pipeline](tool-execution-pipeline.md), and [cancellation and error recovery](subsystems/core.md#the-agent-handle).

History replay can append sources before the Agent receives live work. The next live turn starts after the last recorded `turn/start`. Ordinary resume repairs an interrupted live turn; a trusted replay owner keeps an open historical turn only after validating its durable prefix while holding the Session write claim.

## Session log

The session log is the source of the context the model sees. `deriveMessages()` projects model history from it. Each `assistant/message` embeds the exact compact timed stream that produced its assembled content; `assistant/attempt` retains settled failed, retried, cancelled, and stream-error attempts without adding model history. Fork, resume, transcripts, telemetry, and persistence all derive from these durable settlements, while live UI incrementality comes from `agent/assistant-stream`; a hard process loss before settlement leaves no durable attempt stream ([decision](../.agents/notes/implemented/architecture/2026-09-01-v2-embedded-assistant-streams.md)).

A timeout or transport failure after output starts leaves a log-only attempt. By default the turn ends. Profiles may opt into up to two retries of the current model request within the provider’s normal budget; see [failure and cancellation](../packages/core/agent-loop/README.md#failure-and-cancellation).

AgentLoop can use the optional `ctx.requestHistory` service to select the history view for one request; without it, the loop uses `deriveMessages()` directly. `NativeRequestHistory` is the pass-through provider. Providers preserve existing events and message objects, may append log-only projection evidence, use `allowsSummaryCompaction()` to tell automatic pressure/overflow recovery whether summary replacement is compatible, and use `assertRequestFits()` to validate the complete request before dispatch.

Consumers read only the current logical format. `stat` and `list` rescan directories and translate the highest canonical header without reading events or writing files. `open` selects the same generation, rejects future versions and validates events after composing adjacent migrations. Reads stay in memory. Writes encode, verify and exclusively publish the successor beside the immutable source. Only a later `turn/start` sealing a supported historical interruption permits migration to insert `turn/end`; consumers repair unsealed tails. See [JSONL framing, compression and filenames](../packages/session/session-persistence-jsonl/README.md) and the [migration decision](../.agents/notes/implemented/architecture/2026-08-31-released-session-format-migrations.md).

**Model-visible means logged.** A runtime invariant checks request reconstruction. New inputs require session events. Plugins rewriting messages register [pure projections](subsystems/session.md#plugin-owned-message-projections); detached readers explicitly supply the same definitions. Tool changes are capability-independent. [Session tool history](../packages/core/session/README.md) supplies provider declarations.

**Projection seam.** `dsh-session-projection` owns `ctx.sessionProjections`: registered units fold committed events incrementally, host consumers read one typed state with `stateOf()`, and carriers batch cropped client views with `snapshot()`. A host reader either requires this service during activation or fails explicitly when the registry or required key is absent. Contributors may retain `ctx.inject(['sessionProjections'], ...)` registration without silently defaulting a missing host value. The agent loop registers shared `turnBoundary` state for its readers ([decision](../.agents/notes/implemented/architecture/2026-08-19-session-projection-mandatory-seam.md)).

## Capability seams

A **seam** is a swappable capability with three roles: a **Service Definition** declaring the interface, a **Service Provider** implementing it, and a **Consumer** using it, commonly a model-facing tool. A package may combine roles, but one role alone is not a seam; adding a capability means designing all three ([capability graph](capability-seams.md)).

Seams are why one provider swap changes the whole product. Filesystem and subprocess providers share one execution world, so pointing them at a remote sandbox moves Bash, PTY, and LSP with them, with no provider forks. [Subagent providers](subsystems/subagent.md) vary just as widely behind one interface, from a fresh child agent to a delegated turn in another product.

[Experimental Agent Teams](subsystems/agent-team.md) is a published opt-in coordination seam on `ctx.agentTeams`, with a durable roster, task board, and mailbox layered over continuable subagents.

## Where new behavior goes

New behavior attaches to a documented extension point. Changing the loop itself updates this map.

| Goal | Mechanism |
|---|---|
| Add a model provider | register its adapter on `ctx.llm` |
| Add a model-facing capability | register on `ctx.tools`; its schema joins prompt assembly |
| Give one session a different capability set | compose an agent preset; a service row there needs an `isolate` realm |
| Add shell execution | register a `ctx.shell` backend; the local one spawns through `ctx.subprocess` |
| Add persistent terminal execution | register a `ctx.terminals` backend plus `dsh-tool-terminal` |
| Add a human command | register on `ctx.commands`; it dispatches without a model turn |
| Manage background jobs | register on `ctx.jobs`; `job_*` tools read or stop jobs |
| Start a Session from an external webhook | register a trusted rule on `ctx.webhookRuntime` and mount a provider adapter |
| Add filesystem access or policy | register a `ctx.fs` provider or listen to `fs/*` events |
| Confine spawned processes | use a `ctx.sandbox` backend; consumers wrap argv before spawning |
| Intercept a request, tool, or turn | use its `agent/*` or `tools/*` event; `agent/turn-stopping` stops a turn |
| Add model-facing context | call `agent.inject()`; it lands in the next admitted request |
| Add UI or editor integration | drive `ctx.agents` and render from `session/event` |
| Add a Web Client Chat node | register a `ConversationNodeDefinition` + keyed renderer |
| Add durable session state | extend `SessionEventMap`; render and replay from the log |
| Generate session titles | register the sole `ctx.sessionTitle` provider |
| Manage a same-session objective | use `ctx.goals`; continue through `agent/*` |
| Fork a session at a turn boundary | `ctx.agents.create({ sessionId, seed, meta: { parentSession, seedLength } })` — only agent-loop-published sessions persist |
| Store sessions in a new backend | implement `SessionPersistence` (`create`/`open`/`stat`/`list`/`export`) over the shared handle scaffolding |
| Scope a registration to one agent | use that agent's `agent.ctx` |

The [extension cookbook](cookbook/extension-cookbook.md) maps features to capabilities and indexes the step-by-step guides for [packages](cookbook/adding-a-package.md), [tools](cookbook/adding-a-tool.md), [LLM adapters](cookbook/adding-an-llm-adapter.md), and [settings pages](cookbook/adding-a-settings-card.md). The [Conversation subsystem](subsystems/conversation.md) owns Chat-node assembly.
