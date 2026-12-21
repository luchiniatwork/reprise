"""Run from the repository root. Python is a loopback client, never a gateway."""

import argparse
import hashlib
import json
import math
import os
import secrets
import select
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing, contextmanager
from pathlib import Path

HERE = Path(__file__).resolve().parent
LEAN = HERE.parents[1]
GRANTS = [
    "observe:booking",
    "observe:Order",
    "observe:Proof",
    "create:booking:1",
    "create:Order:1",
    "create:Order:2",
    "create:Proof:1",
    "send:RESERVE",
    "send:ADMIT",
    "send:CONFIRM",
    "send:REVIEW",
    "send:PAYMENT_RECEIVED",
    "send:DISPATCHED",
]


def decode(raw):
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError):
        raise AssertionError("invalid JSON") from None


def compact(data):
    return json.dumps(data, separators=(",", ":"), ensure_ascii=False).encode()


def run(*argv, cwd=None, timeout=120):
    return subprocess.check_output(argv, cwd=cwd, timeout=timeout, text=True)


def provision(root, name, flows, trials, memory=0):
    state = root / name
    state.mkdir(mode=0o700)
    refs = [f["timeline"] for f in flows] + ["order/legacy"]
    if memory:
        refs = [f"proof/m{i}" for i in range(memory)]
        (state / "count").write_text(str(memory))
    rows = [
        {
            "token": secrets.token_hex(32),
            "expiresMs": int(time.time() * 1000) + 3600000,
            "tenant": f"trial{i:02}",
            "environment": "test",
            "principal": "fixture",
            "generation": "1",
            "grants": GRANTS,
            "refs": refs,
        }
        for i in range(trials)
    ]
    (state / "policy.json").write_bytes(compact(rows))
    (state / "flows.json").write_bytes(compact(flows))
    return state, rows


def line(proc):
    assert select.select([proc.stdout], [], [], 20)[0], "driver barrier timeout"
    value = proc.stdout.readline()
    assert value, "early driver exit"
    return value.strip()


def advance(proc):
    proc.stdin.write(b"next\n")
    proc.stdin.flush()


@contextmanager
def process(*args):
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, bufsize=0) as proc:
        try:
            assert proc.stdin and proc.stdout
            yield proc
            proc.stdin.close()
            assert proc.wait(20) == 0 and not proc.stdout.read(), "unclean driver shutdown"
        finally:
            if proc.poll() is None:
                proc.kill()


def stats(samples, repeats=1):
    assert samples and all(isinstance(n, int) and n > 0 for n in samples)
    ordered = sorted(samples)

    def rank(p):
        return ordered[math.ceil(len(ordered) * p) - 1] / (repeats * 1000)

    return {
        "rawNs": samples,
        "repeats": repeats,
        "p50UnitUs": rank(0.5),
        "p95UnitUs": rank(0.95),
        "unitsPerSecond": len(samples) * repeats * 1e9 / sum(samples),
    }


def incumbent(flows, timing=False):
    flags = [] if timing else ["--check"]
    data = decode(run("bun", "bench/run.mjs", *flags, cwd=LEAN, timeout=600))
    for f in flows:
        entries = f["journal"]["entries"]
        info = data["flows"][f["name"]]["verified"]
        assert info["calls"] == len(entries) and info["fromRevision"] == f["revision"]
        assert info["fingerprint"] == f["journal"]["definition"]["fingerprint"]
        assert info["outcomes"] == [e["decision"]["outcome"] for e in entries]
        assert info["suffixCalls"] == len(f["suffix"]["entries"])
    return data


