#!/usr/bin/env python3
"""Explicit, local-only mixed-runtime parity; never invoked by Cargo tests."""
import argparse
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import tempfile
import threading

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[2]


def fixture(root, shared):
    (root / "fixture-home" / "auth-owner").mkdir(mode=0o700, parents=True)
    if shared:
        (root / "fixture-home").chmod(0o700)


def child_environment(root, runtime, action, now):
    home = Path(tempfile.mkdtemp(prefix=f"home-{runtime}-", dir=root))
    env = {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home),
        "XDG_DATA_HOME": str(home),
        "TMPDIR": str(home),
        "REVU_STATE_PATH": str(home / "state.db"),
        "REVU_MIXED_ACTION": action,
    }
    if now is not None:
        env["REVU_MIXED_NOW"] = str(now)
    return env


class Child:
    def __init__(self, commands, root, runtime, action, now=None):
        self.process = subprocess.Popen(
            commands[runtime], cwd=root, env=child_environment(root, runtime, action, now),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        )
        self.lines = queue.Queue()
        self.log = []

        def read():
            for line in self.process.stdout:
                self.lines.put(line.strip())
            self.lines.put(None)

        threading.Thread(target=read, daemon=True).start()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=5)
        self.process.stdin.close()
        self.process.stdout.close()

    def message(self):
        while True:
            line = self.lines.get(timeout=10)
            if line is None:
                raise AssertionError((self.process.poll(), self.log))
            self.log.append(line)
            if "mixed: " in line:
                return line.split("mixed: ", 1)[1]

    def send(self, text):
        self.process.stdin.write(text + "\n")
        self.process.stdin.flush()

    def wait(self, code=0):
        assert self.process.wait(timeout=10) == code, self.log


def run(commands, root, runtime, action, now=None):
    with Child(commands, root, runtime, action, now) as child:
        value = child.message()
        child.wait()
        return value


def coordinator(commands, tmp):
    for first, second in [("rust", "ts"), ("ts", "rust")]:
        with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
            root = Path(base).resolve()
            fixture(root, True)
            gate = root / "fixture-home/auth-owner/openai-codex.json.subscription.lock"
            assert not gate.exists()
            assert run(commands, root, first, "inspect") == "clear"
            assert gate.is_file()
            before = gate.stat().st_ino
            assert run(commands, root, second, "inspect") == "clear"
            assert gate.stat().st_ino == before
            publication = run(commands, root, first, "publish")
            assert publication.startswith("known "), publication
            reset = int(publication.split()[1])
            assert run(commands, root, second, "inspect", reset - 1) == publication
            assert run(commands, root, second, "probe") == f"deferred {publication}"
            assert run(commands, root, second, "inspect", reset) == "clear"


def slots(commands, tmp):
    for holder, probe in [("rust", "ts"), ("ts", "rust")]:
        with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
            root = Path(base).resolve()
            fixture(root, True)
            with Child(commands, root, holder, "hold") as child:
                assert child.message() == "holding"
                if os.name == "posix":
                    import signal
                    os.kill(child.process.pid, signal.SIGSTOP)
                try:
                    assert run(commands, root, probe, "probe") == "busy"
                finally:
                    if os.name == "posix":
                        os.kill(child.process.pid, signal.SIGCONT)
                child.send("release")
                child.wait()
            assert run(commands, root, probe, "probe") == "admitted"


def barrier(commands, tmp):
    for crash in [False, True]:
        with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
            root = Path(base).resolve()
            fixture(root, True)
            with Child(commands, root, "rust", "failed-publication") as child:
                prefix, value = child.message().split()
                assert prefix == "pending"
                reset = int(value)
                child.send("crash" if crash else "release")
                child.wait(7 if crash else 0)
            assert run(commands, root, "ts", "inspect", reset - 1) == f"uncertain {reset}"
            assert run(commands, root, "ts", "probe") == f"deferred uncertain {reset}"
            assert run(commands, root, "ts", "inspect", reset) == "clear"


def mutation(commands, tmp):
    with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
        root = Path(base).resolve()
        fixture(root, True)
        assert run(commands, root, "ts", "mutation-init") == "seeded"
        for holder, probe in [("rust", "ts"), ("ts", "rust")]:
            with Child(commands, root, holder, "mutation-hold") as child:
                assert child.message() == "holding"
                assert run(commands, root, probe, "mutation-probe") == "busy"
                child.send("release")
                child.wait()
            assert run(commands, root, probe, "mutation-probe") == "admitted"


def golden(bun, tmp):
    for case in sorted((HERE / "golden").iterdir()):
        with tempfile.TemporaryDirectory(prefix=".revu-test-mixed-", dir=tmp) as base:
            root = Path(base).resolve()
            spec = json.loads((case / "case.json").read_text())
            proc = subprocess.run([bun, "run", str(REPO / "src/cli/index.ts"), *spec["args"]],
                                  cwd=root, env=child_environment(root, "ts", "golden", None),
                                  stdin=subprocess.DEVNULL, capture_output=True, timeout=10)
            expected = case / "expected"
            assert proc.returncode == int((expected / "status").read_text())
            assert proc.stdout == (expected / "stdout").read_bytes()
            assert proc.stderr == (expected / "stderr").read_bytes()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("scenario", choices=["all", "coordinator", "slots", "barrier", "mutation", "golden"])
    args = parser.parse_args()
    bun = shutil.which("bun")
    assert bun and (REPO / "node_modules").is_dir(), "run bun install --frozen-lockfile first"
    tmp = Path(tempfile.gettempdir()).resolve()
    if args.scenario in {"all", "golden"}:
        golden(bun, tmp)
        print("golden: passed", flush=True)
    if args.scenario == "golden":
        return
    build = subprocess.run(["cargo", "test", "--offline", "--locked", "-p", "revu-engine", "--test",
                            "codex_mixed_runtime_child", "--no-run", "--message-format=json"],
                           cwd=REPO, stdout=subprocess.PIPE, text=True, check=True, timeout=120)
    rust = next(json.loads(line)["executable"] for line in build.stdout.splitlines()
                if json.loads(line).get("executable") and json.loads(line).get("target", {}).get("name") == "codex_mixed_runtime_child")
    commands = {"rust": [rust, "--ignored", "--exact", "--nocapture", "mixed_runtime_coordinator_child"],
                "ts": [bun, "run", str(HERE / "ts-child.ts")]}
    for scenario in [coordinator, slots, barrier, mutation]:
        if args.scenario in {"all", scenario.__name__}:
            scenario(commands, tmp)
            print(f"{scenario.__name__}: passed", flush=True)


if __name__ == "__main__":
    main()
