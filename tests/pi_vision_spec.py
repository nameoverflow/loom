"""python3 tests/pi_vision_spec.py [loom-binary] with Pi 1.10+ and Sidra.

Run real Loom, Pi RPC, stdio MCP and the Google Interactions adapter against a
loopback SSE endpoint. Nothing uses a signed-in profile or a live model.
"""
import base64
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
import urllib.request

from pi_stream_spec import Interactions

PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
GIF = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="
READ = "mcp__loom__read_file"
SEND = "mcp__loom__send_message"


class Vision(Interactions):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(body)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        i = len(self.server.requests)
        self.event("interaction.created", interaction={"id": f"turn{i}"})
        calls = [(READ, {"path": str(self.server.local)}),
                 (READ, {"path": str(self.server.large)}),
                 (SEND, {"text": "OK"})]
        if i <= len(calls):
            name, args = calls[i-1]
            self.event("step.start", index=0, step={"type": "function_call", "id": f"c{i}", "name": name})
            self.event("step.delta", index=0, delta={"type": "arguments_delta", "arguments": json.dumps(args)})
        else:
            self.event("step.start", index=0, step={"type": "model_output"})
            self.event("step.delta", index=0, delta={"type": "text", "text": "done"})
        self.event("step.stop", index=0)
        self.event("interaction.completed", interaction={"id": f"turn{i}", "status": "completed"})


def run(root, server, loom):
    profile = root / "account/pi"
    profile.mkdir(parents=True)
    (profile / "models.json").write_text(json.dumps({"providers": {"google-ai-ultra": {
        "api": "google-interactions", "apiKey": "unused", "authHeader": True,
        "baseUrl": f"http://127.0.0.1:{server.server_port}",
        "models": [{"id": "gemini-4-neon", "name": "mock", "input": ["text", "image"],
                    "contextWindow": 100000, "maxTokens": 8192}],
    }}}))
    (root / "loom.toml").write_text(f'''
provider = "pi"
model = "gemini-4-neon"
worker_model = "gemini-4-neon"
default_worker_backend = "cli:pi"
[[accounts]]
id = "fixture"
provider = "pi"
home = "account"
enabled = true
[[mcp_servers]]
name = "extra"
command = "{loom}"
args = ["--data", "{root}", "worker-mcp"]
''')
    server.requests = []
    server.local = root / "local.png"
    server.local.write_bytes(base64.b64decode(PNG))
    server.large = root / "large.gif"
    with server.large.open("wb") as f:
        f.truncate(2097153)
    (root / "artifacts").mkdir()
    (root / "artifacts/input.gif").write_bytes(base64.b64decode(GIF))
    attachments = [{"name": "input.gif", "displayName": "input.gif", "mimeType": "image/gif",
                    "sizeBytes": len(base64.b64decode(GIF)), "url": ""}]
    env = {"HOME": str(root), "PATH": os.environ["PATH"], "PI_TELEMETRY": "0"}
    offline = subprocess.check_output(
        [loom, "--data", root, "worker-mcp"], cwd=root, env={**env, "LOOM_MCP_ROLE": "router"},
        input=json.dumps({"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                          "params": {"name": "read_file", "arguments": {"path": str(server.local)}}}) + "\n",
        text=True, timeout=10)
    result = json.loads(offline)["result"]
    assert not result["isError"] and result["content"][0]["type"] == "text"
    assert result["content"][1:] == [{"type": "image", "mimeType": "image/png", "data": PNG}]
    print("PASS offline stdio image")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    url = f"http://127.0.0.1:{port}/api/"

    def post(path, **body):
        req = urllib.request.Request(url + path, json.dumps(body).encode(), {"Content-Type": "application/json"})
        with urllib.request.urlopen(req, timeout=30) as response:
            return json.load(response)

    with subprocess.Popen([loom, "--data", root, "serve", "--host", "127.0.0.1", "--port", str(port)],
                          cwd=root, env=env) as proc:
        try:
            for _ in range(100):
                try:
                    urllib.request.urlopen(url + "health", timeout=1).close()
                    break
                except OSError:
                    time.sleep(0.1)
            result = post("chat", message="inspect", attachments=attachments, async_mode=False, background=False)
            assert result["reply"] == "OK", result
            first, second, third, _ = server.requests
            tools = {t["name"] for t in first["tools"]}
            assert tools == {"grep", "find", "ls"} | {"mcp__loom__" + name for name in (
                "list_dir", "read_file", "http_request", "web_search", "search", "send_message", "task_create",
                "task_send", "task_update", "task_cancel", "topic_update", "trigger_create",
                "job_manage", "memory_update", "skill_upsert")}, tools
            image = {"type": "image", "mime_type": "image/gif", "data": GIF}
            assert first["input"][-1]["content"][-1] == image
            read = second["input"][-1]
            assert read["type"] == "function_result" and read["name"] == READ
            assert read["result"][0]["type"] == "text"
            assert read["result"][1:] == [{"type": "image", "mime_type": "image/png", "data": PNG}]
            error = third["input"][-1]
            assert error["is_error"] and "image too large" in error["result"], error
            transcript = (root / "sessions/router.jsonl").read_text()
            assert PNG not in transcript and GIF not in transcript
            print("PASS Router tools, native prompt, MCP pixels, oversize error")

            task = post("tasks", title="fixture", content="ping", backend="cli:pi", model="gemini-4-neon")
            task_id = task["id"]
            for _ in range(150):
                if len(server.requests) >= 5:
                    with urllib.request.urlopen(url + "tasks/" + task_id, timeout=3) as r:
                        if json.load(r)["task"]["status"] == "done":
                            break
                time.sleep(0.1)
            else:
                raise AssertionError("Worker did not finish")
            worker = {t["name"] for t in server.requests[4]["tools"]}
            assert {"bash", "edit", "write", "read", "grep", "find", "ls"} <= worker
            assert len([name for name in worker if name.startswith("mcp__loom__")]) == 12, worker
            assert "mcp__extra__loom_search" in worker and READ not in worker, worker
            post(f"tasks/{task_id}/message", message="attached", attachments=attachments)
            for _ in range(150):
                if len(server.requests) >= 6:
                    break
                time.sleep(0.1)
            assert server.requests[5]["input"][-1]["content"][-1] == image
            print("PASS Worker tools, external MCP and follow-up attachment")
        finally:
            # Stop only the isolated test runners. Shims otherwise survive serve.
            for path in (root / "runners").glob("*.meta.json"):
                meta = json.loads(path.read_text())
                if meta["alive"]:
                    with socket.socket(socket.AF_UNIX) as client:
                        client.settimeout(5)
                        client.connect(meta["sock_path"])
                        client.sendall(b'{"cmd":"cancel","ack":true}\n')
                        client.recv(1024)
            proc.terminate()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as tmp, http.server.ThreadingHTTPServer(("127.0.0.1", 0), Vision) as server:
        root = Path(tmp).resolve()
        if len(sys.argv) > 1:
            loom = Path(sys.argv[1]).resolve()
        else:
            loom = root / "loom"
            subprocess.run(["sidra", "build", "--dev", "-o", loom], check=True,
                           env={**os.environ, "MACOSX_DEPLOYMENT_TARGET": "14.0"},
                           cwd=Path(__file__).resolve().parents[1])
        threading.Thread(target=server.serve_forever, daemon=True).start()
        try:
            run(root, server, loom)
        finally:
            server.shutdown()
