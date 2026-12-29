# Verify one evaluation before running a batch

English | [中文](evaluation-deployment.zh.md)

Follow one authorized case through acceptance, execution, tracing and scoring. Acceptance does not establish that the model answered, and receiving some events does not establish that a score was saved. Keep the original run identifiers rather than resubmitting to locate a missing receipt.

## Check four request paths

| Path | Sender | Receiver and credential |
|---|---|---|
| `/v1/events` | APUS | Hub: `AUTOEVAL_CALLBACK_TOKEN` |
| `…/backend-result` | APUS | Pipeline: `PIPELINE_API_TOKEN` |
| `/v1/evaluations/<id>/results` | Pipeline | Hub: `AUTOEVAL_CALLBACK_TOKEN` |
| `/v1/runs` | Pipeline | APUS: `DSH_SERVICE_TOKEN` |

Check each destination and compare the sender and receiver credentials without disclosing them. Both Hub requests use the same callback credential, not the pipeline credential. A 401 response to an unauthenticated request establishes reachability, not authorization or delivery.

## Read traces and scores separately

Check that the calling container can reach `LANGFUSE_BASE_URL`. Separate Docker networks may not resolve each other’s hostnames, and a wrong address may cause a `ConnectTimeout` only when writing scores. On an event-backed Langfuse v4 deployment, page through `/api/public/v2/observations` by trace ID and check the score and its owner via `/api/public/v3/scores`. If necessary, check `events_full` and `scores` in ClickHouse. A 404 from an older endpoint does not establish that a trace is missing.

If events are missing from a closed trace, preserve the record and investigate. Never fabricate events or change the verdict. If a rerun is necessary after a fix, obtain authorization and use a new execution identity.

## Preserve budgets and arm settings

Check startup arguments, environment files and mounts before recreating a container. Omitting `DSH_MAX_RUN_REQUEST_BYTES` once reduced the limit from 64 MiB to the 4 MiB default. Eight jobs reported `HarnessAcceptanceUnconfirmed` rather than a direct 413 response. After recreation, verify `/v1/capabilities`, the four request paths, `DSH_PATCHES` and the files actually loaded.

The single-request limit must not exceed the smaller of `DSH_MAX_READING_RUN_BYTES` and `DSH_MAX_PENDING_RUN_BYTES`. Each limit is at most 1 GiB. Compare `pendingHandoffs`, budgets, timeouts and concurrency across arms. Record intentional differences; do not attribute configuration effects to the memory switch.

## Verify loaded code and diagnostics

Follow imports from `mount.js`. Editing `lib/types/index.js` does not change code already bundled into `lib/types-<hash>.js`. For hashed artifacts in read-only directories, align the import and mount paths. Verify interfaces and dependencies before mounting under a previous filename. Build and test in the remote Node 24 environment; local Node 20 lacks the required Zstandard support.

If the adapter retains only the last 400 lines of standard error, container logs may omit runtime errors. Check existing Session events, state files or the configured `DSH_DIAG_*_FILE`. Trigger an expected failure in isolation to verify that diagnostics are readable. `status().pending` counts events awaiting delivery, not available write slots. Diagnostics must not affect the verdict.

## End monitoring

Check the latest receipt on each poll. Once the result is final, stop only the monitor created for this check, not the real job. If the outcome is unknown, keep checking the original identity within the existing wait budget.
