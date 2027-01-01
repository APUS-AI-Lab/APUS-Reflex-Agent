"""History seeding must never send a live prompt or grant reuse of unverified data."""
from __future__ import annotations

import json
import threading
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import pytest

from deepseek_harness.api import DeepSeekHarnessConfig
from deepseek_harness.service import HarnessService, _handler
from test_service import _FakeHarness, _wait_for


HISTORY = [{"role": "user", "content": "hello"}, {"role": "assistant", "content": "world"}]
BATCH = dict(evaluation_id="eval", run_user="owner", trace_user_id="viewer", benchmark="fixture",
             dataset_version="v1", dataset_sha256="d" * 64)
SEED = dict(**BATCH, case_id="seed", history_only=True, history_messages=HISTORY,
            case_concurrency=1, history_replay_concurrency=32, request_id="replay", session_id="source")
RECEIPT = dict(receiptSeq=43, sessionId="source", replayId="replay", canPrompt=True,
               historyMode="continuum-active", sourcePersistence="durable", indexPersistence="durable",
               replayedMessages=2, replayedTurns=1, failedCandidates=0, uncoveredSources=0,
               admittedRecords=2, deduplicatedRecords=0, rejectedCandidates=0)


class Runtime(_FakeHarness):
    capabilities = ["history-seed-v1", "history-reuse-v1", "replay-concurrency-v1", "session-release/v1"]

    def __init__(self):
        super().__init__()
        self.client = self
        self.calls = []
        self.released = []
        self.receipt = RECEIPT.copy()
        self.gate.set()

    def debug_session_replay_history(self, session_id, history_messages, **kwargs):
        self.calls.append((session_id, history_messages, kwargs))
        self.started_gate.set()
        assert self.gate.wait(timeout=5)
        return self.receipt

    def release_session(self, session_id, **kwargs):
        self.released.append(session_id)


@pytest.fixture(autouse=True)
def environment(monkeypatch):
    monkeypatch.setenv("DSH_MAX_HISTORY_REPLAY_CONCURRENCY", "32")
    monkeypatch.setenv("DSH_MAX_SESSIONS_PER_RUNTIME", "24")
    monkeypatch.setenv("DSH_MAX_RUNTIMES", "8")
    monkeypatch.delenv("DSH_HOME", raising=False)


def service_at(path, backend):
    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(path) if path else None),
                             harness_factory=lambda _: backend, release_sessions_after_run=True)
    service._await_recovery(2)
    return service


@contextmanager
def http(service):
    service._api_token = "unit"
    server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(service))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    def request(route, task=None, token="unit"):
        body = None if task is None else json.dumps({"protocol_version": "2.0", "task": task}).encode()
        req = Request(f"http://127.0.0.1:{server.server_port}/v1/{route}", data=body,
                      headers={"Authorization": "Bearer " + token, "Content-Type": "application/json"})
        try:
            with urlopen(req, timeout=5) as response:
                return response.status, json.load(response)
        except HTTPError as error:
            return error.code, json.load(error)

    try:
        yield request
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
        service.close()


def branch(seed_id, index=1):
    return dict(**BATCH, case_id=f"q{index}", request_id=f"request{index}", session_id=f"session{index}",
                current_user_query=f"Question {index}", history_seed_run_id=seed_id,
                history_reuse=dict(source_session_id="source", source_replay_id="replay", source_through_seq=43))


