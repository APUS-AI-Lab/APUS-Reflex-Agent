from __future__ import annotations

import json
import math
import os
import queue
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass
from pathlib import Path
from typing import Annotated, Callable, Literal, TypeAlias, TypeVar

from pydantic import BaseModel, ConfigDict, Field, StrictBool, model_validator

from .errors import JsonRpcError, SdkProtocolError, TransportClosedError
from .models import (
    DeploymentFacts,
    IncomingRequest,
    InitializeResponse,
    JsonObject,
    JsonValue,
    Notification,
    RuntimeConfiguration,
)

ModelT = TypeVar("ModelT", bound=BaseModel)
NotificationFilter: TypeAlias = Callable[[Notification], bool]
_NotificationItem: TypeAlias = Notification | BaseException
_HISTORY_DIAGNOSTIC_PERIOD = 1.0
_REPLAY_CONCURRENCY_CAPABILITY = "replay-concurrency-v1"
_HISTORY_REUSE_CAPABILITY = "history-reuse-v1"
_HISTORY_SEED_CAPABILITY = "history-seed-v1"
_HISTORY_SNAPSHOT_CAPABILITY = "history-snapshot-v1"


def _snapshot_id(receipt: JsonObject) -> str:
    value = receipt.get("snapshotId")
    if not isinstance(value, str) or len(value) != 64 or any(c not in "0123456789abcdef" for c in value):
        raise SdkProtocolError("history snapshot receipt lacks a valid snapshotId")
    return value


def _history_replay_limit() -> int:
    raw = os.environ.get("DSH_MAX_HISTORY_REPLAY_CONCURRENCY", "16")
    if raw not in ("16", "32"):
        raise ValueError("DSH_MAX_HISTORY_REPLAY_CONCURRENCY must be 16 or 32")
    return int(raw)


def _write_history_diagnostic(stage: str, **metrics: float | int) -> None:
    try:
        print("DSH_HISTORY_DIAG_PY " + json.dumps({
            "stage": stage, "timestamp_ms": time.time_ns() // 1_000_000, **metrics,
        }), file=sys.stderr, flush=True)
    except (OSError, ValueError):
        # A closed diagnostic stream must not interrupt runtime delivery.
        pass


@dataclass(slots=True)
class _NotificationFrame:
    notification: Notification
    wire_bytes: int


class _MeasuredNotificationQueue(queue.Queue[_NotificationItem | _NotificationFrame]):
    """Count queued JSON-RPC frames under the queue's existing lock."""

    def __init__(self) -> None:
        super().__init__()
        self.items = self.wire_bytes = self.max_items = self.max_wire_bytes = 0
        self.next_enqueue_sample = self.next_drain_sample = 0.0

    def _put(self, item: _NotificationItem | _NotificationFrame) -> None:
        super()._put(item)
        if isinstance(item, _NotificationFrame):
            self.items += 1
            self.wire_bytes += item.wire_bytes
            self.max_items = max(self.max_items, self.items)
            self.max_wire_bytes = max(self.max_wire_bytes, self.wire_bytes)

    def _get(self) -> _NotificationItem:
        item = super()._get()
        if isinstance(item, _NotificationFrame):
            self.items -= 1
            self.wire_bytes -= item.wire_bytes
            return item.notification
        return item

    def get(self, block: bool = True, timeout: float | None = None) -> _NotificationItem:
        item = super().get(block, timeout)
        assert not isinstance(item, _NotificationFrame)
        return item

    def get_nowait(self) -> _NotificationItem:
        return self.get(block=False)

    def sample(self, stage: str, **metrics: float | int) -> None:
        now = time.monotonic()
        enqueue = stage == "notification_enqueue"
        with self.mutex:
            due = self.next_enqueue_sample if enqueue else self.next_drain_sample
            if now < due:
                return
            if enqueue:
                self.next_enqueue_sample = now + _HISTORY_DIAGNOSTIC_PERIOD
            else:
                self.next_drain_sample = now + _HISTORY_DIAGNOSTIC_PERIOD
            snapshot = (self.items, self.wire_bytes, self.max_items, self.max_wire_bytes)
        _write_history_diagnostic(
            stage, queue_items=snapshot[0], queue_wire_bytes=snapshot[1],
            max_queue_items=snapshot[2], max_queue_wire_bytes=snapshot[3], **metrics,
        )


_NotificationQueue: TypeAlias = queue.Queue[_NotificationItem] | _MeasuredNotificationQueue


def _enqueue_notification(
    inbox: _NotificationQueue, notification: Notification, wire_bytes: int,
) -> None:
    if isinstance(inbox, _MeasuredNotificationQueue):
        inbox.put(_NotificationFrame(notification, wire_bytes))
        inbox.sample("notification_enqueue")
    else:
        inbox.put(notification)


@dataclass(slots=True)
class HarnessConfig:
    """Configuration for launching the local APUS Reflex Harness SDK runtime."""

    dsh_bin: str | None = None
    profile: str = "sdk"
    patches: tuple[str, ...] = ()
    dsh_home: str | None = None
    cwd: str | None = None
    env: dict[str, str] | None = None
    initialize_timeout_seconds: float = 30.0
    request_timeout_seconds: float | None = None
    shutdown_timeout_seconds: float | None = 1.0
    history_import_timeout_seconds: float = 300.0


class _PromptReceiptTimeout(TimeoutError):
    """The prompt frame was sent but its enqueue receipt did not arrive in time."""


