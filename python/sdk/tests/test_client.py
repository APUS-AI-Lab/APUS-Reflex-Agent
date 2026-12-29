from __future__ import annotations

import io
import json
import inspect
import sys
import threading
import time
from pathlib import Path
from types import SimpleNamespace

import pytest

from deepseek_harness import (
    DeepSeekHarness,
    HarnessClient,
    HarnessConfig,
    Notification,
    RunResult,
    SdkProtocolError,
)
from deepseek_harness.errors import JsonRpcError, TransportClosedError


@pytest.mark.parametrize("enabled", [False, True])
def test_history_diagnostics_count_queued_frames_without_logging_payloads(
    monkeypatch, capsys, enabled: bool
) -> None:
    monkeypatch.setenv("DSH_HISTORY_DIAGNOSTICS", "1" if enabled else "0")
    client = HarnessClient()
    raw = '{"method":"session.event","params":{"text":"私有正文"}}\n'
    wire_bytes = len(raw.encode("utf-8"))
    received: list[Notification] = []
    monkeypatch.setattr(client, "_proc", SimpleNamespace(stdout=io.StringIO(raw * 2), poll=lambda: 0))
    with client.subscribe_notifications() as subscription:
        client._reader_loop()
        with pytest.raises(TransportClosedError):
            subscription.drain(received.append)
    assert [notification.payload for notification in received] == [
        {"text": "私有正文"}, {"text": "私有正文"},
    ]
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "私有正文" not in captured.err
    samples = [json.loads(line.split(" ", 1)[1]) for line in captured.err.splitlines()
               if line.startswith("DSH_HISTORY_DIAG_PY ")]
    if not enabled:
        assert samples == []
        return
    drained = next(sample for sample in samples if sample["stage"] == "notification_drain")
    assert drained["max_queue_items"] == 2
    assert drained["max_queue_wire_bytes"] == 2 * wire_bytes
    assert drained["queue_items"] == drained["queue_wire_bytes"] == 0
    assert drained["drained_items"] == 2
    assert drained["drain_elapsed_ms"] >= drained["callback_elapsed_ms"] >= 0


def test_high_level_sdk_runs_turn_and_preserves_auto_review_errors(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    env_dump = tmp_path / "env.json"
    init_dump = tmp_path / "init.json"
    script.write_text(
        """
import json
import os
import sys

env_dump = os.environ["ENV_DUMP"]
json.dump({
    "DEEPSEEK_API_KEY": os.environ.get("DEEPSEEK_API_KEY"),
    "DEEPSEEK_BASE_URL": os.environ.get("DEEPSEEK_BASE_URL"),
    "DSH_CWD": os.environ.get("DSH_CWD"),
    "DSH_SESSION_ROOT": os.environ.get("DSH_SESSION_ROOT"),
    "DSH_CORDIS_CONFIG": os.environ.get("DSH_CORDIS_CONFIG"),
}, open(env_dump, "w"))

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        json.dump(msg.get("params"), open(os.environ["INIT_DUMP"], "w"))
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "tool/result",
                    "data": {
                        "turn": 1,
                        "step": 1,
                        "message": {
                            "source": {"kind": "tool", "callId": "native-call"},
                            "content": [{
                                "type": "tool-result",
                                "toolCallId": "native-call",
                                "content": [{"type": "text", "text": "Error: blocked by policy"}],
                                "isError": True,
                            }],
                            "role": "user",
                            "id": "native-result",
                        },
                        "error": {
                            "name": "AutoReviewDeniedError",
                            "code": "AUTO_REVIEW_DENIED",
                            "reason": " native raw\\nreason ",
                        },
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "tool/ptc-dispatch-start",
                    "data": {
                        "rootCallId": "run-code-call",
                        "parentCallId": "run-code-call",
                        "subCallId": "run-code-call:ptc:1",
                        "name": "bash",
                        "arguments": {"command": "git push --force"},
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "tool/ptc-dispatch",
                    "data": {
                        "rootCallId": "run-code-call",
                        "parentCallId": "run-code-call",
                        "subCallId": "run-code-call:ptc:1",
                        "name": "bash",
                        "arguments": {"command": "git push --force"},
                        "isError": True,
                        "content": [{"type": "text", "text": "Error: blocked by policy"}],
                        "error": {
                            "name": "AutoReviewDeniedError",
                            "code": "AUTO_REVIEW_DENIED",
                            "reason": " ptc raw\\nreason ",
                        },
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "assistant/message",
                    "data": {
                        "message": {
                            "role": "assistant",
                            "content": [{"type": "text", "text": "hello from runtime"}],
                        },
                    },
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "turn/end",
                    "data": {"turn": 1, "reason": {"kind": "completed"}},
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.event",
            "params": {
                "sessionId": params["sessionId"],
                "event": {
                    "type": "turn/end",
                    "data": {"turn": 2, "reason": {"kind": "max-tokens"}},
                },
            },
        }), flush=True)
        print(json.dumps({
            "jsonrpc": "2.0",
            "method": "session.status",
            "params": {"sessionId": params["sessionId"], "status": "idle"},
        }), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        model="deepseek-v4-flash",
        reasoning_effort="max",
        max_tokens=4096,
        cwd=str(tmp_path),
        _launch_args=(sys.executable, str(script)),
        env={
            "ENV_DUMP": str(env_dump),
            "INIT_DUMP": str(init_dump),
            "DEEPSEEK_API_KEY": "env-key",
            "DEEPSEEK_BASE_URL": "http://127.0.0.1:4321",
        },
    ) as harness:
        result = harness.run("say hello", session_id="main")

    assert result.final_response == "hello from runtime"
    assert result.finish_reason == "max-tokens"
    assert result.events[-1]["type"] == "turn/end"
    projected_errors = [
        event["data"]["error"]
        for event in result.events
        if event["type"] in {"tool/result", "tool/ptc-dispatch"}
    ]
    assert projected_errors == [
        {
            "name": "AutoReviewDeniedError",
            "code": "AUTO_REVIEW_DENIED",
            "reason": " native raw\nreason ",
        },
        {
            "name": "AutoReviewDeniedError",
            "code": "AUTO_REVIEW_DENIED",
            "reason": " ptc raw\nreason ",
        },
    ]
    ptc_events = [
        event
        for event in result.events
        if event["type"].startswith("tool/ptc-dispatch")
    ]
    assert [event["type"] for event in ptc_events] == [
        "tool/ptc-dispatch-start",
        "tool/ptc-dispatch",
    ]
    for event in ptc_events:
        assert not {"description", "parameters", "schema"}.intersection(event["data"])
    dumped_env = json.loads(env_dump.read_text())
    assert dumped_env["DEEPSEEK_API_KEY"] == "env-key"
    assert dumped_env["DEEPSEEK_BASE_URL"] == "http://127.0.0.1:4321"
    assert dumped_env["DSH_CWD"] is None
    assert dumped_env["DSH_SESSION_ROOT"] is None
    assert dumped_env["DSH_CORDIS_CONFIG"] is None
    assert json.loads(init_dump.read_text()) == {
        "cwd": str(tmp_path),
        "provider": "deepseek-official",
        "model": "deepseek-v4-flash",
        "reasoningEffort": "max",
        "maxTokens": 4096,
    }


def test_session_run_invokes_notification_callback_before_returning(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "main", "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": "main", "childSessionId": "child"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    seen: list[str] = []
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        session = harness.start_session("main")
        result = session.run(
            "spawn a helper",
            on_notification=lambda notification: seen.append(notification.method),
        )

    assert seen == [
        "session.event",
        "session.status",
        "subagent.started",
        "session.status",
    ]
    assert result.finish_reason is None


def test_high_level_sdk_rejects_turn_end_without_reason_kind(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "turn/end", "data": {"turn": 1, "reason": {}}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        with pytest.raises(
            SdkProtocolError,
            match=r"turn/end event requires a string data\.reason\.kind",
        ):
            harness.run("reject malformed turn ending", session_id="main")


def test_relative_cwd_is_absolute_in_process_environment_and_wire(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    script = tmp_path / "capture_cwd.py"
    capture = tmp_path / "cwd.json"
    script.write_text(
        """
import json
import os
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        json.dump({"process": os.getcwd(), "environment": os.environ.get("DSH_CWD"), "wire": msg["params"]["cwd"]}, open(os.environ["CAPTURE"], "w"))
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )
    monkeypatch.chdir(tmp_path)

    with DeepSeekHarness(
        cwd=".",
        runtime_cwd=".",
        _launch_args=(sys.executable, str(script)),
        env={"CAPTURE": str(capture)},
    ):
        pass

    expected = str(tmp_path.resolve())
    assert json.loads(capture.read_text()) == {
        "process": expected,
        "environment": None,
        "wire": expected,
    }


def test_session_run_includes_subagent_finished_for_parent_session(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "main", "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": "main", "childSessionId": "child"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.finished", "params": {"parentSessionId": "main", "childSessionId": "child", "status": "ok", "stopReason": "completed"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "main", "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        result = harness.run("spawn a helper", session_id="main")

    assert [notification.method for notification in result.notifications] == [
        "session.event",
        "session.status",
        "subagent.started",
        "subagent.finished",
        "session.status",
    ]


def test_session_run_collects_nested_subagent_tree_without_polluting_root_events(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        root = (msg.get("params") or {})["sessionId"]
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": root, "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": root, "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": root, "childSessionId": "child"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "child", "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "child response"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.started", "params": {"parentSessionId": "child", "childSessionId": "grandchild"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "grandchild", "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "grandchild response"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.finished", "params": {"parentSessionId": "child", "childSessionId": "grandchild", "status": "ok"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "subagent.finished", "params": {"parentSessionId": root, "childSessionId": "child", "status": "ok"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": root, "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "root response"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": root, "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    seen: list[str] = []
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        result = harness.run(
            "delegate recursively",
            session_id="main",
            on_notification=lambda notification: seen.append(notification.method),
        )
        assert harness.client._notifications.qsize() == 0

    assert result.final_response == "root response"
    assert [
        event["data"]["content"][0]["text"]
        for event in result.events
        if event["type"] == "assistant/message"
    ] == ["root response"]
    assert [notification.method for notification in result.notifications] == [
        "session.event",
        "session.status",
        "subagent.started",
        "session.event",
        "subagent.started",
        "session.event",
        "subagent.finished",
        "subagent.finished",
        "session.event",
        "session.status",
    ]
    assert seen == [notification.method for notification in result.notifications]


def test_session_run_ignores_notifications_for_other_sessions(tmp_path: Path) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": "other", "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "wrong session"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": "other", "status": "idle"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "right session"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
    ) as harness:
        result = harness.run("stay in your lane", session_id="main")

    assert result.final_response == "right session"
    assert [
        notification.payload.get("sessionId") for notification in result.notifications
    ] == ["main"] * 4


def test_high_level_session_run_does_not_accumulate_global_notifications(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": "message-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": params["sessionId"], "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "ok"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": params["sessionId"], "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)), cwd=str(tmp_path)
    ) as harness:
        harness.run("one turn", session_id="main")
        assert harness.client._notifications.qsize() == 0


