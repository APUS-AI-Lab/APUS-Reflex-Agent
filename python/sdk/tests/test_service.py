"""HTTP service behavior: per-run sessions, real cancellation, and honest status."""

from __future__ import annotations

import hashlib
import json
import sys
import threading
import time
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

import pytest

from deepseek_harness.api import (
    SESSION_RELEASE_CAPABILITY,
    DeepSeekHarnessConfig,
    RunResult,
)
from deepseek_harness.errors import TransportClosedError
from deepseek_harness.models import Notification
from deepseek_harness.service import HarnessService


@dataclass
class _FakeResult:
    final_response: str
    finish_reason: str | None
    session_id: str
    events: list
    notifications: list


class _FakeHarness:
    """Stands in for ``DeepSeekHarness``; every run blocks until released."""

    capabilities = ["history-timeline-v1"]

    def __init__(self) -> None:
        self.started = 0
        self.prompts: list[tuple[str, str]] = []
        self.histories: list[list[dict[str, str]] | None] = []
        self.history_timelines: list[dict[str, Any] | None] = []
        self.replay_ids: list[str | None] = []
        self.replay_limits: list[int | None] = []
        self.history_reuses: list[dict[str, Any] | None] = []
        self.cancelled: list[str] = []
        self.cancel_failure: Exception | None = None
        self.gate = threading.Event()
        self.started_gate = threading.Event()
        # The notifications this fake reports while the run executes. A test
        # that needs several events replaces them; the default is one event and
        # one status, which is what a one-step turn produces.
        self.notifications: list[Notification] | None = None
        # An exception the run raises instead of returning, which is how a
        # cancelled run surfaces: the harness aborts the turn.
        self.fail_with: BaseException | None = None
        # The SDK client the service reaches for request views.
        self.client: Any = None
        # The terminal reason of a normal harness return: a completed turn,
        # an output-token ceiling, or an error are different business states.
        self.finish_reason: str | None = "completed"
        self.final_response = "done"
        # The root-session events the run returns; a failed turn keeps them.
        self.events: list[dict[str, Any]] = []

    def start(self) -> None:
        self.started += 1

    def run(
        self,
        instruction: str,
        *,
        session_id: str | None = None,
        before_deliver=None,
        on_notification=None,
        cwd=None,
        agent_preset=None,
        exec_endpoint=None,
        history_messages=None,
        history_timeline=None,
        history_replay_concurrency=None,
        history_reuse=None,
        replay_id=None,
        after_history_replay=None,
    ) -> RunResult:
        self.requested_cwd = cwd
        self.requested_preset = agent_preset
        self.requested_exec_endpoint = exec_endpoint
        self.histories.append(history_messages)
        self.history_timelines.append(history_timeline)
        self.replay_limits.append(history_replay_concurrency)
        self.history_reuses.append(history_reuse)
        self.replay_ids.append(replay_id)
        if before_deliver is not None:
            before_deliver()
        # Mirrors api.Session.run: the seam runs after the replay receipt was
        # validated and before the current query is delivered.
        if history_messages and after_history_replay is not None:
            after_history_replay()
        self.prompts.append((instruction, session_id or ""))
        self.started_gate.set()
        self.gate.wait(timeout=5)
        if self.fail_with is not None:
            raise self.fail_with
        notifications = self.notifications or [
            Notification(
                method="session.event",
                payload={
                    "sessionId": session_id or "",
                    "event": {
                        "type": "turn/start",
                        "seq": 1,
                        "time": 1,
                        "data": {"turn": 1},
                    },
                },
            ),
            Notification(method="session.status", payload={"status": "idle"}),
        ]
        if on_notification is not None:
            for notification in notifications:
                on_notification(notification)
        return _FakeResult(
            final_response=self.final_response,
            finish_reason=self.finish_reason,
            session_id=session_id or "",
            events=list(self.events),
            notifications=notifications,
        )

    def request_view(self, session_id: str, dispatch_seq: int) -> dict[str, Any]:
        # Mirrors DeepSeekHarness.request_view: one relay to the SDK client.
        return self.client.session_request_view(session_id, dispatch_seq)

    def cancel_session(self, session_id: str) -> None:
        self.cancelled.append(session_id)
        if self.cancel_failure is not None:
            raise self.cancel_failure
        self.gate.set()


def _service(harness: _FakeHarness) -> HarnessService:
    # The fake owns no subprocess, so it is installed as the only route's
    # instance. Every run in these tests names no route, so they all reach it.
    return HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness
    )


def _status(service: HarnessService, run_id: str) -> dict[str, Any]:
    """The run's status fields, without the progress report appended to them."""
    state = dict(service.run_state(run_id) or {})
    state.pop("progress", None)
    return state


def _wait_for(predicate, description: str, timeout: float = 2.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.005)
    raise AssertionError(f"timed out waiting for {description}")


def _timeline_for(history: list[dict[str, Any]]) -> dict[str, Any]:
    """A legal session timeline bound to these messages by both digests."""
    def digest(value: Any) -> str:
        return hashlib.sha256(
            json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ).hexdigest()

    unsigned = {
        "version": 1, "basis": "session", "source": "fixture",
        "messageCount": len(history), "historySha256": digest(history),
        "segments": [{
            "start": 0, "end": len(history), "sourceSessionIndex": 0,
            "rawMessageCount": len(history), "omittedMessageIndices": [],
            "statementTime": None,
        }],
    }
    return {**unsigned, "sha256": digest(unsigned)}


def test_start_run_reuses_an_explicit_session_across_steps() -> None:
    harness = _FakeHarness()
    service = _service(harness)

    first = service.start_run({"instruction": "step one", "session_id": "case-42"})
    _wait_for(lambda: harness.started == 1, "the first step to start")
    second = service.start_run({"instruction": "step two", "session_id": "case-42"})
    _wait_for(lambda: len(harness.prompts) == 2, "both steps to reach the harness")

    assert first != second
    assert [session for _instruction, session in harness.prompts] == [
        "case-42",
        "case-42",
    ]


def test_session_capacity_queues_a_second_session_until_one_finishes(monkeypatch) -> None:
    monkeypatch.setenv("DSH_MAX_SESSIONS_PER_RUNTIME", "1")
    harness = _FakeHarness()
    service = _service(harness)
    first = service.start_run({"instruction": "first", "session_id": "first"})
    _wait_for(lambda: len(harness.prompts) == 1, "the first session to start")
    accepted: list[str] = []

    def start_second() -> None:
        accepted.append(service.start_run({"instruction": "second", "session_id": "second"}))

    second = threading.Thread(target=start_second, daemon=True)
    second.start()
    try:
        time.sleep(0.05)
        assert second.is_alive()
        assert len(harness.prompts) == 1
        harness.gate.set()
        second.join(timeout=2)
        assert not second.is_alive()
        _wait_for(lambda: len(harness.prompts) == 2, "the queued session to start")
        assert accepted and accepted[0] != first
    finally:
        harness.gate.set()
        service.close()


def test_native_monitor_capability_moves_reporting_and_passes_the_run_context(tmp_path: Path) -> None:
    class _NativeHarness(_FakeHarness):
        def __init__(self) -> None:
            super().__init__()
            self.monitor_contexts: list[object] = []

        @property
        def capabilities(self) -> list[str]:
            return ["session-monitor-v1"]

        def run(self, instruction: str, **kwargs: object):
            self.monitor_contexts.append(kwargs.get("monitor_context"))
            return super().run(instruction, **{k: v for k, v in kwargs.items() if k != "monitor_context"})

    harness = _NativeHarness()
    harness.gate.set()
    delivered: list[object] = []

    class _Sink:
        def post(self, url: str, payload: object, timeout: float) -> None:
            delivered.append(payload)

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=_Sink(),
    )
    try:
        run_id = service.start_run({
            "instruction": "ordinary task", "event_url": "http://monitor.invalid/v1/events",
            "run_user": "eval-native",
        })
        _wait_for(lambda: bool(harness.prompts), "the monitored prompt")
        context = harness.monitor_contexts[0]
        assert context == {
            "version": 1, "runId": run_id, "rootSessionId": harness.prompts[0][1],
            "triggerKind": "sdk", "traceUserId": context["traceUserId"],
            "harness": "APUS", "runUser": "eval-native", "traceUserIdSource": "hour-only",
        }
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the run to settle")
        assert delivered == []
    finally:
        service.close()


def test_native_monitor_refuses_a_different_run_event_target(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    class NativeHarness(_FakeHarness):
        capabilities = ["session-monitor-v1"]

        def run(self, instruction: str, **kwargs: Any):
            kwargs.pop("monitor_context", None)
            return super().run(instruction, **kwargs)

    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://default.invalid/v1/events")
    harness = NativeHarness()
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness)
    try:
        run_id = service.start_run({
            "instruction": "Do not send this to a different receiver.",
            "event_url": "http://other.invalid/v1/events",
        })
        _wait_for(lambda: service.run_state(run_id)["status"] in {"completed", "failed"}, "run settlement")
        assert service.run_state(run_id)["status"] == "failed"
        assert "native monitor receiver" in service.run_state(run_id)["error"]
        assert not harness.prompts
    finally:
        service.close()


def test_native_monitor_marks_a_debug_replay_run_with_its_real_trigger(tmp_path: Path) -> None:
    class _NativeHarness(_FakeHarness):
        def __init__(self) -> None:
            super().__init__()
            self.monitor_contexts: list[object] = []

        @property
        def capabilities(self) -> list[str]:
            return ["session-monitor-v1"]

        def run(self, instruction: str, **kwargs: object):
            self.monitor_contexts.append(kwargs.get("monitor_context"))
            return super().run(instruction, **{k: v for k, v in kwargs.items() if k != "monitor_context"})

    harness = _NativeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=type("_Sink", (), {"post": lambda *_args: None})(),
    )
    try:
        run_id = service.start_run({
            "history_messages": [{"role": "user", "content": "past"}],
            "current_user_query": "now", "event_url": "http://monitor.invalid/v1/events",
        })
        _wait_for(lambda: bool(harness.monitor_contexts), "the monitored replay prompt")
        assert harness.monitor_contexts[0]["triggerKind"] == "debug-replay"
        assert harness.monitor_contexts[0]["runId"] == run_id
    finally:
        service.close()


def test_start_run_defaults_to_one_fresh_session_per_run() -> None:
    harness = _FakeHarness()
    service = _service(harness)

    first = service.start_run({"instruction": "one"})
    second = service.start_run({"instruction": "two"})
    _wait_for(lambda: len(harness.prompts) == 2, "both runs to reach the harness")

    sessions = {session for _instruction, session in harness.prompts}
    assert len(sessions) == 2
    assert all(session for session in sessions)
    assert first != second


def test_start_run_hands_the_run_own_task_service_to_its_session() -> None:
    """One agent process serves several benchmarks; the service belongs to the run."""
    harness = _FakeHarness()
    service = _service(harness)

    service.start_run({"instruction": "one", "exec_endpoint": "http://locomo-pipeline:8080"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to reach the harness")

    assert harness.requested_exec_endpoint == "http://locomo-pipeline:8080"


def test_start_run_without_an_exec_endpoint_leaves_the_default_in_charge() -> None:
    harness = _FakeHarness()
    service = _service(harness)

    service.start_run({"instruction": "one"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to reach the harness")

    assert harness.requested_exec_endpoint is None


@pytest.mark.parametrize(
    "value",
    ["", "   ", "ftp://locomo-pipeline:8080", "http://user:pass@locomo-pipeline:8080", 7],
)
def test_start_run_rejects_an_unusable_exec_endpoint(value: object) -> None:
    service = _service(_FakeHarness())
    with pytest.raises(ValueError, match="exec_endpoint"):
        service.start_run({"instruction": "work", "exec_endpoint": value})


@pytest.mark.parametrize("value", ["", 7, ["a"]])
def test_start_run_rejects_a_malformed_session_id(value: object) -> None:
    service = _service(_FakeHarness())
    with pytest.raises(ValueError, match="session_id"):
        service.start_run({"instruction": "work", "session_id": value})


def test_cancel_stops_only_the_named_run_session() -> None:
    harness = _FakeHarness()
    service = _service(harness)
    first = service.start_run({"instruction": "first", "session_id": "session-one"})
    second = service.start_run({"instruction": "second", "session_id": "session-two"})
    _wait_for(lambda: len(harness.prompts) == 2, "both runs to start")

    assert service.cancel(first) is True
    assert harness.cancelled == ["session-one"]
    assert _status(service, first) == {"run_id": first, "status": "cancelled"}

    # The other run keeps its own work and reaches its result.
    _wait_for(
        lambda: service.run_state(second)["status"] == "completed",
        "the untouched run to finish",
    )
    assert service.run_state(second)["final_response"] == "done"


def test_cancel_before_the_run_starts_prevents_it_from_starting() -> None:
    """A cancel while the shared harness is still starting must send no prompt."""

    class _SlowStartHarness(_FakeHarness):
        def __init__(self) -> None:
            super().__init__()
            self.starting = threading.Event()
            self.release_start = threading.Event()

        def start(self) -> None:
            self.starting.set()
            self.release_start.wait(timeout=5)
            super().start()

    harness = _SlowStartHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness
    )
    run_id = service.start_run({"instruction": "late", "session_id": "pending"})
    _wait_for(lambda: harness.starting.is_set(), "the shared start to begin")

    # The worker is blocked inside start(); the cancel lands before any prompt.
    service.cancel(run_id)
    harness.release_start.set()

    _wait_for(
        lambda: service.run_state(run_id).get("status") == "cancelled",
        "the run to report its cancellation",
    )
    time.sleep(0.05)
    assert harness.prompts == []


def test_run_state_reports_cancelling_until_the_harness_confirms() -> None:
    """A settled worker must not be published as cancelled before confirmation."""
    turn_running = threading.Event()
    settle_turn = threading.Event()
    cancel_reached = threading.Event()
    confirm_cancel = threading.Event()

    class _ConfirmGatedHarness(_FakeHarness):
        def run(self, instruction: str, *, session_id=None, before_deliver=None):
            if before_deliver is not None:
                before_deliver()
            self.prompts.append((instruction, session_id or ""))
            turn_running.set()
            settle_turn.wait(timeout=5)
            return _FakeResult("aborted", "aborted", session_id or "", [], [])

        def cancel_session(self, session_id: str) -> None:
            self.cancelled.append(session_id)
            cancel_reached.set()
            confirm_cancel.wait(timeout=5)

    harness = _ConfirmGatedHarness()
    service = _service(harness)
    run_id = service.start_run({"instruction": "work", "session_id": "slow"})
    _wait_for(turn_running.is_set, "the turn to start")

    outcome: dict[str, object] = {}

    def run_cancel() -> None:
        outcome["result"] = service.cancel(run_id)

    cancel = threading.Thread(target=run_cancel, daemon=True)
    cancel.start()
    _wait_for(cancel_reached.is_set, "the cancel to reach the harness")
    # Cancel is in flight: not yet confirmed.
    assert _status(service, run_id) == {"run_id": run_id, "status": "cancelling"}

    # The turn now settles while the harness still has not confirmed the stop.
    settle_turn.set()
    # The worker's run() returns; its own thread may still be unwinding, so the
    # available evidence is that the turn is no longer blocked.
    time.sleep(0.15)
    assert _status(service, run_id) == {"run_id": run_id, "status": "cancelling"}
    assert "result" not in outcome

    confirm_cancel.set()
    cancel.join(timeout=5)
    assert outcome["result"] is True
    assert _status(service, run_id) == {"run_id": run_id, "status": "cancelled"}


def test_cancel_waits_for_an_in_progress_shared_start() -> None:
    """A harness assigned but still starting must not be cancelled mid-handshake."""
    starting = threading.Event()
    finish_start = threading.Event()
    calls: list[str] = []

    class _StartingHarness(_FakeHarness):
        def start(self) -> None:
            starting.set()
            finish_start.wait(timeout=5)
            calls.append("start")
            super().start()

        def cancel_session(self, session_id: str) -> None:
            # Reaching this only after start completed is the contract.
            calls.append("cancel")
            super().cancel_session(session_id)

    harness = _StartingHarness()
    # The harness exists but its start() is what the worker is inside; the
    # factory returns it once, then the service holds it as this route's one.
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness
    )
    run_id = service.start_run({"instruction": "work", "session_id": "starting"})
    _wait_for(starting.is_set, "the shared start to begin")
    assert calls == []

    result: dict[str, object] = {}

    def run_cancel() -> None:
        result["value"] = service.cancel(run_id)

    cancel = threading.Thread(target=run_cancel, daemon=True)
    cancel.start()
    time.sleep(0.1)
    # Blocked behind the start lock; it must not call cancel_session yet.
    assert cancel.is_alive()
    assert calls == []

    finish_start.set()
    cancel.join(timeout=5)
    assert result["value"] is True
    # The start finished before the cancellation was issued.
    assert calls == ["start", "cancel"]
    assert service.run_state(run_id)["status"] == "cancelled"
    assert harness.prompts == []


def test_a_cancel_landing_before_delivery_sends_no_prompt() -> None:
    """The decision is re-read at the delivery point, not only at thread start."""

    class _GatedHarness(_FakeHarness):
        def __init__(self) -> None:
            super().__init__()
            self.delivering = threading.Event()
            self.release = threading.Event()

        def run(self, instruction: str, *, session_id=None, before_deliver=None):
            self.delivering.set()
            self.release.wait(timeout=5)
            if before_deliver is not None:
                before_deliver()
            self.prompts.append((instruction, session_id or ""))
            self.gate.set()
            return _FakeResult(
                final_response="done",
                finish_reason="completed",
                session_id=session_id or "",
                events=[],
                notifications=[],
            )

    harness = _GatedHarness()
    service = _service(harness)
    run_id = service.start_run({"instruction": "race", "session_id": "raced"})
    _wait_for(lambda: harness.delivering.is_set(), "the run to reach delivery")

    harness.release.set()
    service.cancel(run_id)

    assert harness.prompts == []
    assert _status(service, run_id) == {"run_id": run_id, "status": "cancelled"}


def test_a_cancellation_failure_is_reported_and_never_claimed_as_success() -> None:
    harness = _FakeHarness()
    harness.cancel_failure = RuntimeError("agent did not stop")
    service = _service(harness)
    run_id = service.start_run({"instruction": "stuck", "session_id": "stuck"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to start")

    with pytest.raises(RuntimeError, match="agent did not stop"):
        service.cancel(run_id)

    state = service.run_state(run_id)
    assert state["status"] == "failed"
    assert "cancellation failed" in state["error"]


def test_a_cancellation_failure_still_releases_the_session_once(monkeypatch) -> None:
    monkeypatch.setenv("DSH_RELEASE_SESSION_AFTER_RUN", "true")
    harness = _FakeHarness()
    harness.capabilities = [SESSION_RELEASE_CAPABILITY]
    harness.cancel_failure = RuntimeError("agent did not stop")
    releases: list[str] = []

    def force_release(session_id: str, *, force: bool = False) -> None:
        assert force is True
        releases.append(session_id)

    harness.release_session = force_release
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness,
    )
    run_id = service.start_run({"instruction": "stuck", "session_id": "stuck"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to start")
    try:
        with pytest.raises(RuntimeError, match="agent did not stop"):
            service.cancel(run_id)
        assert releases == ["stuck"]
        assert service.run_state(run_id)["session_release"] == "released"
        harness.gate.set()
        _wait_for(lambda: service._runs[run_id].worker_done.is_set(), "worker exit")
        assert releases == ["stuck"]
    finally:
        harness.gate.set()
        service.close()


def test_outbox_capacity_blocks_a_producer_until_a_batch_is_delivered(monkeypatch) -> None:
    monkeypatch.setenv("DSH_MAX_OUTBOX_BYTES", "1")
    harness = _FakeHarness()
    entered = threading.Event()
    release = threading.Event()
    delivered: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            entered.set()
            release.wait(timeout=3)
            delivered.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: harness, event_callback=_Events(),
    )
    run_id = service.start_run({
        "instruction": "work", "event_url": "http://autoeval.invalid/v1/events",
    })
    run = service._runs[run_id]
    first = threading.Thread(target=service._deliver, args=(run, {"final": False, "marker": "first"}))
    second = threading.Thread(target=service._deliver, args=(run, {"final": False, "marker": "second"}))
    try:
        first.start()
        assert entered.wait(timeout=1)
        second.start()
        _wait_for(lambda: run.outbox_backpressure, "the second producer to apply backpressure")
        assert second.is_alive()
        assert run.reported == 1
        release.set()
        first.join(timeout=2)
        second.join(timeout=2)
        assert not first.is_alive() and not second.is_alive()
        _wait_for(
            lambda: {"first", "second"}.issubset({item.get("marker") for item in delivered}),
            "both queued reports to drain",
        )
        assert service._outbox_bytes == 0
    finally:
        release.set()
        harness.gate.set()
        service.close()


def test_outbox_diagnostics_report_queue_age_and_failed_attempts(monkeypatch, capsys) -> None:
    from deepseek_harness.service import _Run

    monkeypatch.setenv("DSH_HISTORY_DIAGNOSTICS", "1")
    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "2")
    attempts = 0

    class _Events:
        def post(self, url, payload, timeout):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise OSError("hidden-diagnostic-payload")

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: _FakeHarness(), event_callback=_Events(),
    )
    run = _Run("run", "task", "instruction", "session", event_url="http://autoeval.invalid/v1/events")
    try:
        service._deliver(run, {"final": True, "body": "hidden-diagnostic-payload"})
        _wait_for(lambda: run.event_sender is None, "delivery to settle")
        assert attempts == 2
        assert service._outbox_bytes == 0
        captured = capsys.readouterr()
        assert "hidden-diagnostic-payload" not in captured.err
        samples = [json.loads(line.split(" ", 1)[1]) for line in captured.err.splitlines()
                   if line.startswith("DSH_HISTORY_DIAG_PY ")]
        assert samples[0]["pending_events"] == 1
        assert samples[0]["oldest_pending_ms"] >= 0
        assert samples[0]["pending_reserved_bytes"] > 0
        assert samples[-1]["delivery_failures"] == 1
        assert samples[-1]["pending_events"] == samples[-1]["pending_reserved_bytes"] == 0
    finally:
        service.close()


def test_a_finished_run_keeps_its_outcome_when_cancel_arrives_afterwards() -> None:
    harness = _FakeHarness()
    service = _service(harness)
    run_id = service.start_run({"instruction": "quick", "session_id": "quick"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to start")
    harness.gate.set()
    _wait_for(
        lambda: service.run_state(run_id)["status"] == "completed",
        "the run to complete",
    )

    assert service.cancel(run_id) is True
    assert service.run_state(run_id)["status"] == "completed"
    assert harness.cancelled == []


def test_http_service_has_a_finite_control_request_budget(monkeypatch):
    from deepseek_harness.service import config_from_environment

    for key in ("LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "LLM_API_KEY"):
        monkeypatch.setenv(key, "unit-test")
    monkeypatch.delenv("DSH_REQUEST_TIMEOUT_SECONDS", raising=False)
    monkeypatch.delenv("DSH_HISTORY_IMPORT_TIMEOUT_SECONDS", raising=False)
    config = config_from_environment()
    assert config.request_timeout_seconds == 30.0
    assert config.history_import_timeout_seconds == 300.0


def test_history_import_timeout_is_configurable_and_bounded(monkeypatch):
    from deepseek_harness.service import config_from_environment

    for key in ("LLM_PROVIDER", "LLM_MODEL", "LLM_BASE_URL", "LLM_API_KEY"):
        monkeypatch.setenv(key, "unit-test")
    monkeypatch.setenv("DSH_REQUEST_TIMEOUT_SECONDS", "30")
    monkeypatch.setenv("DSH_HISTORY_IMPORT_TIMEOUT_SECONDS", "240")
    config = config_from_environment()
    assert config.request_timeout_seconds == 30.0
    assert config.history_import_timeout_seconds == 240.0
    monkeypatch.setenv("DSH_HISTORY_IMPORT_TIMEOUT_SECONDS", "0")
    with pytest.raises(ValueError, match="DSH_HISTORY_IMPORT_TIMEOUT_SECONDS"):
        config_from_environment()


def test_http_cancel_keeps_an_already_completed_outcome():
    import json
    import urllib.request
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    service._api_token = "test-token"
    run_id = service.start_run({"instruction": "done"})
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        request = urllib.request.Request(
            f"http://127.0.0.1:{server.server_port}/v1/runs/{run_id}/cancel",
            data=b"",
            method="POST",
            headers={"Authorization": "Bearer test-token"},
        )
        with urllib.request.urlopen(request, timeout=2) as response:
            assert json.load(response)["status"] == "completed"
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


class _RecordingHarness(_FakeHarness):
    """One harness instance per model route, so the route a run used is visible."""

    def __init__(self, config) -> None:
        super().__init__()
        self.config = config

    def run(self, instruction, *, session_id=None, before_deliver=None):
        self.gate.set()
        return super().run(
            instruction, session_id=session_id, before_deliver=before_deliver
        )


@dataclass
class _Routes:
    """Stands in for the harness factory: one instance keyed by model route."""

    created: list = None

    def __post_init__(self) -> None:
        self.created = []

    def __call__(self, config) -> _RecordingHarness:
        harness = _RecordingHarness(config)
        self.created.append(harness)
        return harness


def test_two_runs_can_name_different_models_within_one_service() -> None:
    routes = _Routes()
    service = HarnessService(
        DeepSeekHarnessConfig(model="default-model"), harness_factory=routes
    )
    for harness in routes.created:
        harness.gate.set()

    first = service.start_run({"instruction": "one", "llm": {"model": "model-a"}})
    _wait_for(lambda: service.run_state(first)["status"] == "completed", "first run")
    second = service.start_run({"instruction": "two", "llm": {"model": "model-b"}})
    _wait_for(lambda: service.run_state(second)["status"] == "completed", "second run")

    models = sorted(h.config.model for h in routes.created if h.prompts)
    assert models == ["model-a", "model-b"], models


def test_a_run_without_a_route_reuses_the_deployment_model() -> None:
    routes = _Routes()
    service = HarnessService(
        DeepSeekHarnessConfig(model="default-model"), harness_factory=routes
    )
    for harness in routes.created:
        harness.gate.set()

    run_id = service.start_run({"instruction": "plain"})
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "run")

    assert len(routes.created) == 1
    assert routes.created[0].config.model == "default-model"


def test_a_malformed_route_is_refused_before_any_run_starts() -> None:
    routes = _Routes()
    service = HarnessService(
        DeepSeekHarnessConfig(model="default-model"), harness_factory=routes
    )
    with pytest.raises(ValueError):
        service.start_run({"instruction": "x", "llm": {"model": ""}})
    with pytest.raises(ValueError):
        service.start_run({"instruction": "x", "llm": {"base_url": "not-a-url"}})
    assert routes.created == []


def test_closing_the_service_stops_every_route_it_started() -> None:
    """One service holds a harness per route; each owns its own runtime."""
    closed: list[str] = []

    class _Closable(_FakeHarness):
        def __init__(self, config) -> None:
            super().__init__()
            self.config = config
            self.gate.set()

        def close(self) -> None:
            closed.append(self.config.model)

    def factory(config):
        return _Closable(config)

    service = HarnessService(
        DeepSeekHarnessConfig(model="base"), harness_factory=factory
    )
    for model in ("model-a", "model-b"):
        run_id = service.start_run({"instruction": "x", "llm": {"model": model}})
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "run")

    service.close()

    assert sorted(closed) == ["model-a", "model-b"]


def test_closing_twice_is_harmless() -> None:
    class _Closable(_FakeHarness):
        def __init__(self, config) -> None:
            super().__init__()
            self.gate.set()

        def close(self) -> None:
            return None

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda c: _Closable(c)
    )
    run_id = service.start_run({"instruction": "x"})
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "run")
    service.close()
    service.close()


def test_runtime_states_name_each_route_process_and_whether_it_is_in_use() -> None:
    """An idle runtime is a normal process; only the state has to say which."""
    created: list["_PidHarness"] = []

    class _PidHarness(_RecordingHarness):
        @property
        def pid(self) -> int:
            return 4242

    def factory(config):
        harness = _PidHarness(config)
        created.append(harness)
        return harness

    service = HarnessService(
        DeepSeekHarnessConfig(model="default-model"), harness_factory=factory
    )

    first = service.start_run({"instruction": "one", "llm": {"model": "model-a"}})
    _wait_for(lambda: service.run_state(first)["status"] == "completed", "first run")
    service.start_run({"instruction": "two", "llm": {"model": "model-b"}})

    states = service.runtime_states()
    assert {state["route"]["model"] for state in states} == {"model-a", "model-b"}
    for state in states:
        assert state["pid"] == 4242
        assert state["alive"] is True
        assert state["idle_seconds"] >= 0
        assert state["uptime_seconds"] >= 0


def test_a_route_whose_runtime_did_not_stay_up_is_reported_not_alive() -> None:
    """A harness that never exposed a process is a failed start, not an idle one."""
    service = HarnessService(
        DeepSeekHarnessConfig(model="base"),
        harness_factory=lambda config: _RecordingHarness(config),
    )
    run_id = service.start_run({"instruction": "x"})
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "run")

    state = service.runtime_states()[0]
    assert state["pid"] is None
    assert state["alive"] is False