class HarnessClient:
    """Synchronous JSON-RPC client for the APUS Reflex Harness SDK runtime over stdio."""

    def __init__(
        self,
        config: HarnessConfig | None = None,
        *,
        _launch_args: tuple[str, ...] | None = None,
    ) -> None:
        self.config = config or HarnessConfig()
        if (
            not math.isfinite(self.config.history_import_timeout_seconds)
            or self.config.history_import_timeout_seconds <= 0
        ):
            raise ValueError("history_import_timeout_seconds must be finite and positive")
        self._launch_args = _launch_args
        self._proc: subprocess.Popen[str] | None = None
        self._transport_failure: TransportClosedError | None = None
        self._lock = threading.Lock()
        self._write_lock = threading.Lock()
        # Held across the runtime spawn so concurrent first callers cannot each
        # launch a process; see start().
        self._launch_lock = threading.Lock()
        self._responses: dict[str, queue.Queue[JsonValue | BaseException]] = {}
        self._history_diagnostics = os.environ.get("DSH_HISTORY_DIAGNOSTICS") == "1"
        self._notifications = self._notification_queue()
        self._notification_subscribers: dict[
            str, tuple[_NotificationQueue, NotificationFilter | None],
        ] = {}
        self._session_parents: dict[str, str] = {}
        # Cancellation must not overtake an input frame. A written debug replay
        # can be interrupted, but still holds the history count until it settles.
        self._session_prompts_in_flight: dict[str, int] = {}
        self._session_history_prompts_in_flight: dict[str, int] = {}
        self._session_prompts_settled = threading.Condition(self._lock)
        self._requests: queue.Queue[IncomingRequest | BaseException] = queue.Queue()
        self._stderr_lines: deque[str] = deque(maxlen=400)
        self._reader_thread: threading.Thread | None = None
        self._stderr_thread: threading.Thread | None = None
        # Capability tokens the runtime advertised during ``initialize``.
        self._capabilities: list[str] = []
        # Features the runtime reported from its live composition; ``None``
        # means the handshake did not say, which is not the same as disabled.
        self._runtime_features: dict[str, bool] | None = None
        self._runtime_configuration: RuntimeConfiguration | None = None
        self._deployment_facts: DeploymentFacts | None = None

    def _notification_queue(self) -> _NotificationQueue:
        return _MeasuredNotificationQueue() if self._history_diagnostics else queue.Queue()

    @property
    def capabilities(self) -> list[str]:
        """Return the capability tokens the runtime advertised during ``initialize``."""
        return list(self._capabilities)

    @property
    def runtime_features(self) -> dict[str, bool] | None:
        """Features the runtime reported as mounted, or ``None`` when it did not say."""
        if self._runtime_features is None:
            return None
        return dict(self._runtime_features)

    @property
    def runtime_configuration(self) -> RuntimeConfiguration | None:
        """Return the parsed configuration for the current runtime handshake."""
        return self._runtime_configuration

    @property
    def deployment_facts(self) -> DeploymentFacts | None:
        """Return the startup facts reported by the current runtime."""
        return self._deployment_facts

    @property
    def is_alive(self) -> bool:
        """Whether the runtime process and its JSON-RPC output channel are live."""
        proc = self._proc
        return (
            proc is not None
            and proc.poll() is None
            and self._transport_failure is None
        )

    def __enter__(self) -> "HarnessClient":
        self.start()
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def start(self) -> None:
        """Launch the runtime once, whatever order callers arrive in.

        The check and the spawn have to be one step: a caller that finds no
        runtime must be the only one that creates it. Without that, two callers
        both pass the check, both spawn, and the assignment keeps only the
        second — leaving the first running as an orphan whose stdout is still
        wired to a reader that now belongs to the other process. Runs then wait
        for events that arrive on the pipe nobody reads.

        The launch lock is not the state lock: state changes stay short, while
        this one is held across the spawn so a second caller waits for the
        start instead of repeating it.
        """
        with self._launch_lock:
            if self._proc is not None:
                if self.is_alive:
                    return
                # Reap the exited process before replacing it. Its waiters were
                # already failed by the reader; no request is replayed here.
                self.close()
            self._transport_failure = None
            self._stderr_lines.clear()
            self._capabilities.clear()
            self._runtime_features = None
            self._runtime_configuration = None
            self._deployment_facts = None
            self._notifications = self._notification_queue()
            self._requests = queue.Queue()
            with self._lock:
                self._session_parents.clear()
            env = os.environ.copy()
            if self.config.env:
                env.update(self.config.env)
            args = list(self._launch_args or self._default_launch_args(env))
            self._proc = subprocess.Popen(
                args,
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                encoding="utf-8",
                cwd=None
                if self.config.cwd is None
                else str(Path(self.config.cwd).resolve()),
                env=env,
                bufsize=1,
            )
            self._start_reader_thread()
            self._start_stderr_thread()

    def close(self) -> None:
        """Close the runtime after a bounded opportunity to flush durable state."""
        proc = self._proc
        if proc is None:
            return
        shutdown_completed = False
        try:
            self.request(
                "shutdown",
                None,
                response_model=_ShutdownResponse,
                timeout_seconds=self.config.shutdown_timeout_seconds,
            )
            shutdown_completed = True
        except Exception as exc:
            self._stderr_lines.append(f"shutdown request failed: {exc}")
        if proc.stdin:
            try:
                proc.stdin.close()
            except Exception as exc:
                self._stderr_lines.append(f"stdin close failed: {exc}")
        if shutdown_completed:
            try:
                proc.wait(timeout=self.config.shutdown_timeout_seconds)
            except subprocess.TimeoutExpired:
                pass
        if proc.poll() is None:
            try:
                proc.terminate()
            except ProcessLookupError:
                pass
        if proc.poll() is None:
            try:
                proc.wait(timeout=self.config.shutdown_timeout_seconds)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()
        self._proc = None
        self._fail_waiters(
            self._runtime_closed_error("APUS Reflex Harness runtime closed")
        )
        if self._reader_thread and self._reader_thread.is_alive():
            self._reader_thread.join(timeout=0.5)
        if self._stderr_thread and self._stderr_thread.is_alive():
            self._stderr_thread.join(timeout=0.5)

    def initialize(
        self,
        *,
        cwd: str,
        provider: str,
        model: str,
        reasoning_effort: str | None = None,
        max_tokens: int | None = None,
    ) -> InitializeResponse:
        payload: JsonObject = {
            "cwd": str(Path(cwd).resolve()),
            "provider": provider,
            "model": model,
        }
        if reasoning_effort is not None:
            payload["reasoningEffort"] = reasoning_effort
        if max_tokens is not None:
            payload["maxTokens"] = max_tokens
        try:
            response = self.request(
                "initialize",
                payload,
                response_model=InitializeResponse,
                timeout_seconds=self.config.initialize_timeout_seconds,
            )
            self._capabilities = list(response.capabilities or [])
            reported = response.runtimeFeatures
            self._runtime_features = (
                None if reported is None
                else {"memory": reported.memory, "decisions": reported.decisions}
            )
            self._runtime_configuration = response.runtimeConfiguration
            self._deployment_facts = response.deploymentFacts
            # Absence means "no optional surfaces"; expose the normalized empty
            # list rather than leaving callers to distinguish None from [].
            return response.model_copy(
                update={"capabilities": list(self._capabilities)}
            )
        except TimeoutError as error:
            self.close()
            raise TimeoutError(
                f"{error}\nselected dsh profile {self.config.profile!r}"
            ) from error
        except BaseException as error:
            self.close()
            diagnostics = self._runtime_diagnostics()
            if isinstance(error, JsonRpcError) and diagnostics:
                raise JsonRpcError(
                    error.code,
                    f"{error.message}\n{diagnostics}",
                    error.data,
                ) from error
            raise

    def debug_session_replay_history(
        self,
        session_id: str,
        history_messages: list[JsonObject],
        *,
        replay_id: str,
        history_timeline: JsonObject | None = None,
        history_replay_concurrency: int | None = None,
        history_reuse: JsonObject | None = None,
        history_snapshot: bool = False,
        monitor_context: JsonObject | None = None,
        cwd: str | None = None,
        agent_preset: str | None = None,
        on_notification: Callable[[Notification], None] | None = None,
        notification_subscription: NotificationSubscription | None = None,
    ) -> JsonObject:
        """Replay recorded history through the explicitly enabled debug runtime method.

        The returned receipt belongs to the runtime; the client validates its
        identity, counts, persistence states, and boolean ``canPrompt`` without
        manufacturing missing evidence. ``history_snapshot=True`` requires a
        durable snapshot receipt and forbids caller-supplied source events.
        """
        if not session_id:
            raise ValueError("debug history replay requires a non-empty session_id")
        if not replay_id:
            raise ValueError("debug history replay requires a non-empty replay_id")
        payload: JsonObject = {
            "sessionId": session_id,
            "historyMessages": history_messages,
            "replayId": replay_id,
        }
        if cwd is not None:
            payload["cwd"] = cwd
        if agent_preset is not None:
            payload["agentPreset"] = agent_preset
        if history_timeline is not None:
            payload["historyTimeline"] = history_timeline
        if history_replay_concurrency is not None:
            limit = _history_replay_limit()
            if (type(history_replay_concurrency) is not int or not history_messages
                    or not 1 <= history_replay_concurrency <= limit):
                raise ValueError(f"history_replay_concurrency requires nonempty history and an integer from 1 to {limit}")
            if _REPLAY_CONCURRENCY_CAPABILITY not in self.capabilities:
                raise SdkProtocolError("runtime lacks replay-concurrency-v1")
            payload["historyReplayConcurrency"] = history_replay_concurrency
        if type(history_snapshot) is not bool:
            raise ValueError("history_snapshot must be a boolean")
        if history_snapshot:
            if _HISTORY_SNAPSHOT_CAPABILITY not in self.capabilities:
                raise SdkProtocolError("runtime lacks history-snapshot-v1")
            if not history_messages or (history_reuse is not None and "source_through_seq" not in history_reuse):
                raise ValueError("history snapshots require history and a persisted reference for forks")
            payload["historySnapshot"] = True
        if history_reuse is not None:
            if _HISTORY_REUSE_CAPABILITY not in self.capabilities:
                raise SdkProtocolError("runtime lacks history-reuse-v1")
            if set(history_reuse) not in (
                {"source_session_id", "source_replay_id", "source_events"},
                {"source_session_id", "source_replay_id", "source_through_seq"},
            ):
                raise ValueError("history_reuse requires source_events or source_through_seq")
            if (not isinstance(history_reuse["source_session_id"], str)
                    or not history_reuse["source_session_id"]
                    or history_reuse["source_session_id"] == session_id
                    or not isinstance(history_reuse["source_replay_id"], str)
                    or not history_reuse["source_replay_id"]
                    or history_reuse["source_replay_id"] == replay_id
                    or ("source_events" in history_reuse and (
                        not isinstance(history_reuse["source_events"], list)
                        or len(history_reuse["source_events"]) < 2))
                    or ("source_through_seq" in history_reuse and (
                        type(history_reuse["source_through_seq"]) is not int
                        or history_reuse["source_through_seq"] < 0))):
                raise ValueError("history_reuse requires independent identities and a native source reference")
            payload["settledReuse"] = {
                "sourceSessionId": history_reuse["source_session_id"],
                "sourceReplayId": history_reuse["source_replay_id"],
                **({"sourceEvents": history_reuse["source_events"]}
                   if "source_events" in history_reuse else {}),
                **({"sourceThroughSeq": history_reuse["source_through_seq"]}
                   if "source_through_seq" in history_reuse else {}),
            }
        if monitor_context is not None:
            payload["monitorContext"] = monitor_context
        response = self._history_request(
            "debug/session/replay-history", session_id, payload, _DebugHistoryReplayResponse,
            on_notification=on_notification, notification_subscription=notification_subscription,
        )
        if response.replayId != replay_id or response.sessionId != session_id:
            raise SdkProtocolError("debug history replay confirmed a different replay or session")
        receipt = response.model_dump(exclude_unset=True)
        if history_snapshot:
            _snapshot_id(receipt)
            if (response.canPrompt is not True or response.replayedMessages != len(history_messages)
                    or response.historyMode != "continuum-active" or response.sourcePersistence != "durable"
                    or response.indexPersistence != "durable" or response.failedCandidates or response.uncoveredSources
                    or type(receipt.get("receiptSeq")) is not int or not 0 < receipt["receiptSeq"] < 2**53):
                raise SdkProtocolError("history snapshot is incomplete or not durable")
        return receipt

    def open_native_history(
        self,
        session_id: str,
        history_messages: list[JsonObject],
        *,
        cwd: str | None = None,
        agent_preset: str | None = None,
        history_timeline: JsonObject | None = None,
        on_notification: Callable[[Notification], None] | None = None,
    ) -> None:
        """Load ordered source messages into a new Session without memory admission."""
        payload: JsonObject = {"sessionId": session_id, "historyMessages": history_messages}
        if cwd is not None:
            payload["cwd"] = cwd
        if agent_preset is not None:
            payload["agentPreset"] = agent_preset
        if history_timeline is not None:
            payload["historyTimeline"] = history_timeline
        response = self._history_request(
            "session/open-native-history", session_id, payload, _NativeHistoryResponse,
            on_notification=on_notification,
        )
        if response.sessionId != session_id:
            raise SdkProtocolError("native history import confirmed a different session")

    def _history_request(
        self,
        method: str,
        session_id: str,
        payload: JsonObject,
        response_model: type[ModelT],
        *,
        on_notification: Callable[[Notification], None] | None = None,
        notification_subscription: NotificationSubscription | None = None,
    ) -> ModelT:
        with self._session_prompts_settled:
            self._session_prompts_in_flight[session_id] = (
                self._session_prompts_in_flight.get(session_id, 0) + 1
            )
            self._session_history_prompts_in_flight[session_id] = (
                self._session_history_prompts_in_flight.get(session_id, 0) + 1
            )
        replay_written = False

        def allow_replay_cancel() -> None:
            nonlocal replay_written
            with self._session_prompts_settled:
                self._finish_prompt_delivery_locked(session_id)
                replay_written = True

        try:
            result = self._request_raw(
                method,
                payload,
                timeout_seconds=self.config.history_import_timeout_seconds,
                on_notification=on_notification,
                notification_filter=self._notification_belongs_to_session_tree(session_id),
                notification_subscription=notification_subscription,
                after_write=allow_replay_cancel if method == "debug/session/replay-history" else None,
            )
            return self._validate_response(method, result, response_model)
        finally:
            with self._session_prompts_settled:
                if not replay_written:
                    self._finish_prompt_delivery_locked(session_id)
                self._session_history_prompts_in_flight[session_id] -= 1
                if not self._session_history_prompts_in_flight[session_id]:
                    del self._session_history_prompts_in_flight[session_id]
                    self._session_prompts_settled.notify_all()

    def _finish_prompt_delivery_locked(self, session_id: str) -> None:
        self._session_prompts_in_flight[session_id] -= 1
        if not self._session_prompts_in_flight[session_id]:
            del self._session_prompts_in_flight[session_id]
            self._session_prompts_settled.notify_all()

    def session_prompt(
        self,
        session_id: str,
        content_blocks: list[JsonObject],
        *,
        cwd: str | None = None,
        agent_preset: str | None = None,
        on_notification: Callable[[Notification], None] | None = None,
        notification_subscription: NotificationSubscription | None = None,
        before_deliver: Callable[[], None] | None = None,
        exec_endpoint: str | None = None,
        monitor_context: JsonObject | None = None,
        history_snapshot_id: str | None = None,
    ) -> str:
        """Return the queued current-input message id without confirming a flush.

        ``before_deliver`` runs at the delivery point, after the prompt is
        registered as in flight and before its frame is written; raising there
        sends nothing. A caller that owns an automation interval uses it to
        refuse work cancelled in the meantime. Historical input is accepted only
        by :meth:`debug_session_replay_history`. A snapshot ID requires an
        existing fork even after a restart; it never authorizes a new session.
        """
        payload: JsonObject = {"sessionId": session_id, "contentBlocks": content_blocks}
        if history_snapshot_id is not None:
            if _HISTORY_SNAPSHOT_CAPABILITY not in self.capabilities:
                raise SdkProtocolError("runtime lacks history-snapshot-v1")
            payload["historySnapshotId"] = _snapshot_id({"snapshotId": history_snapshot_id})
        if cwd is not None:
            payload["cwd"] = cwd
        if agent_preset is not None:
            payload["agentPreset"] = agent_preset
        if exec_endpoint is not None:
            payload["execEndpoint"] = exec_endpoint
        if monitor_context is not None:
            payload["monitorContext"] = monitor_context
        with self._session_prompts_settled:
            self._session_prompts_in_flight[session_id] = (
                self._session_prompts_in_flight.get(session_id, 0) + 1
            )
        try:
            if before_deliver is not None:
                before_deliver()
            response = self.request(
                "session/prompt",
                payload,
                response_model=_SessionPromptResponse,
                on_notification=on_notification,
                notification_filter=self._notification_belongs_to_session_tree(
                    session_id
                ),
                notification_subscription=notification_subscription,
            )
        finally:
            with self._session_prompts_settled:
                self._finish_prompt_delivery_locked(session_id)
        return response.messageId

    def session_monitor_status(self, session_id: str, run_id: str) -> JsonObject:
        """Read the original run's delivery state without resuming its Session."""
        if not session_id.strip() or not run_id.strip():
            raise ValueError("monitor status requires session_id and run_id")
        result = self.request(
            "session/monitor-status", {"sessionId": session_id, "runId": run_id},
            response_model=_SessionMonitorStatusResponse,
        )
        if result.sessionId != session_id or result.runId != run_id:
            raise SdkProtocolError("monitor status belongs to another run or Session")
        if result.storedThrough is not None and result.storedThrough > result.acceptedThrough:
            raise SdkProtocolError("monitor stored cursor exceeds accepted cursor")
        if result.phase in {"stored", "closed"} and (not result.storedThrough or not result.traceId or not result.traceId.strip()):
            raise SdkProtocolError("monitor storage or closure has no verified position and trace")
        if result.phase == "closed" and (result.pending or result.storedThrough != result.acceptedThrough):
            raise SdkProtocolError("monitor closure does not cover the final accepted position")
        return result.model_dump(exclude_unset=True)

    def session_dispatches(self, session_id: str) -> JsonObject:
        """List one session's recorded model dispatches.

        The runtime owns the dispatch records; this client transports them
        verbatim and validates only the answer envelope.

        Raises:
            ValueError: ``session_id`` is empty.
            JsonRpcError: The runtime refused the request.
            SdkProtocolError: The runtime answered without a dispatch list.
        """
        if not session_id:
            raise ValueError("session_dispatches requires a non-empty session_id")
        result = self.request(
            "session/dispatches",
            {"sessionId": session_id},
            response_model=_JsonObjectResponse,
        ).model_dump()
        dispatches = result.get("dispatches")
        if not isinstance(dispatches, list):
            raise SdkProtocolError("session/dispatches did not return a dispatch list")
        return {
            "sessionId": result.get("sessionId", session_id),
            "dispatches": [
                dict(entry) for entry in dispatches if isinstance(entry, dict)
            ],
        }

    def session_request_view(self, session_id: str, dispatch_seq: int) -> JsonObject:
        """Fetch one recorded dispatch's rebuilt model input.

        The runtime reconstructs the view through its native Session primitives.
        The Python SDK relays it unchanged; it never builds a second message
        projection. A dispatch the runtime cannot represent is refused with a
        ``JsonRpcError`` whose ``data.code`` classifies the reason.

        Raises:
            ValueError: ``session_id`` is empty or ``dispatch_seq`` is not a
                non-negative integer.
            JsonRpcError: The runtime refused the request (for example
                ``UNSUPPORTED_PROJECTION``).
            SdkProtocolError: The runtime answered without a request view.
        """
        if not session_id:
            raise ValueError("session_request_view requires a non-empty session_id")
        if (
            isinstance(dispatch_seq, bool)
            or not isinstance(dispatch_seq, int)
            or dispatch_seq < 0
        ):
            raise ValueError(
                "session_request_view requires a non-negative integer dispatch_seq"
            )
        result = self.request(
            "session/request-view",
            {"sessionId": session_id, "dispatchSeq": dispatch_seq},
            response_model=_JsonObjectResponse,
        ).model_dump()
        if (
            result.get("sessionId") != session_id
            or result.get("dispatchSeq") != dispatch_seq
            or not isinstance(result.get("header"), dict)
            or not isinstance(result.get("messages"), list)
            or not isinstance(result.get("toolHistory"), dict)
            or not isinstance(result.get("projectionTypes"), list)
        ):
            raise SdkProtocolError("session/request-view did not return a request view")
        return result

    def session_release(self, session_id: str, *, force: bool = False) -> None:
        """Release one session, optionally cancelling active work first.

        Ordinary release waits for in-flight prompts and requires an idle,
        durable session. Forced release is reserved for cancellation failure:
        it skips that wait so the runtime can dispose the session's live state.

        Prompt requests already in flight for this session are allowed to
        receive their enqueue receipt first. The runtime rejects release while
        the Agent is still active or its log is not durably readable.
        """
        if not session_id:
            raise ValueError("session_release requires a non-empty session_id")
        if not force:
            with self._session_prompts_settled:
                budget = self.config.request_timeout_seconds
                if self._session_history_prompts_in_flight.get(session_id):
                    budget = max(budget or 0, self.config.history_import_timeout_seconds)
                deadline = None if budget is None else time.monotonic() + budget
                while (self._session_prompts_in_flight.get(session_id)
                       or self._session_history_prompts_in_flight.get(session_id)):
                    if deadline is None:
                        self._session_prompts_settled.wait()
                        continue
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError(
                            f"session/release waited for an in-flight prompt on "
                            f"{session_id!r} beyond its {budget}s request budget"
                        )
                    self._session_prompts_settled.wait(remaining)
        response = self.request(
            "session/release",
            {"sessionId": session_id, **({"force": True} if force else {})},
            response_model=_SessionReleaseResponse,
        )
        if response.sessionId != session_id or response.released is not True:
            raise SdkProtocolError("session/release did not confirm the requested session")

    def session_cancel(self, session_id: str) -> None:
        """Stop one session's active and queued work and await confirmation.

        Other sessions and the runtime process keep running. A prompt that was
        already in flight when the cancellation arrived is refused, so the
        cancelled work never starts afterwards; a prompt sent after this call
        returns starts new work on the same session.

        Raises:
            ValueError: ``session_id`` is empty.
            JsonRpcError: The runtime refused or failed the cancellation.
            SdkProtocolError: The runtime answered without confirming.
            TimeoutError: The in-flight prompt or the runtime exceeded the
                configured request bound.
            TransportClosedError: The runtime is gone.
        """
        if not session_id:
            raise ValueError("session_cancel requires a non-empty session_id")
        # Let a prompt that was already decided reach the runtime first; the
        # runtime then cancels it instead of letting it start after ours. A
        # history admission may use its own larger but finite budget.
        with self._session_prompts_settled:
            budget = self.config.request_timeout_seconds
            if self._session_history_prompts_in_flight.get(session_id):
                budget = max(budget or 0, self.config.history_import_timeout_seconds)
            deadline = None if budget is None else time.monotonic() + budget
            while self._session_prompts_in_flight.get(session_id):
                if deadline is None:
                    self._session_prompts_settled.wait()
                    continue
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(
                        f"session/cancel waited for an in-flight prompt on "
                        f"{session_id!r} beyond its {budget}s request budget"
                    )
                self._session_prompts_settled.wait(remaining)
        response = self.request(
            "session/cancel",
            {"sessionId": session_id},
            response_model=_SessionCancelResponse,
        )
        if response.cancelled is not True:
            raise SdkProtocolError("session/cancel did not confirm cancellation")
        if response.sessionId != session_id:
            raise SdkProtocolError(
                "session/cancel confirmed a different session: "
                f"{response.sessionId!r} != {session_id!r}"
            )

    def request(
        self,
        method: str,
        params: JsonObject | None,
        *,
        response_model: type[ModelT],
        timeout_seconds: float | None = None,
        on_notification: Callable[[Notification], None] | None = None,
        notification_filter: NotificationFilter | None = None,
        notification_subscription: NotificationSubscription | None = None,
    ) -> ModelT:
        result = self._request_raw(
            method,
            params,
            timeout_seconds=timeout_seconds,
            on_notification=on_notification,
            notification_filter=notification_filter,
            notification_subscription=notification_subscription,
        )
        return self._validate_response(method, result, response_model)

    @staticmethod
    def _validate_response(method: str, result: JsonValue, response_model: type[ModelT]) -> ModelT:
        if not isinstance(result, dict):
            raise TypeError(f"{method} response must be a JSON object")
        return response_model.model_validate(result)

    def notify(self, method: str, params: JsonObject | None = None) -> None:
        message: JsonObject = {"jsonrpc": "2.0", "method": method}
        if params is not None:
            message["params"] = params
        self._write_message(message)

    def next_notification(self) -> Notification:
        item = self._notifications.get()
        if isinstance(item, BaseException):
            raise item
        return item

    def subscribe_notifications(
        self,
        notification_filter: NotificationFilter | None = None,
    ) -> "NotificationSubscription":
        subscription_id = str(uuid.uuid4())
        notifications = self._notification_queue()
        with self._lock:
            self._notification_subscribers[subscription_id] = (
                notifications,
                notification_filter,
            )
        return NotificationSubscription(self, subscription_id, notifications)

    def subscribe_session_notifications(
        self, session_id: str
    ) -> "NotificationSubscription":
        """Subscribe to a session and descendants discovered from subagent lifecycle edges."""
        return self.subscribe_notifications(
            self._notification_belongs_to_session_tree(session_id)
        )

    def next_request(self) -> IncomingRequest:
        item = self._requests.get()
        if isinstance(item, BaseException):
            raise item
        return item

    def respond(self, request_id: str | int, result: JsonValue) -> None:
        self._write_message({"jsonrpc": "2.0", "id": request_id, "result": result})

    def respond_error(
        self,
        request_id: str | int,
        *,
        code: int,
        message: str,
        data: JsonValue | None = None,
    ) -> None:
        error: JsonObject = {"code": code, "message": message}
        if data is not None:
            error["data"] = data
        self._write_message({"jsonrpc": "2.0", "id": request_id, "error": error})

    def _request_raw(
        self,
        method: str,
        params: JsonObject | None = None,
        *,
        timeout_seconds: float | None = None,
        on_notification: Callable[[Notification], None] | None = None,
        notification_filter: NotificationFilter | None = None,
        notification_subscription: NotificationSubscription | None = None,
        after_write: Callable[[], None] | None = None,
    ) -> JsonValue:
        request_id = str(uuid.uuid4())
        waiter: queue.Queue[JsonValue | BaseException] = queue.Queue(maxsize=1)
        temp_subscription: NotificationSubscription | None = None
        subscription = notification_subscription
        with self._lock:
            self._responses[request_id] = waiter
        if on_notification is not None and subscription is None:
            temp_subscription = self.subscribe_notifications(notification_filter)
            subscription = temp_subscription
        try:
            message: JsonObject = {"jsonrpc": "2.0", "id": request_id, "method": method}
            if params is not None:
                message["params"] = params
            self._write_message(message)
            if after_write is not None:
                after_write()
        except BaseException:
            with self._lock:
                self._responses.pop(request_id, None)
            if temp_subscription is not None:
                temp_subscription.close()
            raise
        timeout = (
            self.config.request_timeout_seconds
            if timeout_seconds is None
            else timeout_seconds
        )
        deadline = None if timeout is None else time.monotonic() + timeout
        try:
            while True:
                if on_notification is not None and subscription is not None:
                    subscription.drain(on_notification)
                wait_timeout = None
                if on_notification is not None:
                    wait_timeout = 0.05
                if deadline is not None:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        with self._lock:
                            self._responses.pop(request_id, None)
                        diagnostics = self._runtime_diagnostics()
                        suffix = f"\n{diagnostics}" if diagnostics else ""
                        timeout_type = _PromptReceiptTimeout if method == "session/prompt" else TimeoutError
                        raise timeout_type(
                            f"{method} timed out waiting for APUS Reflex Harness runtime{suffix}"
                        )
                    wait_timeout = (
                        remaining
                        if wait_timeout is None
                        else min(wait_timeout, remaining)
                    )
                try:
                    item = waiter.get(timeout=wait_timeout)
                    if on_notification is not None and subscription is not None:
                        subscription.drain(on_notification)
                    break
                except queue.Empty:
                    continue
        except BaseException:
            with self._lock:
                self._responses.pop(request_id, None)
            if temp_subscription is not None:
                temp_subscription.close()
            raise
        finally:
            if temp_subscription is not None:
                temp_subscription.close()
        if isinstance(item, BaseException):
            raise item
        return item

    def _write_message(self, message: JsonObject) -> None:
        failure = self._transport_failure
        if failure is not None:
            raise failure
        proc = self._proc
        if proc is None or proc.stdin is None or proc.poll() is not None:
            raise self._runtime_closed_error("APUS Reflex Harness runtime is not running")
        try:
            payload = json.dumps(message, separators=(",", ":")) + "\n"
            with self._write_lock:
                proc.stdin.write(payload)
                proc.stdin.flush()
        except Exception as exc:
            raise self._runtime_closed_error(
                "Failed to write to APUS Reflex Harness runtime"
            ) from exc

    def _start_reader_thread(self) -> None:
        self._reader_thread = threading.Thread(
            target=self._reader_loop, name="dsh-runtime-reader", daemon=True
        )
        self._reader_thread.start()

    def _start_stderr_thread(self) -> None:
        self._stderr_thread = threading.Thread(
            target=self._stderr_loop, name="dsh-runtime-stderr", daemon=True
        )
        self._stderr_thread.start()

    def _reader_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stdout is None:
            return
        try:
            for line in proc.stdout:
                if not line.strip():
                    continue
                try:
                    message = json.loads(line)
                except json.JSONDecodeError:
                    continue
                self._handle_message(
                    message, len(line.encode("utf-8")) if self._history_diagnostics else 0,
                )
        except BaseException as exc:
            self._fail_waiters(exc)
        finally:
            failure = self._runtime_closed_error(
                "APUS Reflex Harness runtime stdout closed"
            )
            if self._proc is proc:
                self._transport_failure = failure
            self._fail_waiters(failure)

    def _stderr_loop(self) -> None:
        proc = self._proc
        if proc is None or proc.stderr is None:
            return
        for line in proc.stderr:
            stripped = line.rstrip()
            self._stderr_lines.append(stripped)
            if not self._history_diagnostics or len(stripped) > 1024:
                continue
            prefix, _, body = stripped.partition(" ")
            if prefix not in {"DSH_HISTORY_DIAG_NODE", "DSH_HISTORY_DIAG_WIRE", "DSH_HISTORY_DIAG_ADMISSION"}:
                continue
            try:
                record = json.loads(body)
            except json.JSONDecodeError:
                continue
            phase = record.get("phase") if isinstance(record, dict) else None
            if not isinstance(record, dict) or (phase is not None and (not isinstance(phase, str) or phase not in {
                "seed_start", "seed_end", "agent_create_end", "publish_progress", "publish_end",
                "admission_start", "admission_end", "replay_failed", "user_messages_start",
                "user_messages_progress", "user_messages_end", "execution_scan_start",
                "execution_scan_progress", "execution_scan_end", "execution_candidates_start",
                "execution_candidates_progress", "execution_candidates_end", "execution_judges_start",
                "execution_judges_progress", "execution_judges_end", "execution_commit_start",
                "execution_commit_progress", "execution_commit_end",
            })):
                continue
            fields = {
                key: record[key] for key in (
                    "elapsedMs", "heapUsed", "heapTotal", "external", "rss", "historyMessages",
                    "seedEvents", "publishedEvents", "frames", "frameBytes", "bufferedBytes",
                    "bufferedBytesPeak", "writesRequiringDrain", "processed", "total",
                ) if type(record.get(key)) is int
            }
            if fields:
                if phase is not None:
                    fields = {"phase": phase, **fields}
                try:
                    print(f"{prefix} {json.dumps(fields)}", file=sys.stderr, flush=True)
                except OSError:
                    # Diagnostics must not stop draining the child process's stderr.
                    continue

    def _handle_message(self, message: object, wire_bytes: int = 0) -> None:
        if not isinstance(message, dict):
            return
        msg_id = message.get("id")
        method = message.get("method")
        if isinstance(msg_id, (str, int)) and isinstance(method, str):
            params = message.get("params")
            self._requests.put(
                IncomingRequest(
                    id=msg_id,
                    method=method,
                    payload=params if isinstance(params, dict) else {},
                )
            )
            return
        if isinstance(msg_id, (str, int)):
            with self._lock:
                waiter = self._responses.pop(str(msg_id), None)
            if waiter is None:
                return
            if isinstance(message.get("error"), dict):
                err = message["error"]
                waiter.put(
                    JsonRpcError(
                        _int_or_none(err.get("code")),
                        str(err.get("message", "JSON-RPC error")),
                        err.get("data"),
                    )
                )
            else:
                waiter.put(message.get("result"))
            return
        if isinstance(method, str):
            params = message.get("params")
            notification = Notification(
                method=method, payload=params if isinstance(params, dict) else {}
            )
            with self._lock:
                self._record_session_relationship_locked(notification)
                subscribers = list(self._notification_subscribers.items())
            delivered = False
            for subscription_id, (subscriber, predicate) in subscribers:
                try:
                    matches = predicate is None or predicate(notification)
                except BaseException as exc:
                    with self._lock:
                        current = self._notification_subscribers.get(subscription_id)
                        if current is not None and current[0] is subscriber:
                            self._notification_subscribers.pop(subscription_id, None)
                    subscriber.put(exc)
                    continue
                if matches:
                    _enqueue_notification(subscriber, notification, wire_bytes)
                    delivered = True
            if not delivered:
                _enqueue_notification(self._notifications, notification, wire_bytes)

    def _fail_waiters(self, exc: BaseException) -> None:
        with self._lock:
            waiters = list(self._responses.values())
            self._responses.clear()
            subscribers = list(self._notification_subscribers.values())
            self._notification_subscribers.clear()
        for waiter in waiters:
            waiter.put(exc)
        for subscriber, _predicate in subscribers:
            subscriber.put(exc)
        self._notifications.put(exc)
        self._requests.put(exc)

    def _runtime_closed_error(self, reason: str) -> TransportClosedError:
        diagnostics = self._runtime_diagnostics()
        return TransportClosedError(
            f"{reason}\n{diagnostics}" if diagnostics else reason
        )

    def _runtime_diagnostics(self) -> str:
        """Return available subprocess state for transport failures and timeouts."""
        proc = self._proc
        if (
            proc is not None
            and proc.poll() is not None
            and self._stderr_thread is not None
            and self._stderr_thread.is_alive()
            and threading.current_thread() is not self._stderr_thread
        ):
            self._stderr_thread.join(timeout=0.1)

        parts: list[str] = []
        if proc is not None:
            exit_code = proc.poll()
            if exit_code is not None:
                parts.append(f"exit code: {exit_code}")
        if self._stderr_lines:
            parts.append("stderr tail:\n" + "\n".join(self._stderr_lines))
        return "\n".join(parts)

    def _default_launch_args(self, env: dict[str, str]) -> tuple[str, ...]:
        if self.config.dsh_bin is None:
            try:
                from deepseek_harness_runtime import resolve_bundled_launch_args
            except ImportError as exc:
                raise FileNotFoundError(
                    "Unable to locate the bundled APUS Reflex Harness dsh runtime. "
                    "Install deepseek-harness-runtime-bin."
                ) from exc
            base = resolve_bundled_launch_args()
        else:
            base = (str(Path(self.config.dsh_bin).expanduser().resolve()),)

        if self.config.dsh_home is not None:
            if not self.config.dsh_home.strip():
                raise ValueError("HarnessConfig requires a non-empty dsh_home")
            env["DSH_HOME"] = str(Path(self.config.dsh_home).expanduser().resolve())
        elif not env.get("DSH_HOME", "").strip():
            raise ValueError(
                "HarnessConfig requires an explicit dsh_home or non-empty DSH_HOME; "
                "the Python SDK never uses ~/.dsh implicitly"
            )

        patches = tuple(
            argument
            for patch in self.config.patches
            for argument in ("--patch", str(Path(patch).expanduser().resolve()))
        )
        args = (*base, "--profile", self.config.profile, *patches)
        if "DSH_WEB_ROOT_SESSION" in env:
            if self.config.profile != "web" or not self.config.patches:
                raise ValueError("Web workers require a Web profile and deployment patch")
            for key in ("DSH_SERVICE_TOKEN", "DSH_WEB_BRIDGE_TOKEN", "DSH_DEPLOYMENT_ENV_FILE"):
                env.pop(key, None)
            return (*args, "--host", "127.0.0.1", "--port", "0", "--no-open")
        return args

    def _unsubscribe_notifications(self, subscription_id: str) -> None:
        with self._lock:
            self._notification_subscribers.pop(subscription_id, None)

    def _record_session_relationship_locked(self, notification: Notification) -> None:
        if notification.method != "subagent.started":
            return
        parent_id = notification.payload.get("parentSessionId")
        child_id = notification.payload.get("childSessionId")
        if (
            isinstance(parent_id, str)
            and parent_id
            and isinstance(child_id, str)
            and child_id
            and parent_id != child_id
        ):
            self._session_parents[child_id] = parent_id

    def _notification_belongs_to_session_tree(
        self, session_id: str
    ) -> NotificationFilter:
        def belongs(notification: Notification) -> bool:
            payload = notification.payload
            if notification.method in {"subagent.started", "subagent.finished"}:
                parent_id = payload.get("parentSessionId")
                if isinstance(parent_id, str) and self._session_is_descendant_of(
                    parent_id, session_id
                ):
                    return True
                return payload.get("childSessionId") == session_id
            related_id = payload.get("sessionId")
            return isinstance(related_id, str) and self._session_is_descendant_of(
                related_id, session_id
            )

        return belongs

    def _session_is_descendant_of(self, session_id: str, root_session_id: str) -> bool:
        current = session_id
        visited: set[str] = set()
        while current not in visited:
            if current == root_session_id:
                return True
            visited.add(current)
            parent = self._session_parents.get(current)
            if parent is None:
                return False
            current = parent
        return False