def test_session_run_waits_for_late_idle_without_replaying_stale_notifications(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        """
import json
import sys
import time

turn = 0
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-runtime"}}}), flush=True)
    elif method == "session/prompt":
        turn += 1
        params = msg.get("params") or {}
        session_id = params["sessionId"]
        message_id = f"message-{turn}"
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": session_id, "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "start": 0, "inserted": [{"id": message_id}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": session_id, "status": "running"}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": message_id}}), flush=True)
        if turn == 1:
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": session_id, "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "first"}]}}}}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": session_id, "status": "idle"}}), flush=True)
        else:
            time.sleep(0.05)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": session_id, "event": {"type": "assistant/message", "data": {"content": [{"type": "text", "text": "second"}]}}}}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": session_id, "status": "idle"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)), cwd=str(tmp_path)
    ) as harness:
        first = harness.run("first turn", session_id="main")
        second = harness.run("second turn", session_id="main")

    assert first.final_response == "first"
    assert second.final_response == "second"
    assert [
        notification.payload.get("sessionId") for notification in second.notifications
    ] == ["main"] * 4


def test_client_starts_subprocess_sends_requests_and_routes_notifications(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif method == "session/prompt":
        params = msg.get("params") or {}
        print(json.dumps({"jsonrpc": "2.0", "method": "llm/request", "params": {"requestId": "req-1", "sessionId": params["sessionId"], "model": "dsagent", "messages": []}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        init = client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        assert init.serverInfo.name == "fake-dsh"

        client.session_prompt("main", [{"type": "text", "text": "fix it"}])
        notification = client.next_notification()
        assert notification.method == "llm/request"
        assert notification.payload["requestId"] == "req-1"
    assert notification.payload["sessionId"] == "main"


@pytest.mark.parametrize("version,budget", [(1, 1234), (2, 1234), (1, "1234")])
def test_high_level_sdk_exposes_known_runtime_configuration(tmp_path: Path, version: int, budget: int | str) -> None:
    script = tmp_path / "configuration_runtime.py"
    configuration = {"version": version, "memory": {
        "enabled": True, "mode": "active", "admission": "user-message",
        "executionAdmission": "verified", "historyRetainTokens": budget,
    }}
    deployment = {
        "version": version, "instanceId": "node-fixture", "sourceCommit": "b" * 40,
        "worktreeState": "dirty", "artifactDigest": "a" * 64, "historyMode": "continuum-active",
        "initializedRoute": {"provider": "configured", "model": "fixture", "outputBudget": 512},
    }
    response = {
        "runtimeFeatures": {"memory": True, "decisions": False},
        "runtimeConfiguration": configuration, "deploymentFacts": deployment,
    }
    script.write_text(
        "import json, sys\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        f"    result = {response!r} if msg.get('method') == 'initialize' else {{}}\n"
        "    print(json.dumps({'jsonrpc': '2.0', 'id': msg['id'], 'result': result}), flush=True)\n"
        "    if msg.get('method') == 'shutdown': break\n",
        encoding="utf-8",
    )
    harness = DeepSeekHarness(dsh_home=str(tmp_path), _launch_args=(sys.executable, str(script)))
    try:
        harness.start()
        assert harness.runtime_features == response["runtimeFeatures"]
        actual = harness.runtime_configuration
        if version == 1 and isinstance(budget, int):
            assert actual is not None
            assert actual.model_dump(exclude_none=True) == configuration
        else:
            assert actual is None
        facts = harness.deployment_facts
        if version == 1:
            assert facts is not None
            assert facts.model_dump(exclude_none=True) == deployment
        else:
            assert facts is None
    finally:
        harness.close()


def test_python_client_forwards_monitoring_identity_and_queries_original_run(tmp_path: Path) -> None:
    script = tmp_path / "monitor_runtime.py"
    script.write_text(
        "import json, sys\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        "    method, p = msg['method'], msg.get('params') or {}\n"
        "    out = {}\n"
        "    if method == 'session/prompt': out = {'messageId': p['monitorContext']['runId']}\n"
        "    if method == 'session/monitor-status':\n"
        "        out = {'sessionId': p['sessionId'], 'runId':p['runId'], 'phase':'accepted', 'acceptedThrough':1, 'pending':0}\n"
        "        if p['runId'] == 'stalled':\n"
        "            out.update(phase='degraded', pending=8192, queuedBytes=35062023, deliveryFailure={\n"
        "                'kind':'http','httpStatus':503,'batchItems':25,'batchBytes':12345,'attempts':3,'detail':'private'})\n"
        "    print(json.dumps({'jsonrpc':'2.0','id':msg['id'],'result':out}),flush=True)\n"
        "    if method == 'shutdown': break\n",
        encoding="utf-8",
    )
    with HarnessClient(_launch_args=(sys.executable, '-B', str(script))) as client:
        client.initialize(provider="fixture", model="fixture", cwd=str(tmp_path))
        context = {"version": 1, "rootSessionId": "s", "runId": "run-1", "triggerKind": "sdk", "traceUserId": "qa"}
        assert client.session_prompt("s", [{"type": "text", "text": "current"}], monitor_context=context) == "run-1"
        assert client.session_monitor_status("s", "run-1") == {
            "sessionId": "s", "runId": "run-1", "phase": "accepted", "acceptedThrough": 1, "pending": 0,
        }
        assert client.session_monitor_status("s", "stalled") == {
            "sessionId": "s", "runId": "stalled", "phase": "degraded", "acceptedThrough": 1,
            "pending": 8192, "queuedBytes": 35062023,
            "deliveryFailure": {
                "kind": "http", "httpStatus": 503, "batchItems": 25, "batchBytes": 12345, "attempts": 3,
            },
        }


@pytest.mark.parametrize("invalid", [
    {"kind": "private-detail"}, {"httpStatus": True}, {"httpStatus": None},
    {"batchItems": 0}, {"batchBytes": "4096"}, {"attempts": -1},
    {"queuedBytes": None}, {"deliveryFailure": None}, {"queuedBytes": True},
])
def test_native_monitor_rejects_invalid_diagnostics(monkeypatch, invalid) -> None:
    from pydantic import ValidationError

    status = {
        "sessionId": "s", "runId": "r", "phase": "degraded", "acceptedThrough": 0,
        "pending": 1, "queuedBytes": 300,
        "deliveryFailure": {"kind": "http", "httpStatus": 503, "batchItems": 1,
                            "batchBytes": 302, "attempts": 1},
    }
    if invalid.keys() & status.keys():
        status.update(invalid)
    else:
        status["deliveryFailure"].update(invalid)
    client = HarnessClient()
    monkeypatch.setattr(client, "_request_raw", lambda *_args, **_kwargs: status)
    with pytest.raises(ValidationError) as failure:
        client.session_monitor_status("s", "r")
    assert "private-detail" not in str(failure.value)


def test_low_level_prompt_rejects_the_history_argument_without_starting() -> None:
    client = HarnessClient()
    with pytest.raises(TypeError, match="history_messages"):
        client.session_prompt(
            "main", [{"type": "text", "text": "current"}],
            history_messages=[{"role": "user", "content": "historical"}],
        )


@pytest.mark.parametrize("native, monitored, active, receipt_mismatch, missing_answer", [
    (False, False, False, False, False), (True, False, False, False, False), (False, True, False, False, False),
    (False, True, True, False, False), (False, True, True, True, False),
    (False, True, True, False, True), (True, False, False, False, True),
], ids=["pressure", "native-import", "pressure-monitored", "continuum-active-monitored", "active-receipt-mismatch",
        "no-replay-answer", "no-native-answer"])
def test_session_run_replays_history_before_the_current_query(
    tmp_path: Path, native: bool, monitored: bool, active: bool, receipt_mismatch: bool, missing_answer: bool,
):
    calls = tmp_path / "calls.jsonl"
    script = tmp_path / "fake_two_phase_runtime.py"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["CALLS"], "a") as stream:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        stream.write(json.dumps({"method": method, "params": msg.get("params")}) + "\\n")
        stream.flush()
        if method == "initialize":
            capabilities = ["native-history/open-v1"] if os.environ["NATIVE"] == "1" else os.environ["CAPS"].split(",") if os.environ["CAPS"] else []
            result = {"serverInfo": {"name": "fake-dsh"}, "capabilities": capabilities}
            if os.environ["ACTIVE"] == "1":
                result["runtimeFeatures"] = {"memory": True, "decisions": True}
        elif method in ("debug/session/replay-history", "session/open-native-history"):
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
                "sessionId": msg["params"]["sessionId"], "sourcePhase": "history_replay",
                "event": {"type": "user/message", "seq": 0, "data": {"content": [{"type": "text", "text": "My brother is 28."}]}},
            }}), flush=True)
            result = {
                "replayId": msg["params"].get("replayId"), "sessionId": msg["params"]["sessionId"],
                "replayedMessages": 1, "replayedTurns": 1, "admittedRecords": 1,
                "deduplicatedRecords": 0, "rejectedCandidates": 0, "failedCandidates": 0,
                "uncoveredSources": 0, "sourcePersistence": "durable", "indexPersistence": "durable",
                "historyMode": os.environ["RECEIPT_MODE"], "canPrompt": True,
            }
            if method == "session/open-native-history":
                result = {"sessionId": msg["params"]["sessionId"]}
        elif method == "session/prompt":
            message_id = "message-current"
            missing = os.environ["MISSING_ANSWER"] == "1"
            events = [
                {"type": "agent/inbox/spliced", "data": {"inserted": [{"id": message_id}]}},
                {"type": "assistant/message", "data": {"message": {"content": [{"type": "text", "text": "current response"}]}}},
            ]
            if missing:
                events.reverse()
                events[0]["data"]["message"]["content"][0]["text"] = "old reply"
            events.append({"type": "turn/end", "data": {"reason": {"kind": "completed"}}})
            for seq, event in enumerate(events, 1):
                event["seq"] = seq
                print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
                    "sessionId": msg["params"]["sessionId"], "event": event,
                }}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {
                "sessionId": msg["params"]["sessionId"], "status": "idle",
            }}), flush=True)
            result = {"messageId": message_id}
        elif method == "shutdown":
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
        if method == "shutdown":
            break
""".strip()
    )
    history = [{
        "role": "user",
        "content": [
            {"type": "text", "text": "My brother is 28. "},
            {"type": "file", "attachment": {
                "attachmentId": f"sha256:{'00' * 32}", "name": "fact.bin", "bytes": 4,
            }},
        ],
    }]
    monitor_context = ({
        "version": 1, "rootSessionId": "main", "triggerKind": "debug-replay", "runId": "monitor-1", "traceUserId": "qa",
    } if monitored else None)
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)), env={
            "CALLS": str(calls), "NATIVE": str(int(native)), "ACTIVE": str(int(active)),
            "CAPS": "native-replay-pressure-v1" if not native and not active else "",
            "RECEIPT_MODE": "continuum-active" if active and not receipt_mismatch else "native",
            "MISSING_ANSWER": str(int(missing_answer)),
        },
    ) as harness:
        if receipt_mismatch:
            with pytest.raises(SdkProtocolError, match="continuum-active"):
                harness.run(
                    "How old is my brother?", session_id="main",
                    history_messages=history, replay_id="request-1", monitor_context=monitor_context,
                )
        else:
            result = harness.run(
                "How old is my brother?", session_id="main",
                history_messages=history, replay_id="request-1", monitor_context=monitor_context,
            )

    recorded = [json.loads(line) for line in calls.read_text().splitlines()]
    if receipt_mismatch:
        assert [call["method"] for call in recorded] == ["initialize", "debug/session/replay-history", "shutdown"]
        return
    assert [call["method"] for call in recorded] == [
        "initialize", "session/open-native-history" if native else "debug/session/replay-history",
        "session/prompt", "shutdown",
    ]
    assert recorded[1]["params"]["historyMessages"] == history
    if native:
        assert "replayId" not in recorded[1]["params"]
    else:
        assert recorded[1]["params"]["replayId"] == "request-1"
    assert "historyMessages" not in recorded[2]["params"]
    assert recorded[1]["params"].get("monitorContext") == monitor_context
    assert recorded[2]["params"].get("monitorContext") == monitor_context
    if missing_answer:
        assert result.final_response == ""
        assert [event["type"] for event in result.events] == [
            "user/message", "assistant/message", "agent/inbox/spliced", "turn/end",
        ]
        return
    assert result.final_response == "current response"
    assert [event["type"] for event in result.events] == [
        "user/message", "agent/inbox/spliced", "assistant/message", "turn/end",
    ]


