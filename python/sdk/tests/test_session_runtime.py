"""Session-owned processes must isolate execution, capacity and failure handling."""

from __future__ import annotations

import threading
import time
from pathlib import Path

import pytest

from deepseek_harness.api import DeepSeekHarnessConfig, RunResult, SESSION_RELEASE_CAPABILITY
from deepseek_harness.service import HarnessService


def wait_for(predicate):
    deadline = time.monotonic() + 4
    while not predicate():
        if time.monotonic() > deadline:
            pytest.fail('runtime did not reach the expected state')
        time.sleep(0.005)


class Worker:
    capabilities = [SESSION_RELEASE_CAPABILITY]

    def __init__(self, config):
        self.config = config
        self.calls = []
        self.cancelled = []
        self.finished = threading.Event()
        self.closed = threading.Event()
        self.releasing = threading.Event()
        self.release_gate = threading.Event()
        self.release_gate.set()

    def start(self):
        assert not self.closed.is_set()

    def run(self, instruction, *, session_id, before_deliver, **kwargs):
        before_deliver()
        self.calls.append(session_id)
        assert self.finished.wait(6)
        return RunResult(session_id=session_id, final_response='ok', finish_reason='completed',
                         events=[], notifications=[])

    def cancel_session(self, session_id):
        self.cancelled.append(session_id)
        self.finished.set()

    def release_session(self, session_id, *, force=False):
        self.releasing.set()
        assert self.release_gate.wait(6)

    def close(self):
        self.closed.set()
        self.finished.set()


@pytest.fixture
def isolated(monkeypatch, tmp_path):
    monkeypatch.setenv('DSH_RUNTIME_SCOPE', 'session')
    monkeypatch.setenv('DSH_MAX_RUNTIMES', '2')
    monkeypatch.setenv('DSH_MAX_SESSIONS_PER_RUNTIME', '1')
    monkeypatch.setenv('DSH_NATIVE_MONITOR_OUTBOX_ROOT', str(tmp_path / 'outbox'))
    workers = []

    def create(config):
        worker = Worker(config)
        workers.append(worker)
        return worker

    service = HarnessService(
        DeepSeekHarnessConfig(dsh_home=str(tmp_path), request_timeout_seconds=0.25),
        harness_factory=create, release_sessions_after_run=True,
    )
    try:
        yield service, workers
    finally:
        for worker in workers:
            worker.release_gate.set()
            worker.finished.set()
        service.close()


def task(session, request):
    return {'session_id': session, 'instruction': 'work', 'request_id': request}


def test_same_route_distinct_owners_and_bounded_replacement(isolated):
    service, workers = isolated
    first = service.start_run(task('A', 'one'))
    wait_for(lambda: workers and workers[0].calls)
    second = service.start_run(task('B', 'two'), request_bytes=1)
    wait_for(lambda: len(workers) == 2 and workers[1].calls)
    assert service.start_run(task('A', 'one')) == first
    assert [w.calls for w in workers] == [['A'], ['B']]
    roots = [Path(w.config.env['DSH_NATIVE_MONITOR_OUTBOX_ROOT']) for w in workers]
    assert roots[0] != roots[1] and roots[0].parent == roots[1].parent
    assert all(row['busy'] for row in service.runtime_states())
    with pytest.raises(RuntimeError, match='slot'):
        service.start_run(task('C', 'three'), request_bytes=1)
    assert len(workers) == 2
    workers[0].release_gate.clear()
    assert service.cancel(first)
    assert workers[0].releasing.wait(1)
    assert not workers[1].cancelled and workers[0].cancelled == ['A']
    assert service.run_state(second)['status'] == 'running'
    with pytest.raises(RuntimeError, match='slot'):
        service.start_run(task('C', 'three'), request_bytes=1)
    workers[0].release_gate.set()
    wait_for(lambda: service.run_state(first)['session_release'] == 'released')
    service.start_run(task('C', 'three'), request_bytes=1)
    wait_for(lambda: len(workers) == 3 and workers[2].calls)
    assert workers[0].closed.is_set() and not workers[1].closed.is_set()
    assert len(service.runtime_states()) == 2