def test_twenty_branches_use_one_seed_after_release_and_restart(tmp_path):
    runtime = Runtime()
    service = service_at(tmp_path, runtime)
    try:
        seed_id = service.start_run(SEED)
        _wait_for(lambda: runtime.released, "released seed")
    finally:
        service.close()
    service = service_at(tmp_path, runtime)
    try:
        assert service.start_run(SEED) == seed_id
        assert service.run_state(seed_id)["history_receipt"] == RECEIPT
        requests = [branch(seed_id, i) for i in range(20)]
        runtime.gate.clear()
        run_ids = [service.start_run(req) for req in requests]
        _wait_for(lambda: len(runtime.prompts) == 20, "20 independent branches")
        assert len(set(run_ids)) == 20
        assert set(runtime.prompts) == {(req["current_user_query"], req["session_id"]) for req in requests}
        assert runtime.histories == [HISTORY] * 20
        assert runtime.history_reuses == [requests[0]["history_reuse"]] * 20
        assert len(runtime.calls) == 1
        runtime.gate.set()
        _wait_for(lambda: len(runtime.released) == 21, "all branch releases")
        for run_id in run_ids:
            assert service.run_state(run_id)["status"] == "completed"
            state = json.loads((tmp_path / "evaluation-runs" / run_id / "state.json").read_bytes())
            assert state["history_seed_run_id"] == seed_id and state["replay_record"] is None
    finally:
        runtime.gate.set()
        service.close()


def test_history_seed_refuses_cross_owner_or_wrong_reference_and_session_reuse(tmp_path):
    runtime = Runtime()
    service = service_at(tmp_path, runtime)
    try:
        seed = service.start_run(SEED)
        _wait_for(lambda: runtime.released, "seed release")
        task = branch(seed)
        for k in ("evaluation_id", "run_user", "trace_user_id", "dataset_sha256", "dataset_version", "benchmark"):
            with pytest.raises(ValueError):
                service.start_run({**task, k: "another"})
        for k, value in [("source_session_id", "other"), ("source_replay_id", "other"),
                         ("source_through_seq", 44), ("source_through_seq", True)]:
            with pytest.raises(ValueError):
                service.start_run({**task, "history_reuse": {**task["history_reuse"], k: value}})
        with pytest.raises(ValueError):
            service.start_run({**task, "history_messages": HISTORY})
        with pytest.raises(ValueError):
            service.start_run({**task, "history_seed_run_id": "../../other"})
        with pytest.raises(ValueError):
            service.start_run({**task, "session_id": "source"})
        with pytest.raises(ValueError):
            service.start_run({**task, "history_seed_run_id": seed, "history_reuse": None})
        with pytest.raises(ValueError):
            service.start_run({**task, "history_seed_run_id": None})
        assert not runtime.prompts
        service.start_run(task)
        _wait_for(lambda: "session1" in runtime.released, "branch release")
        with pytest.raises(ValueError):
            service.start_run({**branch(seed, 2), "session_id": "session1"})
        with pytest.raises(ValueError):
            service.start_run({"instruction": "must not mutate the history", "session_id": "source"})
        with pytest.raises(ValueError):
            service.start_run({**branch(seed, 2), "history_messages": HISTORY, "history_reuse": task["history_reuse"],
                               "history_seed_run_id": seed})
        assert runtime.prompts == [("Question 1", "session1")]
    finally:
        service.close()


@pytest.mark.parametrize("bad", [
    {"receiptSeq": None}, {"receiptSeq": -1}, {"receiptSeq": False}, {"replayedMessages": 3},
    {"canPrompt": False}, {"sourcePersistence": "unverified"}, {"indexPersistence": "pending"},
    {"failedCandidates": 1}, {"uncoveredSources": 1}, {"sessionId": "unrelated"}, {"replayId": "unrelated"},
])
def test_bad_receipt_never_produces_a_seed_or_a_prompt(tmp_path, bad):
    runtime = Runtime()
    runtime.receipt.update(bad)
    service = service_at(tmp_path, runtime)
    try:
        seed = service.start_run(SEED)
        _wait_for(lambda: runtime.released, "failed seed release")
        assert service.run_state(seed)["status"] == "failed"
        with pytest.raises(ValueError):
            service.start_run(branch(seed))
        assert not runtime.prompts
    finally:
        service.close()