@pytest.mark.parametrize("native, via_session, concurrency", [
    (True, False, None), (False, False, None), (True, True, None), (False, True, None),
    (False, False, 4), (False, True, 1),
], ids=["native-harness", "debug-harness", "native-session", "debug-session", "four-harness", "one-session"])
def test_run_forwards_history_timeline_only_when_present(
    tmp_path: Path, native: bool, via_session: bool, concurrency: int | None,
) -> None:
    calls = tmp_path / "calls.jsonl"
    script = tmp_path / "fake_timeline_runtime.py"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["CALLS"], "a") as stream:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        stream.write(json.dumps({"method": method, "params": msg.get("params")}) + "\\n")
        stream.flush()
        if method == "initialize":
            capabilities = (
                ["native-history/open-v1"] if os.environ["NATIVE"] == "1"
                else ["native-replay-pressure-v1"]
            )
            if os.environ["CONFIGURABLE"] == "1":
                capabilities.append("replay-concurrency-v1")
            result = {"serverInfo": {"name": "fake-dsh"}, "capabilities": capabilities}
        elif method == "session/open-native-history":
            result = {"sessionId": msg["params"]["sessionId"]}
        elif method == "debug/session/replay-history":
            result = {
                "replayId": msg["params"]["replayId"], "sessionId": msg["params"]["sessionId"],
                "replayedMessages": 1, "replayedTurns": 1, "admittedRecords": 0,
                "deduplicatedRecords": 0, "rejectedCandidates": 0, "failedCandidates": 0,
                "uncoveredSources": 0, "sourcePersistence": "durable",
                "indexPersistence": "not-applicable", "historyMode": "native", "canPrompt": True,
            }
        elif method == "session/prompt":
            for event in [
                {"type": "agent/inbox/spliced", "seq": 1, "data": {"inserted": [{"id": "message-current"}]}},
                {"type": "assistant/message", "seq": 2, "data": {"message": {"content": [{"type": "text", "text": "current response"}]}}},
                {"type": "turn/end", "seq": 3, "data": {"reason": {"kind": "completed"}}},
            ]:
                print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
                    "sessionId": msg["params"]["sessionId"], "event": event,
                }}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {
                "sessionId": msg["params"]["sessionId"], "status": "idle",
            }}), flush=True)
            result = {"messageId": "message-current"}
        elif method == "shutdown":
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
        if method == "shutdown":
            break