def test_a_route_above_the_runtime_ceiling_retires_the_oldest_idle_one(
    monkeypatch,
) -> None:
    """Runtimes are whole processes: a new route must not leave every old one up."""
    monkeypatch.setenv("DSH_MAX_RUNTIMES", "1")
    closed: list[str] = []

    class _Closable(_RecordingHarness):
        def close(self) -> None:
            closed.append(self.config.model)

    created: list[_Closable] = []

    def factory(config):
        harness = _Closable(config)
        created.append(harness)
        return harness

    service = HarnessService(
        DeepSeekHarnessConfig(model="base"), harness_factory=factory
    )
    for model in ("model-a", "model-b"):
        run_id = service.start_run({"instruction": "x", "llm": {"model": model}})
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "run")

    assert closed == ["model-a"]
    assert [state["route"]["model"] for state in service.runtime_states()] == [
        "model-b"
    ]


def test_a_busy_route_is_not_retired_for_capacity(monkeypatch) -> None:
    """Retiring a route in use would end its run, so the ceiling waits."""
    monkeypatch.setenv("DSH_MAX_RUNTIMES", "1")
    closed: list[str] = []
    gates: dict[str, threading.Event] = {}

    class _Gated(_RecordingHarness):
        def __init__(self, config) -> None:
            super().__init__(config)
            gates[config.model] = self.gate

        def run(self, instruction, *, session_id=None, before_deliver=None):
            self.prompts.append((instruction, session_id or ""))
            if before_deliver is not None:
                before_deliver()
            self.gate.wait(timeout=5)
            return _FakeResult("done", "completed", session_id or "", [], [])

        def close(self) -> None:
            closed.append(self.config.model)

    service = HarnessService(
        DeepSeekHarnessConfig(model="base"), harness_factory=_Gated
    )
    busy = service.start_run({"instruction": "hold", "llm": {"model": "model-a"}})
    _wait_for(lambda: "model-a" in gates, "the first route to start")
    time.sleep(0.05)

    second = service.start_run({"instruction": "other", "llm": {"model": "model-b"}})
    _wait_for(lambda: "model-b" in gates, "the second route to start")

    assert closed == [], "a route with a run in flight must not be closed"
    gates["model-a"].set()
    gates["model-b"].set()
    _wait_for(lambda: service.run_state(busy)["status"] == "completed", "first run")
    _wait_for(lambda: service.run_state(second)["status"] == "completed", "second run")


def test_idle_runtimes_are_retired_only_when_nothing_uses_them(monkeypatch) -> None:
    """Holding an unused process is the risk this bounds; a busy one is not idle."""
    monkeypatch.setenv("DSH_IDLE_RUNTIME_SEC", "30")
    closed: list[str] = []

    class _Closable(_RecordingHarness):
        def close(self) -> None:
            closed.append(self.config.model)

    service = HarnessService(
        DeepSeekHarnessConfig(model="base"), harness_factory=_Closable
    )
    run_id = service.start_run({"instruction": "x", "llm": {"model": "model-a"}})
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "run")

    assert service.retire_idle_runtimes(now=time.monotonic() + 1) == []
    assert closed == []

    retired = service.retire_idle_runtimes(now=time.monotonic() + 31)
    assert [route[1] for route in retired] == ["model-a"]
    assert closed == ["model-a"]
    assert service.runtime_states() == []


def test_a_finished_run_reports_its_outcome_to_the_caller_named_endpoint() -> None:
    """The evaluator is told the result; it does not poll for it.

    A task can run for hours, so the HTTP request that submitted it returns as
    soon as the run is accepted. The outcome then reaches the caller through the
    callback it named, which is the only way it learns the run finished.
    """
    harness = _FakeHarness()
    service = _service(harness)
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                delivered.append({"url": url, **item})

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        result_callback=_Sink(),
    )
    service.start_run(
        {
            "instruction": "do it",
            "request_id": "req-1",
            "callback_url": "http://benchmark.invalid/v1/jobs/job-1/backend-result",
        }
    )
    # The fake harness holds the turn open until released, as a real one does.
    _wait_for(lambda: harness.started_gate.is_set(), "the run to reach the harness")
    harness.gate.set()
    _wait_for(lambda: delivered, "the finished run to report back")

    assert delivered[0]["url"].endswith("/backend-result")
    assert delivered[0]["request_id"] == "req-1"
    assert delivered[0]["status"] == "succeeded"


def test_result_callback_does_not_repeat_the_full_event_history() -> None:
    """Event callbacks already carry each native event; the result stays small."""
    harness = _FakeHarness()
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        result_callback=_Sink(),
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "do it",
                "session_id": "case-small-result",
                "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
            }
        )
        harness.gate.set()
        _wait_for(lambda: delivered, "the result callback")

        result = delivered[0]["result"]
        assert result["final_response"] == "done"
        assert result["finish_reason"] == "completed"
        assert result["session_id"] == "case-small-result"
        assert "events" not in result
        assert "notifications" not in result
        state = service.run_state(run_id, include_events=True)
        assert state["events"] == []
        assert state["notifications"][0]["method"] == "session.event"
    finally:
        harness.gate.set()
        service.close()


def test_finished_result_releases_history_and_cold_reads_exact_events(tmp_path, monkeypatch):
    from deepseek_harness.service import _RecordStore

    harness = _FakeHarness()
    harness.gate.set()
    harness.events = [{"type": "tool/result", "seq": 1, "data": {"text": "内容" * 8192}}]
    callbacks = []

    class Receiver:
        def post(self, url, payload, timeout):
            callbacks.append(payload)

    def refuse_execution(_):
        raise AssertionError("读取已完成任务不应再次执行")

    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path))
    service = HarnessService(config, harness_factory=lambda _: harness, result_callback=Receiver())
    try:
        rid = service.start_run({
            "request_id": "one-request", "session_id": "one-session", "instruction": "once",
            "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
        })
        _wait_for(lambda: service.run_state(rid)["delivery_state"]["result"] == "delivered",
                  "delivered result")
        assert len(callbacks) == 1
        assert callbacks[0]["result"] == {
            "session_id": "one-session", "final_response": "done", "finish_reason": "completed",
        }
        run = service._runs[rid]
        assert run.result == callbacks[0]["result"]
        full = service.run_state(rid, include_events=True)
        assert full["events"] == harness.events
        assert full["notifications"][0]["method"] == "session.event"
        assert "events" not in run.result
    finally:
        service.close()

    # A restart and ordinary status polls need only the verified compact result.
    read_full = []
    original_get = _RecordStore.get

    def counted_get(self, reference):
        if reference and reference["key"] == _RecordStore.key("result", rid):
            read_full.append(reference["key"])
        return original_get(self, reference)

    monkeypatch.setattr(_RecordStore, "get", counted_get)
    recovered = HarnessService(config, harness_factory=refuse_execution, result_callback=Receiver())
    try:
        recovered._await_recovery(timeout=5)
        assert recovered.run_state(rid)["final_response"] == "done"
        assert not read_full
        detail = recovered.run_state(rid, include_events=True)
        assert detail["events"] == full["events"]
        assert detail["notifications"] == full["notifications"]
        assert len(read_full) == 1
        assert recovered._runs[rid].result == callbacks[0]["result"]
        assert len(callbacks) == 1
    finally:
        recovered.close()


def test_pending_legacy_result_is_compacted_on_recovery_without_rerunning(
    tmp_path, monkeypatch
) -> None:
    import json

    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RECOVERY_ATTEMPTS", "0")
    harness = _FakeHarness()
    harness.gate.set()

    class _Unavailable:
        def post(self, url, payload, timeout):
            raise OSError("unavailable")

    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path))
    service = HarnessService(
        config, harness_factory=lambda _: harness, result_callback=_Unavailable()
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "once",
                "request_id": "legacy-result",
                "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
            }
        )
        _wait_for(
            lambda: service.run_state(run_id)["delivery_state"]["result"] == "failed",
            "failed result",
        )
    finally:
        service.close()
    path = tmp_path / "evaluation-runs" / run_id / "state.json"
    stored = json.loads(path.read_text())
    result_reference = stored.get("result_record")
    body = (
        json.loads((path.parent / "records" / result_reference["file"]).read_text())
        if isinstance(result_reference, dict)
        else stored["result"]
    )
    callback_reference = stored.pop("result_report_record")
    stored["result_report"] = json.loads(
        (path.parent / "records" / callback_reference["file"]).read_text()
    )
    stored["result_report"]["result"] = {
        **body,
        "usage": {"input_tokens": 12, "output_tokens": 3},
    }
    original = body
    path.write_text(json.dumps(stored))
    delivered = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not execute the task")

    recovered = HarnessService(
        config, harness_factory=refuse_execution, result_callback=_Sink()
    )
    recovered._await_recovery(timeout=30.0)
    try:
        _wait_for(lambda: delivered, "recovered result")
        result = delivered[0]["result"]
        assert "events" not in result
        assert "notifications" not in result
        assert result["usage"] == {"input_tokens": 12, "output_tokens": 3}
        state = recovered.run_state(run_id, include_events=True)
        assert state["events"] == original["events"]

        assert len(harness.prompts) == 1
    finally:
        recovered.close()


def test_each_finished_event_is_reported_while_the_run_is_going() -> None:
    """Events reach the evaluator as they happen, not only when the run ends.

    A trace written once at the end shows nothing while a long task runs, and
    nothing at all if it is cancelled first. The events are the run's own
    notifications — the same ones a locally driven run records.
    """
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                events.append({"url": url, **item})

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    service.start_run(
        {
            "instruction": "do it",
            "case_id": "case-7",
            "evaluation_id": "eval-run-9",
            "event_url": "http://autoeval.invalid/v1/events",
            "run_user": "eval-user-9",
        }
    )
    _wait_for(lambda: harness.started_gate.is_set(), "the run to reach the harness")
    harness.gate.set()
    _wait_for(lambda: events, "at least one event to be reported")

    first = events[0]
    assert first["url"].endswith("/v1/events")
    assert first["case_id"] == "case-7"
    assert first["source_session_id"]
    assert isinstance(first["seq"], int)
    assert first["event"]["type"]


def test_events_are_reported_under_the_evaluation_that_sent_the_case() -> None:
    """The verdict arrives under the same id, so the events must use it too.

    A per-run id would put this case's events and its score in two different
    evaluations, and nothing downstream could join them.
    """
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                events.append({"url": url, **item})

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    service.start_run(
        {
            "instruction": "do it",
            "case_id": "case-7",
            "request_id": "job-1",
            "evaluation_id": "eval-run-9",
            "event_url": "http://autoeval.invalid/v1/events",
            "run_user": "eval-user-9",
        }
    )
    _wait_for(lambda: harness.started_gate.is_set(), "the run to reach the harness")
    harness.gate.set()
    _wait_for(lambda: events, "at least one event to be reported")

    assert events[0]["evaluation_id"] == "eval-run-9"
    assert events[0]["event"]["type"] == "run/start"
    assert all(event["trace_kind"] == "evaluation_case" for event in events)
    assert all(event["trigger_kind"] == "evaluation" for event in events)
    assert all(event["request_id"] == "job-1" for event in events)
    assert all(event["run_id"] for event in events)


@pytest.mark.parametrize(
    "identity",
    [
        pytest.param({"case_id": "case-7"}, id="case-only"),
        pytest.param({"evaluation_id": "eval-9"}, id="evaluation-only"),
        pytest.param({"evaluation_id": "", "case_id": "case-7"}, id="empty-evaluation"),
        pytest.param({"evaluation_id": "eval-9", "case_id": " "}, id="blank-case"),
        pytest.param({"evaluation_id": 17, "case_id": "case-7"}, id="wrong-type"),
        pytest.param({"evaluation_id": "eval-9", "case_id": None}, id="null-case"),
    ],
)
def test_rejects_incomplete_case_identity_before_run_creation(tmp_path, identity) -> None:
    harness = _FakeHarness()
    posted: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            posted.append(payload)

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _: harness,
        event_callback=_Events(),
        result_callback=_Events(),
    )
    try:
        with pytest.raises(ValueError, match="evaluation_id.*case_id"):
            service.start_run({
                "instruction": "do it",
                "request_id": "malformed-evaluation",
                "event_url": "http://events.invalid/v1/events",
                "callback_url": "http://results.invalid/v1/results",
                **identity,
            })
        assert not list((tmp_path / "evaluation-runs").glob("*/state.json"))
        assert harness.started == 0
        assert not posted
    finally:
        harness.gate.set()
        service.close()


def test_ordinary_run_does_not_report_task_id_as_case_id() -> None:
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            events.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: harness, event_callback=_Events(),
    )
    try:
        run_id = service.start_run({
            "instruction": "do it",
            "task_id": "ordinary-task",
            "request_id": "ordinary-request",
            "event_url": "http://events.invalid/v1/events",
        })
        harness.gate.set()
        _wait_for(
            lambda: any(item["event"]["type"] == "run/end" for item in events),
            "the final event report",
        )
        assert all(item["trace_kind"] == "run" for item in events)
        assert all(item["run_id"] == run_id for item in events)
        assert all(item["request_id"] == "ordinary-request" for item in events)
        assert all(item["evaluation_id"] == item["case_id"] == "" for item in events)
    finally:
        harness.gate.set()
        service.close()


def test_explicit_trace_user_id_is_shared_by_events_and_run_end() -> None:
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            events.extend(items)

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    service.start_run({
        "instruction": "do it",
        "evaluation_id": "eval-9",
        "case_id": "case-7",
        "event_url": "http://autoeval.invalid/v1/events",
        "trace_user_id": "eval-user-01",
    })
    harness.gate.set()
    _wait_for(
        lambda: any(item.get("event", {}).get("type") == "run/end" for item in events),
        "the final event report",
    )

    assert events
    assert all(item["trace_user_id"] == "eval-user-01" for item in events)
    assert all(item["trace_user_id_source"] == "explicit" for item in events)


def test_trace_user_id_defaults_from_the_account_and_creation_hour(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("DSH_CURRENT_USER_ID", "alice")
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            events.extend(payload if isinstance(payload, list) else [payload])

    clock = datetime(2026, 12, 10, 14, 35, tzinfo=UTC)

    class _Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return clock.astimezone(tz) if tz is not None else clock.replace(tzinfo=None)

    monkeypatch.setattr("deepseek_harness.service.datetime", _Clock)
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    task = {
        "instruction": "do it", "request_id": "same-across-hours",
        "event_url": "http://autoeval.invalid/v1/events",
    }
    try:
        run_id = service.start_run(task)
        _wait_for(lambda: harness.started_gate.is_set(), "one execution")
        clock = clock.replace(hour=15)
        assert service.start_run(task) == run_id
        harness.gate.set()
        _wait_for(lambda: any(item["event"]["type"] == "run/end" for item in events), "run/end")
        assert {item["trace_user_id"] for item in events} == {"alice-2026121014"}
        assert {item["trace_user_id_source"] for item in events} == {"account-hour"}
        assert len(harness.prompts) == 1
        persisted = json.loads(
            (tmp_path / "evaluation-runs" / run_id / "state.json").read_text(encoding="utf-8")
        )
        assert persisted["trace_user_id"] == "alice-2026121014"
        assert persisted["trace_user_id_source"] == "account-hour"
    finally:
        harness.gate.set()
        service.close()


def test_trace_user_id_without_an_account_uses_only_the_utc_hour(monkeypatch) -> None:
    monkeypatch.delenv("DSH_CURRENT_USER_ID", raising=False)
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            events.extend(payload if isinstance(payload, list) else [payload])

    before = datetime.now(UTC).strftime("%Y%m%d%H")
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    service.start_run({
        "instruction": "do it",
        "event_url": "http://autoeval.invalid/v1/events",
    })
    harness.gate.set()
    _wait_for(lambda: events, "the trace event")
    after = datetime.now(UTC).strftime("%Y%m%d%H")

    assert events[0]["trace_user_id"] in {before, after}
    assert events[0]["trace_user_id_source"] == "hour-only"


@pytest.mark.parametrize("value", [None, "", "   ", "line\nbreak", "x" * 257, 7])
def test_invalid_trace_user_id_is_rejected_before_the_run_starts(value) -> None:
    harness = _FakeHarness()
    service = _service(harness)
    try:
        with pytest.raises(ValueError, match="trace_user_id"):
            service.start_run({"instruction": "do it", "trace_user_id": value})
        assert harness.started == 0
    finally:
        harness.gate.set()
        service.close()


def test_trace_user_id_is_reused_when_the_run_is_recovered(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("DSH_CURRENT_USER_ID", "alice")
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            events.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    run_id = service.start_run({
        "instruction": "do it",
        "event_url": "http://autoeval.invalid/v1/events",
    })
    harness.gate.set()
    _wait_for(lambda: events, "the trace event")
    expected = events[0]["trace_user_id"]
    service.close()

    monkeypatch.delenv("DSH_CURRENT_USER_ID", raising=False)
    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: _FakeHarness(),
        event_callback=_Events(),
    )
    try:
        _wait_for(lambda: recovered.run_state(run_id) is not None, "run recovery")
        persisted = json.loads(
            (tmp_path / "evaluation-runs" / run_id / "state.json").read_text(encoding="utf-8")
        )
        assert persisted["trace_user_id"] == expected
        assert persisted["trace_user_id_source"] == "account-hour"
    finally:
        recovered.close()


def test_a_failed_event_report_does_not_leave_a_gap_the_trace_can_never_fill() -> None:
    """The receiver writes in order and stops at the first missing sequence.

    A report dropped after its sequence was consumed left a hole that no later
    event could fill: everything that followed stayed held, and the case ended
    with no trace at all. A report that cannot be delivered keeps its place in
    the sequence, so what does get through is still contiguous.
    """
    harness = _FakeHarness()
    delivered: list[int] = []
    calls: list[int] = []

    class _FlakyEvents:
        def __init__(self) -> None:
            self.failed = False

        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                if item["event"]["type"] == "turn/start":
                    calls.append(item["seq"])
            if not self.failed and any(
                item["event"]["type"] == "turn/start" and item["seq"] == 2 for item in items
            ):
                self.failed = True
                raise OSError("temporarily unreachable")
            for item in items:
                if item["event"]["type"] == "turn/start":
                    delivered.append(item["seq"])

    events = _FlakyEvents()
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=events,
    )
    harness.notifications = [
        Notification(
            method="session.event",
            payload={
                "sessionId": "s",
                "event": {
                    "type": "turn/start",
                    "seq": n,
                    "time": n,
                    "data": {},
                },
            },
        )
        for n in (1, 2, 3)
    ]
    service.start_run(
        {
            "instruction": "do it",
            "case_id": "case-8",
            "evaluation_id": "eval-run-8",
            "event_url": "http://autoeval.invalid/v1/events",
        }
    )
    _wait_for(lambda: harness.started_gate.is_set(), "the run to reach the harness")
    harness.gate.set()
    _wait_for(lambda: len(delivered) >= 2, "the surviving events to be delivered")

    # The exact native sequence 2 failed once and was retried; batch boundaries
    # may change, but no surviving source event is skipped or duplicated.
    assert events.failed is True
    assert calls.count(2) == 2
    assert delivered == [1, 2, 3]


def test_the_run_closes_its_trace_once_it_has_ended() -> None:
    """No report ever said the case was over.

    The receiver keeps a case's trace open until a report marks it final, and
    an open trace is never exported: a run whose events all arrived still left
    nothing behind.
    """
    harness = _FakeHarness()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                events.append({"url": url, **item})

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    service.start_run(
        {
            "instruction": "do it",
            "case_id": "case-closing",
            "evaluation_id": "eval-closing",
            "event_url": "http://autoeval.invalid/v1/events",
        }
    )
    _wait_for(lambda: harness.started_gate.is_set(), "the run to reach the harness")
    harness.gate.set()
    _wait_for(lambda: any(e["final"] for e in events), "the closing report to arrive")

    final = [e for e in events if e["final"]]
    assert len(final) == 1, "exactly one report may close the case"
    assert final[0]["evaluation_id"] == "eval-closing"
    assert final[0]["case_id"] == "case-closing"
    # The closing report is the last one, and it carries the run's own ending
    # facts so the trace's root has an outcome rather than an empty close.
    assert final[0] is events[-1]
    assert final[0]["event"]["type"] == "run/end"
    assert final[0]["event"]["data"]["final_response"] == "done"
    assert final[0]["seq"] == max(e["seq"] for e in events)


def test_a_cancelled_run_still_closes_its_trace() -> None:
    """A cancelled case left its trace open, so nothing was ever exported.

    Cases are cancelled in normal operation — a task that overruns its limit
    is stopped — and the receiver keeps a trace open until a report says the
    case is over. The closing report must arrive on this path too.
    """
    from deepseek_harness.service import _RunCancelled

    harness = _FakeHarness()
    harness.fail_with = _RunCancelled()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            items = payload if isinstance(payload, list) else [payload]
            for item in items:
                events.append({"url": url, **item})

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )
    service.start_run(
        {
            "instruction": "do it",
            "case_id": "case-cancelled",
            "evaluation_id": "eval-cancelled",
            "event_url": "http://autoeval.invalid/v1/events",
        }
    )
    _wait_for(lambda: harness.started_gate.is_set(), "the run to reach the harness")
    harness.gate.set()
    _wait_for(lambda: events and any(e["final"] for e in events), "the closing report")

    final = [e for e in events if e["final"]][0]
    assert final["case_id"] == "case-cancelled"
    assert final["event"]["type"] == "run/end"
    assert final["event"]["data"]["status"] == "cancelled"


def test_event_delivery_does_not_block_the_sdk_or_business_result(monkeypatch) -> None:
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    harness = _FakeHarness()
    harness.gate.set()
    entered = threading.Event()
    release = threading.Event()
    completed: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            entered.set()
            release.wait(timeout=3)

    class _Results:
        def post(self, url, payload, timeout):
            completed.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=_Events(),
        result_callback=_Results(),
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "do it",
                "event_url": "http://autoeval.invalid/v1/events",
                "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
            }
        )
        assert entered.wait(timeout=1)
        _wait_for(lambda: completed, "the independent business callback")
        assert service.run_state(run_id)["status"] == "completed"
    finally:
        release.set()
        service.close()


def test_event_source_sequence_is_distinct_from_delivery_sequence() -> None:
    harness = _FakeHarness()
    harness.notifications = [
        Notification(
            method="session.event",
            payload={
                "sessionId": source,
                "event": {"type": "turn/start", "seq": seq, "time": seq, "data": {}},
            },
        )
        for source, seq in (("root", 12), ("child", 1), ("root", 13))
    ]
    harness.gate.set()
    reports: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            reports.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=_Events(),
    )
    try:
        service.start_run(
            {"instruction": "do it", "event_url": "http://a.invalid/v1/events"}
        )
        _wait_for(lambda: any(p["final"] for p in reports), "the final report")
        native = [p for p in reports if not p["final"] and p["event"]["type"] != "run/start"]
        assert reports[0]["event"]["type"] == "run/start"
        assert [(p["source_session_id"], p["seq"]) for p in native] == [
            ("root", 12),
            ("child", 1),
            ("root", 13),
        ]
        assert [p["delivery_seq"] for p in reports] == list(range(1, len(reports) + 1))
        assert [p["event"]["seq"] for p in native] == [12, 1, 13]
    finally:
        service.close()


def test_failed_final_report_is_retried_without_a_later_event(monkeypatch) -> None:
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    harness = _FakeHarness()
    harness.gate.set()
    attempts: list[dict[str, Any]] = []
    delivered: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            items = payload if isinstance(payload, list) else [payload]
            attempts.extend(items)
            if any(item.get("final") for item in items) and sum(p["final"] for p in attempts) == 1:
                raise OSError("lost final request")
            delivered.extend(items)

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=_Events(),
    )
    try:
        run_id = service.start_run(
            {"instruction": "do it", "event_url": "http://a.invalid/v1/events"}
        )
        _wait_for(lambda: any(p["final"] for p in delivered), "the retried final event")
        final_attempts = [p for p in attempts if p["final"]]
        assert len(final_attempts) == 2
        assert final_attempts[0] == final_attempts[1]
        assert len(harness.prompts) == 1
        assert service.run_state(run_id)["delivery_state"]["events"] == "delivered"
    finally:
        service.close()