def test_history_seed_capabilities_and_input_rejections(tmp_path, monkeypatch):
    monkeypatch.delenv("DSH_MAX_HISTORY_REPLAY_CONCURRENCY")
    runtime = Runtime()
    runtime.capabilities = ["history-reuse-v1", "replay-concurrency-v1", "session-release/v1"]
    with http(service_at(tmp_path, runtime)) as request:
        caps = request("capabilities")[1]
        assert "history-seed-v1" not in caps["features"]
        assert caps["limits"]["max_history_replay_concurrency"] == 16
        assert "max_sessions_per_runtime" not in caps["limits"]
        assert request("runs", {**SEED, "history_replay_concurrency": 16})[0] == 400
    with http(service_at(None, Runtime())) as request:
        assert "history-seed-v1" not in request("capabilities")[1]["features"]
        assert request("runs", {**SEED, "history_replay_concurrency": 16})[0] == 400
    runtime = Runtime()
    with http(service_at(tmp_path, runtime)) as request:
        assert request("runs", SEED)[0] == 400
        for bad in [{"current_user_query": "never send"}, {"history_only": 1}, {"history_messages": []},
                    {"history_reuse": {}}, {"instruction": "never send"}, {"llm": {"model": "other"}}]:
            assert request("runs", {**SEED, "history_replay_concurrency": 16, **bad})[0] == 400
    assert not runtime.calls and not runtime.prompts


def test_tampered_seed_fails_before_prompt_and_cancel_cannot_create_a_source(tmp_path):
    runtime = Runtime()
    service = service_at(tmp_path, runtime)
    try:
        seed = service.start_run(SEED)
        _wait_for(lambda: runtime.released, "seed release")
        record, = (tmp_path / "evaluation-runs" / seed / "records").glob("replay-*.json")
        record.write_text("[]")
        run = service.start_run(branch(seed))
        _wait_for(lambda: "session1" in runtime.released, "corrupt branch release")
        assert service.run_state(run)["status"] == "failed" and not runtime.prompts
        runtime.gate.clear()
        runtime.started_gate.clear()
        cancelled = service.start_run({**SEED, "session_id": "cancelled", "request_id": "abort"})
        assert runtime.started_gate.wait(2)
        assert service.cancel(cancelled)
        assert service.run_state(cancelled)["status"] == "cancelled"
        assert not runtime.prompts
    finally:
        runtime.gate.set()
        service.close()


def test_pending_seed_recovery_keeps_replay_identity_without_sending_a_question(tmp_path):
    runtime = Runtime()
    service = service_at(tmp_path, runtime)
    try:
        seed = service.start_run(SEED)
        _wait_for(lambda: runtime.released, "seed release")
    finally:
        service.close()
    path = tmp_path / "evaluation-runs" / seed / "state.json"
    stored = json.loads(path.read_bytes())
    stored.update(done=False, terminal_status=None, result_record=None, result=None,
                  lifecycle="replay-pending", release_state="pending")
    path.write_text(json.dumps(stored))
    resumed = Runtime()
    service = service_at(tmp_path, resumed)
    try:
        assert service.run_state(seed)["status"] == "completed"
        assert not resumed.prompts and len(resumed.calls) == 1
        assert resumed.calls[0][2]["replay_id"] == "replay"
        assert resumed.released == ["source"]
    finally:
        service.close()