""".strip()
    )
    history = [{"role": "user", "content": "My brother is 28."}]
    timeline = {
        "version": 1, "basis": "session", "source": "fixture", "messageCount": 1,
        "historySha256": "a" * 64,
        "segments": [{
            "start": 0, "end": 1, "sourceSessionIndex": 0, "rawMessageCount": 1,
            "omittedMessageIndices": [],
            "statementTime": {
                "value": "2023-08-11T00:01", "raw": "2023/08/11 (Fri) 00:01",
                "precision": "minute", "granularity": "session", "zone": "unspecified",
            },
        }],
        "sha256": "b" * 64,
    }
    options = {"history_replay_concurrency": concurrency} if concurrency is not None else {}
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        env={"CALLS": str(calls), "NATIVE": str(int(native)), "CONFIGURABLE": str(int(concurrency is not None))},
    ) as harness:
        if concurrency is None:
            with pytest.raises(SdkProtocolError, match="replay-concurrency-v1"):
                harness.run("Now?", session_id="unsupported", history_messages=history, history_replay_concurrency=2)
        else:
            with pytest.raises(ValueError, match="history_replay_concurrency"):
                harness.run("Now?", session_id="invalid", history_messages=history, history_replay_concurrency=True)
        if via_session:
            harness.start_session("with-timeline").run(
                "How old is my brother?", history_messages=history,
                history_timeline=timeline, replay_id="request-1", **options,
            )
            harness.start_session("without-timeline").run(
                "How old is my brother?", history_messages=history, replay_id="request-2",
            )
        else:
            harness.run(
                "How old is my brother?", session_id="with-timeline",
                history_messages=history, history_timeline=timeline, replay_id="request-1", **options,
            )
            harness.run(
                "How old is my brother?", session_id="without-timeline",
                history_messages=history, replay_id="request-2",
            )
    recorded = [json.loads(line) for line in calls.read_text().splitlines()]
    replay_method = "session/open-native-history" if native else "debug/session/replay-history"
    replays = [call for call in recorded if call["method"] == replay_method]
    assert [call["params"]["sessionId"] for call in replays] == ["with-timeline", "without-timeline"]
    assert replays[0]["params"]["historyMessages"] == history
    assert replays[0]["params"]["historyTimeline"] == timeline
    assert "historyTimeline" not in replays[1]["params"]
    if concurrency is not None:
        assert replays[0]["params"]["historyReplayConcurrency"] == concurrency
    else:
        assert "historyReplayConcurrency" not in replays[0]["params"]
    assert "historyReplayConcurrency" not in replays[1]["params"]
    prompt_params = [call["params"] for call in recorded if call["method"] == "session/prompt"]
    assert len(prompt_params) == 2
    assert all("historyReplayConcurrency" not in params for params in prompt_params)
    assert all(
        "historyTimeline" not in params and "historyMessages" not in params
        for params in prompt_params
    )


@pytest.mark.parametrize("via_session", [False, True], ids=["harness-run", "session-run"])
def test_run_rejects_history_timeline_without_history(
    tmp_path: Path, via_session: bool,
) -> None:
    calls = tmp_path / "calls.jsonl"
    script = tmp_path / "reject_timeline_runtime.py"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["CALLS"], "a") as stream:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        stream.write(json.dumps({"method": method}) + "\\n")
        stream.flush()
        if method == "initialize":
            result = {"serverInfo": {"name": "fake-dsh"}, "capabilities": []}
        elif method == "shutdown":
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
        if method == "shutdown":
            break
""".strip()
    )
    timeline = {"version": 1, "basis": "session", "messageCount": 0, "segments": [], "sha256": "b" * 64}
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)), env={"CALLS": str(calls)},
    ) as harness:
        if via_session:
            session = harness.start_session("main")
            with pytest.raises(ValueError, match="history_timeline"):
                session.run("How old is my brother?", history_timeline=timeline)
            with pytest.raises(ValueError, match="history_timeline"):
                session.run("How old is my brother?", history_messages=[], history_timeline=timeline)
        else:
            with pytest.raises(ValueError, match="history_timeline"):
                harness.run("How old is my brother?", session_id="main", history_timeline=timeline)
            with pytest.raises(ValueError, match="history_timeline"):
                harness.run("How old is my brother?", session_id="main", history_messages=[], history_timeline=timeline)
    recorded = [json.loads(line)["method"] for line in calls.read_text().splitlines()]
    assert recorded == ["initialize", "shutdown"]


def test_session_run_refuses_replay_when_the_runtime_cannot_compact_history(tmp_path: Path):
    calls = tmp_path / "calls.jsonl"
    script = tmp_path / "fake_debug_only_runtime.py"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["CALLS"], "a") as stream:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        stream.write(json.dumps({"method": method}) + "\\n")
        stream.flush()
        if method == "initialize":
            result = {"serverInfo": {"name": "fake-dsh"}, "capabilities": []}
        elif method == "shutdown":
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
        if method == "shutdown":
            break
""".strip()
    )
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)), env={"CALLS": str(calls)},
    ) as harness:
        with pytest.raises(SdkProtocolError, match="native-replay-pressure-v1"):
            harness.run(
                "How old is my brother?", session_id="main",
                history_messages=[{"role": "user", "content": "My brother is 28."}], replay_id="request-1",
            )

    assert [json.loads(line)["method"] for line in calls.read_text().splitlines()] == [
        "initialize", "shutdown",
    ]


def test_session_run_refuses_current_query_when_replay_is_not_ready(tmp_path: Path):
    calls = tmp_path / "calls.jsonl"
    script = tmp_path / "fake_unready_replay.py"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["CALLS"], "a") as stream:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        stream.write(json.dumps({"method": method}) + "\\n")
        stream.flush()
        if method == "initialize":
            result = {"serverInfo": {"name": "fake-dsh"}, "capabilities": ["native-replay-pressure-v1"]}
        elif method == "debug/session/replay-history":
            print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
                "sessionId": msg["params"]["sessionId"], "sourcePhase": "history_replay",
                "event": {"type": "user/message", "seq": 0, "data": {"content": [{"type": "text", "text": "historical"}]}},
            }}), flush=True)
            result = {
                "replayId": msg["params"]["replayId"], "sessionId": msg["params"]["sessionId"],
                "replayedMessages": 1, "replayedTurns": 1, "admittedRecords": 1,
                "deduplicatedRecords": 0, "rejectedCandidates": 0, "failedCandidates": 0,
                "uncoveredSources": 0, "sourcePersistence": "durable", "indexPersistence": "unverified",
                "historyMode": "continuum-active", "canPrompt": False,
            }
        elif method == "session/prompt":
            message_id = "message-current"
            for method_name, payload in [
                ("session.event", {"sessionId": msg["params"]["sessionId"], "event": {
                    "type": "agent/inbox/spliced", "seq": 1, "data": {"inserted": [{"id": message_id}]},
                }}),
                ("session.event", {"sessionId": msg["params"]["sessionId"], "event": {
                    "type": "turn/end", "seq": 2, "data": {"reason": {"kind": "completed"}},
                }}),
                ("session.status", {"sessionId": msg["params"]["sessionId"], "status": "idle"}),
            ]:
                print(json.dumps({"jsonrpc": "2.0", "method": method_name, "params": payload}), flush=True)
            result = {"messageId": message_id}
        elif method == "shutdown":
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
        if method == "shutdown":
            break
""".strip()
    )
    observed = []
    with (
        DeepSeekHarness(
            _launch_args=(sys.executable, str(script)), env={"CALLS": str(calls)},
        ) as harness,
        pytest.raises(SdkProtocolError, match="canPrompt"),
    ):
        harness.run(
            "current", session_id="main", replay_id="request-unready",
            history_messages=[{"role": "user", "content": "historical"}],
            on_notification=observed.append,
        )
    assert any(
        notification.payload.get("sourcePhase") == "history_replay"
        for notification in observed
    )
    recorded = [json.loads(line) for line in calls.read_text().splitlines()]
    assert [call["method"] for call in recorded] == [
        "initialize", "debug/session/replay-history", "shutdown",
    ]


def test_client_keeps_unmatched_notifications_available_globally_while_subscribed() -> None:
    client = HarnessClient()
    with client.subscribe_session_notifications("main"):
        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "session.event",
                "params": {
                    "sessionId": "other",
                    "event": {"type": "assistant/message"},
                },
            }
        )

        assert client._notifications.qsize() == 1
        notification = client._notifications.get_nowait()
        assert not isinstance(notification, BaseException)
        assert notification.method == "session.event"
        assert notification.payload["sessionId"] == "other"


def test_session_subscription_keeps_descendant_relationships_across_subscriptions() -> (
    None
):
    client = HarnessClient()
    with client.subscribe_session_notifications("main") as first:
        unknown_child = {
            "type": "subagent/catalog",
            "seq": 0,
            "time": 1,
            "data": {
                "version": 1,
                "childId": "unreadable-child",
                "childCreatedAt": 1,
                "mode": "unknown",
            },
        }
        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "session.event",
                "params": {"sessionId": "main", "event": unknown_child},
            }
        )
        assert first.next().payload == {"sessionId": "main", "event": unknown_child}
        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "subagent.started",
                "params": {"parentSessionId": "main", "childSessionId": "child"},
            }
        )
        assert first.next().payload["childSessionId"] == "child"

    with client.subscribe_session_notifications("main") as second:
        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "subagent.started",
                "params": {"parentSessionId": "child", "childSessionId": "grandchild"},
            }
        )
        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "session.event",
                "params": {
                    "sessionId": "grandchild",
                    "event": {"type": "assistant/message"},
                },
            }
        )
        assert second.next().payload["childSessionId"] == "grandchild"
        assert second.next().payload["sessionId"] == "grandchild"

    assert client._notifications.qsize() == 0