class NotificationSubscription:
    def __init__(
        self,
        client: HarnessClient,
        subscription_id: str,
        notifications: _NotificationQueue,
    ) -> None:
        self._client = client
        self._subscription_id = subscription_id
        self._notifications = notifications
        self._closed = False

    def __enter__(self) -> "NotificationSubscription":
        return self

    def __exit__(self, _exc_type, _exc, _tb) -> None:
        self.close()

    def close(self) -> None:
        if self._closed:
            return
        self._closed = True
        self._client._unsubscribe_notifications(self._subscription_id)

    def next(self) -> Notification:
        item = self._notifications.get()
        if isinstance(item, BaseException):
            raise item
        return item

    def drain(self, on_notification: Callable[[Notification], None]) -> None:
        inbox = self._notifications
        diagnostic = inbox if isinstance(inbox, _MeasuredNotificationQueue) else None
        started = time.monotonic() if diagnostic is not None else 0.0
        drained = 0
        callback_elapsed = 0.0

        def sample() -> None:
            if diagnostic is not None and drained:
                diagnostic.sample(
                    "notification_drain", drained_items=drained,
                    drain_elapsed_ms=(time.monotonic() - started) * 1000,
                    callback_elapsed_ms=callback_elapsed * 1000,
                )

        try:
            while True:
                try:
                    item = inbox.get_nowait()
                except queue.Empty:
                    return
                if isinstance(item, BaseException):
                    raise item
                if diagnostic is None:
                    on_notification(item)
                else:
                    callback_started = time.monotonic()
                    try:
                        on_notification(item)
                    finally:
                        drained += 1
                        callback_elapsed += time.monotonic() - callback_started
                    if time.monotonic() - started >= _HISTORY_DIAGNOSTIC_PERIOD:
                        sample()
        finally:
            sample()


