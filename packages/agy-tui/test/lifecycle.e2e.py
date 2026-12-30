#!/usr/bin/env python3
"""Live Magpie + agy on POSIX. Requires a disposable, signed-in test profile."""
import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.request import ProxyHandler, Request, build_opener


def run_agy():
    # Forward real ACP stdin. Stdout goes straight from agy to the plugin.
    # Only pause the child we started, never a process found by name or PID file.
    cmd = [os.environ["E2E_REAL_AGY"], *sys.argv[1:]]
    if "--process-per-session=false" not in cmd or cmd[1:2] != ["acp"]:
        os.execv(cmd[0], cmd)
    control = Path(os.environ["E2E_CONTROL"])
    child = subprocess.Popen(cmd, stdin=subprocess.PIPE)

    def record(event):
        with (control / "events").open("a") as out:
            print(child.pid, event, file=out)

    record("started")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    try:
        for line in sys.stdin.buffer:
            method = json.loads(line).get("method")
            if method == "session/prompt":
                record("prompt")
            if method in ("session/new", "session/resume", "session/close"):
                arm = control / method.split("/")[1]
                if arm.exists():
                    arm.unlink()
                    child.send_signal(signal.SIGSTOP)
                    record(method)
                    delay = 6.5 if method == "session/close" else 47.5
                    timer = threading.Timer(delay, child.send_signal, [signal.SIGCONT])
                    timer.daemon = True
                    timer.start()
            child.stdin.write(line)
            child.stdin.flush()
    finally:
        child.send_signal(signal.SIGCONT)
        child.terminate()
        try:
            child.wait(1)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def wait(condition, seconds=10):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        result = condition()
        if result:
            return result
        time.sleep(.1)
    raise TimeoutError("condition not met in %ss" % seconds)


def gone(pid):
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return True
    return False


def exercise(profile, provider, control, cases):
    env = dict(os.environ, HOME=str(profile), XDG_CONFIG_HOME=str(profile / ".config"),
               XDG_DATA_HOME=str(profile / ".local/share"), XDG_STATE_HOME=str(profile / ".local/state"),
               XDG_CACHE_HOME=str(profile / ".cache"), TMPDIR=str(control))
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        env["MAGPIE_ADDR"] = "127.0.0.1:%d" % sock.getsockname()[1]
    url = "http://" + env["MAGPIE_ADDR"] + "/v1/"
    model = os.environ.get("MAGPIE_E2E_MODEL") or provider + "/gemini-4-neon"
    assert model.startswith(provider + "/")
    http = build_opener(ProxyHandler({}))
    relay = control / "agy"
    shutil.copyfile(__file__, relay)
    relay.chmod(0o700)
    events = control / "events"
    events.touch()
    server_env = dict(env, AGY_PATH=str(relay), E2E_REAL_AGY=os.environ["AGY_PATH"],
                      E2E_CONTROL=str(control), AGY_TUI_ACP="1")
    gateway = subprocess.Popen(["magpie", "serve"], env=server_env, cwd=profile,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)

    def records(name):
        return [int(p) for p, m in map(str.split, events.read_text().splitlines()) if m == name]

    def ready():
        if gateway.poll() is not None:
            raise RuntimeError("test gateway exited")
        try:
            with http.open(url + "models", timeout=3) as r:
                return any(m["id"] == model for m in json.load(r)["data"])
        except OSError:
            return False

    def chat(messages, key, tool=False):
        body = dict(model=model, messages=messages, stream=False, reasoning_effort="low")
        if tool:
            body["tools"] = [dict(type="function", function=dict(name="issue_marker",
                parameters=dict(type="object", properties={"key": {"type": "string"}}, required=["key"])))]
        request = Request(url + "chat/completions", json.dumps(body).encode(),
                          {"Content-Type": "application/json", "X-Magpie-Session": key})
        with http.open(request, timeout=125) as r:
            return json.load(r)["choices"][0]["message"]

    def ping(long=False):
        key = secrets.token_hex(10)
        padding = "test data\n" * 23000 if long else ""
        reply = chat([dict(role="user", content=padding + "Reply with exactly " + key + " and nothing else.")], key)
        assert reply["content"].strip() == key, "wrong fresh response"

    def park():
        key = secrets.token_hex(8)
        messages = [dict(role="user", content="Call issue_marker once with key " + key +
                          ". Output only the exact returned marker, without formatting.")]
        turn = chat(messages, key, True)
        call, = turn["tool_calls"]
        assert call["function"]["name"] == "issue_marker"
        assert json.loads(call["function"]["arguments"]) == {"key": key}
        marker = secrets.token_hex(12)
        messages.extend([turn, dict(role="tool", tool_call_id=call["id"], content=marker)])
        return records("started")[-1], key, messages, marker

    def fault(op):
        old, key, messages, marker = park()
        starts = len(records("started"))
        (control / op).touch()
        with ThreadPoolExecutor(1) as pool:
            first = pool.submit(ping, op == "resume")
            # An answered session may stay open for 60 seconds while its
            # sibling is parked. Observe the actual close before pausing.
            wait(lambda: old in records("session/" + op), 150 if op == "close" else 60)
            time.sleep(5.4 if op == "close" else 45.5)
            ping()
            assert len(records("started")) == starts + 1 and not gone(old)
            first.result()
            prompts = len(records("prompt"))
            assert chat(messages, key, True)["content"].strip() == marker
            assert len(records("prompt")) == prompts, "tool result replayed in another prompt"
            wait(lambda: gone(old))
            ping()
            assert len(records("started")) == starts + 1, "old exit evicted its successor"

    try:
        wait(ready, 90)
        for case in cases:
            if case in ("close", "new", "resume"):
                fault(case)
            else:
                old, *_ = park()
                action = ["logout", provider] if case == "logout" else [
                    "login", provider, "Use the single signed-in agy TUI account on this machine", "--no-open"]
                subprocess.run(["magpie", "plugin", *action], cwd=profile, env=env, check=True,
                               stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, timeout=60)
                wait(lambda: gone(old), 6)
                if case == "relink":
                    ping()
                    assert records("started")[-1] != old
            print("PASS", provider, case, flush=True)
    finally:
        gateway.terminate()
        try:
            gateway.wait(15)
        except subprocess.TimeoutExpired:
            gateway.kill()
            gateway.wait()
        try:
            os.killpg(gateway.pid, signal.SIGTERM)
        except ProcessLookupError:
            pass


if __name__ == "__main__":
    if os.getenv("E2E_CONTROL"):
        run_agy()
    else:
        if not __debug__ or os.name != "posix":
            raise SystemExit("Use Python 3.9+ with assertions on POSIX")
        home = Path(os.environ["MAGPIE_E2E_HOME"]).resolve()
        tmp = Path(tempfile.gettempdir()).resolve()
        assert tmp in home.parents and home != Path.home().resolve(), "use a disposable profile under TMPDIR"
        auth = home / ".config/magpie/plugin-auth.json"
        assert auth.is_file() and home in auth.resolve().parents and auth.stat().st_nlink == 1
        assert Path(os.environ["AGY_PATH"]).is_absolute()
        provider, *cases = sys.argv[1:]
        assert provider in ("agy-shared", "agy-tui") and set(json.loads(auth.read_text())) == {provider}
        allowed = {"close", "new", "resume", "logout"}
        if provider == "agy-shared":
            allowed.add("relink")
        assert cases and set(cases) <= allowed and "logout" not in cases[:-1]
        with tempfile.TemporaryDirectory(dir=home) as work:
            exercise(home, provider, Path(work), cases)
