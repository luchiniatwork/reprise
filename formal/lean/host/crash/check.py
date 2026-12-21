"""External SIGKILL harness. All protocol traffic goes to Lean on loopback."""
import json
import os
import secrets
import shutil
import signal
import sqlite3
import stat
import subprocess
import sys
import tempfile
from contextlib import closing, contextmanager, suppress
from pathlib import Path

from websockets.exceptions import ConnectionClosedError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from vertical import check as v

WIN = v.CONFIRM["phone"]
LOSE = v.CONFIRM["desk"]
COMMANDS = [("phone", v.CREATE, 0), ("phone", v.RESERVE, 1), ("phone", WIN, 3)]
EFFECTS = [(1, "reserve", "inventory.reserve@1", {"showId": "S9", "seatId": "A1"},
            {"reservationId": "R7"}),
           (3, "notice", "mail.confirm@1", {"customerId": "C7", "reservationId": "R7"},
            {"messageId": "M8"})]


class Host(v.Host):
    point: str

    def control(self, op):
        self.signal(op)
        assert self.line() == ("end" if op == "end" else "ok"), op

    def steps(self, n=1):
        for _ in range(n):
            self.control("step")

    def hit(self):
        assert self.line() == "blocked " + self.point, self.point

    def kill_step(self):
        self.control("arm")
        self.signal("step")
        self.hit()
        self.crash()

    def crash(self):
        self.process.kill()
        assert self.process.wait(timeout=5) == -signal.SIGKILL
        assert not self.process.stdout.read() and not self.process.stderr.read()

    def head(self, rev):
        if rev < 0:
            assert self.post("phone", v.GET, 404)["code"] == "notFound"
        else:
            assert self.post("phone", v.GET) == {"v": 1, "op": "actor", "item": v.item(rev)}

    def committed(self, request, rev):
        assert self.post("phone", request) == v.receipt(request, rev)

    def conflict(self):
        assert self.post("desk", LOSE, 409) == v.CONFLICT


@contextmanager
def host(state, point="", now=1000, mode="normal"):
    args = [sys.argv[1], state, point, mode, str(now)]
    with subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, bufsize=0) as proc:
        try:
            h = Host(proc, state)
            # The isolation fixture uses the same principal name in two scopes.
            h.auth = {(r["principal"] if r["tenant"] == "acme" else "other"):
                      {"Authorization": "Bearer " + r["token"]}
                      for r in v.decode((state / "policy.json").read_text())}
            h.point = point
            yield h
            if point:
                assert proc.returncode == -signal.SIGKILL, point
            else:
                h.control("end")
                proc.terminate()
                out, err = proc.communicate(timeout=10)
                assert proc.returncode == 0 and not out and not err
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=5)


@contextmanager
def stores(state):
    # Only after wait(). Never inspect a live store or strip a WAL before recovery.
    assert stat.S_IMODE(state.stat().st_mode) == 0o700
    for path in state.iterdir():
        assert stat.S_ISREG(path.lstat().st_mode) and stat.S_IMODE(path.stat().st_mode) == 0o600

    def open_db(name):
        return closing(sqlite3.connect((state / name).as_uri() + "?mode=ro", uri=True))

    with open_db("actors.sqlite") as a, open_db("provider.sqlite") as p:
        for db in (a, p):
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
        yield a.execute, p.execute