def test_repeated_session_uses_its_own_warm_process(isolated):
    service, workers = isolated
    first = service.start_run(task('A', 'first'))
    wait_for(lambda: workers and workers[0].calls)
    workers[0].finished.set()
    wait_for(lambda: service.run_state(first)['session_release'] == 'released')
    again = service.start_run(task('A', 'again'))
    wait_for(lambda: service.run_state(again)['session_release'] == 'released')
    assert len(workers) == 1 and workers[0].calls == ['A', 'A']


def test_native_outbox_stays_owned_until_closed(tmp_path, monkeypatch):
    monkeypatch.setenv('DSH_RUNTIME_SCOPE', 'session')
    monkeypatch.setenv('DSH_MAX_RUNTIMES', '1')
    delivered = threading.Event()
    workers = []

    class Native(Worker):
        capabilities = ['session-monitor-v1', SESSION_RELEASE_CAPABILITY]

        def monitor_status(self, session_id, run_id):
            return dict(sessionId=session_id, runId=run_id, acceptedThrough=1,
                        phase='closed' if delivered.is_set() else 'accepted',
                        pending=0 if delivered.is_set() else 1)

    def create(config):
        worker = Native(config)
        worker.finished.set()
        workers.append(worker)
        return worker

    service = HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path), request_timeout_seconds=0.25),
                             harness_factory=create, release_sessions_after_run=True)
    try:
        first = service.start_run(task('A', 'first'))
        wait_for(lambda: service.run_state(first)['status'] == 'completed')
        with pytest.raises(RuntimeError, match='slot'):
            service.start_run(task('B', 'next'), request_bytes=1)
        assert not workers[0].closed.is_set()
        delivered.set()
        wait_for(lambda: not service.runtime_states()[0]['busy'])
        second = service.start_run(task('B', 'next'), request_bytes=1)
        wait_for(lambda: service.run_state(second)['status'] == 'completed')
        assert workers[0].closed.is_set()
        assert service.run_state(first)['delivery_state']['monitor']['state'] == 'unverified'
        assert len(workers) == 2
    finally:
        delivered.set()
        service.close()


def test_startup_recovery_must_not_replace_a_live_owner(tmp_path):
    resume = threading.Event()
    worker = Worker(None)

    class LateScan(HarnessService):
        def _recover_reports(self):
            assert resume.wait(4)
            super()._recover_reports()

    service = LateScan(DeepSeekHarnessConfig(dsh_home=str(tmp_path)), harness_factory=lambda _: worker)
    try:
        run_id = service.start_run(task('live', 'original'))
        wait_for(lambda: worker.calls)
        resume.set()
        service._await_recovery(2)
        assert service.run_state(run_id)['status'] == 'running'
        worker.finished.set()
        wait_for(lambda: service.run_state(run_id)['status'] == 'completed')
        assert worker.calls == ['live']
    finally:
        resume.set()
        worker.finished.set()
        service.close()


def test_invalid_scope_is_not_silently_shared(monkeypatch):
    monkeypatch.setenv('DSH_RUNTIME_SCOPE', 'sessions')
    with pytest.raises(ValueError, match='DSH_RUNTIME_SCOPE'):
        HarnessService(DeepSeekHarnessConfig())


def test_http_service_cannot_restore_shared_workers(monkeypatch):
    monkeypatch.setenv('DSH_RUNTIME_SCOPE', 'route')
    with pytest.raises(ValueError, match='DSH_RUNTIME_SCOPE'):
        HarnessService(DeepSeekHarnessConfig(session_runtime=True))


