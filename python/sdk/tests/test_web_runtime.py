"""Authenticated Web and machine calls must share the root's process, not their privileges."""
from __future__ import annotations

import json
import socket
import threading
from http.client import HTTPConnection

import pytest

from deepseek_harness.api import DeepSeekHarnessConfig
from deepseek_harness import service as sdk
from test_session_runtime import Worker, task, wait_for


def test_shared_worker_admits_web_and_sdk_without_route_overrides(tmp_path, monkeypatch):
    monkeypatch.setenv('DSH_WEB_WORKER', '1')
    monkeypatch.setenv('DSH_ATTACHED_AGENT_PRESET', 'standard')
    monkeypatch.setenv('DSH_MAX_RUNTIMES', '2')
    created = []

    class Owner(Worker):
        def __init__(self, config):
            super().__init__(config)
            self.client = self
            self.messages = []
            created.append(self)

        def request(self, method, params, **kwargs):
            self.messages.append((method, params))
            return kwargs['response_model'].model_validate({'owner': created.index(self)})

    service = sdk.HarnessService(DeepSeekHarnessConfig(dsh_home=str(tmp_path), cwd=str(tmp_path)),
                                 api_token='fixture', harness_factory=Owner)
    try:
        for override in [{'cwd': '/other'}, {'agent_preset': 'other'}, {'llm': {'model': 'other'}}]:
            with pytest.raises(ValueError, match='override'):
                service.start_run({**task('bad', 'bad'), **override})
        assert not created
        first = service.start_run(task('A', 'first'))
        wait_for(lambda: created and created[0].calls)
        assert created[0].messages[0] == ('embedded/reserve-root', {'sessionId': 'A'})
        with service.web_owner('A') as own, service.web_owner('B') as other:
            assert own is created[0] and other is created[1]
            assert len(service.runtime_states()) == 2
            assert all(row['busy'] for row in service.runtime_states())
            assert service.cancel(first)
            assert not other.cancelled
        assert not any(row['busy'] for row in service.runtime_states())
    finally:
        service.close()


def test_private_web_socket_rejects_public_directory_and_machine_token(tmp_path, monkeypatch):
    monkeypatch.setenv('DSH_WEB_WORKER', '1')
    monkeypatch.setenv('DSH_ATTACHED_AGENT_PRESET', 'standard')
    monkeypatch.setenv('DSH_WEB_BRIDGE_TOKEN', 'browser-internal')
    path = tmp_path / 'pool.sock'
    config = DeepSeekHarnessConfig(dsh_home=str(tmp_path), cwd=str(tmp_path))
    service = sdk.HarnessService(config, api_token='machine-token', harness_factory=Worker)
    try:
        tmp_path.chmod(0o755)
        with pytest.raises(ValueError, match='private'):
            sdk.private_server(path, service)
        tmp_path.chmod(0o700)
        with sdk.private_server(path, service) as server:
            assert path.stat().st_mode & 0o777 == 0o600
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                for endpoint, token, expected in [('/internal/web', 'machine-token', 401),
                                                   ('/v1/capabilities', 'browser-internal', 401),
                                                   ('/internal/web', 'browser-internal', 400)]:
                    http = HTTPConnection('localhost', timeout=2)
                    http.sock = socket.socket(socket.AF_UNIX)
                    http.sock.connect(str(path))
                    http.request('POST', endpoint, json.dumps({}), {'Authorization': 'Bearer ' + token})
                    response = http.getresponse()
                    response.read()
                    assert response.status == expected
                    http.close()
            finally:
                server.shutdown()
                thread.join(2)
    finally:
        service.close()