def test_delivery_recovers_after_the_initial_attempt_budget_is_exhausted(
    monkeypatch,
) -> None:
    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    harness = _FakeHarness()
    harness.gate.set()

    class _FlakySink:
        def __init__(self) -> None:
            self.attempts: list[dict[str, Any]] = []
            self.delivered: list[dict[str, Any]] = []

        def post(self, url, payload, timeout):
            items = payload if isinstance(payload, list) else [payload]
            if items and all(item.get("event", {}).get("type") == "run/start" for item in items):
                self.delivered.extend(items)
                return
            self.attempts.extend(items)
            if len(self.attempts) <= 2:
                raise OSError("temporarily unavailable")
            self.delivered.extend(items)

    events = _FlakySink()
    results = _FlakySink()
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=events,
        result_callback=results,
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "do it",
                "event_url": "http://a.invalid/v1/events",
                "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
            }
        )
        _wait_for(
            lambda: any(p["final"] for p in events.delivered),
            "final delivery after backoff",
            timeout=3,
        )
        _wait_for(
            lambda: bool(results.delivered), "result delivery after backoff", timeout=3
        )
        state = service.run_state(run_id)
        assert state["delivery_state"]["events"] == "delivered"
        assert state["delivery_state"]["result"] == "delivered"
        assert state["delivery_state"]["pending_events"] == 0
        assert [p["delivery_seq"] for p in events.delivered] == list(range(1, len(events.delivered) + 1))
        assert events.delivered[-1]["final"] is True
        assert all(p == results.attempts[0] for p in results.attempts)
        assert len(harness.prompts) == 1
    finally:
        service.close()


def test_delivery_recovery_is_bounded_and_preserves_the_outbox(monkeypatch) -> None:
    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RECOVERY_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    harness = _FakeHarness()
    harness.gate.set()

    class _Unavailable:
        def __init__(self) -> None:
            self.attempts: list[dict[str, Any]] = []
            self.calls = 0

        def post(self, url, payload, timeout):
            self.calls += 1
            self.attempts.extend(payload if isinstance(payload, list) else [payload])
            raise OSError("still unavailable")

    events = _Unavailable()
    results = _Unavailable()
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=events,
        result_callback=results,
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "do it",
                "event_url": "http://a.invalid/v1/events",
                "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
            }
        )
        run = service._runs[run_id]
        _wait_for(
            lambda: run.event_sender is None,
            "bounded event recovery to stop",
            timeout=3,
        )
        _wait_for(
            lambda: run.result_sender is None,
            "bounded result recovery to stop",
            timeout=3,
        )
        assert 2 <= events.calls <= 3
        assert 2 <= results.calls <= 3
        state = service.run_state(run_id)
        assert state["delivery_state"]["events"] == "failed"
        assert state["delivery_state"]["result"] == "failed"
        assert state["delivery_state"]["pending_events"] == len(run.undelivered) > 0
        assert run.undelivered[0]["event"]["type"] == "run/start"
        assert len(harness.prompts) == 1
    finally:
        service.close()


def test_outbox_survives_service_restart_without_rerunning_the_task(
    tmp_path, monkeypatch
) -> None:
    import json

    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    harness = _FakeHarness()
    harness.gate.set()

    class _Unavailable:
        def post(self, url, payload, timeout):
            raise OSError("not available")

    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path))
    service = HarnessService(
        config, harness_factory=lambda _: harness, event_callback=_Unavailable()
    )
    run_id = service.start_run(
        {
            "instruction": "do not repeat",
            "request_id": "restart-1",
            "event_url": "http://a.invalid/v1/events",
            "trigger_kind": "schedule",
            "llm": {"api_key": "secret-test-value"},
        }
    )
    _wait_for(
        lambda: service.run_state(run_id).get("delivery_state", {}).get("events")
        == "failed",
        "failed delivery",
    )
    _wait_for(
        lambda: service.run_state(run_id)["status"] == "completed", "the original run"
    )
    service.close()
    record = tmp_path / "evaluation-runs" / run_id / "state.json"
    assert record.exists()
    assert "secret-test-value" not in record.read_text()
    assert record.stat().st_mode & 0o777 == 0o600
    assert (record.parent.stat().st_mode & 0o777) == 0o700
    body = json.loads(record.read_text())
    assert body["undelivered"] or body["undelivered_records"]

    delivered: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        config, harness_factory=refuse_execution, event_callback=_Events()
    )
    recovered._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: any(p["final"] for p in delivered), "recovered final delivery"
        )
        _wait_for(
            lambda: recovered.run_state(run_id)["delivery_state"]["pending_events"]
            == 0,
            "the recovered outbox to drain",
        )
        assert recovered.run_state(run_id)["status"] == "completed"
        assert len(harness.prompts) == 1
        assert delivered[0]["event"]["type"] == "run/start"
        assert all(item["trigger_kind"] == "schedule" for item in delivered)
    finally:
        recovered.close()


def test_cancelled_reports_wait_for_confirmation_and_worker_exit() -> None:
    entered = threading.Event()
    release_worker = threading.Event()
    cancel_called = threading.Event()
    confirm = threading.Event()
    reports: list[dict[str, Any]] = []

    class _Harness(_FakeHarness):
        def run(
            self,
            instruction,
            *,
            session_id=None,
            before_deliver=None,
            on_notification=None,
        ):
            entered.set()
            release_worker.wait(timeout=3)
            return _FakeResult("late success", "completed", session_id or "", [], [])

        def cancel_session(self, session_id):
            cancel_called.set()
            confirm.wait(timeout=3)

    class _Sink:
        def post(self, url, payload, timeout):
            reports.extend(payload if isinstance(payload, list) else [payload])

    harness = _Harness()
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=_Sink(),
        result_callback=_Sink(),
    )
    run_id = service.start_run(
        {
            "instruction": "do it",
            "event_url": "http://a.invalid/v1/events",
            "callback_url": "http://b.invalid/jobs/one/backend-result",
        }
    )
    assert entered.wait(timeout=1)
    cancel = threading.Thread(target=lambda: service.cancel(run_id))
    cancel.start()
    try:
        assert cancel_called.wait(timeout=1)
        release_worker.set()
        _wait_for(lambda: service._runs[run_id].worker_done.is_set(), "worker exit")
        assert [item["event"]["type"] for item in reports] == ["run/start"]
        assert service.run_state(run_id)["status"] == "cancelling"
        confirm.set()
        cancel.join(timeout=2)
        _wait_for(
            lambda: any(item.get("final") for item in reports)
            and any("status" in item for item in reports),
            "both terminal reports",
        )
        final = next(p for p in reports if p.get("final"))
        result = next(p for p in reports if "status" in p)
        assert final["event"]["data"]["status"] == "cancelled"
        assert result["status"] == "cancelled"
        assert result["result"] is None
    finally:
        confirm.set()
        release_worker.set()
        cancel.join(timeout=3)
        service.close()


def test_request_identity_is_idempotent_and_conflicting_content_is_refused() -> None:
    harness = _FakeHarness()
    service = _service(harness)
    try:
        task = {
            "instruction": "do it", "request_id": "same-request", "trace_user_id": " 评测用户 ",
        }
        first = service.start_run(task)
        second = service.start_run(dict(task))
        assert first == second
        _wait_for(lambda: len(harness.prompts) == 1, "one execution")
        with pytest.raises(ValueError, match="different"):
            service.start_run({**task, "instruction": "different task"})
        with pytest.raises(ValueError, match="different"):
            service.start_run({**task, "trace_user_id": "评测用户"})
        assert len(harness.prompts) == 1
    finally:
        harness.gate.set()
        service.close()


def test_the_served_service_actually_delivers_its_reports() -> None:
    """A service given nowhere to report keeps everything to itself.

    The callbacks are what carry events to the evaluator and the outcome back
    to the benchmark. Leaving them unset meant a run finished with no trace
    and no verdict, while every request looked successful.
    """
    from deepseek_harness.service import HarnessService, http_sink

    sink = http_sink()
    assert hasattr(sink, "post")

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: _FakeHarness(),
        result_callback=sink,
        event_callback=sink,
    )
    try:
        assert service._event_callback is sink
        assert service._result_callback is sink
    finally:
        service.close()


@pytest.fixture
def http_callbacks():
    import json
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    received: list[dict[str, Any]] = []

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            items = body if isinstance(body, list) else [body]
            for item in items:
                received.append(
                    {
                        "path": self.path,
                        "authorization": self.headers.get("Authorization"),
                        "body": item,
                    }
                )
            self.send_response(302 if self.path == "/redirect" else 200)
            if self.path == "/redirect":
                self.send_header("Location", "/unapproved")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, *_):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_port}", received
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_real_http_v2_acceptance_authentication_and_independent_reports(
    http_callbacks, monkeypatch
):
    import json
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler, http_sink

    endpoint, received = http_callbacks
    monkeypatch.setenv("DSH_EVENT_CALLBACK_URLS", endpoint + "/v1/events")
    monkeypatch.setenv("DSH_RESULT_CALLBACK_BASES", endpoint)
    monkeypatch.setenv("AUTOEVAL_CALLBACK_TOKEN", "event-token")
    monkeypatch.setenv("PIPELINE_API_TOKEN", "result-token")
    harness = _FakeHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=http_sink("event"),
        result_callback=http_sink("result"),
        api_token="service-token",
    )
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def post(body, token="service-token"):
        request = urllib.request.Request(
            f"http://127.0.0.1:{server.server_port}/v1/runs",
            data=json.dumps(body).encode(),
            method="POST",
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {token}",
            },
        )
        try:
            with urllib.request.urlopen(request, timeout=2) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)

    task = {
        "instruction": "one accepted execution",
        "request_id": "http-once",
        "evaluation_id": "e",
        "case_id": "c",
        "session_id": "native-session",
        "event_url": endpoint + "/v1/events",
        "callback_url": endpoint + "/jobs/one/backend-result",
    }
    try:
        assert post({"protocol_version": "2.0", "task": task}, token="wrong")[0] == 401
        assert post({"task": task})[0] == 400
        status, accepted = post({"protocol_version": "2.0", "task": task})
        assert status == 202
        assert accepted["protocol_version"] == "2.0"
        assert accepted["request_id"] == "http-once"
        assert not received
        status, duplicate = post({"protocol_version": "2.0", "task": task})
        assert status == 202
        assert duplicate["run_id"] == accepted["run_id"]
        assert (
            post(
                {
                    "protocol_version": "2.0",
                    "task": {**task, "instruction": "different"},
                }
            )[0]
            == 409
        )
        harness.gate.set()
        _wait_for(
            lambda: any(p["body"].get("final") for p in received), "real final callback"
        )
        _wait_for(
            lambda: any(p["path"].endswith("backend-result") for p in received),
            "real result callback",
        )
        assert len(harness.prompts) == 1
        events = [p for p in received if p["path"] == "/v1/events"]
        result = next(p for p in received if p["path"].endswith("backend-result"))
        assert all(p["authorization"] == "Bearer event-token" for p in events)
        assert result["authorization"] == "Bearer result-token"
        assert result["body"]["status"] == "succeeded"
        assert "event-token" not in json.dumps([p["body"] for p in received])
        assert "result-token" not in json.dumps([p["body"] for p in received])
    finally:
        harness.gate.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def test_callback_allowlist_and_redirect_denial(http_callbacks, monkeypatch):
    from deepseek_harness.service import http_sink

    endpoint, received = http_callbacks
    monkeypatch.setenv("DSH_EVENT_CALLBACK_URLS", endpoint + "/redirect")
    sink = http_sink("event")
    with pytest.raises(ValueError, match="approved"):
        sink.post(endpoint + "/unapproved", {}, timeout=1)
    assert not received
    with pytest.raises(RuntimeError, match="302"):
        sink.post(endpoint + "/redirect", {}, timeout=1)
    assert [p["path"] for p in received] == ["/redirect"]
    with pytest.raises(ValueError, match="credentials"):
        sink.validate_target(
            endpoint.replace("http://", "http://user:password@") + "/redirect"
        )


def test_a_task_selects_the_isolated_tools_and_keeps_its_working_directory() -> None:
    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    try:
        run_id = service.start_run(
            {
                "instruction": "read the task",
                "request_id": "preset-run",
                "cwd": "/app",
                "agent_preset": "benchmark-task",
            }
        )
        _wait_for(
            lambda: service.run_state(run_id)["status"] == "completed",
            "the task to finish",
        )
        assert harness.requested_cwd == "/app"
        assert harness.requested_preset == "benchmark-task"
    finally:
        service.close()


def test_child_events_keep_the_parent_from_the_native_lifecycle_notice() -> None:
    events: list[dict[str, Any]] = []

    class EventReceiver:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            events.extend(payload if isinstance(payload, list) else [payload])

    harness = _FakeHarness()
    harness.notifications = [
        Notification(
            method="subagent.started",
            payload={
                "parentSessionId": "root-native",
                "childSessionId": "child-native",
            },
        ),
        Notification(
            method="session.event",
            payload={
                "sessionId": "child-native",
                "event": {"seq": 1, "type": "turn/start", "time": 10, "data": {}},
            },
        ),
    ]
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=EventReceiver(),
    )
    try:
        service.start_run(
            {
                "instruction": "delegate work",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(
            lambda: any(e["source_session_id"] == "child-native" for e in events),
            "the child report",
        )
        child = next(e for e in events if e["source_session_id"] == "child-native")
        assert child["parent_session_id"] == "root-native"
        assert child["root_session_id"] == "root-native"
    finally:
        service.close()


class _ViewClient:
    """Stands in for the SDK client's request-view call, on whatever thread asks."""

    def __init__(self, view: dict[str, Any], *, fail_times: int = 0) -> None:
        self.view = view
        self.fail_times = fail_times
        self.calls: list[tuple[str, int]] = []
        self.threads: list[str] = []

    def session_request_view(
        self, session_id: str, dispatch_seq: int
    ) -> dict[str, Any]:
        self.calls.append((session_id, dispatch_seq))
        self.threads.append(threading.current_thread().name)
        if self.fail_times > 0:
            self.fail_times -= 1
            raise RuntimeError("view unavailable")
        return {**self.view, "sessionId": session_id, "dispatchSeq": dispatch_seq}


_NATIVE_VIEW: dict[str, Any] = {
    "sessionId": "root-native",
    "dispatchSeq": 9,
    "prefixEnd": 8,
    "turn": 1,
    "step": 1,
    "header": {"config": {"provider": "p", "model": "m"}},
    "messages": [
        {
            "role": "user",
            "id": "u1",
            "source": {"kind": "user"},
            "content": [{"type": "text", "text": "hello view"}],
        }
    ],
    "toolHistory": {"tools": [], "updates": []},
    "projectionTypes": [],
}


def _dispatch_notifications() -> list[Notification]:
    return [
        Notification(
            method="session.event",
            payload={
                "sessionId": "root-native",
                "event": {
                    "type": "llm/dispatch",
                    "seq": 9,
                    "time": 1,
                    "data": {
                        "sessionId": "root-native",
                        "prefixEnd": 8,
                        "turn": 1,
                        "step": 1,
                    },
                },
            },
        ),
        Notification(
            method="session.event",
            payload={
                "sessionId": "root-native",
                "event": {
                    "type": "assistant/message",
                    "seq": 10,
                    "time": 2,
                    "data": {"turn": 1, "step": 1},
                },
            },
        ),
        Notification(
            method="session.event",
            payload={
                "sessionId": "root-native",
                "event": {
                    "type": "llm/dispatch-settled",
                    "seq": 11,
                    "time": 3,
                    "data": {
                        "sessionId": "root-native",
                        "dispatchSeq": 9,
                        "settlementSeq": 10,
                    },
                },
            },
        ),
        Notification(
            method="session.event",
            payload={
                "sessionId": "root-native",
                "event": {
                    "type": "step/start",
                    "seq": 12,
                    "time": 4,
                    "data": {"turn": 1, "step": 1},
                },
            },
        ),
    ]


def _collecting_service(
    harness: _FakeHarness, events: list[dict[str, Any]]
) -> HarnessService:
    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            events.extend(payload if isinstance(payload, list) else [payload])

    return HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Events(),
    )


def test_dispatch_events_carry_the_native_view_fetched_on_the_sender_thread() -> None:
    """The sidecar view is the runtime's own object, for dispatch events only.

    A view fetched from the notification receiver would deadlock the runtime
    that is still delivering; the sender thread is the one place the request
    may run. The settled record names its dispatch, so its view is that
    dispatch's, not a view of the settlement record's own seq.
    """
    harness = _FakeHarness()
    harness.client = _ViewClient(_NATIVE_VIEW)
    harness.notifications = _dispatch_notifications()
    harness.gate.set()
    events: list[dict[str, Any]] = []
    service = _collecting_service(harness, events)
    try:
        service.start_run(
            {
                "instruction": "do it",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(lambda: len(events) >= 4, "the four source events")
        by_type = {e["event"]["type"]: e for e in events if not e.get("final")}
        dispatch = by_type["llm/dispatch"]
        settled = by_type["llm/dispatch-settled"]
        assert dispatch["event"]["seq"] == 9
        assert dispatch["event"] == _dispatch_notifications()[0].payload["event"]
        assert (
            dispatch["request_view"]["messages"][0]["content"][0]["text"]
            == "hello view"
        )
        assert dispatch["request_view"]["prefixEnd"] == 8
        assert settled["request_view"]["dispatchSeq"] == 9
        assert settled["request_view"] == dispatch["request_view"]
        assert "request_view" not in by_type["step/start"]
        # One view per dispatch: the settled record reuses it instead of asking again.
        assert harness.client.calls == [("root-native", 9)]
        assert all(name.startswith("events-") for name in harness.client.threads)
    finally:
        service.close()


def test_a_dispatch_event_without_a_view_is_reported_unchanged_with_the_gap_named() -> (
    None
):
    harness = _FakeHarness()
    harness.client = _ViewClient(_NATIVE_VIEW, fail_times=99)
    harness.notifications = _dispatch_notifications()[:1]
    harness.gate.set()
    events: list[dict[str, Any]] = []
    service = _collecting_service(harness, events)
    try:
        run_id = service.start_run(
            {
                "instruction": "do it",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(
            lambda: any(e["event"]["type"] == "llm/dispatch" for e in events),
            "the source event",
        )
        report = next(e for e in events if e["event"]["type"] == "llm/dispatch")
        assert "request_view" not in report
        assert report["event"] == _dispatch_notifications()[0].payload["event"]
        assert "request_view" in service.run_state(run_id)["delivery_state"]["error"]
        service.close()
        assert harness.client.calls == [("root-native", 9)]
    finally:
        service.close()


def test_a_redelivered_dispatch_report_repeats_the_same_content(monkeypatch) -> None:
    """A retry must not turn a view-less first send into a different second one."""
    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    harness = _FakeHarness()
    harness.client = _ViewClient(_NATIVE_VIEW, fail_times=1)
    harness.notifications = _dispatch_notifications()[:1]
    harness.gate.set()
    posted: list[dict[str, Any]] = []

    class _Flaky:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            posted.extend(payload if isinstance(payload, list) else [payload])
            if len(posted) == 1:
                raise OSError("lost event request")

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        event_callback=_Flaky(),
    )
    try:
        service.start_run(
            {
                "instruction": "do it",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(lambda: len(posted) >= 2, "the retried report")
        assert posted[0] == posted[1]
        assert "request_view" not in posted[0]
        # One decision per dispatch, reused by the retry instead of asking again.
        assert harness.client.calls == [("root-native", 9)]
    finally:
        service.close()


def test_the_report_carries_the_runtime_view_unchanged() -> None:
    """The sidecar is the runtime's own object: no field added, none dropped.

    A view fetched while its dispatch ran has no settlement yet. That gap is
    the runtime's answer, so this service must neither invent a settlement nor
    flatten the object to the fields it happens to use.
    """
    runtime_view = {
        **_NATIVE_VIEW,
        "turn": 3,
        "step": 2,
        "header": {
            "config": {"provider": "p", "model": "m"},
            "tools": [{"name": "read"}],
        },
        "tools": [{"name": "read"}],
        "projectionTypes": ["image/offload"],
    }
    harness = _FakeHarness()
    harness.client = _ViewClient(runtime_view)
    harness.notifications = _dispatch_notifications()
    harness.gate.set()
    events: list[dict[str, Any]] = []
    service = _collecting_service(harness, events)
    try:
        service.start_run(
            {
                "instruction": "do it",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(lambda: len(events) >= 4, "the four source events")
        dispatch = next(e for e in events if e["event"]["type"] == "llm/dispatch")
        assert dispatch["request_view"] == runtime_view
        assert "settlementSeq" not in dispatch["request_view"]
    finally:
        service.close()


def test_a_recovered_report_repeats_the_view_it_was_queued_with(
    tmp_path, monkeypatch
) -> None:
    """An outbox entry keeps what its first attempt carried, not a refetch.

    The runtime may answer a later fetch differently (a settlement may have
    since been recorded); a report that was already persisted must still go
    out with the content its sequence already stands for.
    """
    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    queued_view = {**_NATIVE_VIEW, "settlementSeq": 10}
    harness = _FakeHarness()
    harness.client = _ViewClient(queued_view)
    harness.notifications = _dispatch_notifications()[:1]
    monkeypatch.setenv("DSH_DELIVERY_RECOVERY_ATTEMPTS", "0")
    first_started = threading.Event()
    fail_first = threading.Event()

    class _Unavailable:
        def post(self, url, payload, timeout):
            first_started.set()
            assert fail_first.wait(5)
            raise OSError("not available")

    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path))
    service = HarnessService(
        config, harness_factory=lambda _: harness, event_callback=_Unavailable()
    )
    harness.gate.clear()
    run_id = service.start_run(
        {
            "instruction": "do not refetch",
            "session_id": "root-native",
            "event_url": "http://a.invalid/v1/events",
        }
    )
    assert first_started.wait(2)
    harness.gate.set()
    _wait_for(
        lambda: service.run_state(run_id)["status"] == "completed", "the original run"
    )
    fail_first.set()
    _wait_for(
        lambda: service.run_state(run_id)["delivery_state"]["events"] == "failed",
        "the failed delivery",
    )
    service.close()
    assert harness.client.calls == [("root-native", 9)]
    harness.client = _ViewClient({**_NATIVE_VIEW, "settlementSeq": 999})

    delivered: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        config, harness_factory=refuse_execution, event_callback=_Events()
    )
    recovered._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: any(e["event"]["type"] == "llm/dispatch" for e in delivered),
            "the recovered dispatch report",
        )
        report = next(e for e in delivered if e["event"]["type"] == "llm/dispatch")
        assert report["request_view"] == queued_view
        # Repeating a view is not a gap: no missing-view error may be recorded.
        state = recovered.run_state(run_id)
        assert "request_view" not in (state["delivery_state"].get("error") or "")
    finally:
        recovered.close()


def test_a_none_view_decision_survives_restart_and_is_not_refetched(
    tmp_path, monkeypatch
) -> None:
    """A recorded gap is a decision, not a cache miss to answer again later.

    The first attempt could not produce a view, so the report carries none and
    the state records that explicitly. A restarted service that has a runtime
    again must repeat that decision for the same dispatch instead of sending a
    different body the second time.
    """
    import json

    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RECOVERY_ATTEMPTS", "0")
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.001")
    harness = _FakeHarness()
    harness.client = _ViewClient(_NATIVE_VIEW, fail_times=99)
    harness.notifications = _dispatch_notifications()[:1]
    harness.gate.set()

    class _Unavailable:
        def post(self, url, payload, timeout):
            raise OSError("not available")

    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path))
    service = HarnessService(
        config, harness_factory=lambda _: harness, event_callback=_Unavailable()
    )
    run_id = service.start_run(
        {
            "instruction": "keep the missing decision",
            "session_id": "root-native",
            "event_url": "http://a.invalid/v1/events",
        }
    )
    _wait_for(
        lambda: service.run_state(run_id)["status"] == "completed", "the original run"
    )
    # The gap is decided by the sender when it reaches the dispatch, not by
    # the first failed delivery: run/start fails before that RPC otherwise.
    _wait_for(lambda: bool(harness.client.calls), "the request view RPC")
    _wait_for(
        lambda: ("root-native", 9) in service._runs[run_id].request_views,
        "the recorded gap",
    )
    assert harness.client.calls == [("root-native", 9)]
    service.close()
    record = json.loads(
        (tmp_path / "evaluation-runs" / run_id / "state.json").read_text()
    )
    assert record["request_views"] == [
        {"source_session_id": "root-native", "dispatch_seq": 9, "view_file": None},
    ]

    refetch = _ViewClient(_NATIVE_VIEW)
    later = _FakeHarness()
    later.client = refetch
    delivered: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        config, harness_factory=refuse_execution, event_callback=_Events()
    )
    recovered._await_recovery(timeout=30.0)
    try:
        run = recovered._runs[run_id]
        assert run.request_views == {("root-native", 9): None}
        _wait_for(
            lambda: any(e["event"]["type"] == "llm/dispatch" for e in delivered),
            "the recovered dispatch report",
        )
        report = next(e for e in delivered if e["event"]["type"] == "llm/dispatch")
        assert "request_view" not in report
        # A runtime being available again does not reopen a recorded decision.
        run.view_source = later
        recovered._attach_request_view(run, report)
        assert refetch.calls == []
        assert "request_view" not in report
    finally:
        recovered.close()


def test_an_error_turn_is_published_as_failed_with_its_evidence_kept() -> None:
    """A harness that returns normally is not a completed case when the turn failed.

    The runtime ends a turn with ``error`` and still reports idle, so the SDK
    returns a result instead of raising. The service must publish that as a
    failed run, name the reason, and keep the events and notifications the
    result already carried: the trace and the diagnostic are the evidence, not
    something the status change may discard.
    """
    failure_event = {
        "type": "turn/end",
        "seq": 3,
        "time": 3,
        "data": {
            "turn": 1,
            "reason": {"kind": "error", "error": {"code": "AUTH", "status": 401}},
        },
    }
    harness = _FakeHarness()
    harness.finish_reason = "error"
    harness.events = [
        {"type": "turn/start", "seq": 1, "time": 1, "data": {"turn": 1}},
        failure_event,
    ]
    harness.gate.set()
    reports: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            reports.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _: harness,
        event_callback=_Sink(),
        result_callback=_Sink(),
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "fail with a reason",
                "session_id": "error-turn",
                "event_url": "http://a.invalid/v1/events",
                "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
            }
        )
        _wait_for(
            lambda: service.run_state(run_id)["status"] != "running",
            "the run to settle",
        )
        state = service.run_state(run_id)
        assert state["status"] == "failed"
        assert "error" in state["error"]
        assert "AUTH" in state["error"] and "401" in state["error"]
        assert state["finish_reason"] == "error"
        full_state = service.run_state(run_id, include_events=True)
        assert full_state["events"] == harness.events
        assert full_state["notifications"]

        _wait_for(lambda: any(p.get("final") for p in reports), "the final report")
        _wait_for(lambda: any("status" in p for p in reports), "the result report")
        final = next(p for p in reports if p.get("final"))
        outcome = next(p for p in reports if "status" in p)
        assert final["event"]["data"]["status"] == "failed"
        assert final["event"]["data"]["finish_reason"] == "error"
        assert outcome["status"] == "failed"
        assert outcome["result"]["finish_reason"] == "error"
        assert outcome["result"]["final_response"] == "done"
    finally:
        service.close()


