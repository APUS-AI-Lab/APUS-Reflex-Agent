"""Batch event delivery: order, retry, and delivery_state must stay consistent."""
from __future__ import annotations

import threading
import time
from typing import Any

import pytest

from deepseek_harness.api import DeepSeekHarnessConfig
from deepseek_harness.models import Notification
from deepseek_harness.service import HarnessService


class _RecordingHarness:
    def __init__(self) -> None:
        self.started = 0
        self.prompts: list[tuple[str, str]] = []
        self.gate = threading.Event()
        self.started_gate = threading.Event()
        self.histories: list = []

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
        notifications = [
            Notification(method="session.event", payload={
                "sessionId": session_id or "",
                **({"sourcePhase": "history_replay"} if i == 0 else {}),
                "event": {"type": "turn/start", "seq": i + 1, "time": i + 1, "data": {"turn": 1}},
            })
            for i in range(8)
        ]
        notifications.append(Notification(method="session.status", payload={"status": "idle"}))
        if on_notification is not None:
            for n in notifications:
                on_notification(n)
        return type("R", (), {
            "final_response": "done", "finish_reason": "completed",
            "session_id": session_id or "", "events": [], "notifications": notifications,
        })()

    def request_view(self, session_id, dispatch_seq):
        return None

    def cancel_session(self, session_id):
        self.gate.set()


def test_events_are_delivered_in_batches_with_stable_order(tmp_path) -> None:
    harness = _RecordingHarness()
    batches: list[list[dict[str, Any]]] = []

    class _Sink:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            # The batch payload is a list of event envelopes.
            assert isinstance(payload, list)
            batches.append(payload)

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=_Sink(),
    )
    try:
        run_id = service.start_run({
            "instruction": "do it",
            "evaluation_id": "evaluation-batch",
            "case_id": "case-batch",
            "event_url": "http://autoeval.invalid/v1/events",
            "run_user": "eval-user-batch",
        })
        harness.gate.set()
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            state = service.run_state(run_id)
            if (
                state
                and state.get("delivery_state", {}).get("events") == "delivered"
                and any(item.get("final") for batch in batches for item in batch)
            ):
                break
            time.sleep(0.02)

        assert batches, "events should be delivered in batches"
        assert all(isinstance(batch, list) for batch in batches)
        delivered = [item["delivery_seq"] for batch in batches for item in batch]
        bodies = [item for batch in batches for item in batch]
        assert bodies[0]["event"]["type"] == "run/start"
        assert bodies[1]["source_phase"] == "history_replay"
        assert "source_phase" not in bodies[2]
        assert bodies[1]["event"] == {
            "type": "turn/start", "seq": 1, "time": 1, "data": {"turn": 1},
        }
        assert delivered == sorted(delivered)
        assert len(delivered) >= 8
    finally:
        service.close()