@pytest.mark.parametrize('mode', ['legacy', 'snapshot', 'wrong-snapshot', 'missing-snapshot'])
def test_seed_and_reference_cross_real_http_and_python_rpc_without_an_extra_prompt(tmp_path, mode):
    import sys
    from deepseek_harness.api import DeepSeekHarness

    calls = tmp_path / "rpc.jsonl"
    script = tmp_path / "runtime.py"
    script.write_text('''
import json, sys
with open(sys.argv[1], 'w') as f:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg['method']
        params = msg.get('params') or {}
        print(json.dumps([method, params]), file=f, flush=True)
        if method == 'initialize':
            result = {'serverInfo': {'name': 'fixture'}, 'capabilities': [
                'history-seed-v1', 'history-reuse-v1', 'replay-concurrency-v1', 'native-replay-pressure-v1',
                'history-snapshot-v1']}
        elif method == 'debug/session/replay-history':
            result = dict(RECEIPT, sessionId=params['sessionId'], replayId=params['replayId'])
            if params.get('historySnapshot'):
                if 'settledReuse' not in params or sys.argv[2] == 'snapshot':
                    result['snapshotId'] = 'a' * 64
                elif sys.argv[2] == 'wrong-snapshot':
                    result['snapshotId'] = 'b' * 64
        elif method == 'session/prompt':
            events = [
                {'type': 'agent/inbox/spliced', 'seq': 44, 'data': {'inserted': [{'id': 'question'}]}},
                {'type': 'assistant/message', 'seq': 45, 'data': {'message': {'content': [{'type':'text','text':'ok'}]}}},
                {'type': 'turn/end', 'seq': 46, 'data': {'reason': {'kind':'completed'}}},
            ]
            for event in events:
                print(json.dumps({'jsonrpc':'2.0', 'method':'session.event', 'params':{
                    'sessionId':params['sessionId'], 'event':event}}), flush=True)
            print(json.dumps({'jsonrpc':'2.0', 'method':'session.status', 'params':{
                'sessionId':params['sessionId'], 'status':'idle'}}), flush=True)
            result = {'messageId':'question'}
        elif method == 'shutdown':
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({'jsonrpc':'2.0', 'id':msg['id'], 'result':result}), flush=True)
        if method == 'shutdown':
            break
'''.replace('RECEIPT', repr(RECEIPT)))
    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path), request_timeout_seconds=3),
        harness_factory=lambda config: DeepSeekHarness(config, _launch_args=(sys.executable, str(script), str(calls), mode)),
        release_sessions_after_run=False,
    )
    snapshot = mode != 'legacy'
    options = {'history_snapshot': True, 'benchmark': 'beam'} if snapshot else {}
    expected = {**RECEIPT, 'snapshotId': 'a' * 64} if snapshot else RECEIPT
    with http(service) as request:
        status, seed = request('runs', {**SEED, 'case_id': 'beam:1M:1:history', **options})
        assert status == 202, seed
        rid = seed['run_id']
        _wait_for(lambda: service.run_state(rid)['status'] != 'running', 'seed receipt')
        assert request('runs/' + rid)[1]['history_receipt'] == expected
        status, branch_run = request('runs', {**branch(rid), 'case_id': 'beam:1M:1:abstention:0', **options})
        assert status == 202, branch_run
        _wait_for(lambda: service.run_state(branch_run['run_id'])['status'] != 'running', 'query response', timeout=5)
        state = request('runs/' + branch_run['run_id'])[1]
        if mode in ('legacy', 'snapshot'):
            assert state.get('final_response') == 'ok', state
        else:
            assert state['status'] == 'failed' and 'snapshot' in state['error'], state
    records = [json.loads(line) for line in calls.read_text().splitlines()]
    source, fork = [p for method, p in records if method == 'debug/session/replay-history']
    for payload in (source, fork):
        assert payload.get('historySnapshot') is True if snapshot else 'historySnapshot' not in payload
    assert source['historyReplayConcurrency'] == 32 and 'settledReuse' not in source
    assert source['historyMessages'] == fork['historyMessages'] == HISTORY
    assert fork['settledReuse'] == {'sourceSessionId': 'source', 'sourceReplayId': 'replay', 'sourceThroughSeq': 43}
    prompts = [p for method, p in records if method == 'session/prompt']
    if mode in ('legacy', 'snapshot'):
        prompt, = prompts
        assert prompt['sessionId'] == 'session1' and 'historyMessages' not in prompt
        assert prompt.get('historySnapshotId') == 'a' * 64 if snapshot else 'historySnapshotId' not in prompt
    else:
        assert not prompts


class SnapshotRuntime(Runtime):
    capabilities = [*Runtime.capabilities, 'history-snapshot-v1']

    def __init__(self):
        super().__init__()
        self.receipt['snapshotId'] = 'a' * 64
        self.branch_snapshots = []

    def run(self, instruction, *, history_snapshot_id=None, **kwargs):
        self.branch_snapshots.append(history_snapshot_id)
        return super().run(instruction, **kwargs)


SNAPSHOT_SEED = {**SEED, 'benchmark': 'beam', 'history_snapshot': True, 'case_id': 'beam:1M:1:history'}