_ReplayCount = Annotated[int, Field(strict=True, ge=0, le=2**53 - 1)]


class _MonitorDeliveryFailure(BaseModel):
    """Only these fields may cross from the native sender into a run status."""

    kind: Literal["http", "timeout", "transport", "receipt"]
    httpStatus: Annotated[int, Field(strict=True, ge=100, le=599)] | None = Field(
        default=None, serialization_alias="http_status",
    )
    batchItems: _ReplayCount = Field(gt=0, serialization_alias="batch_items")
    batchBytes: _ReplayCount = Field(gt=0, serialization_alias="batch_bytes")
    attempts: _ReplayCount = Field(gt=0)

    @model_validator(mode="after")
    def check_http_status(self) -> _MonitorDeliveryFailure:
        if "httpStatus" in self.model_fields_set and self.httpStatus is None:
            raise ValueError("httpStatus must be an HTTP status when supplied")
        return self


class _SessionMonitorStatusResponse(BaseModel):
    model_config = ConfigDict(hide_input_in_errors=True)

    sessionId: str
    runId: str
    phase: Literal["queued", "delivering", "accepted", "stored", "closed", "degraded", "failed"]
    acceptedThrough: _ReplayCount
    pending: _ReplayCount
    queuedBytes: _ReplayCount | None = None
    deliveryFailure: _MonitorDeliveryFailure | None = None
    storedThrough: _ReplayCount | None = None
    traceId: str | None = None

    @model_validator(mode="after")
    def check_optional_diagnostics(self) -> _SessionMonitorStatusResponse:
        if "queuedBytes" in self.model_fields_set and self.queuedBytes is None:
            raise ValueError("queuedBytes must be a count when supplied")
        if "deliveryFailure" in self.model_fields_set and self.deliveryFailure is None:
            raise ValueError("deliveryFailure must be an object when supplied")
        return self


