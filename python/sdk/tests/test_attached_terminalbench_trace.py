import hashlib
import importlib
import json

import pytest


ORIGIN = "http://10.92.64.230:19220"
QUERY = "Run the configured sample."
DIGEST = hashlib.sha256(QUERY.encode()).hexdigest()


def load_policy(tmp_path, monkeypatch, manifest=None):
    name = "deepseek_harness.attached_terminalbench_trace"
    assert importlib.util.find_spec(name) is not None, "missing free-execution policy"
    path = tmp_path / "trace-cases.json"
    path.write_text(json.dumps(manifest or {"TB40": {"sample": DIGEST}, "TB41": {"other": DIGEST}}))
    monkeypatch.setenv("DSH_TRACE_CASE_MANIFEST", str(path))
    monkeypatch.setenv("DSH_TRACE_EXEC_ORIGIN", ORIGIN)
    monkeypatch.setenv("DSH_TRACE_SERVICE_TOKEN", "fixture-token")
    monkeypatch.setenv("DSH_TRACE_RESULT_CALLBACK_BASES", ORIGIN)
    return importlib.import_module(name).AttachedTerminalBenchTrace.from_environment()


def request(version="TB40"):
    return {
        "task": {
            "task_id": f"{version}/sample",
            "benchmark": "terminalbench-trace",
            "dataset_version": version,
            "agent_preset": "terminalbench-trace",
            "trigger_kind": "manual",
            "metadata": {"case_id": "sample"},
            "request_id": "web-tb-trace-" + "a" * 32,
            "run_user": "web-tb-trace-" + "a" * 32,
            "exec_endpoint": ORIGIN,
            "callback_url": f"{ORIGIN}/jobs/{'b' * 32}/backend-result",
            "cwd": "/app",
        },
        "instruction": QUERY,
        "history": None,
        "requested_session": "trace-" + "a" * 32,
    }


def test_accepts_a_plain_trace_run_and_normalizes_official_markdown(tmp_path, monkeypatch):
    policy = load_policy(tmp_path, monkeypatch)
    body = request()
    body["instruction"] = f"<!-- harbor-canary GUID fixture -->\r\n\r\n{QUERY}\r\n"
    assert policy.allows(**body)


@pytest.mark.parametrize("change", [
    {"evaluation_id": "evaluation"}, {"case_id": "sample"}, {"event_url": "http://hub.invalid/v1/events"},
    {"llm": {"model": "other"}}, {"trigger_kind": "evaluation"},
    {"benchmark": "terminalbench"}, {"agent_preset": "benchmark-task"},
    {"callback_url": "http://127.0.0.1:19144/jobs/" + "b" * 32 + "/backend-result"},
])
def test_rejects_evaluation_identity_or_an_unapproved_route(tmp_path, monkeypatch, change):
    policy = load_policy(tmp_path, monkeypatch)
    body = request()
    body["task"].update(change)
    assert not policy.allows(**body)


def test_rejects_changed_query_session_and_version(tmp_path, monkeypatch):
    policy = load_policy(tmp_path, monkeypatch)
    assert not policy.allows(**(request() | {"instruction": QUERY + " Changed"}))
    assert not policy.allows(**(request() | {"requested_session": "session-" + "a" * 32}))
    assert not policy.allows(**(request("TB41")))


def test_configuration_is_explicit_and_bounded(tmp_path, monkeypatch):
    for key in ("DSH_TRACE_CASE_MANIFEST", "DSH_TRACE_EXEC_ORIGIN", "DSH_TRACE_SERVICE_TOKEN", "DSH_TRACE_RESULT_CALLBACK_BASES"):
        monkeypatch.delenv(key, raising=False)
    module = importlib.import_module("deepseek_harness.attached_terminalbench_trace")
    assert module.AttachedTerminalBenchTrace.from_environment() is None
    policy = load_policy(tmp_path, monkeypatch)
    monkeypatch.setenv("DSH_TRACE_EXEC_ORIGIN", "https://example.invalid/base")
    with pytest.raises(ValueError, match="DSH_TRACE_EXEC_ORIGIN"):
        module.AttachedTerminalBenchTrace.from_environment()


def test_service_uses_trace_result_sink_without_inheriting_event_reporting(tmp_path, monkeypatch):
    from test_service import _FakeHarness, _wait_for
    from deepseek_harness.api import DeepSeekHarnessConfig
    from deepseek_harness.service import HarnessService

    load_policy(tmp_path, monkeypatch)
    monkeypatch.setenv("DSH_MONITOR_EVENT_URL", "http://hub.invalid/v1/events")

    class Capture:
        def __init__(self):
            self.calls = []

        def post(self, url, payload, timeout):
            self.calls.append((url, payload))

    harness = _FakeHarness()
    harness.gate.set()
    scored_results = Capture()
    trace_results = Capture()
    events = Capture()
    service = HarnessService(
        DeepSeekHarnessConfig(), harness_factory=lambda _config: harness,
        result_callback=scored_results, trace_result_callback=trace_results,
        event_callback=events,
    )
    body = request()
    task = {**body["task"], "instruction": body["instruction"], "session_id": body["requested_session"]}
    try:
        run_id = service.start_run(task)
        _wait_for(lambda: service.run_state(run_id)["status"] == "completed", "trace completion")
        run = service._runs[run_id]
        assert run.execution_mode == "terminalbench-trace"
        assert run.event_url == ""
        from deepseek_harness.service import _native_sdk_monitor_context
        identity = _native_sdk_monitor_context(run)
        assert identity["triggerKind"] == "manual"
        assert identity["benchmark"] == "terminalbench-trace"
        assert "evaluationId" not in identity and "caseId" not in identity
    finally:
        service.close()
    assert not scored_results.calls
    assert not events.calls
    assert len(trace_results.calls) == 1
    payload = trace_results.calls[0][1]
    assert payload["session_id"] == body["requested_session"]
    assert payload["evaluation_id"] == payload["case_id"] == ""
    assert harness.requested_exec_endpoint == ORIGIN