@pytest.mark.parametrize(
    "benchmark,answer,reason,expected",
    [
        ("longmemeval", "", "completed", "failed"),
        ("longmemevalv2", "  \n", "max-tokens", "failed"),
        ("membench", "", "completed", "failed"),
        ("longmemeval", "0", "completed", "completed"),
        ("longmemeval", "answer", "max-tokens", "completed"),
        ("terminalbench", "", "completed", "completed"),
        ("", "", "completed", "completed"),
    ],
)
def test_only_response_cases_require_final_text(
    benchmark, answer, reason, expected, monkeypatch,
) -> None:
    monkeypatch.setenv("DSH_MAX_TOKENS_AS_SUCCESS", "true")
    harness = _FakeHarness()
    harness.gate.set()
    harness.finish_reason = reason
    harness.events = [{"type": "assistant/message", "data": {"message": {
        "content": [{"type": "reasoning", "text": "not an answer"}],
    }}}] if not answer.strip() else []
    harness.final_response = answer
    reports = []

    class Sink:
        def post(self, url, payload, timeout):
            reports.append(payload)

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: harness, result_callback=Sink(),
    )
    try:
        rid = service.start_run({
            "instruction": "provide an answer", "session_id": "answer-session",
            "callback_url": "http://benchmark.invalid/jobs/case/backend-result",
            **({"benchmark": benchmark, "evaluation_id": "eval", "case_id": "case"} if benchmark else {}),
        })
        _wait_for(lambda: bool(reports), "the result callback")
        state = service.run_state(rid, include_events=True)
        assert state["status"] == expected
        assert state["finish_reason"] == reason and state["events"] == harness.events
        assert reports[0]["status"] == ("failed" if expected == "failed" else "succeeded")
        assert reports[0]["result"]["final_response"] == state["final_response"] == answer
        if expected == "failed":
            assert "final_response" in state["error"] == reports[0]["error"]
    finally:
        service.close()


def test_a_max_tokens_turn_follows_the_deployment_switch(monkeypatch) -> None:
    """The deployment's own mapping decides whether a capped turn counts.

    ``evaluation.patch.yml`` accepts ``max-tokens`` unless
    ``DSH_MAX_TOKENS_AS_SUCCESS`` is JSON ``false``; the service shares that
    environment with the runtime it starts. The finish reason stays visible in
    both outcomes, so a capped answer is never silently rewritten as complete.
    """

    def run_once(
        finish_reason: str, switch: str | None
    ) -> tuple[dict[str, Any], list[dict[str, Any]]]:
        if switch is None:
            monkeypatch.delenv("DSH_MAX_TOKENS_AS_SUCCESS", raising=False)
        else:
            monkeypatch.setenv("DSH_MAX_TOKENS_AS_SUCCESS", switch)
        harness = _FakeHarness()
        harness.finish_reason = finish_reason
        harness.gate.set()
        reports: list[dict[str, Any]] = []

        class _Sink:
            def post(self, url, payload, timeout):
                reports.extend(payload if isinstance(payload, list) else [payload])

        service = HarnessService(
            DeepSeekHarnessConfig(),
            harness_factory=lambda _: harness,
            result_callback=_Sink(),
        )
        try:
            run_id = service.start_run(
                {
                    "instruction": "hit the ceiling",
                    "session_id": "capped",
                    "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
                }
            )
            _wait_for(
                lambda: service.run_state(run_id)["status"] != "running",
                "the run to settle",
            )
            return service.run_state(run_id), reports
        finally:
            service.close()

    state, _reports = run_once("max-tokens", None)
    assert state["status"] == "completed"
    assert state["finish_reason"] == "max-tokens"

    state, _reports = run_once("max-tokens", "false")
    assert state["status"] == "failed"
    assert "max-tokens" in state["error"]
    assert state["finish_reason"] == "max-tokens"


def test_a_return_without_a_turn_end_is_not_published_as_completed() -> None:
    """A run that produced no ended turn has no outcome to call a success.

    ``finish_reason`` is ``None`` when the run interval held no ``turn/end``.
    Publishing that as completed would claim a verdict the runtime never
    produced, so it is a failed run naming the missing reason.
    """
    harness = _FakeHarness()
    harness.finish_reason = None
    harness.gate.set()
    service = _service(harness)
    try:
        run_id = service.start_run(
            {"instruction": "no turn end", "session_id": "silent"}
        )
        _wait_for(
            lambda: service.run_state(run_id)["status"] != "running",
            "the run to settle",
        )
        state = service.run_state(run_id)
        assert state["status"] == "failed"
        assert "turn ended with None" in state["error"]
        assert state["finish_reason"] is None
    finally:
        service.close()


def test_a_legacy_succeeded_state_with_an_error_finish_is_corrected_on_recovery(
    tmp_path,
) -> None:
    """A state written before the outcome followed the finish reason is repaired.

    The recorded run 77c40199… said ``terminal_status=succeeded`` while its
    result carried ``finish_reason=error``. Recovery re-reads the persisted
    result, publishes the truthful status, and keeps every recorded event.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "legacy-error-run"
    directory.mkdir(parents=True)
    failure = {
        "type": "turn/end",
        "seq": 3,
        "time": 3,
        "data": {
            "turn": 1,
            "reason": {"kind": "error", "error": {"code": "AUTH", "status": 401}},
        },
    }
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "legacy-error-run",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "http://b.invalid/jobs/one/backend-result",
                "event_url": "http://a.invalid/v1/events",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": "b",
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 2,
                "undelivered": [],
                "reports_closed": True,
                "event_delivery": "delivered",
                "result_delivery": "delivered",
                "result_report": None,
                "result": {
                    "final_response": "",
                    "finish_reason": "error",
                    "session_id": "legacy-session",
                    "events": [failure],
                    "notifications": [],
                },
                "error": None,
                "cancel_state": "none",
                "terminal_status": "succeeded",
                "done": True,
            }
        )
    )
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
        event_callback=_Sink(),
        result_callback=_Sink(),
    )
    recovered._await_recovery(timeout=30.0)
    try:
        state = recovered.run_state("legacy-error-run", include_events=True)
        assert state["status"] == "failed"
        assert "AUTH" in state["error"] and "401" in state["error"]
        assert state["finish_reason"] == "error"
        assert state["events"] == [failure]
        _wait_for(lambda: bool(delivered), "the corrected reports")
        outcome = next(p for p in delivered if "status" in p)
        assert outcome["status"] == "failed"
        assert outcome["result"]["finish_reason"] == "error"
    finally:
        recovered.close()


@pytest.mark.parametrize(
    "benchmark,reason,expected_error",
    [("b", "error", "AUTH"), ("longmemeval", "completed", "final_response")],
)
def test_a_pending_legacy_result_report_is_corrected_with_the_recovered_status(
    tmp_path, benchmark, reason, expected_error,
) -> None:
    """A queued result the evaluator never received is still a draft.

    The recorded state claimed ``succeeded`` and held a result report with the
    same status, but the turn failed or yielded no required answer. The report
    was never delivered. Recovery must publish the truthful status on that
    report instead of sending a success the turn never produced.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "legacy-pending-result"
    directory.mkdir(parents=True)
    failure = {
        "type": "turn/end",
        "seq": 3,
        "time": 3,
        "data": {
            "turn": 1,
            "reason": {"kind": "error", "error": {"code": "AUTH", "status": 401}},
        },
    }
    if reason == "completed":
        failure["data"]["reason"] = {"kind": "completed"}
    stored_result = {
        "final_response": "",
        "finish_reason": reason,
        "session_id": "legacy-session",
        "events": [failure],
        "notifications": [],
    }
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "legacy-pending-result",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "http://b.invalid/jobs/one/backend-result",
                "event_url": "http://a.invalid/v1/events",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": benchmark,
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 2,
                "undelivered": [],
                "reports_closed": True,
                "event_delivery": "delivered",
                "result_delivery": "failed",
                "result_report": {
                    "protocol_version": "2.0",
                    "run_id": "legacy-pending-result",
                    "request_id": "",
                    "evaluation_id": "eval",
                    "case_id": "case",
                    "model": "m",
                    "status": "succeeded",
                    "session_id": "legacy-session",
                    "task_id": "case",
                    "result": stored_result,
                    "error": None,
                },
                "result": stored_result,
                "error": None,
                "cancel_state": "none",
                "terminal_status": "succeeded",
                "done": True,
            }
        )
    )
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
        event_callback=_Sink(),
        result_callback=_Sink(),
    )
    recovered._await_recovery(timeout=30.0)
    try:
        assert recovered.run_state("legacy-pending-result")["status"] == "failed"
        _wait_for(lambda: bool(delivered), "the queued result report")
        outcome = next(p for p in delivered if "status" in p)
        assert outcome["status"] == "failed"
        assert expected_error in outcome["error"]
        if reason == "error":
            assert "AUTH" in outcome["error"] and "401" in outcome["error"]
        assert outcome["result"]["finish_reason"] == reason
        record = json.loads((directory / "state.json").read_text())
        assert record["terminal_status"] == "failed"
        assert record["result_report"] is None
        callback_file = directory / "records" / record["result_report_record"]["file"]
        assert json.loads(callback_file.read_text())["status"] == "failed"
        assert record["result"] is None and record["result_record"]["bytes"] > 0
        stored = json.loads(
            (directory / "records" / record["result_record"]["file"]).read_text()
        )
        assert stored["events"] == [failure]
    finally:
        recovered.close()


def test_a_pending_legacy_final_event_is_corrected_with_the_recovered_status(
    tmp_path,
) -> None:
    """A queued final event is a draft too, and must not claim a success.

    The same recorded state queued its ``run/end`` report with
    ``status=succeeded`` before it was ever delivered. Recovery corrects the
    terminal status, so the queued final event must carry the same failure;
    an evaluator reading only the event channel would otherwise be told the
    turn succeeded.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "legacy-pending-final"
    directory.mkdir(parents=True)
    failure = {
        "type": "turn/end",
        "seq": 3,
        "time": 3,
        "data": {
            "turn": 1,
            "reason": {"kind": "error", "error": {"code": "AUTH", "status": 401}},
        },
    }
    stored_result = {
        "final_response": "",
        "finish_reason": "error",
        "session_id": "legacy-session",
        "events": [failure],
        "notifications": [],
    }
    queued_final = {
        "protocol_version": "2.0",
        "evaluation_id": "eval",
        "case_id": "case",
        "model": "m",
        "harness": "APUS",
        "benchmark": "b",
        "dataset_version": "",
        "dataset_sha256": "",
        "question_type": "unknown",
        "source_session_id": "legacy-session:service",
        "root_session_id": "legacy-session",
        "seq": 1,
        "first_seq": 1,
        "final": True,
        "question": "old task",
        "run_user": "",
        "delivery_seq": 3,
        "event": {
            "type": "run/end",
            "seq": 1,
            "time": 4,
            "data": {
                "status": "succeeded",
                "finish_reason": "error",
                "final_response": "",
                "error": None,
            },
        },
    }
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "legacy-pending-final",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "",
                "event_url": "http://a.invalid/v1/events",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": "b",
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 3,
                "undelivered": [
                    {
                        "protocol_version": "2.0",
                        "evaluation_id": "eval",
                        "case_id": "case",
                        "model": "m",
                        "harness": "APUS",
                        "benchmark": "b",
                        "dataset_version": "",
                        "dataset_sha256": "",
                        "question_type": "unknown",
                        "source_session_id": "legacy-session",
                        "root_session_id": "legacy-session",
                        "seq": 1,
                        "first_seq": 1,
                        "final": False,
                        "question": "old task",
                        "run_user": "",
                        "delivery_seq": 2,
                        "event": {
                            "type": "turn/start",
                            "seq": 1,
                            "time": 2,
                            "data": {"turn": 1},
                        },
                    },
                    queued_final,
                ],
                "reports_closed": True,
                "event_delivery": "failed",
                "result_delivery": "delivered",
                "result_report": None,
                "result": stored_result,
                "error": None,
                "cancel_state": "none",
                "terminal_status": "succeeded",
                "done": True,
            }
        )
    )
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
        event_callback=_Sink(),
    )
    recovered._await_recovery(timeout=30.0)
    try:
        _wait_for(lambda: len(delivered) >= 2, "both queued events")
        # Only the terminal record carries an outcome; a source event keeps
        # its own body untouched.
        source = next(p for p in delivered if not p.get("final"))
        assert source["event"] == {
            "type": "turn/start",
            "seq": 1,
            "time": 2,
            "data": {"turn": 1},
        }
        assert source["delivery_seq"] == 2
        report = next(p for p in delivered if p.get("final"))
        assert report["event"]["data"]["status"] == "failed"
        assert "AUTH" in report["event"]["data"]["error"]
        assert report["delivery_seq"] == 3
        record = json.loads((directory / "state.json").read_text())
        assert record["terminal_status"] == "failed"
    finally:
        recovered.close()


def test_a_delivered_legacy_result_report_is_never_rewritten(tmp_path) -> None:
    """History stays history: a report the evaluator received is not resent or edited.

    Recovery still corrects the run's published status, because the run query
    is a live view. The result report that already reached the evaluator is
    the record of what it was told, so recovery leaves its bytes alone and
    does not open another result delivery.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "legacy-delivered-result"
    directory.mkdir(parents=True)
    delivered_report = {
        "protocol_version": "2.0",
        "run_id": "legacy-delivered-result",
        "request_id": "",
        "evaluation_id": "eval",
        "case_id": "case",
        "model": "m",
        "status": "succeeded",
        "session_id": "legacy-session",
        "task_id": "case",
        "result": {
            "final_response": "",
            "finish_reason": "error",
            "session_id": "legacy-session",
        },
        "error": None,
    }
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "legacy-delivered-result",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "http://b.invalid/jobs/one/backend-result",
                "event_url": "http://a.invalid/v1/events",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": "b",
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 2,
                "undelivered": [],
                "reports_closed": True,
                "event_delivery": "delivered",
                "result_delivery": "delivered",
                "result_report": delivered_report,
                "result": {
                    "final_response": "",
                    "finish_reason": "error",
                    "session_id": "legacy-session",
                    "events": [],
                    "notifications": [],
                },
                "error": None,
                "cancel_state": "none",
                "terminal_status": "succeeded",
                "done": True,
            }
        )
    )
    calls: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            calls.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
        result_callback=_Sink(),
    )
    recovered._await_recovery(timeout=30.0)
    try:
        state = recovered.run_state("legacy-delivered-result")
        assert state["status"] == "failed"
        assert state["error"]
        record = json.loads((directory / "state.json").read_text())
        assert record["terminal_status"] == "failed"
        assert record["result_delivery"] == "delivered"
        assert record["result_report"] is None
        callback_file = directory / "records" / record["result_report_record"]["file"]
        assert json.loads(callback_file.read_text()) == delivered_report
    finally:
        # Closing waits for any sender; nothing may have been posted at all.
        recovered.close()
    assert calls == []


def test_an_aborted_turn_is_a_failure_that_keeps_its_evidence() -> None:
    """A turn the runtime reports as ``aborted`` is not a completed case.

    Cancellation publishes ``cancelled``; an abort that reached the turn end
    without a cancel is a failed case. Its result stays available so the trace
    and diagnostic that explain it survive the status change.
    """
    harness = _FakeHarness()
    harness.finish_reason = "aborted"
    harness.events = [
        {
            "type": "turn/end",
            "seq": 2,
            "time": 2,
            "data": {"turn": 1, "reason": {"kind": "aborted"}},
        }
    ]
    harness.gate.set()
    service = _service(harness)
    try:
        run_id = service.start_run(
            {"instruction": "abort", "session_id": "aborted-turn"}
        )
        _wait_for(
            lambda: service.run_state(run_id)["status"] != "running",
            "the run to settle",
        )
        state = service.run_state(run_id)
        assert state["status"] == "failed"
        assert "aborted" in state["error"]
        assert state["finish_reason"] == "aborted"
        assert service.run_state(run_id, include_events=True)["events"] == harness.events
    finally:
        service.close()


def test_store_failure_is_reported_as_a_gap_not_as_persistence(
    tmp_path, monkeypatch
) -> None:
    """A failed save must stay visible as missing evidence.

    The run keeps executing after a write failure, so its in-memory state is
    newer than anything on disk. The service must name the storage gap in the
    delivery state, and the file it left behind must still say the run was not
    done: restoring that file must not be read later as a finished run.
    """
    import json

    harness = _FakeHarness()
    harness.gate.set()
    accepted: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            accepted.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _: harness,
        event_callback=_Sink(),
    )
    original = service._persist_run
    calls = {"count": 0}

    def fail_after_the_first_write(run):
        calls["count"] += 1
        if calls["count"] == 1:
            original(run)
            return
        raise OSError("disk full")

    monkeypatch.setattr(service, "_persist_run", fail_after_the_first_write)
    try:
        run_id = service.start_run(
            {
                "instruction": "run",
                "session_id": "store-failure",
                "event_url": "http://a.invalid/v1/events",
            }
        )
        _wait_for(
            lambda: service.run_state(run_id)["status"] == "completed",
            "the run to settle",
        )
        state = service.run_state(run_id)
        assert "report storage failed" in state["delivery_state"]["error"]
        assert "OSError" in state["delivery_state"]["error"]
        record = json.loads(
            (tmp_path / "evaluation-runs" / run_id / "state.json").read_text()
        )
        assert record["done"] is False
        assert record["terminal_status"] is None
    finally:
        service.close()


def test_a_state_already_corrected_to_failed_still_fixes_its_queued_drafts(
    tmp_path,
) -> None:
    """Recovery is repeatable: a second restart must finish the same repair.

    An earlier build corrected ``terminal_status`` to ``failed`` and persisted
    that, but left the queued result report and final event at ``succeeded``.
    Restarting with this build must correct those drafts too; otherwise the
    evaluator is told failure in the run query and success on its callbacks.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "legacy-twice"
    directory.mkdir(parents=True)
    failure = {
        "type": "turn/end",
        "seq": 3,
        "time": 3,
        "data": {
            "turn": 1,
            "reason": {"kind": "error", "error": {"code": "AUTH", "status": 401}},
        },
    }
    stored_result = {
        "final_response": "",
        "finish_reason": "error",
        "session_id": "legacy-session",
        "events": [failure],
        "notifications": [],
    }
    queued_final = {
        "protocol_version": "2.0",
        "evaluation_id": "eval",
        "case_id": "case",
        "model": "m",
        "harness": "APUS",
        "benchmark": "b",
        "dataset_version": "",
        "dataset_sha256": "",
        "question_type": "unknown",
        "source_session_id": "legacy-session:service",
        "root_session_id": "legacy-session",
        "seq": 1,
        "first_seq": 1,
        "final": True,
        "question": "old task",
        "run_user": "",
        "delivery_seq": 2,
        "event": {
            "type": "run/end",
            "seq": 1,
            "time": 4,
            "data": {
                "status": "succeeded",
                "finish_reason": "error",
                "final_response": "",
                "error": None,
            },
        },
    }
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "legacy-twice",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "http://b.invalid/jobs/one/backend-result",
                "event_url": "http://a.invalid/v1/events",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": "b",
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 2,
                "undelivered": [queued_final],
                "reports_closed": True,
                "event_delivery": "failed",
                "result_delivery": "failed",
                "result_report": {
                    "protocol_version": "2.0",
                    "run_id": "legacy-twice",
                    "request_id": "",
                    "evaluation_id": "eval",
                    "case_id": "case",
                    "model": "m",
                    "status": "succeeded",
                    "session_id": "legacy-session",
                    "task_id": "case",
                    "result": dict(stored_result),
                    "error": None,
                },
                "result": stored_result,
                "error": "turn ended with 'error': AUTH 401",
                "cancel_state": "none",
                "terminal_status": "failed",
                "done": True,
            }
        )
    )
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
        event_callback=_Sink(),
        result_callback=_Sink(),
    )
    recovered._await_recovery(timeout=30.0)
    try:
        _wait_for(lambda: len(delivered) >= 2, "both queued drafts")
        outcome = next(p for p in delivered if "status" in p)
        final = next(p for p in delivered if p.get("final"))
        assert outcome["status"] == "failed"
        assert "AUTH" in outcome["error"]
        assert final["event"]["data"]["status"] == "failed"
        assert final["delivery_seq"] == 2
    finally:
        recovered.close()


def test_a_recovered_cancelled_run_is_not_rewritten_as_failed(tmp_path) -> None:
    """A confirmed cancellation keeps ``cancelled``; only turn outcomes are mapped."""
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "legacy-cancelled"
    directory.mkdir(parents=True)
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "legacy-cancelled",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "",
                "event_url": "",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": "b",
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 1,
                "undelivered": [],
                "reports_closed": True,
                "event_delivery": "delivered",
                "result_delivery": "idle",
                "result_report": None,
                "result": {
                    "final_response": "",
                    "finish_reason": "aborted",
                    "session_id": "legacy-session",
                    "events": [],
                    "notifications": [],
                },
                "error": None,
                "cancel_state": "cancelled",
                "terminal_status": "cancelled",
                "done": True,
            }
        )
    )

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
    )
    recovered._await_recovery(timeout=30.0)
    try:
        assert recovered.run_state("legacy-cancelled")["status"] == "cancelled"
        record = json.loads((directory / "state.json").read_text())
        assert record["terminal_status"] == "cancelled"
    finally:
        recovered.close()


def test_a_recovered_in_flight_cancellation_is_not_turned_into_a_turn_failure(
    tmp_path,
) -> None:
    """A state caught mid-cancellation keeps its own status.

    The turn end says ``aborted``, which would map to a failed case, but the
    run is still cancelling: rewriting the status on disk while the run query
    says ``cancelling`` publishes two different answers for one run.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "stuck-cancelling"
    directory.mkdir(parents=True)
    (directory / "state.json").write_text(
        json.dumps(
            {
                "protocol_version": "2.0",
                "run_id": "stuck-cancelling",
                "task_id": "case",
                "session_id": "legacy-session",
                "instruction": "old task",
                "callback_url": "",
                "event_url": "",
                "request_id": "",
                "request_digest": "",
                "evaluation_id": "eval",
                "case_id": "case",
                "run_user": "",
                "cwd": "",
                "agent_preset": "",
                "model": "m",
                "benchmark": "b",
                "question_type": "unknown",
                "dataset_version": "",
                "dataset_sha256": "",
                "reported": 1,
                "undelivered": [],
                "reports_closed": True,
                "event_delivery": "delivered",
                "result_delivery": "idle",
                "result_report": None,
                "result": {
                    "final_response": "",
                    "finish_reason": "aborted",
                    "session_id": "legacy-session",
                    "events": [],
                    "notifications": [],
                },
                "error": None,
                "cancel_state": "cancelling",
                "terminal_status": "cancelled",
                "done": True,
            }
        )
    )

    def refuse_execution(_):
        raise AssertionError("recovery must not start a harness")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
    )
    recovered._await_recovery(timeout=30.0)
    try:
        assert recovered.run_state("stuck-cancelling")["status"] == "cancelling"
        record = json.loads((directory / "state.json").read_text())
        # Whatever the query says must match what is written down.
        assert record["terminal_status"] == "cancelled"
    finally:
        recovered.close()


_RUNTIME_SCRIPT = """
import json, sys
VIEW = {
    "sessionId": "s", "dispatchSeq": 10, "prefixEnd": 9, "turn": 1, "step": 1,
    "header": {"config": {"provider": "p", "model": "m", "maxTokens": 321}},
    "messages": [{"role": "user", "content": [{"type": "text", "text": "over the wire"}]}],
    "toolHistory": {"tools": [], "updates": []},
    "settlementSeq": 11, "projectionTypes": ["image/offload"],
}

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

for line in sys.stdin:
    msg = json.loads(line)
    method, rid = msg.get("method"), msg.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {
            "serverInfo": {"name": "fake-runtime", "version": "0"},
            "capabilities": ["request-view/dispatch-v1"],
        }})
    elif method == "session/prompt":
        send({"jsonrpc": "2.0", "id": rid, "result": {"messageId": "m1"}})
        send({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "s", "event": {
            "type": "agent/inbox/spliced", "seq": 1, "time": 1,
            "data": {"inserted": [{"id": "m1"}]}}}})
        send({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "s", "event": {
            "type": "llm/dispatch", "seq": 10, "time": 2,
            "data": {"sessionId": "s", "prefixEnd": 9, "turn": 1, "step": 1}}}})
        send({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "s", "event": {
            "type": "assistant/message", "seq": 11, "time": 3,
            "data": {"turn": 1, "step": 1, "message": {
                "role": "assistant", "id": "a1", "source": {"kind": "model"},
                "content": [{"type": "text", "text": "ok"}]}}}}})
        send({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "s", "event": {
            "type": "llm/dispatch-settled", "seq": 12, "time": 4,
            "data": {"sessionId": "s", "dispatchSeq": 10, "settlementSeq": 11}}}})
        send({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "s", "event": {
            "type": "turn/end", "seq": 13, "time": 5,
            "data": {"turn": 1, "reason": {"kind": "completed"}}}}})
        send({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "s", "status": "idle"}})
    elif method == "session/request-view":
        params = msg.get("params") or {}
        send({"jsonrpc": "2.0", "id": rid, "result": {
            **VIEW, "sessionId": params.get("sessionId", "s"),
            "dispatchSeq": params.get("dispatchSeq", 10)}})
    elif method == "shutdown":
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
        break
"""


