"""Run in an isolated Linux container with sources at /checks and built CLI at /workspace."""

import http.client
import json
import os
import re
import runpy
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from pathlib import Path

sm = runpy.run_path("/checks/scripts/smoke-python-runtime.py")
os.umask(0o077)
with sm["MockModel"]() as model, tempfile.TemporaryDirectory() as d:
    home = Path(d)
    (home / "workspace").mkdir()
    p = home / "web.yml"
    token = uuid.uuid4().hex
    (home / "bridge.env").write_text(
        "DSH_SERVICE_TOKEN="
        + token
        + "\nLLM_API_KEY=fixture\nLLM_BASE_URL="
        + model.url
        + "\nDEEPSEEK_BASE_URL="
        + model.url
        + "\nDEEPSEEK_API_KEY=fixture\nDSH_TELEMETRY_DISABLED=1\n"
    )
    p.write_text(
        """- id: hmr
  disabled: true
- insert:
    - id: web-sdk-bridge
      name: /checks/deploy/web-sdk-bridge.mjs
      config:
        home: """
        + d
        + """
        cwd: workspace
        provider: deepseek-official
        model: deepseek-v4-flash
        preset: standard
        envFile: bridge.env
        pythonPath: /checks/python/sdk/src
        python: /opt/venv/bin/python
        workspaceRoot: /workspace
"""
    )
    held = threading.Event()
    finish = threading.Event()
    handle_error = model.server.handle_error

    def model_error(request, address):
        if finish.is_set() and isinstance(sys.exception(), BrokenPipeError):
            return  # The cancelled request closed its response stream.
        handle_error(request, address)

    model.server.handle_error = model_error
    original = sm["MockModelHandler"].do_POST.__globals__["completion_chunks"]

    def control(body):
        if "WEB_HOLD_FIXTURE" in str(body.get("messages")):
            held.set()
            finish.wait(14)
        return original(body)

    sm["MockModelHandler"].do_POST.__globals__["completion_chunks"] = control
    env = dict(
        os.environ,
        DSH_HOME=d + "/web",
        DSH_TELEMETRY_DISABLED="1",
        DEEPSEEK_API_KEY="fixture",
        DEEPSEEK_BASE_URL=model.url,
        DSH_MAX_RUNTIMES="3",
        DSH_INITIALIZE_TIMEOUT="18",
    )
    port = 19989
    origin = f"http://127.0.0.1:{port}"
    proc = subprocess.Popen(
        [
            "/workspace/apps/cli/lib/bin.js",
            "--profile",
            "web",
            "--patch",
            str(p),
            "--host",
            "127.0.0.1",
            "--port",
            str(port),
            "--no-open",
        ],
        cwd=home / "workspace",
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        start_new_session=True,
    )
    start = threading.Event()
    urls = []

    def collect():
        for line in proc.stdout:
            hit = re.search(r"http://127.0.0.1:19989/\?token=[a-zA-Z0-9_-]+", line)
            if hit:
                urls.append(hit[0])
                start.set()
        start.set()

    threading.Thread(target=collect, daemon=True).start()

    def call(path, body=None, auth=None):
        c = http.client.HTTPConnection("127.0.0.1", port, timeout=30)
        headers = {"Content-Type": "application/json", "Connection": "close"}
        headers.update(auth or {})
        c.request(
            "POST" if body else "GET",
            path,
            None if not body else json.dumps(body),
            headers,
        )
        r = c.getresponse()
        v = r.read()
        c.close()
        return r.status, r.getheader("set-cookie"), v

    def rpc(method, req, *, expected_error=None):
        code, _, v = call(
            "/api/" + method,
            {
                "method": method,
                "rpcId": uuid.uuid4().hex,
                "type": "client-request",
                "payload": {
                    "args": {
                        ("_request" if method == "session/list" else "request"): req
                    }
                },
            },
            web,
        )
        assert code == 200, (method, code, v[:120])
        r = json.loads(v)["result"]
        if expected_error:
            assert not r["ok"] and r["error"]["code"] == expected_error, (
                method,
                r.get("error"),
            )
            return r["error"]["details"]
        assert r["ok"], (method, str(r.get("error"))[:250])
        return r.get("value")

    def listeners():
        return {
            line.split()[1]
            for line in Path("/proc/net/tcp").read_text().splitlines()[1:]
            if line.split()[3] == "0A"
        }

    def nodes():
        result = []
        for child in (
            Path(f"/proc/{proc.pid}/task/{proc.pid}/children").read_text().split()
        ):
            for task in Path(f"/proc/{child}/task").iterdir():
                try:
                    for pid in (task / "children").read_text().split():
                        if (
                            b"--profile\x00web\x00"
                            in Path(f"/proc/{pid}/cmdline").read_bytes()
                        ):
                            result.append(int(pid))
                except FileNotFoundError:
                    continue
        return result

    def snapshot(sid, *, control=False):
        js = """
const WebSocket=require('/workspace/packages/api/gateway/node_modules/ws');
const {cookie,sid}=JSON.parse(require('fs').readFileSync(0));
const s=new WebSocket('ws://127.0.0.1:19989/api/remote.mux',{headers:{cookie}});
const timeout=setTimeout(()=>process.exit(9),9000);
s.on('open',()=>s.send(JSON.stringify({type:'open',streamId:'test',endpoint:'session/follow',payload:{args:{request:{address:{kind:'session',sessionId:sid}}}}})));
s.on('message',raw=>{const x=JSON.parse(raw);if(x.type==='error'){console.log(JSON.stringify({error:x.error.code}));process.exit(2)}if(x.value?.type==='snapshot'){clearTimeout(timeout);console.log(JSON.stringify(x.value));s.close()}});
"""
        if control:
            js = (
                js.replace("session/follow", "session/control")
                .replace(
                    "args:{request:{address:{kind:'session',sessionId:sid}}}", "args:{}"
                )
                .replace("==='snapshot'", "==='baseline'")
            )
            if control == "workspace":
                js = js.replace("session/control", "workspace/follow")
        r = subprocess.run(
            ["node", "-e", js],
            text=True,
            input=json.dumps(dict(sid=sid, cookie=web["cookie"])),
            capture_output=True,
            timeout=12,
        )
        assert r.returncode == 0, ("follow", r.returncode, r.stdout[:80], r.stderr[:80])
        return json.loads(r.stdout)

    try:
        assert start.wait(25) and urls, "web not ready"
        assert call("/")[0] == 401
        code, cookie, _ = call(urls[0].removeprefix(origin))
        assert code == 303
        web = {"cookie": cookie.split(";")[0]}
        sdk = {"Authorization": "Bearer " + token}
        print("web login OK", flush=True)
        status = call("/v1/capabilities", None, web)[0]
        assert status == 401, ("web cookie on sdk", status)
        status = call("/api/session/list", {"test": 1}, sdk)[0]
        assert status == 401, ("sdk token on web", status)
        watch = subprocess.Popen(
            [
                "node",
                "-e",
                """
const WS=require('/workspace/packages/api/gateway/node_modules/ws');
const {cookie}=JSON.parse(require('fs').readFileSync(0));
const s=new WS('ws://127.0.0.1:19989/api/remote.mux',{headers:{cookie}});
setTimeout(()=>process.exit(8),30000).unref();
s.on('open',()=>s.send(JSON.stringify({type:'open',streamId:'notify',endpoint:'$events',payload:{args:{}}})));
s.on('message',raw=>{const x=JSON.parse(raw).value;if(x?.type==='ready')console.log('ready'); if(x?.event==='api-session/status'&&x.args[1]===true){console.log(x.args[0]);s.close()}});
""",
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        )
        watch.stdin.write(json.dumps({"cookie": web["cookie"]}))
        watch.stdin.close()
        assert watch.stdout.readline().strip() == "ready"
        initial = listeners()
        workspace = rpc("workspace/create", {"path": str(home / "workspace")})[
            "workspace"
        ]
        a = rpc("session/create", {"cwd": str(home / "workspace")})["sessionId"]
        print("web create ok", flush=True)
        assert rpc(
            "session/prompt",
            dict(
                sessionId=a,
                requestId=uuid.uuid4().hex,
                mode="queue",
                content=[{"type": "text", "text": "reply with the smoke text"}],
            ),
        )["accepted"]
        print("web prompt ok", flush=True)
        b = "session-" + uuid.uuid4().hex
        code, _, v = call(
            "/v1/runs",
            dict(
                protocol_version="2.0",
                task=dict(
                    session_id=b,
                    instruction="reply with the smoke text",
                    request_id=uuid.uuid4().hex,
                ),
            ),
            sdk,
        )
        assert code == 202, (code, v[:130])
        rid = json.loads(v)["run_id"]
        for _ in range(80):
            state = json.loads(call("/v1/runs/" + rid, None, sdk)[2])
            if state["status"] != "running":
                break
            time.sleep(0.15)
        assert (
            state["status"] == "completed"
            and state["final_response"] == sm["EXPECTED_TEXT"]
        ), (state["status"], str(state.get("error"))[:260])
        print("SDK completed", flush=True)
        ids = nodes()
        print("workers", ids)
        assert len(ids) == 2
        assert rpc(
            "session/prompt",
            dict(
                sessionId=b,
                requestId=uuid.uuid4().hex,
                mode="queue",
                content=[{"type": "text", "text": "reply with the smoke text"}],
            ),
        )["accepted"]
        print("web continue SDK ok", flush=True)
        for _ in range(60):
            if len(model.server.RequestHandlerClass.requests) >= 3:
                break
            time.sleep(0.1)
        snap = snapshot(b)
        print("snapshot", list(snap.keys()), snap.get("cursor"), flush=True)
        assert snap["cursor"] > 0
        page = rpc(
            "session/page",
            dict(address=dict(kind="session", sessionId=b), throughSeq=snap["cursor"]),
        )
        roles = [
            r["event"]["data"].get("source", {}).get("entrypoint")
            for r in page["records"]
            if r.get("event", {}).get("type") == "user/message"
            and r["event"]["data"].get("source", {}).get("kind") == "user"
        ]
        print("source order", roles, flush=True)
        assert roles == ["sdk", "web"]
        listing = rpc("session/list", {})
        print("list count", len(listing["items"]), flush=True)
        assert all(sid in str(listing) for sid in (a, b))
        assert rpc(
            "session/prompt",
            dict(
                sessionId=a,
                requestId=uuid.uuid4().hex,
                mode="queue",
                content=[{"type": "text", "text": "WEB_HOLD_FIXTURE"}],
            ),
        )["accepted"]
        assert held.wait(8), "did not reach controlled model"
        busy = rpc(
            "workspace/archiveSession",
            dict(sessionId=a),
            expected_error="workspace/session-active",
        )
        assert {"kind": "turn"} in busy["activity"]
        assert rpc("session/cancel", dict(sessionId=a))["accepted"]
        for _ in range(10):
            last = snapshot(a)
            reasons = [
                r["event"]["data"].get("reason", {}).get("kind")
                for r in last["records"]
                if r.get("event", {}).get("type") == "turn/end"
            ]
            if reasons and reasons[-1] == "aborted":
                break
        assert reasons and reasons[-1] == "aborted", reasons
        print("Web cancel observed", reasons, flush=True)
        finish.set()
        assert call("/v1/runs/" + rid, None, sdk)[0] == 200
        upload = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
        upload.request(
            "POST",
            "/api/session/uploadFileBinary?sessionId=" + a + "&name=sample.txt",
            b"test attachment",
            headers={**web, "content-type": "application/octet-stream"},
        )
        reply = upload.getresponse()
        assert reply.status == 200, reply.status
        receipt = json.loads(reply.read())
        upload.close()
        assert receipt.get("ok"), ("file receipt", receipt.get("error", {}).get("code"))
        assert rpc(
            "session/prompt",
            dict(
                sessionId=a,
                requestId=uuid.uuid4().hex,
                mode="queue",
                content=[
                    {"type": "file", "receiptId": receipt["value"]["receiptId"]},
                    {"type": "text", "text": "read sample.txt"},
                ],
            ),
        )["accepted"]
        print("upload and use receipt OK")
        import select

        assert (
            select.select([watch.stdout], [], [], 2)[0]
            and watch.stdout.readline().strip() == a
        ), "session status not forwarded"
        assert listeners() == initial, (
            "extra Web listeners",
            len(listeners() - initial),
        )
        assert sorted(nodes()) == sorted(ids)
        print(
            "requests",
            len(model.server.RequestHandlerClass.requests),
            "same node owners",
            ids,
            flush=True,
        )
        projections = snapshot(b, control=True)["value"]["projections"]
        assert a in projections and b in projections, (
            "missing active Sessions on control reconnect"
        )
        child = rpc("session/fork", dict(sessionId=b))["sessionId"]
        assert child not in (a, b)
        assert rpc(
            "session/prompt",
            dict(
                sessionId=child,
                requestId=uuid.uuid4().hex,
                mode="queue",
                content=[{"type": "text", "text": "reply with the smoke text"}],
            ),
        )["accepted"]
        assert len(nodes()) == 3 and set(ids) < set(nodes())
        print("fork owns a separate worker")
        rejected = http.client.HTTPConnection("127.0.0.1", port, timeout=12)
        rejected.request(
            "POST",
            "/api/session/uploadFileBinary?sessionId=session-missing&name=missing.txt",
            b"never-store-missing-file",
            headers={**web, "content-type": "application/octet-stream"},
        )
        missing = json.loads(rejected.getresponse().read())
        rejected.close()
        assert not missing["ok"] and missing["error"]["code"] == "session/not-found", (
            missing.get("error", {}).get("code")
        )
        assert not any(
            b"never-store-missing-file" in f.read_bytes()
            for f in (home / "web").rglob("*")
            if f.is_file()
        ), "stored missing Session attachment"
        assert len(nodes()) == 3 and not set(ids).issubset(nodes())
        other = rpc("session/create", {"workspaceId": workspace["workspaceId"]})[
            "sessionId"
        ]
        assert other not in (a, b, child)
        assert snapshot(b)["cursor"] >= snap["cursor"]
        assert len(nodes()) == 3
        groups = snapshot(other, control="workspace")["value"]
        assert any(other in item["sessionIds"] for item in groups["items"]), (
            "host missing workspace membership"
        )
        assert (
            other
            in rpc("workspace/archiveSession", {"sessionId": other})[
                "archivedSessionIds"
            ]
        )
        assert (
            other in snapshot(other, control="workspace")["value"]["archivedSessionIds"]
        )
        assert (
            other
            not in rpc("workspace/unarchiveSession", {"sessionId": other})[
                "archivedSessionIds"
            ]
        )
        print("workspace creation and bounded replacement OK")
    except BaseException as err:

        def safe(msg):
            return re.sub(
                r"(?i)(token=|bearer |key=)\S+|[a-f0-9]{32,}",
                "[redacted]",
                str(msg).replace(token, "***"),
            )

        print("failure", type(err).__name__, safe(err)[:350])
        sys.exit(1)
    finally:
        finish.set()
        if "watch" in locals() and watch.poll() is None:
            watch.terminate()
            watch.wait(2)
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(8)
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
                proc.wait()