def snapshot_branch(seed):
    return {**branch(seed), 'benchmark': 'beam', 'history_snapshot': True, 'case_id': 'beam:1M:1:abstention:0'}


def test_snapshot_requires_capability_and_authorized_scope_before_materialization(tmp_path):
    legacy = Runtime()
    with http(service_at(tmp_path, legacy)) as request:
        assert 'history-snapshot-v1' not in request('capabilities')[1]['features']
        assert request('runs', SNAPSHOT_SEED)[0] == 400
    assert not legacy.calls and not legacy.prompts
    runtime = SnapshotRuntime()
    with http(service_at(tmp_path, runtime)) as request:
        assert 'history-snapshot-v1' in request('capabilities')[1]['features']
        for bad in ({'benchmark': 'longmemeval'}, {'history_snapshot': 1}, {'case_id': 'other'}):
            assert request('runs', {**SNAPSHOT_SEED, **bad})[0] == 400
        status, accepted = request('runs', SNAPSHOT_SEED)
        assert status == 202
        _wait_for(lambda: runtime.released, 'seed release')
        assert request('runs', {**SNAPSHOT_SEED, 'history_snapshot': False})[0] == 409
        task = snapshot_branch(accepted['run_id'])
        for bad in ({'case_id': 'beam:1M:2:abstention:0'}, {'history_snapshot': False},
                    {'history_reuse': {'source_session_id': 'source', 'source_replay_id': 'replay',
                                       'source_events': [{}, {}]}}, {'run_user': 'other'},
                    {'evaluation_id': 'other'}, {'benchmark': 'longmemeval'}):
            assert request('runs', {**task, **bad})[0] == 400
        assert len(runtime.calls) == 1 and not runtime.prompts


def test_longmemeval_stays_on_regular_history_even_when_runtime_supports_snapshots(tmp_path):
    runtime = SnapshotRuntime()
    runtime.final_response = 'ok'
    service = service_at(tmp_path, runtime)
    try:
        for index, options in enumerate(({}, {'history_snapshot': False})):
            task = {**BATCH, 'benchmark': 'longmemeval', 'case_id': f'lme-{index}', **options,
                    'session_id': f'lme-session-{index}', 'request_id': f'lme-request-{index}',
                    'history_messages': HISTORY, 'current_user_query': 'Question'}
            with pytest.raises(ValueError, match='snapshot'):
                service.start_run({**task, 'history_snapshot': True})
            run = service.start_run(task)
            _wait_for(lambda: task['session_id'] in runtime.released, 'ordinary release')
            state = service.run_state(run)
            assert state['status'] == 'completed' and 'history_snapshot_id' not in state
            saved = json.loads((tmp_path / 'evaluation-runs' / run / 'state.json').read_bytes())
            assert 'history_snapshot' not in saved and 'confirmed_snapshot_id' not in saved
        assert not runtime.calls and runtime.histories == [HISTORY, HISTORY]
        assert runtime.history_reuses == runtime.branch_snapshots == [None, None]
        assert runtime.prompts == [('Question', 'lme-session-0'), ('Question', 'lme-session-1')]
    finally:
        service.close()


@pytest.mark.parametrize('stage', ['replay-pending', 'query-pending', 'wrong-binding', 'downgrade'])
def test_snapshot_recovery_preserves_binding_or_refuses_before_prompt(tmp_path, stage):
    runtime = SnapshotRuntime()
    service = service_at(tmp_path, runtime)
    try:
        seed = service.start_run(SNAPSHOT_SEED)
        _wait_for(lambda: runtime.released, 'seed release')
        run = service.start_run(snapshot_branch(seed))
        _wait_for(lambda: 'session1' in runtime.released, 'branch release')
        assert runtime.branch_snapshots == ['a' * 64]
        assert service.run_state(run)['history_snapshot_id'] == 'a' * 64
    finally:
        service.close()
    path = tmp_path / 'evaluation-runs' / run / 'state.json'
    state = json.loads(path.read_bytes())
    assert state['history_snapshot'] is True
    state.update(done=False, terminal_status=None, release_state='pending', result=None, result_record=None,
                 lifecycle='replay-pending' if stage == 'replay-pending' else 'query-pending')
    if stage == 'wrong-binding':
        state['confirmed_snapshot_id'] = 'b' * 64
    path.write_text(json.dumps(state))
    recovered = Runtime() if stage == 'downgrade' else SnapshotRuntime()
    service = service_at(tmp_path, recovered)
    try:
        result = service.run_state(run)
        assert not recovered.calls
        if stage in ('wrong-binding', 'downgrade'):
            assert result['status'] == 'failed' and not recovered.prompts
        else:
            assert result['status'] == 'completed' and result['history_snapshot_id'] == 'a' * 64
            assert recovered.prompts == [('Question 1', 'session1')]
            assert recovered.branch_snapshots == ['a' * 64]
            if stage == 'query-pending':
                assert recovered.histories == [None]
    finally:
        service.close()