@pytest.mark.parametrize("variant", ["paired", "wrong-prefix", "history-replay", "unknown-budget"])
def test_the_view_arrives_over_the_runtime_wire_not_a_stand_in(tmp_path, variant: str) -> None:
    """The sidecar is fetched through the SDK's own JSON-RPC client.

    A stubbed client would prove the sender-thread placement and nothing about
    the real seam: method name, params, envelope validation, and the refusal
    path all live in the client. This runtime answers over stdio instead.
    """
    home = tmp_path / "home"
    home.mkdir()
    script = tmp_path / "fake_runtime.py"
    runtime = _RUNTIME_SCRIPT
    if variant == "wrong-prefix":
        runtime = runtime.replace('"prefixEnd": 9', '"prefixEnd": 8', 1)
    elif variant == "history-replay":
        runtime = runtime.replace(
            '"params": {"sessionId": "s", "event": {\n            "type": "llm/dispatch",',
            '"params": {"sessionId": "s", "sourcePhase": "history_replay", "event": {\n            "type": "llm/dispatch",',
        )
    elif variant == "unknown-budget":
        runtime = runtime.replace(', "maxTokens": 321', '', 1)
    script.write_text(f"#!{sys.executable}\n{runtime}", encoding="utf-8")
    script.chmod(0o755)
    reports: list[dict[str, Any]] = []

    class _Events:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            reports.extend(payload if isinstance(payload, list) else [payload])

    config = DeepSeekHarnessConfig(
        dsh_bin=str(script),
        dsh_home=str(home),
        cwd=str(tmp_path),
        env={},
    )
    service = HarnessService(config, event_callback=_Events())
    try:
        service.start_run(
            {
                "instruction": "do it",
                "session_id": "s",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(
            lambda: any(r["event"]["type"] == "llm/dispatch" for r in reports),
            "the dispatch report over the real wire",
        )
        _wait_for(
            lambda: any(r["event"]["type"] == "llm/dispatch-settled" for r in reports),
            "the settled report over the real wire",
        )
        dispatch = next(r for r in reports if r["event"]["type"] == "llm/dispatch")
        settled = next(
            r for r in reports if r["event"]["type"] == "llm/dispatch-settled"
        )
        assert (
            dispatch["request_view"]["messages"][0]["content"][0]["text"]
            == "over the wire"
        )
        assert dispatch["request_view"]["projectionTypes"] == ["image/offload"]
        assert settled["request_view"]["dispatchSeq"] == 10
        _wait_for(lambda: any(r["event"]["type"] == "run/end" for r in reports), "the final run report")
        final = next(r["event"]["data"] for r in reports if r["event"]["type"] == "run/end")
        if variant == "history-replay":
            assert dispatch["source_phase"] == "history_replay"
        assert final.get("modelDispatch") == ({
            "status": "verified", "sessionId": "s", "dispatchSeq": 10,
            "provider": "p", "model": "m", "outputBudget": 321 if variant == "paired" else None,
        } if variant in {"paired", "unknown-budget"} else {"status": "unverified"})
    finally:
        service.close()


def test_two_sessions_with_the_same_dispatch_seq_keep_their_own_views() -> None:
    """Dispatch seqs are per session; a parent and a child both open at seq 10.

    A cache keyed by seq alone would hand the child the root's request view,
    which is a different model call. The view a report carries must belong to
    the session that report names.
    """
    root_view = {
        **_NATIVE_VIEW,
        "sessionId": "root-native",
        "dispatchSeq": 10,
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "root call"}]}
        ],
    }
    child_view = {
        **_NATIVE_VIEW,
        "sessionId": "child-native",
        "dispatchSeq": 10,
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": "child call"}]}
        ],
    }

    class _TwoViewClient:
        calls: list[tuple[str, int]] = []

        def session_request_view(
            self, session_id: str, dispatch_seq: int
        ) -> dict[str, Any]:
            type(self).calls.append((session_id, dispatch_seq))
            return dict(root_view if session_id == "root-native" else child_view)

    harness = _FakeHarness()
    harness.client = _TwoViewClient()
    harness.notifications = [
        Notification(
            method="session.event",
            payload={
                "sessionId": "root-native",
                "event": {
                    "type": "llm/dispatch",
                    "seq": 10,
                    "time": 1,
                    "data": {
                        "sessionId": "root-native",
                        "prefixEnd": 9,
                        "turn": 1,
                        "step": 1,
                    },
                },
            },
        ),
        Notification(
            method="session.event",
            payload={
                "sessionId": "child-native",
                "event": {
                    "type": "llm/dispatch",
                    "seq": 10,
                    "time": 2,
                    "data": {
                        "sessionId": "child-native",
                        "prefixEnd": 9,
                        "turn": 1,
                        "step": 1,
                    },
                },
            },
        ),
    ]
    harness.gate.set()
    events: list[dict[str, Any]] = []
    service = _collecting_service(harness, events)
    try:
        service.start_run(
            {
                "instruction": "delegate",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(lambda: len(events) >= 2, "both dispatch reports")
        by_session = {e["source_session_id"]: e for e in events if not e.get("final")}
        assert (
            by_session["root-native"]["request_view"]["messages"][0]["content"][0][
                "text"
            ]
            == "root call"
        )
        assert (
            by_session["child-native"]["request_view"]["messages"][0]["content"][0][
                "text"
            ]
            == "child call"
        )
        assert sorted(_TwoViewClient.calls) == [
            ("child-native", 10),
            ("root-native", 10),
        ]
    finally:
        service.close()


class _ProgressHarness(_FakeHarness):
    """Keep a prompt open while the test supplies SDK notifications."""

    def run(self, instruction: str, **kwargs: Any) -> RunResult:
        self.notify = kwargs["on_notification"]
        kwargs.pop("monitor_context", None)
        return super().run(instruction, **kwargs)


@pytest.mark.parametrize("mode", ["native", "native-no-sink", "no-receiver", "python"])
def test_session_progress_is_independent_of_event_delivery(tmp_path, monkeypatch, mode) -> None:
    from unittest.mock import Mock

    from deepseek_harness import service as module

    harness = _ProgressHarness()
    if mode.startswith("native"):
        harness.capabilities = ["session-monitor-v1"]
    sink = Mock()
    sink.post.return_value = None
    monkeypatch.setenv("DSH_RUN_EXECUTING_STUCK_SEC", "3600")
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness,
        event_callback=sink if mode in ("native", "python") else None,
        api_token="test-token",
    )
    task = {"instruction": "work", "session_id": "root"}
    if mode != "no-receiver":
        task["event_url"] = "http://monitor.invalid/v1/events"
    try:
        run_id = service.start_run(task)
        _wait_for(harness.started_gate.is_set, "the live prompt")
        clock = Mock(wraps=time)
        clock.monotonic.return_value = time.monotonic() + 4389
        monkeypatch.setattr(module, "time", clock)
        assert service.run_progress(run_id)["stuck"] is True
        harness.notify(_human_event("root", {"type": "step/end", "seq": 384, "data": {}}))
        progress = service.run_state(run_id)["progress"]
        assert progress["stuck"] is False
        assert progress["last_event_seq"] == 384
        assert progress["last_progress_seconds"] == 0
        assert progress["accepted_seconds"] >= 4389
        assert service.readiness()[1]["runs"]["stuck"] == []
        clock.monotonic.return_value += 3600
        assert service.run_state(run_id)["progress"]["stuck"] is True
        assert service.readiness()[1]["runs"]["stuck"] == [run_id]
        if mode != "python":
            sink.post.assert_not_called()
    finally:
        harness.gate.set()
        service.close()


def test_only_advancing_events_of_this_session_tree_refresh_progress(tmp_path, monkeypatch) -> None:
    from unittest.mock import Mock

    from deepseek_harness import service as module

    harness = _ProgressHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness,
    )
    try:
        run_id = service.start_run({"instruction": "work", "session_id": "root"})
        _wait_for(harness.started_gate.is_set, "the live prompt")
        clock = Mock(wraps=time)
        clock.monotonic.return_value = time.monotonic()
        monkeypatch.setattr(module, "time", clock)

        def emit(source, seq):
            harness.notify(_human_event(source, {"type": "step/start", "seq": seq, "data": {}}))

        emit("root", 9)
        clock.monotonic.return_value += 3601
        for source, seq in (("root", 9), ("root", 8), ("other", 10), ("root", True)):
            emit(source, seq)
            assert service.run_progress(run_id)["stuck"] is True
        harness.notify(Notification(method="session.status", payload={"sessionId": "root", "status": "running"}))
        assert service.run_progress(run_id)["stuck"] is True
        harness.notify(Notification(method="subagent.started", payload={
            "parentSessionId": "root", "childSessionId": "child",
        }))
        emit("child", 0)
        progress = service.run_progress(run_id)
        assert progress["last_event_seq"] == 0 and not progress["stuck"]
        clock.monotonic.return_value += 3601
        emit("root", 9)
        emit("child", 0)
        assert service.run_progress(run_id)["stuck"] is True
        emit("root", 10)
        assert not service.run_progress(run_id)["stuck"]
    finally:
        harness.gate.set()
        service.close()


def test_a_running_run_reports_its_stage_and_last_progress() -> None:
    """`running` alone cannot separate a slow call from one that stopped."""
    harness = _FakeHarness()
    service = _service(harness)
    run_id = service.start_run({"instruction": "work", "session_id": "tracked"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to reach the harness")

    progress = service.run_state(run_id)["progress"]
    assert progress["stage"] == "executing"
    assert progress["finished"] is False
    assert progress["stuck"] is False
    assert progress["last_progress_seconds"] >= 0

    harness.gate.set()
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")
    finished = service.run_state(run_id)["progress"]
    assert finished["finished"] is True
    assert finished["stuck"] is False
    assert finished["stuck_after_seconds"] is None


def test_a_run_that_stops_moving_is_reported_stuck_without_touching_the_process(
    monkeypatch,
) -> None:
    """A stuck run is a run, not an idle runtime; only it gets reported."""
    monkeypatch.setenv("DSH_RUN_EXECUTING_STUCK_SEC", "60")
    harness = _FakeHarness()
    service = _service(harness)
    run_id = service.start_run({"instruction": "work", "session_id": "frozen"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to reach the harness")

    fresh = service.run_progress(run_id)
    assert fresh["stuck"] is False

    later = service.run_progress(run_id, now=time.monotonic() + 61)
    assert later["stuck"] is True
    assert later["stuck_after_seconds"] == 60
    # Reporting is not a termination: the run keeps its own state.
    assert service.run_state(run_id)["status"] == "running"


def test_a_quiet_runtime_with_no_run_is_never_reported_as_stuck(monkeypatch) -> None:
    """An idle process waiting for work is the design, not a fault."""
    monkeypatch.setenv("DSH_RUN_STUCK_SEC", "1")
    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    run_id = service.start_run({"instruction": "quick"})
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")

    time.sleep(0.02)
    state = service.runtime_states()[0]
    assert state["idle_seconds"] >= 0
    assert "stuck" not in state
    ready, report = service.readiness()
    assert report["runs"]["stuck"] == []


def test_readiness_names_what_would_prevent_a_run_from_completing() -> None:
    """A service can answer /healthz and still be unable to finish a run."""
    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    # _service builds without a token or a run store, which is exactly the
    # deployment mistake this check exists for.
    ready, report = service.readiness()

    assert ready is False
    assert report["status"] == "not-ready"
    assert any("authentication" in problem for problem in report["problems"])
    assert any("run store" in problem for problem in report["problems"])
    assert report["protocol_version"] == "2.0"


def test_readiness_is_true_when_authentication_and_the_run_store_are_configured(
    tmp_path,
) -> None:
    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        api_token="configured-token",
    )
    ready, report = service.readiness()

    assert ready is True
    assert report["status"] == "ready"
    assert report["problems"] == []


def test_harness_service_releases_a_session_after_its_last_concurrent_run(monkeypatch) -> None:
    monkeypatch.setenv("DSH_RELEASE_SESSION_AFTER_RUN", "true")
    harness = _FakeHarness()
    harness.capabilities = [SESSION_RELEASE_CAPABILITY]
    releases: list[str] = []
    harness.release_session = releases.append
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
    )
    first = service.start_run({"instruction": "first", "session_id": "same"})
    second = service.start_run({"instruction": "second", "session_id": "same"})
    _wait_for(lambda: len(harness.prompts) == 2, "both session runs to reach the shared runtime")
    assert releases == []

    harness.gate.set()
    try:
        _wait_for(lambda: service.run_state(first)["session_release"] == "released", "the one session release")
        _wait_for(lambda: service.run_state(second)["status"] == "completed", "the second run")
        assert releases == ["same"]
        assert service.run_state(first)["status"] == "completed"
        assert service.run_state(second)["session_release"] == "released"
    finally:
        service.close()


def test_auto_release_requires_the_runtime_persistence_capability() -> None:
    harness = _FakeHarness()
    harness.gate.set()
    releases: list[str] = []
    harness.release_session = releases.append
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        release_sessions_after_run=True,
    )
    run_id = service.start_run({"instruction": "work", "session_id": "no-persistence"})
    try:
        _wait_for(lambda: service.run_state(run_id)["status"] == "failed", "explicit capability refusal")
        state = service.run_state(run_id)
        assert "does not advertise session-release/v1" in state["error"]
        assert releases == []
    finally:
        service.close()


def test_release_failure_does_not_rewrite_the_completed_run() -> None:
    harness = _FakeHarness()
    harness.gate.set()
    harness.capabilities = [SESSION_RELEASE_CAPABILITY]

    def refuse_release(_session_id: str) -> None:
        raise OSError("durable readback failed")

    harness.release_session = refuse_release
    service = HarnessService(
        DeepSeekHarnessConfig(),
        harness_factory=lambda _config: harness,
        release_sessions_after_run=True,
    )
    run_id = service.start_run({"instruction": "work", "session_id": "release-fails"})
    try:
        _wait_for(lambda: service.run_state(run_id)["session_release"] == "failed", "release failure status")
        state = service.run_state(run_id)
        assert state["status"] == "completed"
        assert state["final_response"] == "done"
        assert "durable readback failed" in state["session_release_error"]
    finally:
        service.close()


def test_next_run_replaces_an_exited_runtime_without_replaying_the_old_run() -> None:
    first = _FakeHarness()
    first.pid = 4242
    second = _FakeHarness()
    second.pid = 4243
    second.gate.set()
    created = []

    def factory(_config):
        harness = first if not created else second
        created.append(harness)
        return harness

    service = HarnessService(DeepSeekHarnessConfig(), harness_factory=factory)
    first_run = None
    try:
        first_run = service.start_run({"instruction": "old", "session_id": "old-session"})
        _wait_for(lambda: len(first.prompts) == 1, "the old run to reach its runtime")
        first.pid = None
        first.fail_with = TransportClosedError(
            "Failed to write to APUS Reflex Harness runtime\nexit code: -6\nJavaScript heap out of memory"
        )

        second_run = service.start_run({"instruction": "new", "session_id": "new-session"})
        first.gate.set()

        _wait_for(lambda: service.run_state(first_run)["status"] == "failed", "the old failure")
        _wait_for(lambda: service.run_state(second_run)["status"] == "completed", "the new run")
        assert created == [first, second]
        assert first.prompts == [("old", "old-session")]
        assert second.prompts == [("new", "new-session")]
        assert "JavaScript heap out of memory" in service.run_state(first_run)["error"]
    finally:
        first.gate.set()
        if first_run is not None:
            _wait_for(lambda: service.run_state(first_run)["status"] == "failed", "old run cleanup")
        service.close()


def test_next_run_replaces_a_runtime_with_a_closed_transport() -> None:
    first = _FakeHarness()
    first.pid = 4242
    first.is_alive = True
    second = _FakeHarness()
    second.pid = 4243
    second.is_alive = True
    second.gate.set()
    created = []

    def factory(_config):
        harness = first if not created else second
        created.append(harness)
        return harness

    service = HarnessService(DeepSeekHarnessConfig(), harness_factory=factory)
    first_run = service.start_run({"instruction": "old", "session_id": "old-session"})
    _wait_for(lambda: len(first.prompts) == 1, "the old run to reach its runtime")
    first.is_alive = False
    first.fail_with = TransportClosedError("APUS Reflex Harness runtime stdout closed")
    first.gate.set()
    try:
        second_run = service.start_run({"instruction": "new", "session_id": "new-session"})
        _wait_for(lambda: service.run_state(first_run)["status"] == "failed", "the old failure")
        _wait_for(lambda: service.run_state(second_run)["status"] == "completed", "the new run")
        assert created == [first, second]
        assert first.prompts == [("old", "old-session")]
        assert second.prompts == [("new", "new-session")]
    finally:
        first.gate.set()
        service.close()


def test_concurrent_runs_after_runtime_death_create_one_replacement() -> None:
    first = _FakeHarness()
    first.pid = 4242
    second = _FakeHarness()
    second.pid = 4243
    second.gate.set()
    created = []
    created_lock = threading.Lock()

    def factory(_config):
        with created_lock:
            harness = first if not created else second
            created.append(harness)
            return harness

    service = HarnessService(DeepSeekHarnessConfig(), harness_factory=factory)
    first_run = service.start_run({"instruction": "old", "session_id": "old-session"})
    _wait_for(lambda: len(first.prompts) == 1, "the old run to reach its runtime")
    first.pid = None
    first.fail_with = TransportClosedError("runtime exited")
    first.gate.set()
    run_ids: list[str] = []
    run_ids_lock = threading.Lock()

    def submit(index: int) -> None:
        run_id = service.start_run({"instruction": f"new-{index}", "session_id": f"new-{index}"})
        with run_ids_lock:
            run_ids.append(run_id)

    submitters = [threading.Thread(target=submit, args=(index,)) for index in range(8)]
    try:
        for thread in submitters:
            thread.start()
        for thread in submitters:
            thread.join(timeout=3)
        assert all(not thread.is_alive() for thread in submitters)
        _wait_for(lambda: all(service.run_state(run_id)["status"] == "completed" for run_id in run_ids), "replacement runs")
        _wait_for(lambda: service.run_state(first_run)["status"] == "failed", "the old run failure")
        assert len(created) == 2
        assert len(first.prompts) == 1
        assert len(second.prompts) == 8
    finally:
        first.gate.set()
        service.close()


def test_a_route_with_a_run_and_no_live_runtime_makes_the_service_not_ready() -> None:
    """A dead runtime is invisible until the next run fails at its first message."""
    harness = _FakeHarness()  # blocks until released; has no pid
    service = _service(harness)
    run_id = service.start_run({"instruction": "work", "session_id": "orphaned"})
    _wait_for(lambda: len(harness.prompts) == 1, "the run to reach the harness")

    ready, report = service.readiness()
    assert ready is False
    assert any("no live runtime" in problem for problem in report["problems"])

    harness.gate.set()
    _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")


def _serve(service: HarnessService, path: str) -> tuple[int, dict[str, Any]]:
    """GET one route and return its status code and decoded body."""
    import json
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        try:
            with urllib.request.urlopen(
                f"http://127.0.0.1:{server.server_port}{path}",
                timeout=2,
            ) as response:
                return response.status, json.load(response)
        except urllib.error.HTTPError as error:
            return error.code, json.load(error)
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_healthz_stays_a_liveness_answer_even_when_the_service_is_not_ready(
    tmp_path,
) -> None:
    """The container must not be restarted for a configuration fault.

    A missing credential is fixed by correcting the deployment, not by killing
    and restarting the process, so liveness and readiness answer differently.
    """
    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)  # no token, no run store

    live_status, live = _serve(service, "/healthz")
    ready_status, ready = _serve(service, "/readyz")

    assert live_status == 200
    assert live == {"status": "ok", "protocol_version": "2.0"}
    assert ready_status == 503
    assert ready["status"] == "not-ready"
    assert ready["problems"]


def test_readyz_is_200_when_the_service_can_actually_complete_a_run(tmp_path) -> None:
    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        api_token="configured-token",
    )

    status, body = _serve(service, "/readyz")

    assert status == 200
    assert body["status"] == "ready"
    assert body["runtimes"] == []
    assert body["runs"] == {"unfinished": 0, "stuck": []}


class _IterationGuardDict(dict):
    """A run's ``request_views`` that fails if a writer mutates it mid-iteration.

    ``sorted(items())`` reads the dict lazily, so a writer that does not hold
    the run's condition can add a key between two yielded items. This records
    that window and raises the same failure CPython raises when a dict changes
    size during iteration, in a controlled and deterministic way.
    """

    def __init__(self, initial: dict[Any, Any]) -> None:
        super().__init__(initial)
        self.block_after_first = threading.Event()
        self.reader_parked = threading.Event()
        self.reader_resume = threading.Event()
        self.violations = 0

    def items(self):
        first = True
        for pair in super().items():
            yield pair
            if first:
                first = False
                if self.block_after_first.is_set():
                    self.reader_parked.set()
                    self.reader_resume.wait(timeout=5)

    def __setitem__(self, key, value):
        if self.reader_parked.is_set() and not self.reader_resume.is_set():
            self.violations += 1
            # 受控复刻 CPython 的 "dictionary changed size during iteration"。
            raise AssertionError("request_views mutated during iteration")
        super().__setitem__(key, value)


def test_persisting_a_run_does_not_iterate_request_views_while_a_dispatch_writes(
    tmp_path,
) -> None:
    """Persisting a run and attaching a view must not use request_views together.

    The persistence thread iterates the mapping under ``delivery_condition``;
    the event sender adds the dispatch decision on its own thread. The sender
    must wait for that iteration to finish instead of writing into it.
    """
    rpc_started = threading.Event()
    rpc_release = threading.Event()

    class _GatedViewClient:
        def __init__(self) -> None:
            self.calls: list[tuple[str, int]] = []

        def session_request_view(
            self, session_id: str, dispatch_seq: int
        ) -> dict[str, Any]:
            self.calls.append((session_id, dispatch_seq))
            rpc_started.set()
            assert rpc_release.wait(timeout=5)
            return {
                **_NATIVE_VIEW,
                "sessionId": session_id,
                "dispatchSeq": dispatch_seq,
            }

    class _Harness(_FakeHarness):
        def __init__(self) -> None:
            super().__init__()
            self.go = threading.Event()
            self.turn_release = threading.Event()

        def run(
            self,
            instruction,
            *,
            session_id=None,
            before_deliver=None,
            on_notification=None,
            cwd=None,
            agent_preset=None,
        ):
            if before_deliver is not None:
                before_deliver()
            self.prompts.append((instruction, session_id or ""))
            assert self.go.wait(timeout=5)
            if on_notification is not None:
                on_notification(_dispatch_notifications()[0])
            self.turn_release.wait(timeout=5)
            return _FakeResult("done", "completed", session_id or "", [], [])

    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    harness = _Harness()
    harness.client = _GatedViewClient()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=_Sink(),
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "race",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        run = service._runs[run_id]
        _wait_for(lambda: bool(harness.prompts), "the run to reach the harness")
        # A wide mapping makes the persistence iteration long enough for the
        # sender's write to land in it; the dispatch key itself is not present.
        run.request_views = _IterationGuardDict(
            {("prefill", index): None for index in range(64)}
        )
        harness.go.set()
        _wait_for(rpc_started.is_set, "the sender to reach the request view RPC")

        run.request_views.block_after_first.set()
        reader = threading.Thread(target=service._persist_run, args=(run,), daemon=True)
        reader.start()
        _wait_for(
            run.request_views.reader_parked.is_set, "the persistence reader to park"
        )
        rpc_release.set()
        # 写方要么已经越权写入，要么阻塞在锁上等待迭代结束。
        time.sleep(0.05)
        run.request_views.reader_resume.set()
        reader.join(timeout=5)
        assert not reader.is_alive()
        assert run.request_views.violations == 0, (
            "request_views was written during iteration"
        )
        _wait_for(
            lambda: any(e["event"]["type"] == "llm/dispatch" for e in delivered),
            "the dispatch report",
        )
        dispatch = next(e for e in delivered if e["event"]["type"] == "llm/dispatch")
        assert dispatch["request_view"]["dispatchSeq"] == 9
        assert run.request_views[("root-native", 9)] is None
        assert run.view_files[("root-native", 9)].is_file()
    finally:
        harness.turn_release.set()
        service.close()


class _SlowCancelHarness(_FakeHarness):
    """Cancels slowly: the stop is confirmed late and the worker unwinds after it."""

    def __init__(self) -> None:
        super().__init__()
        self.turn_running = threading.Event()

    def run(
        self,
        instruction,
        *,
        session_id=None,
        before_deliver=None,
        on_notification=None,
        cwd=None,
        agent_preset=None,
    ):
        if before_deliver is not None:
            before_deliver()
        self.prompts.append((instruction, session_id or ""))
        self.turn_running.set()
        self.gate.wait(timeout=5)
        # The turn does not unwind the moment the stop is confirmed.
        time.sleep(0.2)
        return _FakeResult("done", "completed", session_id or "", [], [])

    def cancel_session(self, session_id: str) -> None:
        self.cancelled.append(session_id)
        time.sleep(0.6)
        self.gate.set()


def _slow_cancel_service(monkeypatch, harness: _SlowCancelHarness) -> HarnessService:
    # The confirmation plus worker unwind must outlast this short delivery
    # timeout but fit inside the caller's own request budget.
    monkeypatch.setenv("DSH_CALLBACK_TIMEOUT_SEC", "0.1")
    return HarnessService(
        DeepSeekHarnessConfig(request_timeout_seconds=2.0),
        harness_factory=lambda _config: harness,
    )


def test_cancel_waits_for_the_run_worker_within_the_request_budget(monkeypatch) -> None:
    harness = _SlowCancelHarness()
    service = _slow_cancel_service(monkeypatch, harness)
    try:
        run_id = service.start_run({"instruction": "slow cancel", "session_id": "slow"})
        assert harness.turn_running.wait(timeout=5)
        assert service.cancel(run_id) is True
        assert _status(service, run_id) == {"run_id": run_id, "status": "cancelled"}
    finally:
        service.close()


def test_a_second_canceller_waits_with_the_same_budget(monkeypatch) -> None:
    """A caller that finds the cancellation in progress shares its wait budget."""
    harness = _SlowCancelHarness()
    service = _slow_cancel_service(monkeypatch, harness)
    outcomes: dict[str, Any] = {}

    def cancel(name: str) -> None:
        try:
            outcomes[name] = service.cancel(run_id)
        except Exception as error:  # noqa: BLE001 - the test reports what was raised
            outcomes[name] = error

    try:
        run_id = service.start_run({"instruction": "slow cancel", "session_id": "slow"})
        assert harness.turn_running.wait(timeout=5)
        first = threading.Thread(target=cancel, args=("first",), daemon=True)
        first.start()
        _wait_for(
            lambda: service._runs[run_id].cancel_state == "cancelling",
            "the first canceller to take ownership",
        )
        second = threading.Thread(target=cancel, args=("second",), daemon=True)
        second.start()
        first.join(timeout=5)
        second.join(timeout=5)
        assert outcomes == {"first": True, "second": True}
        assert _status(service, run_id) == {"run_id": run_id, "status": "cancelled"}
    finally:
        service.close()


_view_guards: dict[str, "_WideIterationDict"] = {}


class _WideIterationDict(dict):
    """A run's ``request_views`` that fails a write landing inside an iteration.

    Persisting a wide mapping is quick enough that a concurrent write rarely
    lands inside it, so while a view RPC is waiting this pauses inside
    ``items()`` to model a production-sized run. A write during an iteration is
    then reported as the same failure CPython raises for a dict changing size.
    """

    def __init__(self, initial: dict[Any, Any]) -> None:
        super().__init__(initial)
        self.iterating = 0
        self.rpc_in_flight = threading.Event()
        self.writer_attempted = threading.Event()

    def items(self):
        self.iterating += 1
        try:
            for index, pair in enumerate(super().items()):
                if self.rpc_in_flight.is_set() and index and index % 100 == 0:
                    # 写方此刻在 RPC 后；不受锁约束的写方会在这里被抓住。
                    self.writer_attempted.wait(0.001)
                yield pair
        finally:
            self.iterating -= 1

    def __setitem__(self, key, value):
        if self.iterating:
            self.writer_attempted.set()
            raise RuntimeError("dictionary changed size during iteration")
        super().__setitem__(key, value)


