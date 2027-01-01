"""Delivery must not duplicate large payloads in mutable run state."""

from dataclasses import replace
import json
from pathlib import Path
from typing import Any

import pytest

from deepseek_harness.api import DeepSeekHarnessConfig
from deepseek_harness.service import HarnessService
from test_service import _NATIVE_VIEW, _FakeHarness, _ViewClient, _dispatch_notifications, _wait_for


def test_delivered_request_view_body_is_not_inlined_in_run_state(tmp_path: Path) -> None:
    marker = "request-view-only-payload:"
    runtime_view = {
        **_NATIVE_VIEW,
        "messages": [
            {
                **_NATIVE_VIEW["messages"][0],
                "content": [{"type": "text", "text": marker + "x" * 32_768}],
            }
        ],
    }
    harness = _FakeHarness()
    harness.client = _ViewClient(runtime_view)
    harness.notifications = _dispatch_notifications()[:1]
    harness.gate.set()
    reports: list[dict[str, Any]] = []

    class Receiver:
        def post(self, url: str, payload: list[dict[str, Any]], timeout: float) -> None:
            reports.extend(payload)

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)),
        harness_factory=lambda _config: harness,
        event_callback=Receiver(),
    )
    try:
        run_id = service.start_run(
            {
                "instruction": "Keep the full request-view evidence.",
                "session_id": "root-native",
                "event_url": "http://events.invalid/v1/events",
            }
        )
        _wait_for(
            lambda: service.run_state(run_id)["delivery_state"]["events"] == "delivered",
            "the complete event delivery",
        )
        dispatch = next(report for report in reports if report["event"]["type"] == "llm/dispatch")
        assert dispatch["request_view"] == runtime_view
        assert harness.client.calls == [("root-native", 9)]
        run = service._runs[run_id]
        with run.delivery_condition:
            key = ("root-native", 9)
            assert run.view_files[key].is_file()
            assert run.request_views[key] is None, "a durable view must not remain in the run's RAM cache"
    finally:
        service.close()

    state = tmp_path / "evaluation-runs" / run_id / "state.json"
    assert marker not in state.read_text(encoding="utf-8"), (
        "state.json embeds the delivered request-view body instead of keeping only its reference"
    )


@pytest.mark.parametrize("damage_callback", [False, True], ids=["unchanged", "damaged"])
def test_pending_result_callback_resumes_without_inlining_the_result(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, damage_callback: bool,
) -> None:
    monkeypatch.setenv("DSH_DELIVERY_MAX_ATTEMPTS", "1")
    monkeypatch.setenv("DSH_DELIVERY_RECOVERY_ATTEMPTS", "0")
    response = "result-callback-only-payload:" + "x" * 65_536
    original_reports: list[dict[str, Any]] = []
    recovered_reports: list[dict[str, Any]] = []

    class Harness(_FakeHarness):
        def run(self, *args: Any, **kwargs: Any):
            return replace(super().run(*args, **kwargs), final_response=response)

    class Unavailable:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            original_reports.append(payload)
            raise OSError("callback unavailable")

    class Receiver:
        def post(self, url: str, payload: dict[str, Any], timeout: float) -> None:
            recovered_reports.append(payload)

    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path))
    harness = Harness()
    harness.gate.set()
    service = HarnessService(config, harness_factory=lambda _: harness, result_callback=Unavailable())
    try:
        run_id = service.start_run({
            "instruction": "Return the saved result.",
            "callback_url": "http://benchmark.invalid/jobs/one/backend-result",
        })
        _wait_for(
            lambda: service.run_state(run_id)["status"] == "completed"
            and service.run_state(run_id)["delivery_state"]["result"] == "failed",
            "the original result and failed callback",
        )
    finally:
        service.close()

    state = tmp_path / "evaluation-runs" / run_id / "state.json"
    saved = state.read_text(encoding="utf-8")
    assert "result-callback-only-payload:" not in saved
    if damage_callback:
        callback_file = json.loads(saved)["result_report_record"]["file"]
        (state.parent / "records" / callback_file).write_text("{}", encoding="utf-8")

    def refuse_execution(_: DeepSeekHarnessConfig):
        raise AssertionError("recovering a result must not start the harness")

    recovered = HarnessService(config, harness_factory=refuse_execution, result_callback=Receiver())
    try:
        recovered._await_recovery(timeout=5)
        if damage_callback:
            assert recovered_reports == []
            delivery = recovered.run_state(run_id)["delivery_state"]
            assert delivery["result"] == "failed"
            assert "result callback record" in delivery["error"]
        else:
            _wait_for(
                lambda: recovered.run_state(run_id)["delivery_state"]["result"] == "delivered",
                "result callback recovery",
            )
            assert recovered_reports == original_reports[:1]
            assert recovered_reports[0]["result"]["final_response"] == response
        assert len(harness.prompts) == 1
    finally:
        recovered.close()