def booking(state, rev, *, conflict=False, phase="pending", recovered=None):
    """Check the entire committed prefix, including a possibly incomplete effect."""
    with stores(state) as (a, p):
        expected = [(n, n, "accepted") for n in range(rev + 1)]
        journal = a("SELECT position,revision,outcome,evidence FROM journal ORDER BY position").fetchall()
        assert [row[:3] for row in journal] == expected
        assert a("SELECT revision,position FROM heads").fetchall() == ([(rev, rev)] if rev >= 0 else [])
        assert list(a("SELECT seq,revision FROM feed ORDER BY seq")) == [(i + 1, i) for i in range(rev + 1)]
        assert a("SELECT projection FROM directory").fetchall() == a("SELECT projection FROM heads").fetchall()
        saved = {(user, key): (v.decode(raw), status, v.decode(response)) for user, key, raw, status, response
                 in a("SELECT principal,command_id,request,status,response FROM receipts")}
        commands = {(user, req["commandId"]): (req, 200, v.receipt(req, n)) for user, req, n in COMMANDS if n <= rev}
        if conflict:
            commands["desk", LOSE["commandId"]] = (LOSE, 409, v.CONFLICT)
        assert saved == commands
        work = a("SELECT effect,revision,invocation,adapter,request,status,attempts,expires_ms "
                 "FROM outbox JOIN work USING(effect) ORDER BY revision").fetchall()
        effects = [e for e in EFFECTS if e[0] <= rev]
        facts = dict(p("SELECT effect,outcome FROM simulation_v1"))
        for row, (n, invocation, src, req, proof) in zip(work, effects, strict=True):
            key, revision, name, adapter, capture, status, attempts, expiry = row
            assert v.decode(key) == ["acme", "test", v.REF, 1, n, 0, 0]
            assert (revision, name, adapter, v.decode(capture)) == (n, invocation, src, req)
            stage = "complete" if rev > n else phase
            assert status == {"called": "claimed", "queued": "paused"}.get(stage, stage)
            assert expiry == (1100 if status == "claimed" else None)
            modes = [] if stage == "pending" else ["dispatch"]
            if recovered and recovered[0] == n:
                modes += recovered[1]
            assert attempts == len(modes)
            assert list(a("SELECT attempt,mode FROM claims WHERE effect=? ORDER BY attempt", (key,))) == list(enumerate(modes, 1))
            inputs = list(a("SELECT provider_event,evidence,cause,consumed_position,reconciliation "
                            "FROM inbox WHERE effect=?", (key,)))
            settled = list(a("SELECT outcome FROM audit WHERE action='settle' AND json_extract(cause,'$.effect')=?", (key,)))
            if stage in ("pending", "claimed"):
                assert key not in facts and not inputs and not settled
                continue
            outcome = v.decode(facts.pop(key))
            assert outcome["kind"] == "done" and outcome["receipt"] == proof
            assert list(p("SELECT adapter,request,stopped_by FROM simulation_v1 WHERE effect=?", (key,))) == [(src, capture, None)]
            if stage == "called":
                assert not inputs and not settled
                continue
            assert settled == ([("safe-retry",)] if len(modes) == 3 else []) + [("receipt",)]
            [(event, evidence, cause, pos, reconciliation)] = inputs
            assert event == "result/1"
            assert v.decode(evidence) == {"effect": key, "adapter": src, "request": req, "event": event, "outcome": outcome}
            cause = v.decode(cause)
            assert cause["worker"] == {"src": src, "request": req} and cause["recorded"]["receipt"] == proof
            if stage == "queued":
                assert pos is None and reconciliation == "pending"
            else:
                assert (pos, reconciliation) == (n + 1, "applied")
                assert v.decode(journal[pos][3])["cause"] == cause
        assert not facts


def seed(h, rev):
    if rev >= 0:
        h.committed(v.CREATE, 0)
    if rev >= 1:
        h.committed(v.RESERVE, 1)
    if rev >= 2:
        h.steps()
    if rev >= 3:
        h.committed(WIN, 3)
    h.head(rev)


def finish(h, rev):
    if rev < 1:
        h.committed(v.RESERVE, 1)
    if rev < 2:
        h.steps()
        h.head(2)
    if rev < 3:
        h.committed(WIN, 3)
    if rev < 4:
        h.conflict()
        h.steps()
    h.head(4)
    for _, req, n in COMMANDS:
        h.committed(req, n)
    h.conflict()
    assert h.post("phone", {**WIN, "expectedRevision": "4"}, 409)["code"] == "idReused"
    assert h.post("inspector", WIN, 403)["code"] == "forbidden"


def silent(ws):
    # Drain through transport failure, not a timeout-based absence assertion.
    try:
        ws.recv(timeout=5)
    except ConnectionClosedError:
        return
    raise AssertionError("uncommitted change advertised")


