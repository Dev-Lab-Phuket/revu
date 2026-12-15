#!/usr/bin/env python3
"""Offline cross-runtime auth fixture; uses Foundation's subprocess driver."""
import base64
import http.server
import importlib.util
import json
from pathlib import Path
import shutil
import stat
import subprocess
import tempfile
import threading
import urllib.parse

HERE = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location("codex_mixed_runtime", HERE.parent / "mixed-runtime/run.py")
mixed = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mixed)
fixture = mixed.fixture


class Child(mixed.Child):
    def wait(self, code=0):
        super().wait(code)
        # Drain Foundation's reader to EOF before its context closes the pipe.
        while self.lines.get(timeout=10) is not None:
            pass


def run(commands, root, runtime, action):
    with Child(commands, root, runtime, action) as child:
        value = child.message()
        child.wait()
        return value

REPO = HERE.parents[2]
TARGET = "codex_auth_storage"


def auth_records(commands, tmp):
    for source, reader in [("rust", "ts"), ("ts", "rust")]:
        with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
            root = Path(base).resolve()
            fixture(root, True)
            assert run(commands, root, source, "mutation-init") == "seeded"
            path = root / "fixture-home/auth-owner/openai-codex.json"
            assert stat.S_IMODE(path.stat().st_mode) == 0o600
            assert stat.S_IMODE(path.parent.stat().st_mode) == 0o700
            before = path.read_bytes(), path.stat().st_ino
            assert run(commands, root, reader, "read") == "read"
            assert (path.read_bytes(), path.stat().st_ino) == before


def mutation(commands, bun, tmp):
    commands = {**commands, "ts": [bun, "run", str(HERE.parent / "mixed-runtime/ts-child.ts")]}
    for holder, probe in [("rust", "ts"), ("ts", "rust")]:
        with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
            root = Path(base).resolve()
            fixture(root, True)
            with Child(commands, root, holder, "mutation-hold") as child:
                assert child.message() == "holding"
                assert run(commands, root, probe, "mutation-probe") == "busy"
                child.send("release")
                child.wait()
            assert run(commands, root, probe, "mutation-probe") == "admitted"


def refresh(commands, tmp):
    seen = []
    received, release = threading.Event(), threading.Event()
    jwt = base64.b64encode(b'{"https://api.openai.com/auth":{"chatgpt_account_id":"fixture"}}').decode().rstrip("=")
    reply = json.dumps({"access_token": f"x.{jwt}.x", "refresh_token": "fixture-rotated", "expires_in": 400}).encode()

    class TokenHandler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            length = int(self.headers["Content-Length"])
            seen.append((self.path, self.headers["Content-Type"], urllib.parse.parse_qs(self.rfile.read(length).decode())))
            received.set()
            if release.wait(5):
                self.send_response(200)
                self.send_header("Content-Length", str(len(reply)))
                self.end_headers()
                self.wfile.write(reply)

    with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
        root = Path(base).resolve()
        fixture(root, True)
        assert run(commands, root, "ts", "mutation-init") == "seeded"
        with http.server.ThreadingHTTPServer(("127.0.0.1", 0), TokenHandler) as server:
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                port = server.server_port
                with Child(commands, root, "rust", "refresh", port) as a:
                    assert a.message() == "started" and received.wait(5)
                    with Child(commands, root, "rust", "refresh", port) as b:
                        assert b.message() == "started"
                        assert run(commands, root, "rust", "mutation-probe") == "busy"
                        release.set()
                        assert a.message() == b.message() == "acquired"
                        a.wait()
                        b.wait()
            finally:
                release.set()
                server.shutdown()
                thread.join()
    assert seen == [("/oauth/token", "application/x-www-form-urlencoded", {
        "grant_type": ["refresh_token"], "client_id": ["app_EMoamEEZ73f0CkXaXp7hrann"], "refresh_token": ["fixture-refresh"],
    })]


def main():
    bun = shutil.which("bun")
    assert bun and (REPO / "node_modules").is_dir(), "run bun install --frozen-lockfile first"
    build = subprocess.run(["cargo", "test", "--offline", "--locked", "-p", "revu-engine", "--test", TARGET,
                            "--no-run", "--message-format=json"], cwd=REPO, stdout=subprocess.PIPE, text=True,
                           timeout=120, check=True)
    rust = next(item["executable"] for item in map(json.loads, build.stdout.splitlines())
                if item.get("executable") and item.get("target", {}).get("name") == TARGET)
    commands = {"rust": [rust, "--ignored", "--exact", "--nocapture", "auth_mixed_runtime_child"],
                "ts": [bun, "run", str(HERE / "ts-child.ts")]}
    tmp = Path(tempfile.gettempdir()).resolve()
    auth_records(commands, tmp)
    mutation(commands, bun, tmp)
    refresh(commands, tmp)
    print("auth records, mutation lock and process refresh: passed")


if __name__ == "__main__":
    main()