def test_session_subscription_preserves_reused_child_ancestry_after_late_finish() -> (
    None
):
    client = HarnessClient()
    old_seen: list[Notification] = []
    new_seen: list[Notification] = []
    with (
        client.subscribe_session_notifications("old-parent") as old_subscription,
        client.subscribe_session_notifications("new-parent") as new_subscription,
    ):
        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "subagent.started",
                "params": {
                    "parentSessionId": "old-parent",
                    "childSessionId": "reused-child",
                },
            }
        )
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)
        assert [notification.method for notification in old_seen] == [
            "subagent.started"
        ]
        assert new_seen == []

        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "subagent.started",
                "params": {
                    "parentSessionId": "new-parent",
                    "childSessionId": "reused-child",
                },
            }
        )
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)
        assert [notification.method for notification in new_seen] == [
            "subagent.started"
        ]

        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "subagent.finished",
                "params": {
                    "parentSessionId": "old-parent",
                    "childSessionId": "reused-child",
                },
            }
        )
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)
        assert [notification.method for notification in old_seen] == [
            "subagent.started",
            "subagent.finished",
        ]
        assert [notification.method for notification in new_seen] == [
            "subagent.started"
        ]

        client._handle_message(
            {
                "jsonrpc": "2.0",
                "method": "session.event",
                "params": {
                    "sessionId": "reused-child",
                    "event": {"type": "assistant/message"},
                },
            }
        )
        old_subscription.drain(old_seen.append)
        new_subscription.drain(new_seen.append)

    assert [notification.method for notification in old_seen] == [
        "subagent.started",
        "subagent.finished",
    ]
    assert [notification.method for notification in new_seen] == [
        "subagent.started",
        "session.event",
    ]
    assert client._notifications.qsize() == 0