def test_wide_request_views_survive_concurrent_persistence(tmp_path) -> None:
    """Many dispatches per run must not turn persistence into a lost run.

    A run keeps one view decision per dispatch; the sender attaches them while
    the worker queues and persists later reports to the same mapping. This
    repeats the evaluation mix: wide mappings, 20 dispatches per run, 20 rounds.
    No thread may die, every report must arrive, and every run must settle with
    no error.
    """

    class _Harness(_FakeHarness):
        def __init__(self) -> None:
            super().__init__()
            self.go = threading.Event()

        def run(
            self,
            instruction,
            *,
            session_id=None,
            before_deliver=None,
            on_notification=None,
            cwd=None,
            agent_preset=None,
        ):
            if before_deliver is not None:
                before_deliver()
            self.prompts.append((instruction, session_id or ""))
            assert self.go.wait(timeout=5)
            session = session_id or ""
            if on_notification is not None:
                for seq in range(1, 21):
                    on_notification(
                        Notification(
                            method="session.event",
                            payload={
                                "sessionId": session,
                                "event": {
                                    "type": "llm/dispatch",
                                    "seq": seq,
                                    "time": seq,
                                    "data": {
                                        "sessionId": session,
                                        "prefixEnd": seq - 1,
                                        "turn": 1,
                                        "step": 1,
                                    },
                                },
                            },
                        )
                    )
            return _FakeResult("done", "completed", session, [], [])

    client = _ViewClient(_NATIVE_VIEW)
    original_request_view = client.session_request_view

    def request_view_during_persistence(
        session_id: str, dispatch_seq: int
    ) -> dict[str, Any]:
        # 真实 RPC 有往返延迟；持久化在这段窗口内迭代时会被拉长，于是 RPC 返回
        # 后的写入正好落在迭代中途——与线上（旧实现不持锁）相同。
        guard = _view_guards[session_id]
        guard.rpc_in_flight.set()
        try:
            time.sleep(0.004)
            return original_request_view(session_id, dispatch_seq)
        finally:
            guard.rpc_in_flight.clear()

    client.session_request_view = request_view_during_persistence
    harness = _Harness()
    harness.client = client
    harness.gate.set()
    delivered: list[dict[str, Any]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=_Sink(),
    )
    thread_failures: list[BaseException] = []
    previous_hook = threading.excepthook

    def record_failure(args) -> None:
        thread_failures.append(args.exc_value)

    threading.excepthook = record_failure
    _view_guards.clear()
    try:
        for round_index in range(20):
            harness.go.clear()
            session = f"round-{round_index}"
            run_id = service.start_run(
                {
                    "instruction": "wide dispatch",
                    "session_id": session,
                    "event_url": "http://events.invalid/v1/events",
                }
            )
            run = service._runs[run_id]
            # 先拉宽已有映射再放行事件，避免替换字典时丢掉刚开始写入的键。
            guard = _WideIterationDict(
                {("prefill", index): None for index in range(2000)}
            )
            run.request_views = guard
            _view_guards[session] = guard
            # worker 每入队一条通知都会 _deliver→持久化，发送线程同时在锁外
            # 写决策；这正是线上读写同一映射的重叠，无需额外线程。
            harness.go.set()
            # 2020 键的状态要 fsync，单轮耗时不固定；按截止时间判定，线程一旦
            # 异常立即失败。
            deadline = time.monotonic() + 120
            while time.monotonic() < deadline:
                assert thread_failures == [], thread_failures[0]
                if (
                    service.run_state(run_id)["status"] != "running"
                    and service.run_state(run_id)["delivery_state"]["pending_events"]
                    == 0
                ):
                    break
                time.sleep(0.02)
            assert thread_failures == [], thread_failures[0]
            assert (
                len(
                    [
                        event
                        for event in delivered
                        if event["source_session_id"] == session
                        and event["event"]["type"] == "llm/dispatch"
                    ]
                )
                == 20
            )
            state = service.run_state(run_id)
            assert state["status"] == "completed", state
            assert run.error is None, run.error
            assert run.terminal_status == "succeeded"
            assert len(run.request_views) == 2020
    finally:
        threading.excepthook = previous_hook
        service.close()


def test_default_monitor_reports_an_ordinary_run_without_task_event_url(tmp_path, monkeypatch) -> None:
    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://monitor.invalid/v1/events")
    deployment = {
        "instanceId": "test-arm",
        "buildHash": "a" * 40,
        "featureConfig": {"unlimitedMemory": True, "instantDecisions": True, "sha256": "b" * 64},
        "historyMode": "continuum-active",
        "outputBudget": 8192,
    }
    monkeypatch.setenv("DSH_MONITOR_RUN_METADATA", json.dumps(deployment))
    harness = _FakeHarness()
    harness.gate.set()
    delivered: list[tuple[str, list[dict[str, Any]]]] = []

    class _Sink:
        def post(self, url, payload, timeout):
            delivered.append((url, payload if isinstance(payload, list) else [payload]))

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _: harness,
        event_callback=_Sink(),
    )
    try:
        run_id = service.start_run({"instruction": "ordinary SDK task"})
        _wait_for(
            lambda: any(body.get("final") is True for _, batch in delivered for body in batch),
            "the default monitor run/end",
        )
        assert {url for url, _ in delivered} == {"http://monitor.invalid/v1/events"}
        bodies = [body for _, batch in delivered for body in batch]
        assert all(body["trace_kind"] == "run" for body in bodies)
        assert all(body["trigger_kind"] == "sdk" for body in bodies)
        assert bodies[0]["event"]["type"] == "run/start"
        assert bodies[-1]["event"]["type"] == "run/end"
        for body in (bodies[0], bodies[-1]):
            assert {key: body["event"]["data"][key] for key in deployment} == deployment
        assert {body["run_id"] for body in bodies} == {run_id}
        assert all(body["case_id"] == "" and body["evaluation_id"] == "" for body in bodies)
        stored = json.loads(
            (tmp_path / "evaluation-runs" / run_id / "state.json").read_text()
        )
        assert stored["event_url"] == "http://monitor.invalid/v1/events"
        assert any(
            body.get("event", {}).get("type") == "turn/start"
            for _, batch in delivered for body in batch
        )
    finally:
        service.close()


@pytest.mark.parametrize("restart", [False, True])
def test_monitor_requires_inbox_and_closure_receipts_over_http(tmp_path, monkeypatch, restart) -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from urllib.parse import parse_qs, urlsplit

    from deepseek_harness.service import http_sink

    state = {"receipt": "pending", "last_post": 0}
    queries = []
    posts = []

    class Handler(BaseHTTPRequestHandler):
        def reply(self, code, body):
            self.send_response(code)
            self.end_headers()
            self.wfile.write(json.dumps(body).encode())

        def do_POST(self):
            assert self.headers["Authorization"] == "Bearer monitor-token"
            batch = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            state["last_post"] = batch[-1]["delivery_seq"]
            posts.extend(item["delivery_seq"] for item in batch)
            self.reply(202, {"status": "accepted", "durable": True, "count": len(batch)})

        def do_GET(self):
            assert self.headers["Authorization"] == "Bearer monitor-token"
            query = parse_qs(urlsplit(self.path).query)
            queries.append(query)
            if state["receipt"] == "pending":
                self.reply(202, {"state": "pending"})
            else:
                self.reply(200, {
                    "state": state["receipt"], "through": int(query["through"][0]),
                    "trace_id": "trace-from-hub",
                })

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    url = f"http://127.0.0.1:{server.server_port}/v1/events"
    monkeypatch.setenv("DSH_EVENT_CALLBACK_URLS", url)
    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", url)
    monkeypatch.setenv("AUTOEVAL_CALLBACK_TOKEN", "monitor-token")
    harness = _FakeHarness()
    harness.gate.set()
    monkeypatch.setenv("DSH_DELIVERY_RECOVERY_ATTEMPTS", "200")
    monkeypatch.setenv("DSH_DELIVERY_RETRY_DELAY_SEC", "0.02")
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _: harness,
        event_callback=http_sink("event"),
    )
    try:
        run_id = service.start_run({"instruction": "monitored ordinary run", "request_id": "http-receipts"})

        def monitor_state():
            return service.run_state(run_id).get("delivery_state", {}).get("monitor", {})

        _wait_for(lambda: bool(queries), "first receipt inquiry")
        assert monitor_state()["state"] == "accepted"
        through = state["last_post"]
        assert through > 1
        assert queries[0] == {"run_id": [run_id], "through": [str(through)]}
        if restart:
            service.close()
            queries.clear()

            def unexpected_run(_config):
                pytest.fail("monitor recovery must not create another Harness")

            service = HarnessService(
                DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
                harness_factory=unexpected_run,
                event_callback=http_sink("event"),
            )
            _wait_for(lambda: bool(queries), "receipt inquiry after restart")
            assert queries[0] == {"run_id": [run_id], "through": [str(through)]}
        state["receipt"] = "stored"
        _wait_for(lambda: monitor_state().get("state") == "stored", "durable inbox receipt")
        state["receipt"] = "closed"
        _wait_for(lambda: monitor_state().get("state") == "closed", "Hub closure receipt")
        assert monitor_state() == {
            "state": "closed", "accepted_through": through, "stored_through": through,
            "trace_id": "trace-from-hub",
        }
        assert service.run_state(run_id)["status"] == "completed"
        assert posts == list(range(1, through + 1))
    finally:
        service.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_monitor_deployment_file_supplies_default_url_and_instance(tmp_path, monkeypatch) -> None:
    endpoint = tmp_path / "monitor.env"
    endpoint.write_text(
        "DSH_MONITOR_EVENT_URL=http://monitor.invalid/v1/events\nDSH_INSTANCE_ID=native-arm\n"
    )
    monkeypatch.setenv("DSH_DEPLOYMENT_ENV_FILE", str(endpoint))
    monkeypatch.delenv("DSH_MONITOR_EVENT_URL", raising=False)
    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _: harness,
    )
    try:
        assert service._default_event_url == "http://monitor.invalid/v1/events"
        assert service._monitor_metadata["instanceId"] == "native-arm"
    finally:
        service.close()


def test_default_monitor_must_be_approved_before_accepting_runs(monkeypatch) -> None:
    from deepseek_harness.service import http_sink

    monkeypatch.setenv("DSH_EVENT_CALLBACK_URLS", "http://monitor.invalid/v1/events")
    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://unapproved.invalid/v1/events")
    with pytest.raises(ValueError, match="not approved"):
        HarnessService(DeepSeekHarnessConfig(), event_callback=http_sink("event"))

    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://monitor.invalid/v1/events")
    HarnessService(DeepSeekHarnessConfig(), event_callback=http_sink("event")).close()


@pytest.mark.parametrize("trigger", ["", "unknown", 1])
def test_invalid_trigger_kind_is_rejected_before_the_run_starts(trigger) -> None:
    harness = _FakeHarness()
    service = _service(harness)
    try:
        with pytest.raises(ValueError, match="trigger_kind"):
            service.start_run({"instruction": "invalid trigger", "trigger_kind": trigger})
        assert harness.started == 0
    finally:
        service.close()


@pytest.mark.parametrize("trigger", ["manual", "schedule", "condition", "debug-replay"])
def test_run_start_and_end_share_an_explicit_trigger_kind(trigger) -> None:
    harness = _FakeHarness()
    harness.gate.set()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            events.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: harness, event_callback=_Events(),
    )
    try:
        service.start_run({
            "instruction": "triggered work", "trigger_kind": trigger,
            "event_url": "http://monitor.invalid/v1/events",
        })
        _wait_for(lambda: events[-1].get("event", {}).get("type") == "run/end" if events else False, "run/end")
        assert events[0]["event"]["type"] == "run/start"
        assert all(event["trigger_kind"] == trigger for event in events)
    finally:
        service.close()


def test_history_replay_defaults_to_debug_trigger() -> None:
    harness = _FakeHarness()
    harness.gate.set()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            events.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: harness, event_callback=_Events(),
    )
    try:
        service.start_run({
            "history_messages": [{"role": "user", "content": "historical"}],
            "current_user_query": "current",
            "trigger_kind": "debug-replay",
            "event_url": "http://monitor.invalid/v1/events",
        })
        _wait_for(lambda: events[-1].get("event", {}).get("type") == "run/end" if events else False, "run/end")
        assert events[0]["event"]["type"] == "run/start"
        assert all(event["trigger_kind"] == "debug-replay" for event in events)
    finally:
        service.close()


def test_unspecified_trigger_kind_is_sdk_even_with_recorded_history() -> None:
    harness = _FakeHarness()
    harness.gate.set()
    events: list[dict[str, Any]] = []

    class _Events:
        def post(self, url, payload, timeout):
            events.extend(payload if isinstance(payload, list) else [payload])

    service = HarnessService(
        DeepSeekHarnessConfig(patches=("declared-profile.yml",)),
        harness_factory=lambda _: harness,
        event_callback=_Events(),
    )
    try:
        service.start_run({
            "history_messages": [{"role": "user", "content": "historical"}],
            "current_user_query": "current",
            "event_url": "http://monitor.invalid/v1/events",
        })
        _wait_for(lambda: events[-1].get("event", {}).get("type") == "run/end" if events else False, "run/end")
        assert all(event["trigger_kind"] == "sdk" for event in events)
    finally:
        service.close()


def test_two_phase_history_uses_the_native_arm_trigger_and_history_mode(tmp_path) -> None:
    native_patch = tmp_path / "native.patch.yml"
    native_patch.write_text(
        "- id: continuum-memory\n  config:\n    enabled: false\n"
        "- id: continuum-jev\n  config:\n    mode: \"off\"\n"
    )
    events = []

    class _Events:
        def post(self, url, payload, timeout):
            events.extend(payload if isinstance(payload, list) else [payload])

    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(patches=(str(native_patch),)),
        harness_factory=lambda _: harness,
        event_callback=_Events(),
    )
    try:
        service.start_run({
            "history_messages": [{"role": "user", "content": "old"}],
            "current_user_query": "current",
            "event_url": "http://monitor.invalid/v1/events",
        })
        _wait_for(lambda: events[-1].get("event", {}).get("type") == "run/end" if events else False, "native run/end")
        assert events[0]["trigger_kind"] == "sdk"
        assert events[0]["event"]["data"]["historyMode"] == "native"
    finally:
        service.close()


def test_effective_features_come_from_declared_runtime_facts_not_patch_text(tmp_path, monkeypatch) -> None:
    patch = tmp_path / "looks-active.patch.yml"
    patch.write_text(
        "- id: continuum-memory\n  config:\n    enabled: true\n"
        "- id: continuum-jev\n  config:\n    mode: \"active\"\n    selection: threshold\n"
        "- config:\n    debugHistoryReplay: true\n"
    )
    monkeypatch.delenv("DSH_DEPLOYMENT_FEATURES", raising=False)
    from deepseek_harness.service import _deployment_features

    assert _deployment_features() == (False, False)

    monkeypatch.setenv("DSH_DEPLOYMENT_FEATURES", json.dumps({"memory": True, "decisions": False}))
    assert _deployment_features() == (True, False)

    for invalid in ("[]", '{"memory": true}', '{"memory": 1, "decisions": false}',
                    '{"memory": true, "decisions": false, "debugReplay": true}'):
        monkeypatch.setenv("DSH_DEPLOYMENT_FEATURES", invalid)
        with pytest.raises(ValueError, match="DSH_DEPLOYMENT_FEATURES"):
            _deployment_features()


def test_default_monitor_metadata_reports_undeclared_facts_as_unverified(monkeypatch) -> None:
    from deepseek_harness.service import _monitor_metadata

    monkeypatch.delenv("DSH_MONITOR_RUN_METADATA", raising=False)
    monkeypatch.delenv("DSH_DEPLOYMENT_FEATURES", raising=False)
    monkeypatch.delenv("DSH_ARTIFACT_DIGEST", raising=False)
    metadata = _monitor_metadata(DeepSeekHarnessConfig(patches=("declared-profile.yml",)))
    assert metadata["buildHash"] == "unverified"
    assert metadata["featureConfig"]["unlimitedMemory"] is False
    assert metadata["featureConfig"]["instantDecisions"] is False
    assert metadata["historyMode"] == "native"


def test_live_runtime_features_override_a_stale_declaration(monkeypatch) -> None:
    from types import SimpleNamespace
    from deepseek_harness.service import _mounted_features_metadata

    monkeypatch.delenv("DSH_MONITOR_RUN_METADATA", raising=False)
    monkeypatch.setenv("DSH_DEPLOYMENT_FEATURES", json.dumps({"memory": True, "decisions": True}))
    admitted = {
        "instanceId": "arm", "buildHash": "a" * 64,
        "featureConfig": {"unlimitedMemory": True, "instantDecisions": True, "sha256": "b" * 64},
        "historyMode": "continuum-active", "outputBudget": 8192,
    }
    off = SimpleNamespace(runtime_features={"memory": False, "decisions": False})
    refreshed = _mounted_features_metadata(admitted, off)
    assert refreshed["featureConfig"]["unlimitedMemory"] is False
    assert refreshed["featureConfig"]["instantDecisions"] is False
    assert refreshed["historyMode"] == "native"

    # Active admission is what the replay receipt means by `continuum-active`;
    # a decision provider that is mounted but off must not rewrite it.
    native_admission = SimpleNamespace(runtime_features={"memory": True, "decisions": False})
    assert _mounted_features_metadata(admitted, native_admission)["historyMode"] == "continuum-active"
    # The digest names the build, not the features, so it must not move here.
    assert refreshed["buildHash"] == admitted["buildHash"]
    assert refreshed["featureConfig"]["sha256"] != admitted["featureConfig"]["sha256"]

    unknown = SimpleNamespace(runtime_features=None)
    assert _mounted_features_metadata(admitted, unknown) == admitted
    malformed = SimpleNamespace(runtime_features={"memory": True})
    assert _mounted_features_metadata(admitted, malformed) == admitted


def test_run_start_reports_the_verified_runtime_files(tmp_path, monkeypatch) -> None:
    entry = tmp_path / "apps/cli/lib/bin.js"
    entry.parent.mkdir(parents=True)
    entry.write_text("run", encoding="utf-8")
    chunk = tmp_path / "packages/sdk/server/lib/index.js"
    chunk.parent.mkdir(parents=True)
    chunk.write_text("服务", encoding="utf-8")
    manifest_path = tmp_path / ".artifacts/runtime-build-manifest.json"
    manifest_path.parent.mkdir()
    digest = "56e3e667a829f7de2f2028bb2ff727b65fd25abe583be7a927f7cde60dc97608"
    manifest_path.write_text(json.dumps({
        "version": 1, "sourceCommit": "a" * 40, "worktreeState": "dirty",
        "artifactDigest": digest,
        "files": ["apps/cli/lib/bin.js", "packages/sdk/server/lib/index.js"],
    }), encoding="utf-8")
    monkeypatch.setenv("DSH_RUNTIME_MANIFEST", str(manifest_path))
    monkeypatch.delenv("DSH_ARTIFACT_DIGEST", raising=False)
    monkeypatch.delenv("DSH_MONITOR_RUN_METADATA", raising=False)
    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://monitor.invalid/v1/events")
    received: list[dict[str, Any]] = []

    class Sink:
        def post(self, url, payload, timeout):
            received.extend(payload if isinstance(payload, list) else [payload])

    homes = iter(tmp_path / f"runtime-{number}" for number in range(20))

    def run(launched_entry=entry, node_facts=None):
        from deepseek_harness.models import DeploymentFacts

        harness = _FakeHarness()
        harness.gate.set()
        if node_facts is not None:
            harness.deployment_facts = DeploymentFacts.model_validate(node_facts)
        service = HarnessService(
            DeepSeekHarnessConfig(dsh_home=str(next(homes)), dsh_bin=str(launched_entry)),
            harness_factory=lambda _: harness,
            event_callback=Sink(),
        )
        try:
            run_id = service.start_run({"instruction": "ordinary SDK task"})
            _wait_for(
                lambda: any(body["run_id"] == run_id and body.get("final") is True for body in received),
                "the monitored run to close",
            )
            return next(body["event"]["data"] for body in received if body["run_id"] == run_id
                        and body["event"]["type"] == "run/start")
        finally:
            service.close()

    def artifact_identity(facts):
        return tuple(facts.get(field) for field in ("sourceCommit", "worktreeState", "artifactDigest", "buildHash"))

    assert artifact_identity(run()) == ("a" * 40, "dirty", digest, digest)
    unverified = ("unverified", "unknown", "unverified", "unverified")
    node = {
        "version": 1, "instanceId": "node-runtime-1", "sourceCommit": "a" * 40,
        "worktreeState": "dirty", "artifactDigest": digest, "historyMode": "native",
        "initializedRoute": {"provider": "recording", "model": "fixture"},
    }
    matched = run(node_facts=node)
    assert artifact_identity(matched) == ("a" * 40, "dirty", digest, digest)
    assert matched["instanceId"] == "node-runtime-1"
    assert matched["deploymentFacts"] == node
    different = run(node_facts={**node, "artifactDigest": "c" * 64})
    assert artifact_identity(different) == unverified
    assert different["deploymentFacts"]["artifactDigest"] == "unverified"
    source_conflict = run(node_facts={**node, "sourceCommit": "b" * 40})
    assert artifact_identity(source_conflict) == ("unverified", "unknown", digest, digest)
    monkeypatch.setenv("DSH_ARTIFACT_DIGEST", "c" * 64)
    assert artifact_identity(run()) == unverified
    monkeypatch.setenv("DSH_ARTIFACT_DIGEST", digest)
    assert artifact_identity(run()) == ("a" * 40, "dirty", digest, digest)
    unlisted = tmp_path / "outside-manifest.js"
    unlisted.write_text("run", encoding="utf-8")
    assert artifact_identity(run(unlisted)) == unverified
    chunk.write_text("different", encoding="utf-8")
    assert artifact_identity(run()) == unverified
    chunk.unlink()
    assert artifact_identity(run()) == unverified
    manifest_path.unlink()
    monkeypatch.setenv("DSH_ARTIFACT_DIGEST", digest)
    assert artifact_identity(run()) == unverified


def test_run_start_digests_resolved_configuration_not_environment(tmp_path, monkeypatch) -> None:
    from deepseek_harness.models import RuntimeConfiguration

    monkeypatch.delenv("DSH_MONITOR_RUN_METADATA", raising=False)
    monkeypatch.setenv("CONTINUUM_MEMORY_ADMISSION", "explicit")
    monkeypatch.setenv("CONTINUUM_HISTORY_RETAIN_TOKENS", "9999")
    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://monitor.invalid/v1/events")
    bodies: list[dict[str, Any]] = []

    class Sink:
        def post(self, url, payload, timeout):
            bodies.extend(payload if isinstance(payload, list) else [payload])

    homes = iter(tmp_path / str(index) for index in range(20))

    def report(config: dict[str, Any]):
        harness = _FakeHarness()
        harness.gate.set()
        harness.runtime_features = {"memory": True, "decisions": True}
        harness.runtime_configuration = RuntimeConfiguration.model_validate(config)
        service = HarnessService(
            DeepSeekHarnessConfig(dsh_home=str(next(homes))),
            harness_factory=lambda _: harness,
            event_callback=Sink(),
        )
        try:
            run_id = service.start_run({"instruction": "ordinary SDK task"})
            _wait_for(lambda: any(body["run_id"] == run_id and body.get("final") is True for body in bodies),
                      "the monitored run to close")
            data = [body["event"]["data"] for body in bodies if body["run_id"] == run_id
                    and body["event"]["type"] in {"run/start", "run/end"}]
            assert len(data) == 2
            return data
        finally:
            service.close()

    config = {
        "version": 1,
        "memory": {"enabled": True, "mode": "active", "admission": "user-message",
                   "executionAdmission": "verified", "historyRetainTokens": 1234},
        "jev": {"enabled": True, "mode": "active", "selection": "threshold", "minRelevance": 0.8},
    }
    expected = "3042577d28203fd4d0652120b7d7756c86e63a93dc31a66ed9fe1e43499ac3de"
    for event in report(config):
        assert event.get("runtimeConfiguration") == config
        assert event["featureConfig"]["sha256"] == expected
    monkeypatch.setenv("CONTINUUM_HISTORY_RETAIN_TOKENS", "5678")
    for event in report(config):
        assert event["featureConfig"]["sha256"] == expected
    for changed in (
        {**config, "jev": {**config["jev"], "minRelevance": 0.9}},
        {**config, "memory": {**config["memory"], "historyRetainTokens": 4321}},
        {**config, "memory": {**config["memory"], "admission": "explicit"}},
    ):
        for event in report(changed):
            assert event["runtimeConfiguration"] == changed
            assert event["featureConfig"]["sha256"] not in (expected, "unverified")
    for event in report({"version": 1, "memory": config["memory"]}):
        assert "jev" not in event["runtimeConfiguration"]
        assert event["featureConfig"]["sha256"] == "unverified"
    contradiction = {**config, "jev": {**config["jev"], "enabled": False}}
    for event in report(contradiction):
        assert "runtimeConfiguration" not in event
        assert event["featureConfig"]["sha256"] == "unverified"


def test_reported_build_identity_never_substitutes_a_source_checkout(monkeypatch) -> None:
    from deepseek_harness.service import _monitor_metadata

    monkeypatch.delenv("DSH_MONITOR_RUN_METADATA", raising=False)
    monkeypatch.delenv("DSH_RUNTIME_MANIFEST", raising=False)
    monkeypatch.setenv("DSH_BUILD_HASH", "a" * 40)
    monkeypatch.setenv("DSH_ARTIFACT_DIGEST", "c" * 64)
    metadata = _monitor_metadata(DeepSeekHarnessConfig())
    assert metadata["sourceCommit"] == "unverified"
    assert metadata["artifactDigest"] == "unverified"
    assert metadata["buildHash"] == "unverified"


@pytest.mark.parametrize("enabled,supported", [(True, True), (False, True), (True, False)])
def test_history_timeline_requires_runtime_support(tmp_path, monkeypatch, enabled, supported):
    monkeypatch.setenv("DSH_ENABLE_HISTORY_TIMELINE", str(enabled).lower())
    harness = _FakeHarness()
    harness.capabilities = ["history-timeline-v1"] if supported else []
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness)
    history = [{"role": "user", "content": "Original"}]
    task = {"request_id": "timed", "history_messages": history, "current_user_query": "Now?", "history_timeline": _timeline_for(history)}
    try:
        if enabled and supported:
            assert service.timeline_available({})
            run = service.start_run(task)
            _wait_for(lambda: service.run_state(run)["status"] == "completed", "timed run")
            assert harness.history_timelines == [task["history_timeline"]]
        else:
            with pytest.raises(ValueError, match="history-timeline-v1"):
                service.start_run(task)
            assert not service.timeline_available({})
            assert not service._requests and not harness.prompts
            if not enabled:
                assert harness.started == 0
    finally:
        service.close()


def test_start_run_accepts_explicit_history_and_current_user_query(tmp_path, monkeypatch) -> None:
    """A historical user turn is not inferred to be the current query."""
    monkeypatch.setenv("DSH_ENABLE_HISTORY_TIMELINE", "true")
    harness = _FakeHarness()
    harness.capabilities = ["history-timeline-v1"]
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness)
    history = [
        {"role": "user", "content": "My brother is 28."},
        {"role": "assistant", "content": [
            {"type": "text", "text": "I will remember that. "},
            {"type": "file", "attachment": {
                "attachmentId": f"sha256:{'00' * 32}", "name": "fact.bin", "bytes": 4,
            }},
        ]},
        {"role": "user", "content": "Which music service do I use?"},
    ]
    query = "How old is my brother?"
    timeline = _timeline_for(history)
    try:
        run_id = service.start_run({
            "history_messages": history,
            "history_timeline": timeline,
            "current_user_query": query,
            "session_id": "case-two-phase",
            "request_id": "request-two-phase",
        })
        _wait_for(lambda: len(harness.prompts) == 1, "the two-phase input to reach the harness")
        assert harness.prompts == [(query, "case-two-phase")]
        assert harness.histories == [history]
        assert harness.history_timelines == [timeline]
        assert harness.replay_ids == ["request-two-phase"]
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the two-phase run to settle")
    finally:
        service.close()