class _ReplayAttachmentCounts(BaseModel):
    total: _ReplayCount
    missing: _ReplayCount
    unverified: _ReplayCount


class _DebugHistoryReplayResponse(BaseModel):
    model_config = ConfigDict(extra="allow")

    replayId: str
    sessionId: str
    replayedMessages: int
    replayedTurns: int
    admittedRecords: int
    deduplicatedRecords: int
    rejectedCandidates: int
    failedCandidates: int
    uncoveredSources: int
    sourcePersistence: Literal["durable", "unverified"]
    indexPersistence: Literal["durable", "pending", "unverified", "not-applicable"]
    historyMode: Literal["native", "continuum-active"]
    canPrompt: StrictBool
    attachments: _ReplayAttachmentCounts | None = None

    @model_validator(mode="after")
    def attachment_counts_allow_reported_outcome(self) -> _DebugHistoryReplayResponse:
        """Do not accept a prompt permission that contradicts its attachment evidence."""
        counts = self.attachments
        if counts is None:
            if "attachments" in self.model_fields_set:
                raise ValueError("replay attachment counts must be an object when provided")
            return self
        failed = counts.missing + counts.unverified
        if failed > counts.total or (self.canPrompt and failed):
            raise ValueError("replay attachment counts contradict the reported outcome")
        return self


class _NativeHistoryResponse(BaseModel):
    sessionId: str


class _SessionPromptResponse(BaseModel):
    messageId: str


class _JsonObjectResponse(BaseModel):
    """Response envelope that retains every member of a free-form JSON object."""

    model_config = ConfigDict(extra="allow")


class _SessionCancelResponse(BaseModel):
    sessionId: str
    cancelled: bool


class _SessionReleaseResponse(BaseModel):
    sessionId: str
    released: bool


class _ShutdownResponse(BaseModel):
    pass


def _int_or_none(value: object) -> int | None:
    return value if isinstance(value, int) else None