def test_client_contains_notification_filter_failure_to_its_subscription(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif method in {"emit-first", "emit-second"}:
        print(json.dumps({"jsonrpc": "2.0", "method": "tick", "params": {"source": method}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"messageId": "message-1"}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    def broken_filter(_notification: object) -> bool:
        raise RuntimeError("bad notification filter")

    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        with (
            client.subscribe_notifications(broken_filter) as broken,
            client.subscribe_notifications(
                lambda notification: notification.method == "tick"
            ) as healthy,
        ):
            client.notify("emit-first")
            with pytest.raises(RuntimeError, match="bad notification filter"):
                broken.next()
            assert healthy.next().payload == {"source": "emit-first"}
            assert client._notifications.qsize() == 0

            client.session_prompt(
                "main", [{"type": "text", "text": "reader still works"}]
            )
            client.notify("emit-second")
            assert healthy.next().payload == {"source": "emit-second"}


def test_client_rejects_unaccepted_session_prompt_response(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif method == "session/prompt":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"accepted": False}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        with pytest.raises(ValueError):
            client.session_prompt("main", [{"type": "text", "text": "fix it"}])


def test_client_routes_bridge_requests_and_sends_responses(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": "bridge-req-1", "method": "llm.request", "params": {"requestId": "req-1", "sessionId": "main", "model": "dsagent", "messages": []}}), flush=True)
    elif "id" in msg and "method" not in msg:
        print(json.dumps({"jsonrpc": "2.0", "method": "response/seen", "params": {"result": msg.get("result")}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )

        request = client.next_request()
        assert request.id == "bridge-req-1"
        assert request.method == "llm.request"
        assert request.payload["requestId"] == "req-1"

        client.respond(
            request.id, {"content_blocks": [{"type": "text", "text": "done"}]}
        )
        notification = client.next_notification()
        assert notification.method == "response/seen"
        assert notification.payload["result"]["content_blocks"][0]["text"] == "done"


def test_client_ignores_non_json_stdout_lines(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

print("node warning: experimental loader", flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        init = client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        assert init.serverInfo.name == "fake-dsh"


def test_client_request_times_out_when_bridge_does_not_respond(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import sys
import time

print("bridge is still starting", file=sys.stderr, flush=True)
time.sleep(60)
""".strip()
    )

    with HarnessClient(
        HarnessConfig(
            profile="web",
            initialize_timeout_seconds=0.1,
        ),
        _launch_args=(sys.executable, str(script)),
    ) as client:
        start = time.monotonic()
        try:
            client.initialize(
                provider="deepseek-official", cwd="/workspace", model="dsagent"
            )
        except TimeoutError as exc:
            assert time.monotonic() - start < 2
            assert "bridge is still starting" in str(exc)
            assert "profile 'web'" in str(exc)
        else:
            raise AssertionError("initialize should time out")


def test_client_close_times_out_when_shutdown_does_not_respond(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import signal
import sys
import time

signal.signal(signal.SIGTERM, signal.SIG_IGN)

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        time.sleep(60)
""".strip()
    )

    client = HarnessClient(
        HarnessConfig(
            shutdown_timeout_seconds=0.1,
        ),
        _launch_args=(sys.executable, str(script)),
    )
    client.start()
    proc = client._proc
    assert proc is not None
    client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
    start = time.monotonic()
    client.close()
    assert time.monotonic() - start < 2
    assert proc.poll() is not None
    assert client._proc is None


def test_client_close_allows_eof_quiescence_after_shutdown_response(
    tmp_path: Path,
) -> None:
    script = tmp_path / "fake_runtime.py"
    marker = tmp_path / "quiesced.txt"
    script.write_text(
        """
import json
import os
from pathlib import Path
import sys
import time

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)

time.sleep(0.05)
Path(os.environ["QUIESCED_MARKER"]).write_text("quiesced")
""".strip()
    )

    client = HarnessClient(
        HarnessConfig(
            env={"QUIESCED_MARKER": str(marker)},
            shutdown_timeout_seconds=1,
        ),
        _launch_args=(sys.executable, str(script)),
    )
    client.start()
    client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
    client.close()

    assert marker.read_text() == "quiesced"


def test_initialize_failure_reaps_started_runtime(tmp_path: Path) -> None:
    script = tmp_path / "rejecting_runtime.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print("initialize diagnostic", file=sys.stderr, flush=True)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": -32000, "message": "bad initialize"}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    client = HarnessClient(_launch_args=(sys.executable, str(script)))
    client.start()
    proc = client._proc
    assert proc is not None

    with pytest.raises(JsonRpcError, match="bad initialize") as excinfo:
        client.initialize(provider="deepseek-official", cwd=".", model="dsagent")

    assert excinfo.value.code == -32000
    assert "initialize diagnostic" in str(excinfo.value)
    assert proc.wait(timeout=1) is not None
    assert client._proc is None


def test_public_signatures_omit_unsupported_wire_parameters() -> None:
    from deepseek_harness import DeepSeekHarnessConfig, Session

    assert "session_root" not in inspect.signature(HarnessClient.initialize).parameters
    assert "system_prompt" not in inspect.signature(HarnessClient.initialize).parameters
    assert "profile" not in inspect.signature(HarnessClient.session_prompt).parameters
    assert "profile" not in inspect.signature(DeepSeekHarness.run).parameters
    assert "profile" not in inspect.signature(Session.run).parameters
    assert "system_prompt" not in DeepSeekHarnessConfig.__dataclass_fields__
    assert "max_tokens" in DeepSeekHarnessConfig.__dataclass_fields__
    assert "reasoning_effort" in DeepSeekHarnessConfig.__dataclass_fields__
    assert "max_tokens" in inspect.signature(HarnessClient.initialize).parameters
    assert "reasoning_effort" in inspect.signature(HarnessClient.initialize).parameters
    assert "client_name" not in HarnessConfig.__dataclass_fields__
    assert "client_version" not in HarnessConfig.__dataclass_fields__
    assert {"dsh_bin", "profile", "patches", "dsh_home"} <= set(
        DeepSeekHarnessConfig.__dataclass_fields__
    )
    assert {"dsh_bin", "profile", "patches", "dsh_home"} <= set(
        HarnessConfig.__dataclass_fields__
    )
    assert "initialize_timeout_seconds" in DeepSeekHarnessConfig.__dataclass_fields__
    assert "initialize_timeout_seconds" in HarnessConfig.__dataclass_fields__
    assert DeepSeekHarnessConfig().initialize_timeout_seconds == 30.0
    assert HarnessConfig().initialize_timeout_seconds == 30.0
    for removed in (
        "cordis",
        "session_root",
        "runtime_bin",
        "bridge_bin",
        "launch_args_override",
    ):
        assert removed not in DeepSeekHarnessConfig.__dataclass_fields__
        assert removed not in HarnessConfig.__dataclass_fields__
    assert "_launch_args" not in HarnessConfig.__dataclass_fields__
    assert "session_root" not in RunResult.__dataclass_fields__


def _cancel_runtime(tmp_path: Path, cancel_body: str = "") -> Path:
    """A scripted runtime that records session/cancel calls and answers them."""
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        f"""
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"serverInfo": {{"name": "fake-dsh"}}}}}}), flush=True)
    elif method == "session/cancel":
        params = msg.get("params") or {{}}
        print(json.dumps({{"jsonrpc": "2.0", "method": "audit/cancel", "params": params}}), flush=True)
{cancel_body}
    elif method == "shutdown":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{}}}}), flush=True)
        break
""".strip()
    )
    return script


def test_session_cancel_sends_the_named_session_and_returns_none(
    tmp_path: Path,
) -> None:
    script = _cancel_runtime(
        tmp_path,
        '        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": params["sessionId"], "cancelled": True}}), flush=True)',
    )
    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        client.start()
        assert client.session_cancel("session-a") is None
        notification = client.next_notification()
        assert notification.method == "audit/cancel"
        assert notification.payload == {"sessionId": "session-a"}


def test_session_cancel_rejects_an_empty_session_id_before_writing() -> None:
    client = HarnessClient()
    with pytest.raises(ValueError, match="non-empty session_id"):
        client.session_cancel("")


def test_session_cancel_surfaces_a_runtime_refusal(tmp_path: Path) -> None:
    script = _cancel_runtime(
        tmp_path,
        '        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "error": {"code": 7, "message": "cancel refused"}}), flush=True)',
    )
    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        with pytest.raises(JsonRpcError, match="cancel refused"):
            client.session_cancel("session-a")


def test_session_cancel_rejects_an_unconfirmed_result(tmp_path: Path) -> None:
    script = _cancel_runtime(
        tmp_path,
        '        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": params["sessionId"], "cancelled": False}}), flush=True)',
    )
    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        with pytest.raises(SdkProtocolError, match="did not confirm"):
            client.session_cancel("session-a")


def test_high_level_cancel_session_keeps_the_runtime_usable(tmp_path: Path) -> None:
    script = _cancel_runtime(
        tmp_path,
        '        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"sessionId": params["sessionId"], "cancelled": True}}), flush=True)',
    )
    harness = DeepSeekHarness(_launch_args=(sys.executable, str(script)))
    try:
        harness.start()
        assert harness.cancel_session("session-a") is None
        assert harness.cancel_session("session-b") is None
    finally:
        harness.close()


def test_session_cancel_waits_for_a_prompt_decided_but_not_yet_written(
    tmp_path: Path,
) -> None:
    """The gate covers the window between a prompt decision and its frame."""
    audit = tmp_path / "audit.txt"
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        f"""
import json
import sys

AUDIT = {str(audit)!r}

def record(text):
    with open(AUDIT, "a") as handle:
        handle.write(text + "\\n")

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"serverInfo": {{"name": "fake-dsh"}}}}}}), flush=True)
    elif method == "session/prompt":
        record("prompt")
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"messageId": "message-1"}}}}), flush=True)
    elif method == "session/cancel":
        record("cancel")
        params = msg.get("params") or {{}}
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"sessionId": params["sessionId"], "cancelled": True}}}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{}}}}), flush=True)
        break
""".strip()
    )

    decided = threading.Event()
    release = threading.Event()

    def before_deliver() -> None:
        decided.set()
        release.wait(timeout=5)

    with HarnessClient(_launch_args=(sys.executable, str(script))) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        prompt = threading.Thread(
            target=lambda: client.session_prompt(
                "ordered",
                [{"type": "text", "text": "go"}],
                before_deliver=before_deliver,
            ),
            daemon=True,
        )
        prompt.start()
        assert decided.wait(timeout=5)

        cancelled = threading.Event()

        def run_cancel() -> None:
            client.session_cancel("ordered")
            cancelled.set()

        cancel = threading.Thread(target=run_cancel, daemon=True)
        cancel.start()
        # The prompt holds its delivery point; the cancel must not overtake it.
        assert not cancelled.wait(timeout=0.2)
        assert not audit.exists() or audit.read_text().splitlines() == []

        release.set()
        prompt.join(timeout=5)
        cancel.join(timeout=5)

    assert audit.read_text().splitlines() == ["prompt", "cancel"]


def _wait_until(predicate, description: str, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.005)
    raise AssertionError(f"timed out waiting for {description}")


@pytest.mark.parametrize("counts", [
    {"total": 2, "missing": 0, "unverified": 0},
    {"total": 2, "missing": 1, "unverified": 0},
])
def test_debug_replay_attachment_counts_are_read_and_checked(tmp_path: Path, counts) -> None:
    script = tmp_path / "attachment_receipt_runtime.py"
    response = {
        "replayId": "receipt", "sessionId": "session", "replayedMessages": 1,
        "replayedTurns": 1, "admittedRecords": 0, "deduplicatedRecords": 0,
        "rejectedCandidates": 0, "failedCandidates": 0, "uncoveredSources": 0,
        "sourcePersistence": "durable", "indexPersistence": "not-applicable",
        "historyMode": "native", "canPrompt": True, "attachments": counts,
    }
    script.write_text(
        "import json, sys\n"
        "for line in sys.stdin:\n"
        "    msg = json.loads(line)\n"
        f"    result = {response!r} if msg.get('method') == 'debug/session/replay-history' else {{}}\n"
        "    print(json.dumps({'jsonrpc': '2.0', 'id': msg['id'], 'result': result}), flush=True)\n"
        "    if msg.get('method') == 'shutdown': break\n",
        encoding="utf-8",
    )
    with HarnessClient(_launch_args=(sys.executable, str(script))) as runtime:
        runtime.initialize(provider="fixture", cwd=str(tmp_path), model="fixture")
        history = [{"role": "user", "content": "recorded source"}]
        if counts["missing"]:
            with pytest.raises(ValueError, match="contradict the reported outcome"):
                runtime.debug_session_replay_history("session", history, replay_id="receipt")
        else:
            assert runtime.debug_session_replay_history("session", history, replay_id="receipt")["attachments"] == counts


def test_cancel_reaches_replay_before_its_receipt(tmp_path: Path) -> None:
    """The runtime can only finish this replay once it receives session/cancel."""
    from concurrent.futures import ThreadPoolExecutor

    started = tmp_path / "started"
    script = tmp_path / "replay_runtime.py"
    script.write_text('''
import json, sys
from pathlib import Path

for line in sys.stdin:
    msg = json.loads(line)
    method = msg['method']
    if method == 'debug/session/replay-history':
        replay = msg
        Path(__file__).with_name('started').touch()
        continue
    if method == 'session/cancel':
        sid = msg['params']['sessionId']
        if sid == replay['params']['sessionId']:
            print(json.dumps({'jsonrpc': '2.0', 'id': replay['id'],
                              'error': {'code': 7, 'message': 'replay cancelled'}}), flush=True)
        result = {'sessionId': sid, 'cancelled': True}
    elif method == 'session/release':
        result = {'sessionId': msg['params']['sessionId'], 'released': True}
    else:
        result = {}
    print(json.dumps({'jsonrpc': '2.0', 'id': msg['id'], 'result': result}), flush=True)
    if method == 'shutdown':
        break
''', encoding="utf-8")
    config = HarnessConfig(request_timeout_seconds=2, history_import_timeout_seconds=3)
    with HarnessClient(config, _launch_args=(sys.executable, str(script))) as client:
        client.initialize(provider="fixture", cwd=str(tmp_path), model="fixture")
        with ThreadPoolExecutor(max_workers=2) as pool:
            replay = pool.submit(
                client.debug_session_replay_history, "busy", [{"role": "user", "content": "A"}],
                replay_id="history-1",
            )
            _wait_until(started.exists, "the runtime to start replay")
            client.session_cancel("other")
            assert not replay.done()
            release = pool.submit(client.session_release, "busy")
            with pytest.raises(TimeoutError):
                release.result(timeout=0.15)
            client.session_cancel("busy")
            with pytest.raises(JsonRpcError, match="replay cancelled"):
                replay.result(timeout=1)
            release.result(timeout=1)


def test_history_prompt_uses_a_separate_bounded_request_budget(tmp_path: Path) -> None:
    script = tmp_path / "slow_history_runtime.py"
    script.write_text("""
import json
import sys
import time

for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "initialize":
        result = {"serverInfo": {"name": "fake-runtime"}}
    elif method == "debug/session/replay-history":
        time.sleep(0.15)
        result = {
            "replayId": message["params"]["replayId"], "sessionId": message["params"]["sessionId"],
            "replayedMessages": 1, "replayedTurns": 1, "admittedRecords": 0,
            "deduplicatedRecords": 0, "rejectedCandidates": 0, "failedCandidates": 0,
            "uncoveredSources": 0, "sourcePersistence": "durable", "indexPersistence": "not-applicable",
            "historyMode": "native", "canPrompt": True,
        }
    elif method == "session/prompt":
        time.sleep(0.15)
        result = {"messageId": "queued"}
    elif method == "shutdown":
        result = {}
    else:
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": result}), flush=True)
    if method == "shutdown":
        break
""")
    client = HarnessClient(
        HarnessConfig(
            initialize_timeout_seconds=2,
            request_timeout_seconds=0.05,
            history_import_timeout_seconds=1.0,
        ),
        _launch_args=(sys.executable, str(script)),
    )
    try:
        client.start()
        client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
        replay = client.debug_session_replay_history(
            "history", [{"role": "user", "content": "long history"}], replay_id="history-request",
        )
        assert replay["canPrompt"] is True
        assert "attachments" not in replay
        with pytest.raises(TimeoutError, match="session/prompt timed out"):
            client.session_prompt("ordinary", [{"type": "text", "text": "current"}])
    finally:
        client.close()


def test_session_cancel_bounds_its_wait_for_an_unanswered_prompt(
    tmp_path: Path,
) -> None:
    """An in-flight prompt without a receipt must not hang the cancellation."""
    received = tmp_path / "prompt-received"
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        f"""
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"serverInfo": {{"name": "fake-dsh"}}}}}}), flush=True)
    elif method == "session/prompt":
        with open({str(received)!r}, "w") as signal:
            signal.write("received")
    elif method == "session/cancel":
        params = msg.get("params") or {{}}
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"sessionId": params["sessionId"], "cancelled": True}}}}), flush=True)
    elif method == "shutdown":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{}}}}), flush=True)
        break
""".strip()
    )

    with HarnessClient(
        HarnessConfig(request_timeout_seconds=30.0),
        _launch_args=(sys.executable, str(script)),
    ) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )

        def abandoned_prompt() -> None:
            try:
                client.session_prompt("hung", [{"type": "text", "text": "go"}])
            except TransportClosedError:
                # The runtime closes while this deliberately unanswered prompt
                # is still pending; that ends the probe.
                pass

        stuck = threading.Thread(target=abandoned_prompt, daemon=True)
        stuck.start()
        _wait_until(received.exists, "the runtime to receive the prompt")

        # The prompt keeps its long budget; the cancellation gets a short one,
        # so only the cancel wait bound is under test.
        client.config.request_timeout_seconds = 0.15
        try:
            started = time.monotonic()
            with pytest.raises(TimeoutError, match="in-flight prompt"):
                client.session_cancel("hung")
            assert time.monotonic() - started < 2.0
        finally:
            client.config.request_timeout_seconds = 30.0

    stuck.join(timeout=5)
    assert not stuck.is_alive()


def test_client_close_is_idempotent_before_and_after_start(tmp_path: Path) -> None:
    HarnessClient().close()

    script = tmp_path / "fake_bridge.py"
    script.write_text(
        """
import json
import sys

for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    client = HarnessClient(_launch_args=(sys.executable, str(script)))
    client.start()
    client.initialize(provider="deepseek-official", cwd="/workspace", model="dsagent")
    client.close()
    client.close()


def test_runtime_closed_error_includes_stderr_tail(tmp_path: Path) -> None:
    script = tmp_path / "crashing_runtime.py"
    script.write_text(
        """
import sys

print("fatal bridge exploded", file=sys.stderr, flush=True)
sys.exit(42)
""".strip()
    )

    with HarnessClient(
        HarnessConfig(
            request_timeout_seconds=2,
        ),
        _launch_args=(sys.executable, str(script)),
    ) as client:
        with pytest.raises(Exception, match="fatal bridge exploded"):
            client.initialize(
                provider="deepseek-official", cwd="/workspace", model="dsagent"
            )


def test_client_serializes_concurrent_writes(tmp_path: Path) -> None:
    script = tmp_path / "fake_bridge.py"
    output = tmp_path / "seen.jsonl"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["SEEN"], "w") as seen:
    for line in sys.stdin:
        seen.write(line)
        seen.flush()
        msg = json.loads(line)
        if "id" in msg and msg.get("method") == "initialize":
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "fake-dsh"}}}), flush=True)
        elif "id" in msg and msg.get("method") == "shutdown":
            print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
            break
""".strip()
    )

    with HarnessClient(
        HarnessConfig(
            env={"SEEN": str(output)},
        ),
        _launch_args=(sys.executable, str(script)),
    ) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="dsagent"
        )
        threads = [
            threading.Thread(
                target=client.notify, args=(f"notice-{index}", {"index": index})
            )
            for index in range(50)
        ]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()

    for line in output.read_text().splitlines():
        json.loads(line)


def _install_fake_bundled_dsh(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    """Install a fake runtime package that records dsh argv and serves lifecycle calls."""
    runtime = tmp_path / "dsh.py"
    runtime.write_text(
        """
import json
import os
import sys

json.dump({
    "argv": sys.argv[1:],
    "DSH_HOME": os.environ.get("DSH_HOME"),
    "DSH_CORDIS_CONFIG": os.environ.get("DSH_CORDIS_CONFIG"),
}, open(os.environ["ENV_DUMP"], "w"))
for line in sys.stdin:
    msg = json.loads(line)
    if msg.get("method") == "initialize":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {"serverInfo": {"name": "bundled-runtime"}}}), flush=True)
    elif msg.get("method") == "shutdown":
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": {}}), flush=True)
        break
""".strip()
    )

    module_dir = tmp_path / "deepseek_harness_runtime"
    module_dir.mkdir()
    (module_dir / "__init__.py").write_text(
        f"""
def resolve_bundled_launch_args(mode=None):
    return ({sys.executable!r}, {str(runtime)!r})
""".strip()
    )

    monkeypatch.syspath_prepend(str(tmp_path))
    monkeypatch.delitem(sys.modules, "deepseek_harness_runtime", raising=False)


def test_client_default_launch_uses_bundled_dsh_sdk_profile_and_explicit_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_dump = tmp_path / "env.json"
    home = tmp_path / "home"
    patch = tmp_path / "sdk.patch.yml"
    patch.write_text("[]\n")
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    monkeypatch.chdir(tmp_path)
    monkeypatch.setenv("DSH_HOME", str(tmp_path / "ambient-home"))
    monkeypatch.delenv("DSH_CORDIS_CONFIG", raising=False)

    with HarnessClient(
        HarnessConfig(
            profile="sdk",
            patches=("sdk.patch.yml",),
            dsh_home=str(home),
            env={"ENV_DUMP": str(env_dump), "DSH_HOME": str(tmp_path / "env-home")},
        )
    ) as client:
        init = client.initialize(
            provider="deepseek-official", cwd="/workspace", model="deepseek-v4-pro"
        )

    assert init.serverInfo.name == "bundled-runtime"
    assert json.loads(env_dump.read_text()) == {
        "argv": ["--profile", "sdk", "--patch", str(patch)],
        "DSH_HOME": str(home),
        "DSH_CORDIS_CONFIG": None,
    }


def test_client_accepts_explicit_environment_dsh_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    env_dump = tmp_path / "env.json"
    home = tmp_path / "environment-home"
    _install_fake_bundled_dsh(tmp_path, monkeypatch)

    with HarnessClient(
        HarnessConfig(
            profile="custom", env={"ENV_DUMP": str(env_dump), "DSH_HOME": str(home)}
        )
    ) as client:
        client.initialize(
            provider="deepseek-official", cwd="/workspace", model="deepseek-v4-pro"
        )

    assert json.loads(env_dump.read_text()) == {
        "argv": ["--profile", "custom"],
        "DSH_HOME": str(home),
        "DSH_CORDIS_CONFIG": None,
    }


def test_client_rejects_an_implicit_default_dsh_home(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_fake_bundled_dsh(tmp_path, monkeypatch)
    monkeypatch.delenv("DSH_HOME", raising=False)

    with pytest.raises(ValueError, match="explicit dsh_home or non-empty DSH_HOME"):
        HarnessClient(HarnessConfig(env={})).start()


def test_client_reports_missing_bundled_runtime_dependency(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delitem(sys.modules, "deepseek_harness_runtime", raising=False)
    monkeypatch.setattr(sys, "path", [])

    with pytest.raises(FileNotFoundError, match="Install deepseek-harness-runtime-bin"):
        HarnessClient(HarnessConfig(dsh_home="/explicit/home")).start()


def test_concurrent_start_launches_exactly_one_runtime(tmp_path: Path) -> None:
    """Eight threads asking for the runtime at once must produce one process.

    Runs execute on their own worker threads, so several can call start()
    together. When the check and the spawn are not one step, each caller
    launches its own runtime; the last assignment wins and the others keep
    running as orphans whose stdout nobody reads. The run then waits for
    events that arrive on the wrong pipe.
    """
    counter = tmp_path / "launches.txt"
    script = tmp_path / "fake_runtime.py"
    script.write_text(
        f"""
import sys
with open({str(counter)!r}, "a") as handle:
    handle.write("x")
for line in sys.stdin:
    pass
"""
    )

    client = HarnessClient(_launch_args=(sys.executable, str(script)))
    threads = [threading.Thread(target=client.start) for _ in range(8)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join(timeout=10)

    # The spawned process writes its marker after the interpreter starts, so
    # give it a bounded moment rather than reading the instant start() returns.
    deadline = time.monotonic() + 10
    launches = ""
    while time.monotonic() < deadline:
        launches = counter.read_text() if counter.exists() else ""
        if launches:
            break
        time.sleep(0.05)
    client.close()
    assert len(launches) == 1, f"each caller spawned its own runtime: {len(launches)}"


def test_session_release_uses_the_runtime_capability_and_keeps_event_cursor(tmp_path: Path) -> None:
    calls = tmp_path / "rpc.jsonl"
    script = tmp_path / "release_runtime.py"
    script.write_text(f"""
import json
import sys

for line in sys.stdin:
    message = json.loads(line)
    method = message.get("method")
    if method == "initialize":
        result = {{"serverInfo": {{"name": "fake-runtime"}}, "capabilities": ["session-release/v1"]}}
    elif method == "session/release":
        with open({str(calls)!r}, "a") as stream:
            stream.write(json.dumps({{"method": method, "params": message["params"]}}) + "\\n")
        result = {{"sessionId": message["params"]["sessionId"], "released": True}}
    elif method == "shutdown":
        result = {{}}
    else:
        continue
    print(json.dumps({{"jsonrpc": "2.0", "id": message["id"], "result": result}}), flush=True)
    if method == "shutdown":
        break
""")
    harness = DeepSeekHarness(_launch_args=(sys.executable, str(script)))
    try:
        harness.start()
        session = harness.start_session("case")
        harness.release_session("case")
        harness.release_session("case", force=True)
        assert harness.start_session("case") is session
        assert [json.loads(line) for line in calls.read_text().splitlines()] == [
            {"method": "session/release", "params": {"sessionId": "case"}},
            {"method": "session/release", "params": {"sessionId": "case", "force": True}},
        ]
    finally:
        harness.close()


def test_start_replaces_an_exited_runtime_without_replaying_a_request(tmp_path: Path) -> None:
    """A completed handshake does not make an exited runtime reusable."""
    launches = tmp_path / "launches.jsonl"
    script = tmp_path / "exiting_runtime.py"
    script.write_text(f"""
import json
import os
import sys

with open({str(launches)!r}, "a") as stream:
    stream.write(json.dumps({{"pid": os.getpid()}}) + "\\n")
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"serverInfo": {{"name": "fake-runtime"}}}}}}), flush=True)
        if len(open({str(launches)!r}).readlines()) == 1:
            sys.exit(42)
    elif method == "shutdown":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{}}}}), flush=True)
        break
""")
    harness = DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        request_timeout_seconds=2,
        shutdown_timeout_seconds=0.1,
    )
    try:
        harness.start()
        first_pid = json.loads(launches.read_text().splitlines()[0])["pid"]
        _wait_until(lambda: harness.pid is None, "the first runtime to exit")

        harness.start()

        rows = [json.loads(line) for line in launches.read_text().splitlines()]
        assert len(rows) == 2
        assert harness.pid == rows[1]["pid"]
        assert rows[1]["pid"] != first_pid
    finally:
        harness.close()


def test_start_replaces_a_runtime_whose_stdout_has_closed(tmp_path: Path) -> None:
    """A live PID with a closed JSON-RPC channel is not an available runtime."""
    launches = tmp_path / "launches.jsonl"
    closed = tmp_path / "stdout-closed"
    script = tmp_path / "closed_stdout_runtime.py"
    script.write_text(f"""
import json
import os
import sys
import time

with open({str(launches)!r}, "a") as stream:
    stream.write(json.dumps({{"pid": os.getpid()}}) + "\\n")
first = len(open({str(launches)!r}).readlines()) == 1
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{"serverInfo": {{"name": "fake-runtime"}}}}}}), flush=True)
        if first:
            with open({str(closed)!r}, "w") as marker:
                marker.write("closed")
            os.close(sys.stdout.fileno())
            time.sleep(30)
    elif method == "shutdown":
        print(json.dumps({{"jsonrpc": "2.0", "id": msg["id"], "result": {{}}}}), flush=True)
        break
""")
    harness = DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        request_timeout_seconds=2,
        shutdown_timeout_seconds=0.1,
    )
    try:
        harness.start()
        first_pid = json.loads(launches.read_text().splitlines()[0])["pid"]
        _wait_until(closed.exists, "the first runtime to close stdout")
        _wait_until(lambda: not harness.client.is_alive, "the transport to report closure")
        assert harness.pid == first_pid

        harness.start()

        rows = [json.loads(line) for line in launches.read_text().splitlines()]
        assert len(rows) == 2
        assert harness.pid == rows[1]["pid"]
        assert rows[1]["pid"] != first_pid
    finally:
        harness.close()


def test_session_cwd_is_sent_and_frozen_without_changing_runtime_cwd(
    tmp_path: Path,
) -> None:
    script = tmp_path / "session_options_runtime.py"
    calls = tmp_path / "prompts.jsonl"
    script.write_text("""
import json, os, sys
for line in sys.stdin:
    msg = json.loads(line)
    method = msg.get("method")
    if method == "initialize":
        result = {"serverInfo": {"name": "fake-runtime"}}
    elif method == "session/prompt":
        params = msg["params"]
        with open(os.environ["PROMPT_DUMP"], "a") as f:
            f.write(json.dumps(params) + "\\n")
        sid = params["sessionId"]
        result = {"messageId": "m-1"}
        print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {"sessionId": sid, "event": {"type": "agent/inbox/spliced", "data": {"target": "next-turn", "inserted": [{"id": "m-1"}]}}}}), flush=True)
        print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {"sessionId": sid, "status": "idle"}}), flush=True)
    elif method == "shutdown":
        result = {}
    else:
        continue
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
    if method == "shutdown":
        break
""")
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        cwd=str(tmp_path),
        env={"PROMPT_DUMP": str(calls)},
    ) as harness:
        harness.run(
            "first",
            session_id="task-a",
            cwd="/app/task-a",
            agent_preset="benchmark-task",
        )
        harness.run("second", session_id="task-b", cwd="/app/task-b")
        harness.run("followup", session_id="task-a")
        with pytest.raises(ValueError, match="cwd"):
            harness.run("must not be delivered", session_id="task-a", cwd="/app/wrong")
        with pytest.raises(ValueError, match="preset"):
            harness.run("must not switch", session_id="task-a", agent_preset="another")
    sent = [json.loads(line) for line in calls.read_text().splitlines()]
    assert [item["cwd"] for item in sent] == [
        "/app/task-a",
        "/app/task-b",
        "/app/task-a",
    ]
    assert [item.get("agentPreset") for item in sent] == [
        "benchmark-task",
        None,
        "benchmark-task",
    ]


def test_the_query_delivery_seam_runs_once_between_receipt_and_prompt(tmp_path: Path) -> None:
    """The seam marks "replay accepted, query not yet written".

    It must not run before the receipt permits the query, and it must not be
    skipped: a restart uses its persisted stage to continue the query instead
    of replaying history again.
    """
    calls = tmp_path / "calls.jsonl"
    script = tmp_path / "fake_seam_runtime.py"
    script.write_text(
        """
import json
import os
import sys

with open(os.environ["CALLS"], "a") as stream:
    for line in sys.stdin:
        msg = json.loads(line)
        method = msg.get("method")
        stream.write(json.dumps({"method": method, "params": msg.get("params")}) + "\\n")
        stream.flush()
        if method == "initialize":
            result = {"serverInfo": {"name": "fake-dsh"}, "capabilities": ["native-replay-pressure-v1"]}
        elif method == "debug/session/replay-history":
            result = {
                "replayId": msg["params"].get("replayId"), "sessionId": msg["params"]["sessionId"],
                "replayedMessages": 1, "replayedTurns": 1, "admittedRecords": 1,
                "deduplicatedRecords": 0, "rejectedCandidates": 0, "failedCandidates": 0,
                "uncoveredSources": 0, "sourcePersistence": "durable", "indexPersistence": "durable",
                "historyMode": "continuum-active", "canPrompt": os.environ["CAN_PROMPT"] == "1",
            }
        elif method == "session/prompt":
            message_id = "message-current"
            for event in [
                {"type": "agent/inbox/spliced", "seq": 1, "data": {"inserted": [{"id": message_id}]}},
                {"type": "turn/end", "seq": 2, "data": {"reason": {"kind": "completed"}}},
            ]:
                print(json.dumps({"jsonrpc": "2.0", "method": "session.event", "params": {
                    "sessionId": msg["params"]["sessionId"], "event": event,
                }}), flush=True)
            print(json.dumps({"jsonrpc": "2.0", "method": "session.status", "params": {
                "sessionId": msg["params"]["sessionId"], "status": "idle",
            }}), flush=True)
            result = {"messageId": message_id}
        elif method == "shutdown":
            result = {}
        else:
            raise AssertionError(method)
        print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
        if method == "shutdown":
            break
""".strip()
    )
    observed: list[str] = []
    history = [{"role": "user", "content": "past turn"}]
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        env={"CALLS": str(calls), "CAN_PROMPT": "1"},
    ) as harness:
        harness.run(
            "current question", session_id="main",
            history_messages=history, replay_id="request-1",
            after_history_replay=lambda: observed.append("seam"),
        )
    assert observed == ["seam"]
    methods = [json.loads(line)["method"] for line in calls.read_text().splitlines()]
    assert methods == [
        "initialize", "debug/session/replay-history", "session/prompt", "shutdown",
    ]
    with DeepSeekHarness(
        _launch_args=(sys.executable, str(script)),
        env={"CALLS": str(tmp_path / "calls2.jsonl"), "CAN_PROMPT": "0"},
    ) as harness:
        with pytest.raises(SdkProtocolError, match="canPrompt"):
            harness.run(
                "current question", session_id="main",
                history_messages=history, replay_id="request-2",
                after_history_replay=lambda: observed.append("unexpected"),
            )
    assert observed == ["seam"]