def test_http_replay_concurrency_requires_route_support_and_persists_the_request(tmp_path, monkeypatch):
    import http.client
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    monkeypatch.setenv("DSH_MAX_RUNTIMES", "3")
    harness = _FakeHarness()
    harness.gate.set()
    harness.capabilities = ["native-history/open-v1"]
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness)
    service._api_token = "test-token"
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    headers = {"Authorization": "Bearer test-token", "Content-Type": "application/json"}

    def send(task=None, *, authorized=True):
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
        try:
            if task is None:
                conn.request("GET", "/v1/capabilities", headers=headers if authorized else {})
            else:
                body = json.dumps({"protocol_version": "2.0", "task": task})
                conn.request("POST", "/v1/runs", body=body, headers=headers)
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    history = [{"role": "user", "content": "Original"}]
    task = {"request_id": "r", "session_id": "s", "current_user_query": "Now?", "history_messages": history}
    limits = {"case_concurrency": 3, "history_replay_concurrency": 2}
    try:
        assert send(authorized=False)[0] == 401
        assert "replay-concurrency-v1" not in send()[1]["features"]
        assert send(task | limits)[0] == 400
        harness.capabilities = ["replay-concurrency-v1"]
        status, capabilities = send()
        assert status == 200 and "replay-concurrency-v1" in capabilities["features"]
        assert capabilities["limits"]["max_case_concurrency"] == 3
        assert capabilities["limits"]["max_history_replay_concurrency"] == 16
        for field, high in (("case_concurrency", 4), ("history_replay_concurrency", 17)):
            assert send(task | {field: 1})[0] == 400
            for invalid in (0, -1, high, True, "2", 2.5, None):
                assert send(task | limits | {field: invalid})[0] == 400
        assert send(task | limits | {"history_messages": []})[0] == 400
        assert send({"request_id": "plain", "instruction": "Now?", **limits})[0] == 400
        assert not service._requests and not harness.prompts
        status, receipt = send(task | limits)
        assert status == 202
        run_id = receipt["run_id"]
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "configured run")
        assert harness.replay_limits == [2]
        assert send(task | limits)[1]["run_id"] == run_id
        assert send(task | limits | {"history_replay_concurrency": 1})[0] == 409
        state = json.loads((tmp_path / "evaluation-runs" / run_id / "state.json").read_bytes())
        assert {key: state[key] for key in limits} == limits
        assert send(task | {"session_id": "s2", "request_id": "r2"})[0] == 202
        _wait_for(lambda: len(harness.replay_limits) == 2, "legacy run")
        assert harness.replay_limits == [2, None]
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def test_http_v2_routes_explicit_history_and_query_and_rejects_legacy_fields() -> None:
    import json
    import urllib.error
    import urllib.request
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    service._api_token = "test-token"
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    history = [
        {"role": "user", "content": "Historical fact."},
        {"role": "assistant", "content": "Acknowledged."},
        {"role": "user", "content": "A real final history turn."},
    ]
    query = "Current query."

    def post(task):
        request = urllib.request.Request(
            f"http://127.0.0.1:{server.server_port}/v1/runs",
            data=json.dumps({"protocol_version": "2.0", "task": task}).encode(),
            method="POST",
            headers={"Authorization": "Bearer test-token", "Content-Type": "application/json"},
        )
        try:
            with urllib.request.urlopen(request, timeout=2) as response:
                return response.status
        except urllib.error.HTTPError as error:
            return error.code

    identity = {
        "request_id": "two-phase-http",
        "session_id": "two-phase-session",
        "history_messages": history,
        "current_user_query": query,
    }
    try:
        assert post(identity) == 202
        _wait_for(lambda: len(harness.prompts) == 1, "HTTP query to reach the harness")
        assert harness.prompts == [(query, "two-phase-session")]
        assert harness.histories == [history]
        assert harness.replay_ids == ["two-phase-http"]
        assert post({"request_id": "old-messages", "messages": [
            {"role": "user", "content": "historical"},
            {"role": "user", "content": "query"},
        ]}) == 400
        assert post({**identity, "request_id": "mixed-flat", "instruction": "flat"}) == 400
        assert len(harness.prompts) == 1
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def test_http_run_body_limit_is_configurable_and_rejects_before_start(monkeypatch) -> None:
    import http.client
    import json
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    monkeypatch.setenv("DSH_MAX_RUN_REQUEST_BYTES", "1024")
    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    service._api_token = "test-token"
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=3)
    headers = {"Authorization": "Bearer test-token", "Content-Type": "application/json"}
    try:
        conn.request("GET", "/v1/capabilities", headers=headers)
        response = conn.getresponse()
        response_body = json.loads(response.read())
        assert response.status == 200 and response_body["limits"]["max_run_request_bytes"] == 1024
        data = json.dumps({"protocol_version": "2.0", "task": {
            "request_id": "limit-exact", "instruction": "a",
        }}).encode().ljust(1024)
        conn.request("POST", "/v1/runs", body=data + b" ", headers=headers)
        response = conn.getresponse()
        assert response.status == 413
        assert json.loads(response.read())["error"]["max_request_bytes"] == 1024
        assert harness.prompts == []
        conn.request("POST", "/v1/runs", body=data, headers=headers)
        response = conn.getresponse()
        assert response.status == 202
        response.read()
        _wait_for(lambda: len(harness.prompts) == 1, "one exact-limit run")
    finally:
        conn.close()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def test_http_run_capacity_releases_after_read_failure_and_worker_exit(monkeypatch) -> None:
    import http.client
    import json
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    for name in ("DSH_MAX_RUN_REQUEST_BYTES", "DSH_MAX_READING_RUN_BYTES", "DSH_MAX_PENDING_RUN_BYTES"):
        monkeypatch.setenv(name, "1024")
    harness = _FakeHarness()
    service = _service(harness)
    service._api_token = "test-token"
    handler = _handler(service)
    body_reader = handler._body
    reading, release_read = threading.Event(), threading.Event()

    def read_once(connection, length):
        if connection.headers.get("X-Test-Interrupted"):
            reading.set()
            assert release_read.wait(3)
            raise TimeoutError("simulated interrupted request body")
        return body_reader(connection, length)

    monkeypatch.setattr(handler, "_body", read_once)
    server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def post(request_id, *, interrupted=False):
        headers = {"Authorization": "Bearer test-token"}
        if interrupted:
            headers["X-Test-Interrupted"] = "1"
        body = json.dumps({"protocol_version": "2.0", "task": {
            "request_id": request_id, "instruction": "a",
        }}).encode().ljust(1024)
        conn = http.client.HTTPConnection("127.0.0.1", server.server_port, timeout=4)
        try:
            conn.request("POST", "/v1/runs", body, headers)
            response = conn.getresponse()
            return response.status, json.loads(response.read())
        finally:
            conn.close()

    result = []
    first = threading.Thread(target=lambda: result.append(post("interrupted", interrupted=True)))
    first.start()
    try:
        assert reading.wait(2)
        status, rejected = post("not-read")
        assert status == 429 and rejected["accepted"] is False
        release_read.set()
        first.join(timeout=4)
        assert result[0][0] == 408
        status, accepted = post("active")
        assert status == 202
        assert harness.started_gate.wait(2)
        assert post("active") == (status, accepted)
        assert post("next")[0] == 429
        assert service._requests.keys() == {"active"}
        harness.gate.set()
        service._runs[accepted["run_id"]].worker.join(timeout=2)
        assert post("next")[0] == 202
    finally:
        release_read.set()
        first.join(timeout=4)
        harness.gate.set()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def test_start_run_rejects_the_legacy_message_list_protocol() -> None:
    """Two-phase work cannot silently fall back to last-user-message inference."""
    harness = _FakeHarness()
    harness.gate.set()
    service = _service(harness)
    try:
        with pytest.raises(ValueError, match="history_messages.*current_user_query"):
            service.start_run({
                "messages": [
                    {"role": "user", "content": "historical user turn"},
                    {"role": "user", "content": "current user query"},
                ],
                "session_id": "case-legacy-messages",
            })
        assert harness.prompts == []
    finally:
        service.close()


def test_start_run_rejects_non_string_historical_roles() -> None:
    service = _service(_FakeHarness())
    try:
        with pytest.raises(ValueError, match="role"):
            service.start_run({
                "history_messages": [{"role": [], "content": "history"}],
                "current_user_query": "current query",
            })
    finally:
        service.close()


@pytest.mark.parametrize(
    "legacy_field",
    [
        {"instruction": "flattened history and query"},
        {"messages": [{"role": "user", "content": "ambiguous query"}]},
    ],
)
def test_start_run_rejects_legacy_fields_beside_the_two_phase_input(legacy_field) -> None:
    harness = _FakeHarness()
    service = _service(harness)
    try:
        with pytest.raises(ValueError, match="two-phase.*instruction.*messages"):
            service.start_run({
                "history_messages": [{"role": "user", "content": "history"}],
                "current_user_query": "current query",
                **legacy_field,
            })
        assert harness.prompts == []
    finally:
        service.close()


def test_a_fully_delivered_run_is_not_rebuilt_on_startup(tmp_path) -> None:
    """Rewriting hundreds of MB of settled history kept the service from listening."""
    import json
    import os

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "settled-run"
    directory.mkdir(parents=True)
    record = {
        "protocol_version": "2.0",
        "run_id": "settled-run",
        "task_id": "case",
        "session_id": "settled-session",
        "instruction": "old task",
        "callback_url": "http://b.invalid/jobs/one/backend-result",
        "event_url": "http://a.invalid/v1/events",
        "request_id": "",
        "request_digest": "",
        "evaluation_id": "eval",
        "case_id": "case",
        "run_user": "",
        "cwd": "",
        "agent_preset": "",
        "model": "m",
        "benchmark": "b",
        "question_type": "unknown",
        "dataset_version": "",
        "dataset_sha256": "",
        "reported": 2,
        "undelivered": [],
        "reports_closed": True,
        "event_delivery": "delivered",
        "result_delivery": "delivered",
        "result_report": {"protocol_version": "2.0", "run_id": "settled-run"},
        "result": {"final_response": "done", "finish_reason": "completed", "session_id": "settled-session"},
        "error": None,
        "release_state": "released",
        "cancel_state": "none",
        "terminal_status": "succeeded",
        "done": True,
    }
    (directory / "state.json").write_text(json.dumps(record))

    def refuse_execution(_):
        raise AssertionError("a settled run must not start a harness")

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
    )
    try:
        # Not registered means it was never rebuilt into memory.
        assert "settled-run" not in service._runs
        assert service._is_settled(record) is True
    finally:
        service.close()


def test_a_run_whose_outcome_disagrees_with_its_turn_is_still_recovered(tmp_path) -> None:
    """The settled shortcut must not skip the status correction."""
    from deepseek_harness.service import HarnessService

    record = {
        "done": True,
        "terminal_status": "succeeded",
        "event_delivery": "delivered",
        "result_delivery": "delivered",
        "reports_closed": True,
        "undelivered": [],
        "release_state": "released",
        "cancel_state": "none",
        "result_report": None,
        "result": {
            "finish_reason": "error",
            "events": [
                {
                    "type": "turn/end", "seq": 3, "time": 3,
                    "data": {"turn": 1, "reason": {"kind": "error", "error": {"code": "AUTH", "status": 401}}},
                }
            ],
        },
    }
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path / "home")),
        harness_factory=lambda _: None,
    )
    try:
        assert service._is_settled(record) is False
    finally:
        service.close()


def test_startup_recovery_does_not_block_listening(tmp_path) -> None:
    """A large settled-or-pending history must not keep the service from serving.

    The recovery pass reads every persisted run, so running it inline delays the
    listening socket by however long that takes. It belongs on a worker thread:
    runs that still need delivery are resumed, but only after the service can
    answer.
    """
    import json
    import threading
    import time

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "pending-run"
    directory.mkdir(parents=True)
    (directory / "state.json").write_text(json.dumps({
        "protocol_version": "2.0",
        "run_id": "pending-run",
        "task_id": "case",
        "session_id": "pending-session",
        "instruction": "old task",
        "callback_url": "http://b.invalid/jobs/one/backend-result",
        "event_url": "http://a.invalid/v1/events",
        "request_id": "",
        "request_digest": "",
        "evaluation_id": "eval",
        "case_id": "case",
        "run_user": "",
        "cwd": "",
        "agent_preset": "",
        "model": "m",
        "benchmark": "b",
        "question_type": "unknown",
        "dataset_version": "",
        "dataset_sha256": "",
        "reported": 1,
        "undelivered": [],
        "reports_closed": False,
        "event_delivery": "pending",
        "result_delivery": "idle",
        "result_report": None,
        "result": {"final_response": "", "finish_reason": "completed", "session_id": "pending-session"},
        "error": None,
        "release_state": "not_required",
        "cancel_state": "none",
        "terminal_status": "succeeded",
        "done": True,
    }))

    gate = threading.Event()
    real_recover = HarnessService._recover_reports

    def slow_recover(self):
        gate.wait(5)
        return real_recover(self)

    HarnessService._recover_reports = slow_recover
    try:
        started = time.monotonic()
        service = HarnessService(
            DeepSeekHarnessConfig(dsh_home=str(home)),
            harness_factory=lambda _: None,
        )
        elapsed = time.monotonic() - started
        try:
            assert elapsed < 2.0, f"construction waited for recovery ({elapsed:.1f}s)"
            assert service._recovery_thread is not None
        finally:
            gate.set()
            service.close()
    finally:
        HarnessService._recover_reports = real_recover


def test_a_recovered_dispatch_starts_its_route_to_answer_the_request_view() -> None:
    from types import SimpleNamespace
    from deepseek_harness.service import _Run

    harness = _FakeHarness()
    harness.client = SimpleNamespace(
        session_request_view=lambda session_id, dispatch: {
            "sessionId": session_id, "dispatchSeq": dispatch, "messages": [],
        }
    )
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _: harness,
    )
    try:
        run = _Run(
            run_id="recovered", task_id="", instruction="", session_id="s",
            route=("recording", "m", "", ""),
        )
        body = {
            "source_session_id": "s",
            "event": {"type": "llm/dispatch", "seq": 60, "data": {}},
        }
        service._attach_request_view(run, body)
        assert body["request_view"]["dispatchSeq"] == 60
        assert harness.started == 1
    finally:
        service.close()


def test_serve_loads_the_deployment_file_before_constructing_callback_sinks(
    tmp_path, monkeypatch,
) -> None:
    import os
    import deepseek_harness.service as module

    url = "http://monitor.invalid/v1/events"
    deployment = tmp_path / "monitor.env"
    deployment.write_text(
        f"DSH_EVENT_CALLBACK_URLS={url}\nDSH_MONITOR_EVENT_URL={url}\n"
    )
    monkeypatch.setenv("DSH_DEPLOYMENT_ENV_FILE", str(deployment))
    monkeypatch.setenv("DSH_SERVICE_TOKEN", "service-token")
    monkeypatch.setenv("DSH_EVENT_CALLBACK_URLS", "http://stale.invalid/v1/events")
    monkeypatch.setattr(module, "config_from_environment", DeepSeekHarnessConfig)
    captured: dict[str, Any] = {}

    class _Service:
        def __init__(self, config, *, result_callback, event_callback) -> None:
            captured["event_callback"] = event_callback

        def close(self) -> None:
            pass

    class _Server:
        def __init__(self, address, handler) -> None:
            pass

        def serve_forever(self) -> None:
            pass

        def server_close(self) -> None:
            pass

    monkeypatch.setattr(module, "HarnessService", _Service)
    monkeypatch.setattr(module, "ThreadingHTTPServer", _Server)
    module.serve("127.0.0.1", 0)
    captured["event_callback"].validate_target(url)
    assert os.environ["DSH_MONITOR_EVENT_URL"] == url


@pytest.mark.parametrize("with_history", [False, True])
def test_native_evaluation_context_uses_registered_case_identity(with_history: bool, tmp_path: Path) -> None:
    contexts: list[dict[str, Any]] = []

    class NativeHarness(_FakeHarness):
        capabilities = ["session-monitor-v1"]

        def run(self, instruction: str, **kwargs: Any):
            contexts.append(kwargs.pop("monitor_context"))
            after_replay = kwargs.pop("after_history_replay", None)
            if after_replay is not None:
                after_replay()
            return super().run(instruction, **kwargs)

    harness = NativeHarness()
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness)
    try:
        run_id = service.start_run({
            "session_id": "root", "request_id": "request-1",
            "evaluation_id": "eval-1", "case_id": "case-1", "trace_user_id": " trace-user ",
            "run_user": "batch-user", "benchmark": "longmemevalv2", "dataset_version": "small",
            "dataset_sha256": "b" * 64,
            **({"history_messages": [{"role": "user", "content": "Earlier question"}],
                "current_user_query": "Current question"} if with_history else {"instruction": "Current question"}),
        })
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the evaluation run")
        assert contexts == [{
            "version": 1, "runId": run_id, "rootSessionId": "root", "triggerKind": "evaluation",
            "requestId": "request-1", "evaluationId": "eval-1", "caseId": "case-1",
            "traceUserId": " trace-user ", "traceUserIdSource": "explicit", "runUser": "batch-user",
            "benchmark": "longmemevalv2", "datasetVersion": "small", "datasetSha256": "b" * 64, "harness": "APUS",
        }]
    finally:
        service.close()


def test_run_state_reads_native_monitor_state_without_python_reporting(tmp_path: Path) -> None:
    """A native owner's cursor comes from the SDK, not from Python's own outbox.

    The runtime reports what it accepted, stored and closed. Reading that back
    is the only way ``run_state`` can tell a stored trace from a queued one;
    when the runtime is gone the answer is ``unverified``, never last-known
    counters presented as current.
    """
    calls: list[tuple[str, str]] = []

    class _NativeHarness(_FakeHarness):
        @property
        def capabilities(self) -> list[str]:
            return ["session-monitor-v1"]

        monitor_contexts: list[object]
        phase = "accepted"

        def __init__(self) -> None:
            super().__init__()
            self.monitor_contexts = []

        def run(self, instruction: str, **kwargs: object):
            self.monitor_contexts.append(kwargs.get("monitor_context"))
            return super().run(instruction, **{k: v for k, v in kwargs.items() if k != "monitor_context"})

        def monitor_status(self, session_id: str, run_id: str) -> dict[str, Any]:
            calls.append((session_id, run_id))
            phase = self.phase
            return {
                "sessionId": session_id,
                "runId": run_id,
                "phase": phase,
                "acceptedThrough": 4,
                "pending": 0 if phase != "accepted" else 1,
                **({"storedThrough": 4, "traceId": "trace-native"}
                   if phase in {"stored", "closed"} else {}),
            }

    harness = _NativeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
    )
    try:
        run_id = service.start_run({"instruction": "native run", "session_id": "native-run"})
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the run")
        state = service.run_state(run_id)
        assert state["delivery_state"]["monitor"] == {
            "state": "accepted",
            "accepted_through": 4,
            "stored_through": None,
            "trace_id": None,
            "source": "native",
            "pending_events": 1,
        }
        harness.phase = "stored"
        assert service.run_state(run_id)["delivery_state"]["monitor"] == {
            "state": "stored",
            "accepted_through": 4,
            "stored_through": 4,
            "trace_id": "trace-native",
            "source": "native",
            "pending_events": 0,
        }
        harness.phase = "closed"
        assert service.run_state(run_id)["delivery_state"]["monitor"] == {
            "state": "closed",
            "accepted_through": 4,
            "stored_through": 4,
            "trace_id": "trace-native",
            "source": "native",
            "pending_events": 0,
        }
        assert calls and calls[-1][1] == run_id

        def unreachable(*_args: object) -> dict[str, Any]:
            raise RuntimeError("runtime is gone")

        harness.monitor_status = unreachable  # type: ignore[method-assign]
        state = service.run_state(run_id)
        assert state["delivery_state"]["monitor"] == {
            "state": "unverified",
            "accepted_through": None,
            "stored_through": None,
            "trace_id": None,
            "source": "native",
            "error": "RuntimeError",
        }
    finally:
        service.close()


def test_http_native_monitor_backlog_is_separate_from_python_delivery(tmp_path: Path) -> None:
    import urllib.request
    from http.server import ThreadingHTTPServer
    from deepseek_harness.service import _handler

    class NativeHarness(_FakeHarness):
        capabilities = ["session-monitor-v1"]

        def run(self, instruction: str, **kwargs: Any):
            kwargs.pop("monitor_context", None)
            return super().run(instruction, **kwargs)

        def monitor_status(self, session_id: str, run_id: str) -> dict[str, Any]:
            return {
                "sessionId": session_id, "runId": run_id, "phase": "degraded", "acceptedThrough": 27,
                "pending": 8192, "queuedBytes": 35062023,
                "deliveryFailure": {
                    "kind": "http", "httpStatus": 503, "batchItems": 25, "batchBytes": 12345,
                    "attempts": 3, "message": "private",
                },
            }

    harness = NativeHarness()
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness)
    service._api_token = "test-token"
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        run_id = service.start_run({"instruction": "demo", "event_url": "http://monitor.invalid/v1/events"})
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the business outcome")
        request = urllib.request.Request(
            f"http://127.0.0.1:{server.server_port}/v1/runs/{run_id}",
            headers={"Authorization": "Bearer test-token"},
        )
        with urllib.request.urlopen(request, timeout=2) as response:
            delivery = json.load(response)["delivery_state"]
        assert delivery["pending_events"] == delivery["pending_bytes"] == 0
        assert delivery["monitor"] == {
            "source": "native", "state": "degraded", "accepted_through": 27,
            "stored_through": None, "trace_id": None, "pending_events": 8192, "pending_bytes": 35062023,
            "delivery_failure": {
                "kind": "http", "http_status": 503, "batch_items": 25, "batch_bytes": 12345, "attempts": 3,
            },
        }
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def test_python_owner_run_state_makes_no_monitor_status_rpc() -> None:
    """The Python owner already knows its own outbox; it must not ask the runtime."""
    calls: list[tuple[str, str]] = []

    class _PythonHarness(_FakeHarness):
        def monitor_status(self, session_id: str, run_id: str) -> dict[str, Any]:
            calls.append((session_id, run_id))
            raise AssertionError("a python-owned run must not read native monitor state")

    harness = _PythonHarness()
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(), harness_factory=lambda _: harness)
    try:
        run_id = service.start_run(
            {"instruction": "python run", "session_id": "python-run",
             "event_url": "http://monitor.invalid/v1/events"},
        )
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the run")
        monitor = service.run_state(run_id)["delivery_state"]["monitor"]
        assert calls == []
        assert "source" not in monitor
    finally:
        service.close()


def test_a_recovered_query_sent_run_is_not_resent(tmp_path) -> None:
    """A restart after the query was sent cannot know whether it ran.

    It must keep the original run identity and evidence, publish that exactly,
    and never start the model call again. The recorded ``lifecycle`` is the
    only fact that distinguishes this from a run that never sent its query.
    """
    import json

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "query-sent-run"
    directory.mkdir(parents=True)
    (directory / "state.json").write_text(json.dumps({
        "protocol_version": "2.0",
        "run_id": "query-sent-run",
        "task_id": "case",
        "session_id": "sent-session",
        "instruction": "already asked",
        "callback_url": "http://b.invalid/jobs/one/backend-result",
        "event_url": "http://a.invalid/v1/events",
        "request_id": "sent-request",
        "request_digest": "digest",
        "evaluation_id": "eval",
        "case_id": "case",
        "run_user": "",
        "cwd": "",
        "agent_preset": "",
        "model": "m",
        "benchmark": "b",
        "question_type": "unknown",
        "dataset_version": "",
        "dataset_sha256": "",
        "reported": 1,
        "undelivered": [],
        "reports_closed": False,
        "event_delivery": "pending",
        "result_delivery": "idle",
        "result_report": None,
        "result": None,
        "error": None,
        "release_state": "not_required",
        "cancel_state": "none",
        "terminal_status": None,
        "done": False,
        "lifecycle": "query-sent",
    }))

    started: list[str] = []

    def refuse_execution(_config):
        started.append("started")
        raise AssertionError("a query-sent run must not be resent")

    recovered = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=refuse_execution,
    )
    recovered._await_recovery(timeout=30.0)
    try:
        state = recovered.run_state("query-sent-run")
        assert state["status"] == "failed"
        assert "not resent" in state["error"]
        assert state["run_id"] == "query-sent-run"
        assert started == []
    finally:
        recovered.close()


def _replay_pending_state(
    tmp_path: Path, *, corrupt: bool = False, table: str = "present",
) -> Path:
    """A run that stopped just before its replay, with its history on record.

    ``table`` selects the recorded shape: ``present`` stores the history with
    its accepted timeline, ``deleted`` stores the history list alone and
    ``legacy`` records a run accepted before timelines existed.
    """
    from deepseek_harness.service import _RecordStore

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "resume-run"
    directory.mkdir(parents=True)
    history = [
        {"role": "user", "content": "earlier question"},
        {"role": "assistant", "content": "earlier answer"},
    ]
    timeline = _timeline_for(history)
    store = _RecordStore(directory)
    key = _RecordStore.key("replay", "resume-run")
    body = {"history": history, "timeline": timeline} if table == "present" else history
    reference = store.put(key, body)
    if corrupt:
        (directory / "records" / reference["file"]).write_text("[]")
    timeline_fields = (
        {"history_timeline_sha256": timeline["sha256"]} if table != "legacy" else {}
    )
    (directory / "state.json").write_text(json.dumps({
        "protocol_version": "2.0",
        "run_id": "resume-run",
        "task_id": "case",
        "session_id": "original-session",
        "instruction": "current question",
        "callback_url": "",
        "event_url": "",
        "request_id": "original-request",
        "request_digest": "digest",
        "evaluation_id": "",
        "case_id": "",
        "run_user": "",
        "cwd": "",
        "agent_preset": "",
        "model": "m",
        "monitor_owner": "python",
        "benchmark": "",
        "question_type": "unknown",
        "dataset_version": "",
        "dataset_sha256": "",
        "reported": 0,
        "undelivered": [],
        "reports_closed": False,
        "event_delivery": "idle",
        "result_delivery": "idle",
        "result_report": None,
        "result": None,
        "error": None,
        "release_state": "not_required",
        "cancel_state": "none",
        "terminal_status": None,
        "done": False,
        "stage": "executing",
        "lifecycle": "replay-pending",
        "replay_id": "original-replay",
        "replay_record": reference,
        **timeline_fields,
    }))
    return home