def test_automatic_trace_hour_cannot_cross_host_account(tmp_path, monkeypatch):
    runtime = Runtime()
    monkeypatch.setenv('DSH_CURRENT_USER_ID', 'account-a')
    with http(service_at(tmp_path, runtime)) as request:
        status, accepted = request('runs', {k: v for k, v in SEED.items() if k != 'trace_user_id'})
        assert status == 202
        _wait_for(lambda: runtime.released, 'released seed')
        monkeypatch.setenv('DSH_CURRENT_USER_ID', 'account-b')
        task = branch(accepted['run_id'])
        del task['trace_user_id']
        assert request('runs', task)[0] == 400
        assert not runtime.prompts


def test_pending_branch_restores_reference_without_new_seed_or_extra_prompt(tmp_path):
    runtime = Runtime()
    service = service_at(tmp_path, runtime)
    try:
        seed = service.start_run(SEED)
        _wait_for(lambda: runtime.released, 'seed ready')
        target = service.start_run(branch(seed))
        _wait_for(lambda: 'session1' in runtime.released, 'branch ready')
    finally:
        service.close()
    path = tmp_path / 'evaluation-runs' / target / 'state.json'
    state = json.loads(path.read_bytes())
    state.update(done=False, terminal_status=None, lifecycle='replay-pending',
                 release_state='pending', result=None, result_record=None)
    path.write_text(json.dumps(state))
    recovered = Runtime()
    service = service_at(tmp_path, recovered)
    try:
        assert service.run_state(target)['status'] == 'completed'
        assert not recovered.calls
        assert recovered.histories == [HISTORY]
        assert recovered.history_reuses == [branch(seed)['history_reuse']]
        assert recovered.prompts == [('Question 1', 'session1')]
        assert recovered.released == ['session1']
    finally:
        service.close()


def test_http_history_seed_returns_native_boundary_and_does_not_prompt(tmp_path):
    runtime = Runtime()
    with http(service_at(tmp_path, runtime)) as request:
        assert request("runs", SEED, token="wrong")[0] == 401
        status, caps = request("capabilities")
        assert status == 200
        assert "history-seed-v1" in caps["features"]
        assert caps["limits"]["max_history_replay_concurrency"] == 32
        assert caps["limits"]["max_case_concurrency"] == 8
        assert caps["limits"]["max_sessions_per_runtime"] == 24
        status, accepted = request("runs", SEED)
        assert status == 202, accepted
        _wait_for(lambda: runtime.released, "seed release")
        status, result = request("runs/" + accepted["run_id"])
        assert status == 200 and result["status"] == "completed", result
        assert result["history_receipt"] == RECEIPT
        assert result["session_id"] == "source" and result["finish_reason"] == "completed"
        assert "final_response" not in result and not runtime.prompts
        assert request("runs", SEED)[1]["run_id"] == accepted["run_id"]
        assert request("runs", {**SEED, "history_messages": HISTORY[:1]})[0] == 409
        assert len(runtime.calls) == 1
        session, history, options = runtime.calls[0]
        assert session == "source" and history == HISTORY
        assert options["replay_id"] == "replay" and options["history_replay_concurrency"] == 32
        assert runtime.released == ["source"]
