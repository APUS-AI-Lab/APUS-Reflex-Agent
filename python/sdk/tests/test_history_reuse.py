"""History reuse request and durable-reference behavior."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from deepseek_harness.api import DeepSeekHarnessConfig
from deepseek_harness.service import HarnessService
from test_service import _FakeHarness, _serve, _wait_for


@pytest.fixture(autouse=True)
def _disable_session_release(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("DSH_RELEASE_SESSION_AFTER_RUN", raising=False)
    monkeypatch.delenv("DSH_SERVICE_TOKEN", raising=False)


def _reuse() -> dict[str, Any]:
    return {
        "source_session_id": "old-session",
        "source_replay_id": "old-replay",
        "source_events": [
            {"type": "debug/history-replay-intent", "seq": 0, "time": 1, "data": {}},
            {"type": "debug/history-replay", "seq": 1, "time": 2, "data": {}},
        ],
    }


def test_history_reuse_reaches_the_harness_and_is_stored_by_reference(tmp_path: Path) -> None:
    harness = _FakeHarness()
    harness.capabilities = ["history-timeline-v1", "history-reuse-v1"]
    harness.gate.set()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness,
    )
    reuse = _reuse()
    try:
        run_id = service.start_run({
            "history_messages": [{"role": "user", "content": "old"}],
            "current_user_query": "new",
            "session_id": "new-session",
            "request_id": "new-replay",
            "history_reuse": reuse,
        })
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "the reused run")
        assert harness.history_reuses == [reuse]
        state = json.loads((tmp_path / "evaluation-runs" / run_id / "state.json").read_text())
        assert "history_reuse" not in state
        reference = state["history_reuse_record"]
        saved = json.loads((tmp_path / "evaluation-runs" / run_id / "records" / reference["file"]).read_text())
        assert saved == reuse
    finally:
        service.close()


def test_capabilities_include_history_reuse(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("DSH_MAX_RUNTIMES", "32")
    harness = _FakeHarness()
    harness.capabilities = ["history-timeline-v1", "replay-concurrency-v1", "history-reuse-v1"]
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness,
    )
    try:
        from http.server import ThreadingHTTPServer
        from urllib.request import Request, urlopen
        from deepseek_harness.service import _handler
        service._api_token = "test-token"
        server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
        import threading
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with urlopen(Request(
                f"http://127.0.0.1:{server.server_port}/v1/capabilities",
                headers={"Authorization": "Bearer test-token"},
            ), timeout=5) as response:
                body = json.load(response)
        finally:
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)
        assert response.status == 200
        assert "history-reuse-v1" in body["features"]
        assert body["limits"]["max_case_concurrency"] == 32
    finally:
        service.close()


def test_history_reuse_refuses_a_runtime_without_the_capability(tmp_path: Path) -> None:
    harness = _FakeHarness()
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: harness,
    )
    try:
        with pytest.raises(ValueError, match="history-reuse-v1"):
            service.start_run({
                "history_messages": [{"role": "user", "content": "old"}],
                "current_user_query": "new",
                "session_id": "new-session",
                "history_reuse": _reuse(),
            })
        assert harness.started == 1
        assert not harness.prompts
    finally:
        service.close()