def resume_creation(ws, watch, cursor):
    ws.send(json.dumps({**watch, "after": cursor}))
    assert v.receive(ws) == {"v": 1, "op": "resumed", "sub": "show", "cursor": cursor}
    frame = v.receive(ws)
    assert frame["op"] == "enter" and frame["item"] == v.item(0) and frame["prev"] == cursor
    ws.send(json.dumps({"v": 1, "op": "cancel", "sub": "show"}))
    assert v.receive(ws)["op"] == "cancelled"


def command_crash(state, boundary, before, request):
    point = boundary + "." + ("reserve" if request == LOSE else request["op"])
    committed = boundary == "afterCommit"
    after = before if request == LOSE else before + 1
    watch = {"v": 1, "sub": "show", **v.SUBS["show"]}
    ready = None
    with host(state, point) as h:
        seed(h, before)
        with h.feed("phone") as ws:
            if before < 0:
                ws.send(json.dumps(watch))
                ready = v.receive(ws)
                assert ready["op"] == "ready" and ready["items"] == []
                cursors = None
            else:
                cursors = v.attach(ws, before)
            h.control("arm")
            with closing(h.request("desk" if request == LOSE else "phone", request)) as conn:
                h.hit()
                if committed and request == WIN:
                    # Already published on both subs, but the HTTP job still has no reply.
                    assert cursors
                    v.changes(ws, cursors.copy(), after)
                h.crash()
                with suppress(ConnectionResetError):
                    assert conn.sock.recv(1) == b"", "unexpected HTTP reply"
            if not committed:
                silent(ws)
    rev = after if committed else before
    booking(state, rev, conflict=committed and request == LOSE)
    with host(state, now=1200) as h:
        h.head(rev)
        if request == LOSE:
            h.conflict()
        else:
            h.committed(request, after)
        with h.feed("phone") as ws:
            if ready is not None:
                resume_creation(ws, watch, ready["cursor"])
            if after == before:  # conflict, nothing to resume until M8
                finish(h, after)
                v.attach(ws, 4, cursors)
            else:
                applied = v.attach(ws, after, cursors)
                finish(h, after)
                v.changes(ws, applied, *range(after + 1, 5))
    booking(state, 4, conflict=True)


# Durable cut immediately after SIGKILL (the provider has its own transaction).
PHASE = {"beforeClaim": "pending", "afterClaim": "claimed", "beforeDispatch": "claimed",
         "afterProvider": "called", "beforeEnqueue": "called", "enqueueStaged": "called",
         "afterEnqueue": "queued", "beforeDeliver": "queued", "beforeCommit.deliver": "queued",
         "afterCommit.deliver": "complete", "afterDeliver": "complete"}


def worker_crash(state, n, point):
    phase = PHASE[point]
    with host(state, point) as h:
        seed(h, n)
        if n == 3:
            h.conflict()
        with h.feed("phone") as ws:
            cursors = v.attach(ws, n)
            h.control("arm")
            h.signal("step")
            h.hit()
            if point == "afterDeliver":
                v.changes(ws, cursors.copy(), n + 1)
            h.crash()
            if phase != "complete":
                silent(ws)
    rev = n + (phase == "complete")
    booking(state, rev, conflict=n == 3, phase=phase)
    extra = {"claimed": ["lookup", "dispatch"], "called": ["lookup"]}.get(phase, [])
    with host(state, now=1200) as h:
        h.head(rev)
        h.steps(2)  # expired dispatch with positive absence needs lookup then same-key dispatch
        h.head(n + 1)
        with h.feed("phone") as ws:
            applied = v.attach(ws, n + 1, cursors)
            finish(h, n + 1)
            if n == 1:
                v.changes(ws, applied, 3, 4)
    booking(state, 4, conflict=True, recovered=(n, extra))