def test_lost_receipt_reaps_only_its_node_before_reporting(monkeypatch, tmp_path):
    """A Node peer takes the prompt but never acknowledges it. It must not keep working."""
    import os
    import shutil

    if not shutil.which('node'):
        pytest.skip('requires a Node runtime for stdio')
    monkeypatch.setenv('DSH_RUNTIME_SCOPE', 'session')
    monkeypatch.setenv('DSH_MAX_RUNTIMES', '2')
    peer = tmp_path / 'peer.cjs'
    peer.write_text('''#!/usr/bin/env node
const {createInterface} = require('node:readline');
const fs = require('node:fs');
const send = msg => console.log(JSON.stringify({jsonrpc:'2.0', ...msg}));
createInterface({input: process.stdin}).on('line', line => {
  const {id,method,params} = JSON.parse(line);
  if (method === 'initialize') return send({id,result:{serverInfo:{name:'fixture'}}});
  if (method === 'shutdown') return process.exit(0);
  if (method !== 'session/prompt') return;
  const sid = params.sessionId;
  fs.appendFileSync(sid, process.pid+'\\n');
  if (sid === 'lost') return;
  const event = (type,seq,data) => send({method:'session.event',params:{sessionId:sid,event:{type,seq,time:1,data}}});
  event('agent/inbox/spliced',1,{target:'next-turn',start:0,inserted:[{id:'msg'}]});
  send({id,result:{messageId:'msg'}});
  event('assistant/message',2,{message:{role:'assistant',content:[{type:'text',text:'ok'}]}});
  event('turn/end',3,{turn:1,reason:{kind:'completed'}});
  send({method:'session.status',params:{sessionId:sid,status:'idle'}});
});
''')
    peer.chmod(0o700)
    service = HarnessService(DeepSeekHarnessConfig(
        dsh_home=str(tmp_path), cwd=str(tmp_path), dsh_bin=str(peer),
        request_timeout_seconds=0.5, shutdown_timeout_seconds=0.2,
    ))
    try:
        lost = service.start_run(task('lost', 'one'))
        wait_for(lambda: (tmp_path / 'lost').exists())
        other = service.start_run(task('ok', 'two'))
        wait_for(lambda: service.run_state(other)['status'] == 'completed')
        wait_for(lambda: service.run_state(lost)['status'] == 'failed')
        assert 'session/prompt timed out' in service.run_state(lost)['error']
        lost_pid = int((tmp_path / 'lost').read_text())
        live_pid = int((tmp_path / 'ok').read_text())
        assert lost_pid != live_pid
        with pytest.raises(ProcessLookupError):
            os.kill(lost_pid, 0)
        os.kill(live_pid, 0)
        assert service.start_run(task('lost', 'one')) == lost
        assert len((tmp_path / 'lost').read_text().splitlines()) == 1
        assert service.readiness()[1]['session_runtime']['prompt_timeouts'] == 1
    finally:
        service.close()


def test_cutover_keeps_only_listed_terminal_runs_read_only(tmp_path, monkeypatch):
    import hashlib
    import json

    monkeypatch.setenv('DSH_DELIVERY_MAX_ATTEMPTS', '1')
    monkeypatch.setenv('DSH_DELIVERY_RECOVERY_ATTEMPTS', '0')
    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path), session_runtime=True)
    worker = Worker(config)
    worker.finished.set()
    sent = []

    class Sink:
        def post(self, url, payload, timeout):
            sent.append(url)
            raise OSError('offline')

    service = HarnessService(config, harness_factory=lambda _: worker, result_callback=Sink())
    previous = {**task('A', 'old'), 'callback_url': 'http://fixture.invalid/old'}
    try:
        old = service.start_run(previous)
        new = service.start_run({**task('B', 'new'), 'callback_url': 'http://fixture.invalid/new'})
        wait_for(lambda: all(service.run_state(i)['delivery_state']['result'] == 'failed' for i in (old, new)))
    finally:
        service.close()
    sent.clear()
    path = tmp_path / 'evaluation-runs' / old / 'state.json'
    before = path.read_bytes()
    stamp = path.stat().st_mtime_ns
    manifest = tmp_path / 'archive.json'
    manifest.write_text(json.dumps({old: hashlib.sha256(before).hexdigest()}))
    monkeypatch.setenv('DSH_READ_ONLY_RUN_MANIFEST', str(manifest))
    restored = HarnessService(config, result_callback=Sink())
    try:
        restored._await_recovery(5)
        wait_for(lambda: 'http://fixture.invalid/new' in sent)
        assert old not in restored._runs  # Startup must not load the historical result bodies.
        assert restored.start_run(previous) == old
        assert restored.cancel(old) is True
        assert restored.run_state(old)['delivery_state']['result'] == 'failed'
    finally:
        restored.close()
    assert sent == ['http://fixture.invalid/new']
    assert path.read_bytes() == before and path.stat().st_mtime_ns == stamp
    manifest.write_text(json.dumps({old: '0' * 64}))
    with pytest.raises(ValueError, match='read-only'):
        HarnessService(config, result_callback=Sink())