def durable(args, root, flows, base, warmup, samples, mode):
    state, _ = provision(root, mode, flows, warmup + samples)
    rows = run(args.driver, state, mode, timeout=300).splitlines()
    report = {}
    for f, row in zip(flows, rows, strict=True):
        name = f["name"]
        result = decode(row)
        trials = result["trials"]
        entries = f["journal"]["entries"]
        assert result["flow"] == name and len(trials) == warmup + samples
        for trial in trials:
            assert trial["restore"] > 0 and len(trial["turns"]) == len(entries)
            assert all(elapsed >= tx > 0 for elapsed, tx in trial["turns"])
        measured = trials[warmup:]
        turns = [t["turns"] for t in measured]
        data: dict = {
            "history": stats([sum(ns for ns, _ in trial) for trial in turns]),
            "restore": stats([t["restore"] for t in measured]),
            "positions": [
                {"service": stats([ns for ns, _ in pos]), "transaction": stats([tx for _, tx in pos])}
                for pos in zip(*turns, strict=True)
            ],
        }
        if mode == "warm":
            batches = result["batches"]
            assert len(batches) == warmup + samples
            score = base["flows"][name]["verified"]["witness"]["kernel"]
            size = sum(len(compact(e)) for e in entries)
            for (kernel, count), (encode, total) in batches:
                assert kernel > 0 and encode > 0 and count == 10 * score and total == 10 * size
            data.update(
                resident=stats([x[0][0] for x in batches[warmup:]], 10),
                encodeEntries=stats([x[1][0] for x in batches[warmup:]], 10),
                entryBytes=size,
                residentWitness=score,
            )
        report[name] = data
    return report


def post(port, token, request):
    # Count the actual HTTP bytes. One connection per command (server closes).
    start = time.monotonic_ns()
    body = compact(request)
    packet = (
        f"POST /v1/actors HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n"
        f"Authorization: Bearer {token}\r\nContent-Type: application/json\r\n"
        f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
    ).encode() + body
    with socket.socket() as conn:
        conn.settimeout(7)
        conn.connect(("127.0.0.1", port))
        conn.sendall(packet)
        raw = bytearray()
        while chunk := conn.recv(16384):
            raw.extend(chunk)
            assert len(raw) <= 144 * 1024
    headers, answer = raw.split(b"\r\n\r\n", 1)
    assert headers.startswith(b"HTTP/1.1 200 ") and b"cache-control: no-store" in headers.lower()
    assert f"content-length: {len(answer)}".encode() in headers.lower().split(b"\r\n")
    value = decode(answer)
    elapsed = time.monotonic_ns() - start
    return value, elapsed, (len(body), len(answer), len(packet), len(raw))


def http(args, root, flows, warmup, samples, mode):
    state, users = provision(root, mode, flows, warmup + samples)
    report = {}
    with process(args.driver, state, mode) as proc:
        tag, number = line(proc).split()
        assert tag == b"port"
        for f in flows:
            times, sizes = {}, {}
            for i, user in enumerate(users):
                for pos, c in enumerate(f["commands"]):
                    if pos:
                        advance(proc)
                        assert line(proc) == (b"recorded" if c is None else b"ready")
                    if c is None:
                        continue
                    value, elapsed, counts = post(int(number), user["token"], c["request"])
                    assert value == c["response"], (f["name"], pos)
                    assert sizes.setdefault(pos, counts) == counts
                    if i >= warmup:
                        times.setdefault(pos, []).append(elapsed)
                advance(proc)
                assert line(proc) == b"checked"
            report[f["name"]] = {
                pos: {
                    **stats(ns),
                    "op": f["commands"][pos]["request"]["op"],
                    "bytes": dict(zip(("bodyIn", "bodyOut", "httpIn", "httpOut"), sizes[pos], strict=True)),
                }
                for pos, ns in times.items()
            }
        proc.terminate()
    return report


def live(args, root, booking, warmup, samples):
    state, users = provision(root, "live", [booking], warmup + samples)
    times, reads = [], []
    get = {"v": 1, "op": "get", "ref": booking["timeline"]}
    with process(args.server, state) as proc:
        tag, number = line(proc).split()
        assert tag == b"port"
        for i, user in enumerate(users):
            polls = 0
            start = time.monotonic_ns()
            for pos, c in enumerate(booking["commands"]):
                if c is not None:
                    assert post(int(number), user["token"], c["request"])[0] == c["response"]
                    continue
                for _ in range(300):
                    polls += 1
                    value = post(int(number), user["token"], get)[0]
                    assert value["op"] == "actor"
                    item = value["item"]
                    if item["revision"] == str(pos):
                        assert item["value"] == (["reserved"] if pos == 2 else ["confirmed"])
                        break
                    assert item["revision"] == str(pos - 1)
                    time.sleep(0.01)
                else:
                    raise RuntimeError("simulated worker timeout")
            if i >= warmup:
                times.append(time.monotonic_ns() - start)
                reads.append(polls)
        proc.terminate()
    with closing(sqlite3.connect((state / "actors.sqlite").as_uri() + "?mode=ro", uri=True)) as db:
        for user in users:
            rows = db.execute(
                "SELECT evidence FROM journal WHERE tenant=? ORDER BY position", (user["tenant"],)
            )
            assert [decode(e) for (e,) in rows] == booking["journal"]["entries"]
        assert db.execute("SELECT count(*) FROM claims").fetchone()[0] == 2 * len(users)
    return {"booking": stats(times), "getCounts": reads}