def ambiguous(state):
    # The simulated dispatch committed R7 but returned unknown. Crash during
    # lookup admission, then lose the next lookup answer (also unknown).
    with host(state, "beforeLookup", mode="ambiguous") as h:
        seed(h, 1)
        with h.feed("phone") as ws:
            cursors = v.attach(ws, 1)
            h.steps()
            h.kill_step()
            silent(ws)
    with stores(state) as (a, p):
        assert list(a("SELECT status,attempts FROM work")) == [("claimed", 2)]
        assert list(a("SELECT position,revision FROM journal WHERE outcome='unknown'")) == [(2, 1)]
        [(original, result)] = p("SELECT effect,outcome FROM simulation_v1")
        assert v.decode(result)["receipt"] == {"reservationId": "R7"}
    with host(state, "afterDeliver", now=1200, mode="ambiguous") as h:
        h.kill_step()
    with host(state, now=1400) as h:
        h.steps(5)  # lookup would succeed now; manual review must still be required
        h.head(1)
    with stores(state) as (a, p):
        assert list(a("SELECT status,attempts FROM work")) == [("paused", 3)]
        assert list(a("SELECT position,revision FROM journal WHERE outcome='unknown' ORDER BY position")) == [(2, 1), (3, 1)]
        assert list(a("SELECT revision FROM feed ORDER BY seq")) == [(0,), (1,)]
        assert list(a("SELECT outcome FROM audit WHERE action='settle' ORDER BY seq")) == [("unknown",), ("review",)]
    with host(state, now=1400) as h:
        h.control("review")
        h.steps(3)
        h.control("duplicates")
        h.steps()
        h.head(2)
        h.committed(v.RESERVE, 1)
        with h.feed("phone") as ws:
            v.attach(ws, 2, cursors)
    with stores(state) as (a, p):
        assert list(p("SELECT effect,outcome FROM simulation_v1")) == [(original, result)]
        assert list(a("SELECT effect,mode FROM claims ORDER BY attempt")) == [(original, "dispatch")] + [(original, "lookup")] * 3
        assert list(a("SELECT status,attempts FROM work")) == [("complete", 4)]
        assert list(a("SELECT provider_event,consumed_position,reconciliation FROM inbox ORDER BY seq")) == [
            ("unknown/1", 2, "resolved"), ("unknown/3", 3, "resolved"), ("result/1", 4, "applied")]
        assert list(a("SELECT revision,position FROM heads")) == [(2, 4)]
        assert list(a("SELECT outcome FROM audit WHERE action='conflict'")) == [("review",)]


