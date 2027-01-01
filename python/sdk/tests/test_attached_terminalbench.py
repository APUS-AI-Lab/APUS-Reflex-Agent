import importlib
import json

import pytest

ORIGIN = "http://127.0.0.1:19144"
JOB_ID = "a" * 32
QUERY = "Run the configured sample."
QUERY_SHA = "fc36ff2db01ccc09eeb2b272959275612818c1e9797127c5b957777668ac3408"


def policy_module():
    name = "deepseek_harness.attached_terminalbench"
    assert importlib.util.find_spec(name) is not None, "missing configurable attached task policy"
    return importlib.import_module(name)


def configured_policy(tmp_path, monkeypatch, version):
    manifest = tmp_path / "approved-cases.json"
    manifest.write_text(json.dumps({"sample": QUERY_SHA}), encoding="utf-8")
    monkeypatch.setenv("DSH_ATTACHED_TB_VERSION", version)
    monkeypatch.setenv("DSH_ATTACHED_TB_EXEC_ORIGIN", ORIGIN)
    monkeypatch.setenv("DSH_ATTACHED_TB_CASE_MANIFEST", str(manifest))
    return policy_module().AttachedTerminalBench.from_environment()


def request(version):
    return {
        "task": {
            "task_id": "sample", "case_id": "sample", "benchmark": "terminalbench",
            "dataset_version": version, "cwd": "/app", "agent_preset": "benchmark-task",
        },
        "exec_endpoint": ORIGIN,
        "callback_url": f"{ORIGIN}/jobs/{JOB_ID}/backend-result",
        "instruction": f"\n{QUERY}\n",
        "history": None,
        "request_id": JOB_ID,
        "evaluation_id": "one-case",
        "requested_session": f"session-{JOB_ID}",
    }


@pytest.mark.parametrize("version", ["TB40", "TB41", "TB50"])
def test_startup_version_selects_the_approved_case(tmp_path, monkeypatch, version):
    policy = configured_policy(tmp_path, monkeypatch, version)
    assert policy is not None
    assert policy.allows(**request(version))
    other = "TB40" if version != "TB40" else "TB41"
    assert not policy.allows(**request(other))


@pytest.mark.parametrize("field, value", [
    ("task_id", "other"), ("case_id", "other"), ("benchmark", "terminalhorizon"),
    ("cwd", "/"), ("agent_preset", "default"), ("llm", {"model": "override"}),
])
def test_task_fields_cannot_override_deployment(tmp_path, monkeypatch, field, value):
    policy = configured_policy(tmp_path, monkeypatch, "TB40")
    payload = request("TB40")
    payload["task"][field] = value
    assert not policy.allows(**payload)


@pytest.mark.parametrize("override", [
    {"exec_endpoint": "http://127.0.0.1:19145"},
    {"callback_url": f"{ORIGIN}/jobs/{'b' * 32}/backend-result"},
    {"requested_session": "a" * 32},
    {"instruction": f"{QUERY} One more thing."},
    {"history": []},
    {"request_id": ""},
    {"evaluation_id": ""},
])
def test_execution_rejects_modified_instruction_or_job_route(tmp_path, monkeypatch, override):
    policy = configured_policy(tmp_path, monkeypatch, "TB40")
    assert not policy.allows(**(request("TB40") | override))


def test_all_approved_cases_are_available(tmp_path, monkeypatch):
    configured_policy(tmp_path, monkeypatch, "TB40")
    manifest = tmp_path / "approved-cases.json"
    manifest.write_text(json.dumps({"sample": QUERY_SHA, "second": QUERY_SHA}), encoding="utf-8")
    policy = policy_module().AttachedTerminalBench.from_environment()
    payload = request("TB40")
    payload["task"].update(task_id="second", case_id="second")
    assert policy.allows(**payload)
    payload["task"].update(task_id="other", case_id="other")
    assert not policy.allows(**payload)


@pytest.mark.parametrize("key, invalid", [
    ("DSH_ATTACHED_TB_VERSION", "TerminalBench"),
    ("DSH_ATTACHED_TB_EXEC_ORIGIN", "http://localhost:19144"),
    ("DSH_ATTACHED_TB_EXEC_ORIGIN", "http://127.0.0.1:65536"),
    ("DSH_ATTACHED_TB_EXEC_ORIGIN", "http://127.0.0.1:19144/"),
    ("DSH_ATTACHED_TB_CASE_MANIFEST", "relative.json"),
    ("DSH_ATTACHED_TB_CASE_MANIFEST", ""),
])
def test_invalid_deployment_settings_fail_at_startup(tmp_path, monkeypatch, key, invalid):
    configured_policy(tmp_path, monkeypatch, "TB40")
    monkeypatch.setenv(key, invalid)
    with pytest.raises(ValueError, match=key):
        policy_module().AttachedTerminalBench.from_environment()


def test_no_configuration_disables_special_execution(monkeypatch):
    for env in ("DSH_ATTACHED_TB_VERSION", "DSH_ATTACHED_TB_EXEC_ORIGIN", "DSH_ATTACHED_TB_CASE_MANIFEST"):
        monkeypatch.delenv(env, raising=False)
    assert policy_module().AttachedTerminalBench.from_environment() is None


def test_attached_harbor_evaluation_accepts_only_the_configured_swebench_trial(tmp_path, monkeypatch):
    module = policy_module()
    assert hasattr(module, "AttachedHarborEvaluation"), "attached SDK cannot approve an official non-TerminalBench trial"
    manifest = tmp_path / "approved-cases.json"
    manifest.write_text(json.dumps({"sample": QUERY_SHA}), encoding="utf-8")
    for field, value in {
        "BENCHMARK": "swebench", "VERSION": "verified", "CWD": "/testbed",
        "EXEC_ORIGIN": ORIGIN, "CASE_MANIFEST": str(manifest),
    }.items():
        monkeypatch.setenv(f"DSH_ATTACHED_HARBOR_{field}", value)
    policy = module.AttachedHarborEvaluation.from_environment()
    payload = request("verified")
    payload["task"].update(benchmark="swebench", cwd="/testbed")
    assert policy.allows(**payload)

    for field, value in {"benchmark": "terminalbench", "dataset_version": "other", "cwd": "/app", "llm": {"model": "override"}}.items():
        assert not policy.allows(**(payload | {"task": payload["task"] | {field: value}}))
    assert not policy.allows(**(payload | {"instruction": QUERY + " Changed."}))
    assert not policy.allows(**(payload | {"callback_url": f"{ORIGIN}/jobs/{'b' * 32}/backend-result"}))
    assert not policy.allows(**(payload | {"exec_endpoint": "http://127.0.0.1:19145"}))


def test_manifest_rejects_duplicate_case_ids(tmp_path, monkeypatch):
    configured_policy(tmp_path, monkeypatch, "TB40")
    (tmp_path / "approved-cases.json").write_text(
        f'{{"sample":"{QUERY_SHA}","sample":"{QUERY_SHA}"}}', encoding="utf-8",
    )
    with pytest.raises(ValueError, match="duplicate case"):
        policy_module().AttachedTerminalBench.from_environment()
