"""Run python3 tests/pi_delivery_spec.py <loom> with real Pi and loopback-only inference."""
import http.server
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

from pi_stream_spec import Interactions


class Delivery(Interactions):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        i = len(self.server.requests)
        action = self.server.actions.pop(0) if self.server.actions else "NO_REPLY"
        if action == "pause":
            self.server.started.set()
            assert self.server.resume.wait(15)
            action = "send"
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.event("interaction.created", interaction={"id": f"turn{i}"})
        if action in ("send", "search"):
            name = "mcp__loom__" + ("send_message" if action == "send" else action)
            args = dict(text="visible") if action == "send" else dict(query="test")
            self.event("step.start", index=0, step={"type": "function_call", "id": f"c{i}", "name": name})
            self.event("step.delta", index=0, delta={"type": "arguments_delta", "arguments": json.dumps(args)})
        elif action != "empty":
            self.event("step.start", index=0, step={"type": "model_output"})
            self.event("step.delta", index=0, delta={"type": "text", "text": action})
        if action != "empty":
            self.event("step.stop", index=0)
        self.event("interaction.completed", interaction={"id": f"turn{i}", "status": "completed"})


def check(root, server, loom):
    server.requests, server.actions = [], []
    server.started, server.resume = threading.Event(), threading.Event()
    profile = root / "account/pi"
    profile.mkdir(parents=True)
    (profile / "models.json").write_text(json.dumps({"providers": {"google-ai-ultra": {
        "api": "google-interactions", "apiKey": "unused", "authHeader": True,
        "baseUrl": f"http://127.0.0.1:{server.server_port}",
        "models": [{"id": "gemini-4-neon", "name": "mock", "contextWindow": 100000, "maxTokens": 8192}],
    }}}))
    (root / "loom.toml").write_text('''provider = "pi"
auth_token = "fixture-ui"
model = "gemini-4-neon"
[[accounts]]
id = "fixture"
provider = "pi"
home = "account"
enabled = true
''')
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}/api/"
    env = {"HOME": str(root), "PATH": os.environ["PATH"], "PI_TELEMETRY": "0"}

    def post(path, **body):
        req = urllib.request.Request(url + path, json.dumps(body).encode(), {"Content-Type": "application/json", "Authorization": "Bearer fixture-ui"})
        with urllib.request.urlopen(req, timeout=15) as response:
            return json.load(response)

    def start():
        return subprocess.Popen([loom, "--data", root, "serve", "--host", "127.0.0.1", "--port", str(port)],
                                cwd=root, env=env)

    def ready():
        for _ in range(100):
            try:
                urllib.request.urlopen(url + "health", timeout=1).close()
                return
            except OSError:
                time.sleep(0.1)
        raise AssertionError("server did not start")

    def entries():
        return [json.loads(s) for s in (root / "sessions/router.jsonl").read_text().splitlines()]

    def chat(*actions):
        server.actions = list(actions)
        before = len(server.requests)
        reply = post("chat", message="test", background=False)["reply"]
        assert len(server.requests) == before + len(actions), (server.actions, reply)
        return reply

    proc = start()
    try:
        ready()
        for extra in [{}, {"LOOM_API_URL": url[:-5]}, {"LOOM_API_URL": url[:-5], "LOOM_API_TOKEN": "invalid"}]:
            output = subprocess.check_output([loom, "--data", root, "worker-mcp"], text=True, timeout=10,
                env={**env, "LOOM_MCP_ROLE": "router", "LOOM_ROUTER_LIVE_DIR": str(root), **extra},
                input=json.dumps(dict(jsonrpc="2.0", id=1, method="tools/call",
                    params=dict(name="send_message", arguments=dict(text="wrong")))) + "\n")
            result = json.loads(output)["result"]
            assert result["isError"] and not (root / "sessions/router.jsonl").exists()
            if "LOOM_API_TOKEN" in extra:
                assert "invalid MCP token" in result["content"][0]["text"], result
        print("PASS missing endpoint and stale token cannot write offline")
        assert chat("search", "private answer", "send", "done") == "visible"
        assert chat("empty", "send", "done") == "visible"
        assert chat("NO_REPLY") == ""
        assert sum(r["role"] == "tool_call" and r["tool_name"] == "search" for r in entries()) == 1
        print("PASS plain and empty stops recovered once, explicit silence preserved")
        server.actions = ["pause", "done"]
        assert post("chat", message="reload", background=True)["accepted"]
        assert server.started.wait(10)
        post("dev/drain")
        proc.wait(timeout=10)
        proc = start()
        ready()
        server.resume.set()
        for _ in range(100):
            req = urllib.request.Request(url + "dev/busy", headers={"Authorization": "Bearer fixture-ui"})
            if not json.load(urllib.request.urlopen(req, timeout=2))["router_running"]:
                break
            time.sleep(0.1)
        visible = [r["content"] for r in entries() if r["role"] == "assistant" and r["tool_name"] == "send_message"]
        assert visible == ["visible"] * 3 and not server.actions, (visible, entries()[-3:])
        print("PASS in-flight Pi survives drain and reattach, exactly one visible reply")
        before = len(server.requests)
        try:
            chat("private answer", "still private")
            raise AssertionError("silent turn accepted")
        except urllib.error.HTTPError as error:
            assert b"No visible reply" in error.read()
        assert len(server.requests) == before + 2
        print("PASS repeated silence surfaced after one continuation")
    finally:
        server.resume.set()
        for path in (root / "runners").glob("*.meta.json"):
            meta = json.loads(path.read_text())
            if meta["alive"]:
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(5)
                    client.connect(meta["sock_path"])
                    client.sendall(b'{"cmd":"cancel","ack":true}\n')
                    client.recv(1024)
        proc.terminate()
        proc.wait(timeout=10)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Delivery) as server:
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            check(Path(tmp).resolve(), server, Path(sys.argv[1]).resolve())
        finally:
            server.shutdown()