def proof(state, point):
    path = state / "policy.json"
    policy = v.decode(path.read_text())
    policy[0]["refs"].append("proof/p1")
    policy[0]["grants"].extend(["create:Proof:1", "observe:Proof", "send:REVIEW"])
    path.write_text(json.dumps(policy))
    create = {**v.CREATE, "ref": "proof/p1", "input": {"issue": "N1"}}
    review = {**WIN, "ref": "proof/p1", "event": {"type": "REVIEW", "approved": True}}
    sub = {"v": 1, "op": "subscribe", "sub": "proof", "ref": "proof/p1"}
    with host(state, "afterProvider") as h:
        h.committed(create, 0)
        with h.feed("phone") as ws:
            ws.send(json.dumps(sub))
            ready = v.receive(ws)
            assert ready["op"] == "ready" and ready["items"][0]["revision"] == "0"
            cursor = ready["cursor"]
            h.kill_step()  # child 1 completed externally, host has not enqueued the result
    with stores(state) as (a, p):
        [(old, answer)] = p("SELECT effect,outcome FROM simulation_v1")
        assert v.decode(answer)["receipt"] == {"proofId": "P1-1"}
        assert not list(a("SELECT 1 FROM inbox"))
    with host(state, point) as h:
        h.control("due")
        h.kill_step()
    advanced = point in ("afterCommit.advance", "afterWake")
    with stores(state) as (a, p):
        assert list(a("SELECT revision,position,origin_ms,tick_ms FROM heads")) == [(int(advanced), int(advanced), 1000, 1000)]
        assert list(a("SELECT occurrence,deadline FROM timers")) == ([(3, 15)] if advanced else [(1, 5)])
        assert list(a("SELECT status FROM work WHERE effect=?", (old,))) == [("stopped" if advanced else "claimed",)]
    with host(state, "afterCommit.send", now=12000) as h:
        h.steps(6)
        with h.feed("phone") as ws:
            ws.send(json.dumps({**sub, "after": cursor}))
            assert v.receive(ws) == {"v": 1, "op": "resumed", "sub": "proof", "cursor": cursor}
            for rev, layout in [(1, "rendering"), (2, "complete")]:
                change = v.receive(ws)
                assert change["op"] == "snapshot" and change["prev"] == cursor
                assert change["item"]["revision"] == str(rev)
                assert change["item"]["value"] == ["preparing.layout." + layout, "preparing.editorial.waiting"]
                cursor = change["cursor"]
        h.control("arm")
        with closing(h.request("phone", review)):
            h.hit()
            h.crash()  # timer 3 cancellation committed, reply lost
    with host(state, now=26000) as h:
        h.steps(3)
        h.committed(review, 3)
        item = h.post("phone", {**v.GET, "ref": "proof/p1"})["item"]
        assert item["value"] == ["ready"] and item["revision"] == "3"
    with stores(state) as (a, p):
        assert not list(a("SELECT 1 FROM timers"))
        assert list(a("SELECT revision FROM feed ORDER BY seq")) == [(0,), (1,), (2,), (3,)]
        rows = list(a("SELECT revision,outcome,evidence FROM journal ORDER BY position"))
        assert [row[:2] for row in rows] == [(0, "accepted"), (1, "accepted"), (1, "stale"), (2, "accepted"), (3, "accepted")]
        assert v.decode(rows[1][2])["cause"]["recorded"] == {"kind": "advance", "to": 11}
        stale = v.decode(rows[2][2])["cause"]["recorded"]
        assert stale["actor"] == 1 and stale["recorded"]["receipt"] == v.decode(answer)["receipt"]
        assert v.decode(rows[3][2])["cause"]["recorded"]["actor"] == 3
        inputs = list(a("SELECT effect,consumed_position,reconciliation FROM inbox ORDER BY seq"))
        assert inputs[0] == (old, 2, "review") and inputs[1][1:] == (3, "applied")
        assert len(inputs) == 2 and v.decode(inputs[1][0])[5] == 3
        assert list(p("SELECT outcome FROM simulation_v1 WHERE effect=? AND stopped_by IS NOT NULL", (old,))) == [(answer,)]
        assert list(a("SELECT status FROM work JOIN outbox USING(effect) WHERE kind='stop'")) == [("complete",)] * 2


def foreign_epoch(state):
    # Negative fixture only. v1 has no epoch-changing operation.
    with host(state, "afterEnqueue") as h:
        seed(h, 1)
        h.kill_step()
    booking(state, 1, phase="queued")
    with closing(sqlite3.connect(state / "actors.sqlite")) as db, db:
        assert db.execute("UPDATE heads SET epoch=2 WHERE epoch=1").rowcount == 1
    with host(state, now=1200) as h:
        h.steps(3)
    with stores(state) as (a, p):
        assert list(a("SELECT epoch,revision,position FROM heads")) == [(2, 1, 1)]
        assert list(a("SELECT reconciliation,consumed_position FROM inbox")) == [("review", None)]
        assert list(a("SELECT outcome FROM audit WHERE action='review'")) == [("foreign",)]
        assert list(a("SELECT revision FROM feed ORDER BY seq")) == [(0,), (1,)]
        assert list(p("SELECT count(*) FROM simulation_v1")) == [(1,)]