@pytest.mark.parametrize("supported,inner,expected", [(True, 4, True), (False, 4, False), (True, True, False)])
def test_replay_concurrency_is_restored_or_fails_closed(tmp_path, monkeypatch, supported, inner, expected):
    monkeypatch.setenv("DSH_MAX_RUNTIMES", "16")
    home = _replay_pending_state(tmp_path)
    path = home / "evaluation-runs" / "resume-run" / "state.json"
    state = json.loads(path.read_bytes())
    state.update(case_concurrency=16, history_replay_concurrency=inner)
    path.write_text(json.dumps(state))
    harness = _FakeHarness()
    harness.capabilities = ["history-timeline-v1"] + (["replay-concurrency-v1"] if supported else [])
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(home)), harness_factory=lambda _: harness)
    try:
        service._await_recovery(timeout=5)
        _wait_for(lambda: service.run_state("resume-run")["status"] in ("completed", "failed"), "replay recovery")
        assert service.run_state("resume-run")["status"] == ("completed" if expected else "failed")
        assert harness.replay_limits == ([4] if expected else [])
        assert harness.replay_ids == (["original-replay"] if expected else [])
        if expected:
            saved = json.loads(path.read_bytes())
            assert (saved["case_concurrency"], saved["history_replay_concurrency"]) == (16, 4)
    finally:
        service.close()


@pytest.mark.parametrize("saved_stage", ["starting", "executing"])
def test_recovered_execution_uses_its_stage_budget_before_the_first_event(
    tmp_path, monkeypatch, saved_stage,
) -> None:
    monkeypatch.setenv("DSH_RUN_STUCK_SEC", "60")
    monkeypatch.setenv("DSH_RUN_EXECUTING_STUCK_SEC", "3600")
    home = _replay_pending_state(tmp_path)
    # The initial replay-pending snapshot can precede the switch to executing.
    path = home / "evaluation-runs" / "resume-run" / "state.json"
    path.write_text(json.dumps({**json.loads(path.read_text()), "stage": saved_stage}))
    harness = _ProgressHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)), harness_factory=lambda _: harness,
    )
    try:
        _wait_for(harness.started_gate.is_set, "the recovered prompt")
        progress = service.run_progress("resume-run", now=time.monotonic() + 61)
        assert progress["stage"] == "executing"
        assert progress["stuck_after_seconds"] == 3600 and not progress["stuck"]
        harness.notify(_human_event("original-session", {"type": "step/start", "seq": 0, "data": {}}))
        assert service.run_progress("resume-run")["last_event_seq"] == 0
        assert harness.prompts == [("current question", "original-session")]
    finally:
        harness.gate.set()
        service.close()


def test_a_replay_pending_run_resumes_its_original_session_and_replay_once(
    tmp_path,
) -> None:
    """A restart before the replay continues that same case, not a new one.

    The resumed call must carry the recorded Session, replay id and history,
    and it must happen exactly once; a second send would replay the case twice.
    """
    home = _replay_pending_state(tmp_path)
    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=lambda _config: harness,
    )
    service._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: service.run_state("resume-run")["status"] == "completed",
            "the resumed run to settle",
        )
        assert harness.prompts == [("current question", "original-session")]
        assert harness.histories == [
            [
                {"role": "user", "content": "earlier question"},
                {"role": "assistant", "content": "earlier answer"},
            ]
        ]
        assert harness.history_timelines == [
            _timeline_for([
                {"role": "user", "content": "earlier question"},
                {"role": "assistant", "content": "earlier answer"},
            ])
        ]
        assert harness.replay_ids == ["original-replay"]
        assert service.run_state("resume-run")["run_id"] == "resume-run"
        saved = json.loads(
            (home / "evaluation-runs" / "resume-run" / "state.json").read_text()
        )
        assert saved["history_timeline_sha256"] == harness.history_timelines[0]["sha256"]
    finally:
        service.close()


def test_resumed_response_case_does_not_publish_an_empty_answer(tmp_path: Path) -> None:
    home = _replay_pending_state(tmp_path)
    path = home / "evaluation-runs" / "resume-run" / "state.json"
    state = json.loads(path.read_bytes())
    state.update(benchmark="longmemeval", evaluation_id="eval", case_id="case", history_import=True)
    path.write_text(json.dumps(state))
    harness = _FakeHarness()
    harness.final_response = ""
    harness.gate.set()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(home)), harness_factory=lambda _: harness)
    try:
        service._await_recovery(timeout=30.0)
        _wait_for(lambda: service.run_state("resume-run")["status"] != "running", "resumed answer")
        result = service.run_state("resume-run")
        assert result["status"] == "failed" and "final_response" in result["error"]
        assert harness.prompts == [("current question", "original-session")]
    finally:
        service.close()


def test_a_corrupt_replay_record_is_refused_instead_of_replayed(tmp_path) -> None:
    """A record that no longer matches its digest cannot be replayed.

    Replaying whatever the file now says would send a different history under
    the original replay id. The run is published as failed with that cause.
    """
    home = _replay_pending_state(tmp_path, corrupt=True)
    started: list[str] = []

    def record_execution(_config):
        started.append("started")
        raise AssertionError("no harness")

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=record_execution,
    )
    service._await_recovery(timeout=30.0)
    try:
        state = service.run_state("resume-run")
        assert state["status"] == "failed"
        assert state["error"] == (
            "replay record missing or digest mismatch; replay not resumed"
        )
        assert started == []
    finally:
        service.close()


def test_a_second_restart_does_not_resume_the_same_replay_again(tmp_path) -> None:
    """Resuming is a one-shot decision recorded before the replay runs.

    A restart that finds the replay already resumed must not send it again:
    the first resume may have reached the runtime. It reports that state and
    starts no harness.
    """
    home = _replay_pending_state(tmp_path)
    path = home / "evaluation-runs" / "resume-run" / "state.json"
    record = json.loads(path.read_text())
    record["lifecycle"] = "replay-resumed"
    path.write_text(json.dumps(record))
    started: list[str] = []

    def record_execution(_config):
        started.append("started")
        raise AssertionError("no harness")

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=record_execution,
    )
    service._await_recovery(timeout=30.0)
    try:
        state = service.run_state("resume-run")
        assert state["status"] == "failed"
        assert "already resumed before the service restarted" in state["error"]
        assert started == []
    finally:
        service.close()


def test_the_resume_marker_is_written_before_the_replay_is_sent(tmp_path) -> None:
    """A crash after the marker but before the call still forbids a resend.

    The first service dies inside ``run``; its recorded state must already say
    the replay was resumed, so the next service refuses instead of replaying.
    """
    home = _replay_pending_state(tmp_path)

    observed: list[object] = []

    class _CrashingHarness(_FakeHarness):
        def run(self, instruction: str, **kwargs: object):
            if kwargs.get("history_messages") is not None:
                record = json.loads(
                    (home / "evaluation-runs" / "resume-run" / "state.json").read_text()
                )
                observed.append(record["lifecycle"])
                raise RuntimeError("runtime died before delivering")
            return super().run(instruction, **kwargs)

    harness = _CrashingHarness()
    harness.gate.set()
    first = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=lambda _config: harness,
    )
    first._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: first.run_state("resume-run")["status"] == "failed",
            "the crashing resume",
        )
        assert observed == ["replay-resumed"]
    finally:
        first.close()
    started: list[str] = []

    def record_execution(_config):
        started.append("started")
        raise AssertionError("no harness")

    second = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=record_execution,
    )
    second._await_recovery(timeout=30.0)
    try:
        state = second.run_state("resume-run")
        assert state["status"] == "failed"
        assert started == []
    finally:
        second.close()


def test_a_crash_after_the_replay_receipt_records_the_query_as_unsent(tmp_path) -> None:
    """The gap between a reliable replay receipt and the query has its own stage.

    ``before_deliver`` runs at the query delivery point, after the receipt was
    validated. Dying there means the replay is done and the query is not, so
    the recorded stage must say so; ``replay-pending`` would replay again and
    ``query-sent`` would refuse a query that never left.
    """
    home = tmp_path / "home"
    harness = _FakeHarness()
    harness.gate.set()

    class _DieAfterReceipt(_FakeHarness):
        def run(self, instruction: str, **kwargs: object):
            before_deliver = kwargs.get("before_deliver")
            if before_deliver is not None:
                before_deliver()
            after = kwargs.get("after_history_replay")
            if after is not None:
                after()
            raise RuntimeError("process died before the query was written")

    crashing = _DieAfterReceipt()
    crashing.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=lambda _config: crashing,
    )
    run_id = service.start_run({
        "history_messages": [{"role": "user", "content": "past"}],
        "current_user_query": "now",
        "session_id": "original-session",
    })
    try:
        _wait_for(lambda: service.run_state(run_id)["status"] == "failed", "the crash")
    finally:
        service.close()
    record = json.loads(
        (home / "evaluation-runs" / run_id / "state.json").read_text()
    )
    assert record["lifecycle"] == "query-pending"
    assert record["replay_id"]


def test_cancel_of_recovered_query_reaches_its_owner_and_waits_for_worker(tmp_path):
    home = _replay_pending_state(tmp_path)
    path = home / 'evaluation-runs' / 'resume-run' / 'state.json'
    record = json.loads(path.read_bytes())
    record['lifecycle'] = 'query-pending'
    path.write_text(json.dumps(record))
    reached = threading.Event()
    completed = threading.Event()

    class SessionOwner(_FakeHarness):
        def cancel_session(self, session_id: str) -> None:
            self.cancelled.append(session_id)
            reached.set()

    harness = SessionOwner()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(home)), harness_factory=lambda _: harness)
    results = []

    def cancel():
        results.append(service.cancel('resume-run'))
        completed.set()

    thread = threading.Thread(target=cancel)
    try:
        assert harness.started_gate.wait(2)
        thread.start()
        assert reached.wait(1), 'recovery lost the runtime that owns the Session'
        assert not completed.wait(0.1), 'cancellation acknowledged before the executing worker stopped'
        assert service.run_state('resume-run')['status'] != 'cancelled'
        harness.gate.set()
        thread.join(timeout=3)
        assert results == [True]
        assert harness.cancelled == ['original-session']
        assert service.run_state('resume-run')['status'] == 'cancelled'
    finally:
        harness.gate.set()
        if thread.ident is not None:
            thread.join(timeout=3)
        service.close()


def test_independent_recovered_queries_share_the_original_case_limit(tmp_path, monkeypatch) -> None:
    """Two Sessions can ask at once, but a third must wait for one to finish."""
    monkeypatch.setenv('DSH_MAX_RUNTIMES', '4')
    monkeypatch.setenv('DSH_MAX_SESSIONS_PER_RUNTIME', '4')
    home = _replay_pending_state(tmp_path)
    root = home / 'evaluation-runs'
    template = json.loads((root / 'resume-run' / 'state.json').read_bytes())
    for i, name in enumerate(('resume-run', 'second-run', 'third-run')):
        state = dict(template, run_id=name, session_id=f'session-{i}', request_id=f'request-{i}',
                     lifecycle='query-pending', replay_id=f'replay-{i}', case_concurrency=2,
                     history_replay_concurrency=1, instruction=f'question-{i}')
        (root / name).mkdir(exist_ok=True)
        (root / name / 'state.json').write_text(json.dumps(state))
    harness = _FakeHarness()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(home)), harness_factory=lambda _: harness)
    try:
        _wait_for(lambda: len(harness.prompts) >= 2, 'two recovered Sessions before either answer')
        assert len(harness.prompts) == 2
        harness.gate.set()
        service._await_recovery(timeout=5)
        assert sorted(harness.prompts) == [(f'question-{i}', f'session-{i}') for i in range(3)]
        assert harness.histories == [None, None, None]
        for name in ('resume-run', 'second-run', 'third-run'):
            assert service.run_state(name)['status'] == 'completed'
    finally:
        harness.gate.set()
        service.close()


def test_a_query_pending_run_continues_the_query_without_replaying(tmp_path) -> None:
    """A restart at the query stage sends the current turn only.

    The recorded replay already ran; sending history again would duplicate it.
    The run keeps its Session and replay id, so the query still belongs to the
    same case, and it is delivered exactly once.
    """
    from deepseek_harness.service import _RecordStore

    home = tmp_path / "home"
    directory = home / "evaluation-runs" / "query-stage-run"
    directory.mkdir(parents=True)
    history = [{"role": "user", "content": "past turn"}]
    timeline = _timeline_for(history)
    store = _RecordStore(directory)
    reference = store.put(
        _RecordStore.key("replay", "query-stage-run"),
        {"history": history, "timeline": timeline},
    )
    (directory / "state.json").write_text(json.dumps({
        "protocol_version": "2.0",
        "run_id": "query-stage-run",
        "task_id": "case",
        "session_id": "original-session",
        "instruction": "current question",
        "callback_url": "",
        "event_url": "",
        "request_id": "original-request",
        "request_digest": "digest",
        "evaluation_id": "",
        "case_id": "",
        "run_user": "",
        "cwd": "",
        "agent_preset": "",
        "model": "m",
        "monitor_owner": "python",
        "benchmark": "",
        "question_type": "unknown",
        "dataset_version": "",
        "dataset_sha256": "",
        "reported": 0,
        "undelivered": [],
        "reports_closed": False,
        "event_delivery": "idle",
        "result_delivery": "idle",
        "result_report": None,
        "result": None,
        "error": None,
        "release_state": "not_required",
        "cancel_state": "none",
        "terminal_status": None,
        "done": False,
        "stage": "executing",
        "lifecycle": "query-pending",
        "replay_id": "original-replay",
        "replay_record": reference,
        "history_timeline_sha256": timeline["sha256"],
    }))
    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=lambda _config: harness,
    )
    service._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: service.run_state("query-stage-run")["status"] == "completed",
            "the continued query",
        )
        assert harness.prompts == [("current question", "original-session")]
        assert harness.histories == [None]
        assert harness.history_timelines == [None]
        assert service.run_state("query-stage-run")["run_id"] == "query-stage-run"
        saved = json.loads(
            (home / "evaluation-runs" / "query-stage-run" / "state.json").read_text()
        )
        assert saved["history_timeline_sha256"] == timeline["sha256"]
    finally:
        service.close()


def test_a_timeline_run_resumes_with_its_original_table_and_legacy_has_no_digest(tmp_path) -> None:
    """The accepted table is read back from its record and reaches the replay again."""
    home = _replay_pending_state(tmp_path)
    harness = _FakeHarness()
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=lambda _config: harness,
    )
    service._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: service.run_state("resume-run")["status"] == "completed",
            "the resumed timed run to settle",
        )
        assert harness.histories == [[
            {"role": "user", "content": "earlier question"},
            {"role": "assistant", "content": "earlier answer"},
        ]]
        assert harness.history_timelines == [_timeline_for(harness.histories[0])]
        saved = json.loads(
            (home / "evaluation-runs" / "resume-run" / "state.json").read_text()
        )
        assert saved["history_timeline_sha256"] == harness.history_timelines[0]["sha256"]
    finally:
        service.close()

    legacy_home = _replay_pending_state(tmp_path / "legacy", table="legacy")
    legacy_harness = _FakeHarness()
    legacy_harness.gate.set()
    legacy = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(legacy_home)),
        harness_factory=lambda _config: legacy_harness,
    )
    legacy._await_recovery(timeout=30.0)
    try:
        _wait_for(
            lambda: legacy.run_state("resume-run")["status"] == "completed",
            "the resumed legacy run to settle",
        )
        assert legacy_harness.history_timelines == [None]
        assert legacy_harness.histories == [[
            {"role": "user", "content": "earlier question"},
            {"role": "assistant", "content": "earlier answer"},
        ]]
        assert "history_timeline_sha256" not in legacy.run_state("resume-run")
    finally:
        legacy.close()


def test_a_timeline_run_refuses_recovery_when_its_record_lost_the_table(tmp_path) -> None:
    """A recorded run with a table digest cannot resume from a downgraded history list."""
    home = _replay_pending_state(tmp_path, table="deleted")
    started: list[str] = []

    def record_execution(_config):
        started.append("started")
        raise AssertionError("no harness")

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(home)),
        harness_factory=record_execution,
    )
    service._await_recovery(timeout=30.0)
    try:
        state = service.run_state("resume-run")
        assert state["status"] == "failed"
        assert state["error"] == (
            "replay record missing or digest mismatch; replay not resumed"
        )
        assert started == []
    finally:
        service.close()


@pytest.mark.parametrize(
    "task",
    [
        {"instruction": "ordinary question", "history_timeline": _timeline_for([{"role": "user", "content": "x"}])},
        {"instruction": "ordinary question", "history_timeline": {}},
    ],
    ids=["table-without-history", "empty-table-without-history"],
)
def test_an_ordinary_question_with_a_timeline_is_rejected(task) -> None:
    harness = _FakeHarness()
    service = _service(harness)
    try:
        with pytest.raises(ValueError, match="history_timeline"):
            service.start_run(task)
        assert harness.started == 0
    finally:
        service.close()


def _human_event(session_id: str, event: dict[str, Any]) -> Notification:
    return Notification(
        method="session.event",
        payload={"sessionId": session_id, "event": event},
    )


class _HumanWaitHarness(_FakeHarness):
    """Emits host-shaped session events for one ask_user_question call."""

    def __init__(self, *, native: bool = False) -> None:
        super().__init__()
        if native:
            self.capabilities = ["session-monitor-v1"]
        self.ask_sent = threading.Event()
        self.result_sent = threading.Event()
        self.result_gate = threading.Event()
        self.result_event: dict[str, Any] | None = None
        self.deadline_event: dict[str, Any] | None = None
        self.ask_arguments = '{"questions":[{"id":"q","question":"private question"}]}'
        self.session_id = ""

    def run(self, instruction: str, *, session_id=None, on_notification=None,
            before_deliver=None, monitor_context=None, **kwargs: Any):
        if before_deliver is not None:
            before_deliver()
        self.session_id = session_id or ""
        self.prompts.append((instruction, self.session_id))
        self.started_gate.set()
        on_notification(_human_event(self.session_id, {
            "type": "tool/call", "seq": 2,
            "data": {"turn": 1, "step": 1, "callId": "call-q",
                     "name": "ask_user_question", "arguments": self.ask_arguments},
        }))
        on_notification(_human_event(self.session_id, {"type": "tool/result", "seq": 3, "data": {}}))
        on_notification(_human_event("other-session", {
            "type": "user-question/answered", "data": {"callId": "call-q"},
        }))
        self.ask_sent.set()
        self.gate.wait(timeout=5)
        if self.deadline_event is not None:
            on_notification(_human_event(self.session_id, self.deadline_event))
        if self.result_event is not None:
            on_notification(_human_event(self.session_id, self.result_event))
        self.result_sent.set()
        self.result_gate.wait(timeout=5)
        notifications = [
            _human_event(self.session_id, {"type": "turn/end", "seq": 5,
                                           "data": {"turn": 1, "reason": {"kind": "completed"}}}),
            Notification(method="session.status", payload={"sessionId": self.session_id, "status": "idle"}),
        ]
        for notification in notifications:
            on_notification(notification)
        return _FakeResult("done", "completed", self.session_id, [], notifications)

    def monitor_status(self, session_id: str, run_id: str) -> dict[str, Any]:
        return {"sessionId": session_id, "runId": run_id, "phase": "accepted",
                "acceptedThrough": 1, "pending": 0}


def test_ask_user_question_marks_waiting_human_alerts_and_clears_on_answer(
    tmp_path: Path, capsys,
) -> None:
    """Unanswered ask_user_question is visible in state, readiness and a host log."""
    harness = _HumanWaitHarness()
    harness.result_event = {
        "type": "tool/result", "seq": 3,
        "data": {"message": {"toolCallId": "call-q", "source": {"kind": "tool", "callId": "call-q"}}},
    }
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        api_token="configured-token",
    )
    try:
        run_id = service.start_run({"instruction": "work", "session_id": "human-session"})
        _wait_for(harness.ask_sent.is_set, "the question call event")
        state = service.run_state(run_id)
        assert state["status"] == "running"
        assert state["execution_state"] == "waiting_human"
        assert state["waiting_for_human"] == {"pending_calls": ["call-q"]}
        progress = state["progress"]
        assert progress["stage"] == "waiting_human"
        assert progress["waiting_for_human"] is True
        assert progress["pending_human_calls"] == ["call-q"]
        assert progress["stuck"] is False
        later = service.run_progress(run_id, now=time.monotonic() + 100000)
        assert later["waiting_for_human"] is True
        assert later["stuck"] is False
        _ready, report = service.readiness()
        assert report["waiting_for_human"] == [run_id]
        assert report["runs"]["stuck"] == []
        out = capsys.readouterr().out
        assert "waiting for human input" in out
        assert "call-q" in out
        assert "private question" not in out

        harness.gate.set()
        _wait_for(harness.result_sent.is_set, "the matching tool result")
        state = service.run_state(run_id)
        assert state["status"] == "running"
        assert "execution_state" not in state
        assert "waiting_for_human" not in state
        assert state["progress"]["stage"] == "executing"
        assert state["progress"]["waiting_for_human"] is False
        assert state["progress"]["pending_human_calls"] == []
        assert service.readiness()[1]["waiting_for_human"] == []

        harness.result_gate.set()
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")
    finally:
        harness.gate.set()
        harness.result_gate.set()
        service.close()


def test_native_monitor_observer_sees_question_and_clears_on_timeout(tmp_path: Path) -> None:
    """Native monitor runs still observe host notifications before event reporting."""
    harness = _HumanWaitHarness(native=True)
    harness.deadline_event = {
        "type": "tool/execute-deadline", "seq": 3,
        "data": {"callId": "call-q", "selfTimerWon": True, "finalErrorCode": "TOOL_TIMEOUT"},
    }
    harness.result_event = {
        "type": "tool/result", "seq": 4,
        "data": {"message": {"toolCallId": "call-q"}, "error": {"code": "TOOL_TIMEOUT"}},
    }
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        api_token="configured-token",
    )
    try:
        run_id = service.start_run({
            "instruction": "work", "session_id": "native-human",
            "event_url": "http://monitor.invalid/v1/events",
        })
        _wait_for(harness.ask_sent.is_set, "the native question call")
        state = service.run_state(run_id)
        assert service._runs[run_id].monitor_owner == "native"
        assert state["execution_state"] == "waiting_human"
        assert service.readiness()[1]["waiting_for_human"] == [run_id]

        harness.gate.set()
        _wait_for(harness.result_sent.is_set, "the matching timeout result")
        state = service.run_state(run_id)
        assert "execution_state" not in state
        assert state["progress"]["waiting_for_human"] is False
        assert service.readiness()[1]["waiting_for_human"] == []
        harness.result_gate.set()
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")
    finally:
        harness.gate.set()
        harness.result_gate.set()
        service.close()


@pytest.mark.parametrize("clear_event", [
    {"type": "user-question/answered", "seq": 3, "data": {"callId": "call-q", "answeredBy": "unattributed"}},
    {"type": "tool/result", "seq": 3, "data": {"message": {"toolCallId": "call-q"},
                                                "error": {"code": "ASK_CANCELLED"}}},
    {"type": "tool/result", "seq": 3, "data": {"message": {"source": {"callId": "call-q"}, "toolCallId": "call-q"},
                                                "error": {"code": "ASK_ABORTED"}}},
    {"type": "turn/end", "seq": 3, "data": {"turn": 1, "reason": {"kind": "aborted"}}},
])
def test_question_wait_clears_on_answer_cancel_abort_or_turn_end(tmp_path: Path, clear_event: dict[str, Any]) -> None:
    harness = _HumanWaitHarness()
    harness.result_event = clear_event
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness,
    )
    try:
        run_id = service.start_run({"instruction": "work", "session_id": "clear-session"})
        _wait_for(harness.ask_sent.is_set, "the question call")
        assert service.run_progress(run_id)["waiting_for_human"] is True
        harness.gate.set()
        _wait_for(harness.result_sent.is_set, "the clearing event")
        assert service.run_progress(run_id)["waiting_for_human"] is False
        harness.result_gate.set()
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")
    finally:
        harness.gate.set()
        harness.result_gate.set()
        service.close()


def test_cancel_request_clears_human_wait_before_harness_confirms() -> None:
    class _CancelGatedHarness(_HumanWaitHarness):
        def __init__(self) -> None:
            super().__init__()
            self.cancel_reached = threading.Event()
            self.confirm_cancel = threading.Event()

        def cancel_session(self, session_id: str) -> None:
            self.cancelled.append(session_id)
            self.cancel_reached.set()
            self.confirm_cancel.wait(timeout=5)
            self.gate.set()
            self.result_gate.set()

    harness = _CancelGatedHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness,
    )
    try:
        run_id = service.start_run({"instruction": "work", "session_id": "cancel-session"})
        _wait_for(harness.ask_sent.is_set, "the question call")
        assert service.run_progress(run_id)["waiting_for_human"] is True
        result: dict[str, Any] = {}

        def run_cancel() -> None:
            result["ok"] = service.cancel(run_id)

        cancel = threading.Thread(target=run_cancel, daemon=True)
        cancel.start()
        _wait_for(harness.cancel_reached.is_set, "cancel to reach harness")
        state = service.run_state(run_id)
        assert state["status"] == "cancelling"
        assert state["progress"]["waiting_for_human"] is False
        assert service.readiness()[1]["waiting_for_human"] == []
        harness.confirm_cancel.set()
        cancel.join(timeout=5)
        assert result["ok"] is True
        assert service.run_state(run_id)["status"] == "cancelled"
        assert service.run_progress(run_id)["pending_human_calls"] == []
    finally:
        harness.gate.set()
        harness.result_gate.set()
        service.close()


def test_unrelated_tools_and_normal_runs_do_not_report_waiting_human(capsys) -> None:
    class _OtherToolHarness(_HumanWaitHarness):
        def __init__(self) -> None:
            super().__init__()
            self.ask_arguments = "{}"

        def run(self, instruction: str, *, session_id=None, on_notification=None,
                before_deliver=None, **kwargs: Any):
            if before_deliver is not None:
                before_deliver()
            self.session_id = session_id or ""
            self.prompts.append((instruction, self.session_id))
            self.started_gate.set()
            on_notification(_human_event(self.session_id, {
                "type": "tool/call", "seq": 2,
                "data": {"turn": 1, "step": 1, "callId": "call-bash",
                         "name": "bash", "arguments": "{}"},
            }))
            self.ask_sent.set()
            self.gate.wait(timeout=5)
            notifications = [
                _human_event(self.session_id, {
                    "type": "tool/result", "seq": 3,
                    "data": {"message": {"toolCallId": "call-bash"}},
                }),
                Notification(method="session.status", payload={"sessionId": self.session_id, "status": "idle"}),
            ]
            for notification in notifications:
                on_notification(notification)
            return _FakeResult("done", "completed", self.session_id, [], notifications)

    harness = _OtherToolHarness()
    service = HarnessService(DeepSeekHarnessConfig(), harness_factory=lambda _config: harness)
    try:
        run_id = service.start_run({"instruction": "work", "session_id": "other-tool"})
        _wait_for(harness.ask_sent.is_set, "the non-question call")
        state = service.run_state(run_id)
        assert state["progress"]["stage"] == "executing"
        assert state["progress"]["waiting_for_human"] is False
        assert "execution_state" not in state
        assert service.readiness()[1]["waiting_for_human"] == []
        out = capsys.readouterr().out
        assert "waiting for human input" not in out
        harness.gate.set()
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "completion")
    finally:
        harness.gate.set()
        harness.result_gate.set()
        service.close()
