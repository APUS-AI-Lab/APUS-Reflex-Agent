"""Polling a finished run must stay bounded, independent of its event volume."""
from __future__ import annotations

import threading
import time
from typing import Any

from deepseek_harness.api import DeepSeekHarnessConfig
from deepseek_harness.models import Notification
from deepseek_harness.service import HarnessService


class _VerboseHarness:
    """Emits a large event log so the finished state would be huge if expanded."""

    event_count = 400

    def __init__(self) -> None:
        self.started = 0
        self.prompts: list[tuple[str, str]] = []
        self.gate = threading.Event()
        self.started_gate = threading.Event()

    def start(self) -> None:
        self.started += 1

    def run(self, instruction: str, *, session_id=None, before_deliver=None,
            on_notification=None, cwd=None, agent_preset=None, exec_endpoint=None,
            history_messages=None, replay_id=None):
        if before_deliver is not None:
            before_deliver()
        self.prompts.append((instruction, session_id or ""))
        self.started_gate.set()
        self.gate.wait(timeout=5)
        events = [
            {"type": "user/message", "seq": i + 1, "time": i + 1,
             "data": {"content": [{"type": "text", "text": "x" * 200}]}}
            for i in range(self.event_count)
        ]
        events.append({"type": "assistant/message", "seq": self.event_count + 1,
                       "time": self.event_count + 1,
                       "data": {"content": [{"type": "text", "text": "done"}]}})
        notifications = [
            Notification(method="session.event", payload={"sessionId": session_id or "", "event": e})
            for e in events
        ]
        notifications.append(Notification(method="session.status", payload={"status": "idle"}))
        if on_notification is not None:
            for n in notifications:
                on_notification(n)
        return type("R", (), {
            "final_response": "done", "finish_reason": "completed",
            "session_id": session_id or "", "events": events, "notifications": notifications,
        })()

    def request_view(self, session_id, dispatch_seq):
        return None

    def cancel_session(self, session_id):
        self.gate.set()


def test_finished_run_state_is_a_bounded_summary() -> None:
    """The poll response must not carry the event history it would take to keep."""
    harness = _VerboseHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness,
    )
    try:
        run_id = service.start_run({"instruction": "do it", "session_id": "verbose"})
        harness.gate.set()
        deadline = time.monotonic() + 5
        state: dict[str, Any] | None = None
        while time.monotonic() < deadline:
            state = service.run_state(run_id)
            if state and state.get("status") == "completed":
                break
            time.sleep(0.02)

        assert state is not None
        assert state["status"] == "completed"
        assert state["final_response"] == "done"
        assert state["finish_reason"] == "completed"
        assert "events" not in state
        assert "notifications" not in state
        # The whole response stays far below the event volume it would otherwise carry.
        import json
        assert len(json.dumps(state).encode()) < 8192

        full = service.run_state(run_id, include_events=True)
        assert len(full["events"]) == harness.event_count + 1
    finally:
        service.close()