def isolation(state):
    path = state / "policy.json"
    policy = v.decode(path.read_text())
    policy.append({**policy[0], "token": secrets.token_hex(32), "tenant": "beta", "seatId": "B2"})
    path.write_text(json.dumps(policy))
    other = {**v.RESERVE, "event": {"type": "RESERVE", "seatId": "B2"}}
    with host(state, "afterProvider") as h:
        seed(h, 1)
        assert h.post("other", v.GET, 404)["code"] == "notFound"
        assert h.post("other", v.FIND)["items"] == []
        assert h.post("other", v.CREATE) == v.receipt(v.CREATE, 0)
        assert h.post("other", other) == v.receipt(other, 1)
        with h.feed("phone") as ws:
            cursors = v.attach(ws, 1)
        h.kill_step()
    with host(state, now=1200) as h:
        h.steps(4)
        h.head(2)
        h.committed(v.RESERVE, 1)
        assert h.post("other", other) == v.receipt(other, 1)
        assert h.post("other", v.FIND)["items"] == [{**v.item(2), "view": {"showId": "S9", "seatId": "B2"}}]
        with h.feed("other") as ws:
            for sub, target in v.SUBS.items():
                ws.send(json.dumps({"v": 1, "sub": sub, **target, "after": cursors[sub]}))
                assert v.receive(ws) == {"v": 1, "op": "reset", "sub": sub}
        with h.feed("phone") as ws:
            v.attach(ws, 2, cursors)
    with stores(state) as (a, p):
        assert list(a("SELECT tenant,revision,position FROM heads ORDER BY tenant")) == [("acme", 2, 2), ("beta", 2, 2)]
        assert list(a("SELECT tenant,count(*) FROM receipts GROUP BY tenant ORDER BY tenant")) == [("acme", 2), ("beta", 2)]
        assert sorted((v.decode(k)[0], v.decode(req)["seatId"]) for k, req in p("SELECT effect,request FROM simulation_v1")) == [
            ("acme", "A1"), ("beta", "B2")]


def restore(state):
    with host(state, "afterProvider") as h:
        seed(h, 3)
        h.conflict()
        with h.feed("phone") as ws:
            cursors = v.attach(ws, 3)
        h.kill_step()
    # Recover SQLite and stop normally without allowing the lease to expire.
    with host(state) as h:
        h.steps(2)
        h.head(3)
    booking(state, 3, conflict=True, phase="called")
    with tempfile.TemporaryDirectory(dir=state.parent) as scratch:
        backup = shutil.copytree(state, Path(scratch) / "backup")
        restored = shutil.copytree(backup, Path(scratch) / "restored")
        for copy in (backup, restored):
            assert stat.S_IMODE(copy.stat().st_mode) == 0o700
            for f in state.iterdir():
                assert (copy / f.name).read_bytes() == f.read_bytes()
                assert stat.S_IMODE((copy / f.name).stat().st_mode) == 0o600
        # Neither source nor backup is ever started again.
        booking(restored, 3, conflict=True, phase="called")
        with host(restored, now=1200) as h:
            h.head(3)
            h.committed(WIN, 3)
            h.conflict()
            h.steps(3)
            finish(h, 4)
            with h.feed("phone") as ws:
                v.attach(ws, 4, cursors)
        booking(restored, 4, conflict=True, recovered=(3, ["lookup"]))


def main():
    if not __debug__:
        raise RuntimeError("Assertions required")
    os.umask(0o077)
    for before, req in [(-1, v.CREATE), (0, v.RESERVE), (2, WIN), (3, LOSE)]:
        for boundary in ("prepared", "beforeCommit", "afterCommit"):
            print("command", req["commandId"], boundary, flush=True)
            with v.provision() as state:
                command_crash(state, boundary, before, req)
    for rev in (1, 3):
        for point in PHASE:
            print("worker", rev, point, flush=True)
            with v.provision() as state:
                worker_crash(state, rev, point)
    for point in ("beforeWake", "beforeCommit.advance", "afterCommit.advance", "afterWake"):
        print("Proof", point, flush=True)
        with v.provision() as state:
            proof(state, point)
    for scenario in (ambiguous, foreign_epoch, isolation, restore):
        print(scenario.__name__, flush=True)
        with v.provision() as state:
            scenario(state)
    print("SIGKILL recovery and paired restore passed")


def deadline(_signal, _frame):
    raise TimeoutError("crash matrix deadline exceeded")


if __name__ == "__main__":
    signal.signal(signal.SIGALRM, deadline)
    signal.alarm(180)
    main()
