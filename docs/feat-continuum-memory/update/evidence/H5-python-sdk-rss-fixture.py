"""Measure one Python SDK run with generated history and an isolated runtime."""

from __future__ import annotations

import hashlib
import json
import resource
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from deepseek_harness import DeepSeekHarnessConfig
from deepseek_harness.service import HarnessService
from test_service import _FakeHarness, _wait_for


def peak_kib() -> int:
    return resource.getrusage(resource.RUSAGE_SELF).ru_maxrss


baseline = peak_kib()
size = int(sys.argv[1]) * 1024
with TemporaryDirectory(prefix="python-sdk-history-measurement-") as temporary:
    home = Path(temporary)
    history = [
        {"role": "user" if index % 2 == 0 else "assistant",
         "content": f"history-fixture-{index:04}:" + "a" * (64 * 1024 - 21)}
        for index in range(0, size, 64 * 1024)
    ]
    harness = _FakeHarness()
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(home)), harness_factory=lambda _: harness)
    request = {
        "history_messages": history, "current_user_query": "current fixture question",
        "session_id": "fixture-session", "request_id": "fixture-request",
    }
    request_bytes = len(json.dumps(request, ensure_ascii=False).encode("utf-8"))
    try:
        run = service.start_run(request, request_bytes=request_bytes)
        assert harness.started_gate.wait(3), "runtime did not receive the replay"
        directory = home / "evaluation-runs" / run
        running_state = (directory / "state.json").read_bytes()
        state = json.loads(running_state)
        assert b"history-fixture-" not in running_state
        reference = state["replay_record"]
        history_file = directory / "records" / reference["file"]
        with history_file.open("rb") as stream:
            assert hashlib.file_digest(stream, "sha256").hexdigest() == reference["sha256"]
        assert history_file.stat().st_size == reference["bytes"]
        assert harness.histories == [history]
        assert harness.replay_ids == ["fixture-request"]
        harness.gate.set()
        _wait_for(lambda: service.run_state(run)["status"] == "completed", "the synthetic run to settle")
    finally:
        harness.gate.set()
        service.close()
    final = (directory / "state.json").read_bytes()
    assert b"history-fixture-" not in final
    assert max(len(final), len(running_state)) < 16 * 1024
    peak = peak_kib()
    print(json.dumps({
        "request_bytes": request_bytes, "history_records": len(history), "replay_file_bytes": reference["bytes"],
        "running_state_bytes": len(running_state), "final_state_bytes": len(final),
        "baseline_rss_kib": baseline, "peak_rss_kib": peak, "rss_increase_kib": peak - baseline,
    }))