def memory(args, root, count):
    state, users = provision(root, "memory", [], 4, count)
    run(args.driver, state, "seed", timeout=300)
    with process(args.driver, state, "memory") as proc:

        def snapshot():
            hits = int(line(proc))
            status = Path(f"/proc/{proc.pid}/smaps_rollup").read_text()
            fields = {
                k[:-1]: int(v) * 1024
                for k, v, unit in (s.split() for s in status.splitlines()[1:])
                if unit == "kB"
            }
            advance(proc)
            return {
                "hits": hits,
                "rss": fields["Rss"],
                "private": fields["Private_Clean"] + fields["Private_Dirty"],
            }

        empty, occupied = snapshot(), snapshot()
        assert empty["hits"] == 0 and 0 < occupied["hits"] <= count * len(users)
        return {
            "roots": count * len(users),
            "slots": 8192,
            "empty": empty,
            "occupied": occupied,
            "incrementalBytesPerCachedRoot": {
                k: (occupied[k] - empty[k]) / occupied["hits"] for k in ("rss", "private")
            },
        }


def suite(args, root, flows, base, warmup, samples, roots):
    return {
        "warmup": warmup,
        "samples": samples,
        "warm": durable(args, root, flows, base, warmup, samples, "warm"),
        "cold": durable(args, root, flows, base, warmup, samples, "cold"),
        "http": http(args, root, flows, warmup, samples, "socket"),
        "httpCold": http(args, root, flows, warmup, samples, "socketCold"),
        "workers": live(args, root, flows[0], warmup, samples),
        "memory": memory(args, root, roots),
    }


def main():
    if not __debug__ or os.environ.get("LEAN_NUM_THREADS") != "2" or not sys.platform.startswith("linux"):
        raise RuntimeError("Requires Linux, Python assertions and LEAN_NUM_THREADS=2")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("driver", type=Path)
    parser.add_argument("server", type=Path)
    mode = parser.add_mutually_exclusive_group(required=True)
    for flag in ("check", "smoke", "time"):
        mode.add_argument("--" + flag, action="store_const", const=flag, dest="mode")
    args = parser.parse_args()
    os.umask(0o077)
    disk = Path(os.environ.get("REPRISE_TEST_DIR", tempfile.gettempdir())).resolve(strict=True)
    flows = decode(run("bun", HERE / "capture.mjs"))
    base = incumbent(flows)
    data = {
        "mode": args.mode,
        "incumbent": base,
        "disk": str(disk),
        "filesystem": run("stat", "-f", "-c", "%T", disk).strip(),
        "python": sys.version,
        "sqliteClient": sqlite3.sqlite_version,
        "sqliteHost": os.environ["REPRISE_SQLITE_LIB"],
        "executableBytes": {"driver": args.driver.stat().st_size, "server": args.server.stat().st_size},
        "fixtureSha256": hashlib.sha256(compact(flows)).hexdigest(),
    }
    with tempfile.TemporaryDirectory(dir=disk, prefix=".parity-") as tmp:
        root = Path(tmp)
        state, _ = provision(root, "check", flows, 1)
        run(args.driver, state, "check")
        suite(args, root, flows, base, 0, 1, 2)  # Validate every probe before sampling.
    data["checks"] = [
        "recorded",
        "reopen",
        "genesis",
        "suffix",
        "sandbox",
        "causeDigest",
        "migration",
        "resident",
        "encoding",
        "warm",
        "cold",
        "http",
        "httpCold",
        "workers",
        "memory",
    ]
    if args.mode != "check":
        if args.mode == "time":
            data["incumbent"] = incumbent(flows, timing=True)
            assert data["incumbent"]["environment"] == base["environment"]
        params = (10, 31, 256) if args.mode == "time" else (1, 2, 4)
        with tempfile.TemporaryDirectory(dir=disk, prefix=".parity-") as tmp:
            data["host"] = suite(args, Path(tmp), flows, base, *params)
    assert run("git", "rev-parse", "HEAD").strip() == base["environment"]["head"]
    print(json.dumps(data, indent=2))


if __name__ == "__main__":
    main()
