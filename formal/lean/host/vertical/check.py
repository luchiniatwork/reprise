"""Disposable public socket clients. Only the private driver sees barriers."""
import http.client
import json
import select
import shutil
import sqlite3
import stat
import subprocess
import sys
from contextlib import ExitStack, closing, contextmanager
from pathlib import Path

from websockets.exceptions import ConnectionClosedOK
from websockets.sync.client import connect
from websockets.typing import Subprotocol

HOST = "127.0.0.1"
ORIGIN = "https://inspector.example"
REF = "booking/b42"
FILTER = {"machine": "booking", "showId": "S9"}
FIND = {"v": 1, "op": "find", "filter": FILTER}
GET = {"v": 1, "op": "get", "ref": REF}
CREATE = {"v": 1, "op": "create", "ref": REF, "version": "1", "commandId": "start",
          "input": {"showId": "S9", "customerId": "C7"}}
RESERVE = {"v": 1, "op": "send", "ref": REF, "epoch": "1", "expectedRevision": "0",
           "commandId": "seat", "event": {"type": "RESERVE", "seatId": "A1"}}
PEOPLE = ("phone", "desk")
CONFIRM = {p: {**RESERVE, "expectedRevision": "2", "commandId": p + "-c",
               "event": {"type": "CONFIRM"}} for p in PEOPLE}
CONFLICT = {"v": 1, "op": "error", "code": "conflict", "epoch": "1", "revision": "3"}
SUBS = {"actor": {"op": "subscribe", "ref": REF}, "show": {"op": "watch", "filter": FILTER}}


def decode(raw):
    try:
        return json.loads(raw)
    except (ValueError, UnicodeError):
        raise AssertionError("invalid JSON") from None


def receipt(request, revision):
    return {"v": 1, "op": "receipt", "commandId": request["commandId"], "outcome": "committed",
            "epoch": "1", "revision": str(revision)}


def item(revision):
    name = ["draft", "reserving", "reserved", "notifying", "confirmed"][revision]
    tags = [[], ["busy"], [], ["busy"], ["awaiting-entry"]][revision]
    return {"ref": REF, "machine": "booking", "version": "1", "status": "active", "epoch": "1",
            "revision": str(revision), "value": [name], "paths": [name], "tags": tags,
            "view": {"showId": "S9", "seatId": "A1" if revision else None}}


@contextmanager
def provision():
    init = Path(__file__).resolve().parents[1] / "init.py"
    state = Path(subprocess.check_output([sys.executable, init], text=True).strip())
    try:
        assert stat.S_IMODE(state.stat().st_mode) == stat.S_IRWXU
        yield state
    finally:
        shutil.rmtree(state)


class Host:
    def __init__(self, process, state):
        self.process = process
        self.auth = {r["principal"]: {"Authorization": "Bearer " + r["token"]}
                     for r in decode((state / "policy.json").read_text())}
        line = self.line()
        assert line.startswith("port ")
        self.port = int(line.split()[1])

    def line(self):
        pipe = self.process.stdout
        assert pipe and select.select([pipe], [], [], 10)[0], "host barrier timeout"
        return pipe.readline().decode().strip()

    def signal(self, command):
        pipe = self.process.stdin
        assert pipe
        pipe.write((command + "\n").encode())
        pipe.flush()

    def request(self, who, body, **headers):
        conn = http.client.HTTPConnection(HOST, self.port, timeout=6)
        conn.request("POST", "/v1/actors", json.dumps(body),
                     {"Content-Type": "application/json", **self.auth.get(who, {}), **headers})
        return conn

    def post(self, who, body, status=200, **headers):
        with closing(self.request(who, body, **headers)) as conn:
            return response(conn, status)

    def feed(self, who):
        # Protocol exception: isolated 127.0.0.1 test, no proxy or external endpoint.
        return connect(f"ws://{HOST}:{self.port}/v1/feed", additional_headers=self.auth[who],
                       subprotocols=[Subprotocol("reprise.v1.view1")], compression=None,
                       proxy=None, open_timeout=5, close_timeout=3)


def response(conn, status):
    reply = conn.getresponse()
    assert reply.status == status and reply.headers["Cache-Control"] == "no-store"
    return decode(reply.read())


@contextmanager
def running(state, *argv):
    with subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, bufsize=0) as process:
        try:
            yield Host(process, state)
            process.terminate()
            out, err = process.communicate(timeout=10)
            assert process.returncode == 0 and not out and not err, "unclean server shutdown"
        finally:
            if process.poll() is None:
                process.kill()


def receive(ws):
    data = ws.recv(timeout=5)
    assert isinstance(data, str)
    return decode(data)


def attach(ws, revision, cursors=None):
    applied = {}
    assert ws.subprotocol == "reprise.v1.view1"
    for sub, target in SUBS.items():
        msg = {"v": 1, "sub": sub, **target}
        if cursors:
            msg["after"] = cursors[sub]
        ws.send(json.dumps(msg))
    # Catch-up on one subscription can precede resumed on the other.
    while len(applied) < 2 or (cursors and any(x == cursors[k] for k, x in applied.items())):
        frame = receive(ws)
        sub = frame["sub"]
        if sub in applied:
            assert cursors and cursors[sub] == applied[sub]
            apply_change(frame, applied, revision)
        elif cursors:
            assert frame == {"v": 1, "op": "resumed", "sub": sub, "cursor": cursors[sub]}
            applied[sub] = cursors[sub]
        else:
            assert sub in SUBS and frame["cursor"].startswith("f_")
            assert frame == {"v": 1, "op": "ready", "sub": sub, "cursor": frame["cursor"],
                             "items": [item(revision)]}
            applied[sub] = frame["cursor"]
    return applied


def apply_change(frame, cursors, revision):
    sub = frame["sub"]
    op = "snapshot" if sub == "actor" else "update"
    token = frame["cursor"]
    assert token.startswith("f_") and token != cursors[sub]
    assert frame == {"v": 1, "op": op, "sub": sub, "prev": cursors[sub], "cursor": token,
                     "item": item(revision)}
    cursors[sub] = token


def changes(ws, cursors, *revisions):
    pending = {sub: list(revisions) for sub in SUBS}
    while any(pending.values()):
        frame = receive(ws)
        apply_change(frame, cursors, pending[frame["sub"]].pop(0))


def refused(server, state):
    p = subprocess.run([server, state], capture_output=True, timeout=5, check=False)
    assert p.returncode == 1 and not p.stdout and p.stderr.startswith(b"Host failed.")
    assert len(p.stderr.splitlines()) == 1 and str(state).encode() not in p.stderr


def normal(server):
    with provision() as state:
        policy = state / "policy.json"
        state.chmod(stat.S_IRWXU | stat.S_IXGRP)
        refused(server, state)
        state.chmod(stat.S_IRWXU)
        policy.chmod(stat.S_IRUSR | stat.S_IWUSR | stat.S_IRGRP)
        refused(server, state)
        policy.chmod(stat.S_IRUSR | stat.S_IWUSR)
        with running(state, server, state, "0", ORIGIN) as h:
            refused(server, state)
            assert h.post(None, GET, 401) == {"v": 1, "op": "error", "code": "unauthenticated"}
            assert h.post("phone", CREATE) == receipt(CREATE, 0)
            assert h.post("inspector", GET, Origin=ORIGIN) == {"v": 1, "op": "actor", "item": item(0)}
            assert h.post("phone", GET, 403, Origin="https://other.example")["code"] == "forbidden"
            assert h.post("inspector", RESERVE, 403)["code"] == "forbidden"
            with h.feed("desk") as feed:
                cursors = attach(feed, 0)
                assert h.post("phone", RESERVE) == receipt(RESERVE, 1)
                changes(feed, cursors, 1, 2)
                assert h.post("desk", CONFIRM["desk"]) == receipt(CONFIRM["desk"], 3)
                changes(feed, cursors, 3, 4)
        with ExitStack() as clients:
            with running(state, server, state) as h:
                assert h.post("phone", GET) == {"v": 1, "op": "actor", "item": item(4)}
                assert h.post("phone", GET, 403, Origin=ORIGIN)["code"] == "forbidden"
                feed = clients.enter_context(h.feed("phone"))
                attach(feed, 4)
            try:
                feed.recv(timeout=5)
            except ConnectionClosedOK as exc:
                assert exc.rcvd and exc.rcvd.code == 1001
            else:
                raise AssertionError("feed did not close on shutdown")
        ledger = state / "provider.sqlite"
        ledger.rename(state / "offline")
        refused(server, state)
        ledger.symlink_to(state / "actors.sqlite")
        refused(server, state)
        print("normal executable: authentication, Origin, ownership, r0–4, reopen and drain passed")


def race(h):
    assert h.post("phone", CREATE) == receipt(CREATE, 0)
    assert h.post("phone", RESERVE) == receipt(RESERVE, 1)
    assert h.line() == "cold"
    with ExitStack() as stack:
        cursors = {}
        for p in PEOPLE:
            assert h.post(p, FIND) == {"v": 1, "op": "page", "items": [item(2)], "next": None}
            cursors[p] = attach(stack.enter_context(h.feed(p)), 2)
        h.signal("arm")
        assert h.line() == "armed"
        requests = {p: stack.enter_context(closing(h.request(p, CONFIRM[p]))) for p in PEOPLE}
        winner = h.line()  # after COMMIT, before reply; neither socket has received bytes
        assert winner in PEOPLE and not select.select([r.sock for r in requests.values()], [], [], 0)[0]
        loser = next(p for p in PEOPLE if p != winner)
        requests[winner].close()
        h.signal("dropped")
        assert response(requests[loser], 409) == CONFLICT
        assert h.post(loser, GET) == {"v": 1, "op": "actor", "item": item(3)}
        h.signal("evict")
        assert h.line() == "evicted"
        # Do not apply any further frames. Both durable checkpoints remain at r2.
        return winner, loser, cursors


def retries(h, winner, loser):
    assert h.post(winner, CONFIRM[winner]) == receipt(CONFIRM[winner], 3)
    assert h.post(loser, CONFIRM[loser], 409) == CONFLICT


def resume(h, winner, loser, cursors):
    retries(h, winner, loser)
    with ExitStack() as stack:
        feeds = {p: stack.enter_context(h.feed(p)) for p in PEOPLE}
        applied = {p: attach(feeds[p], 3, cursors[p]) for p in PEOPLE}
        h.signal("mail")
        for p in PEOPLE:
            changes(feeds[p], applied[p], 4)
        retries(h, winner, loser)
        assert h.post(winner, GET) == {"v": 1, "op": "actor", "item": item(4)}


def evidence(state, winner, loser, revision):
    # Offline only. No extra writer or test mutation of actor/provider truth.
    for f in state.iterdir():
        assert stat.S_IMODE(f.stat().st_mode) == stat.S_IRUSR | stat.S_IWUSR
    with ExitStack() as stack:
        def database(name):
            uri = (state / name).as_uri() + "?mode=ro"
            return stack.enter_context(closing(sqlite3.connect(uri, uri=True))).execute

        actors, ledger = database("actors.sqlite"), database("provider.sqlite")
        assert actors("SELECT revision,position FROM heads").fetchall() == [(revision, revision)]
        rows = actors("SELECT position,revision,outcome,evidence FROM journal ORDER BY position").fetchall()
        assert [r[:3] for r in rows] == [(n, n, "accepted") for n in range(revision + 1)]
        assert actors("SELECT seq,revision FROM feed ORDER BY seq").fetchall() == [
            (n + 1, n) for n in range(revision + 1)]
        saved = actors("SELECT principal,command_id,request,status,response FROM receipts").fetchall()
        assert len(saved) == 4
        for p, req, status, result in [("phone", CREATE, 200, receipt(CREATE, 0)),
                                      ("phone", RESERVE, 200, receipt(RESERVE, 1)),
                                      (winner, CONFIRM[winner], 200, receipt(CONFIRM[winner], 3)),
                                      (loser, CONFIRM[loser], 409, CONFLICT)]:
            assert any((user, key, decode(raw), code, decode(reply)) ==
                       (p, req["commandId"], req, status, result) for user, key, raw, code, reply in saved)
        work = actors("SELECT effect,revision,invocation,adapter,request,status,attempts "
                      "FROM outbox JOIN work USING(effect) ORDER BY revision").fetchall()
        assert len(work) == 2
        expected = [(1, "reserve", "inventory.reserve@1", {"showId": "S9", "seatId": "A1"},
                     {"reservationId": "R7"}),
                    (3, "notice", "mail.confirm@1", {"customerId": "C7", "reservationId": "R7"},
                     {"messageId": "M8"})]
        facts = ledger("SELECT effect,adapter,request,outcome,stopped_by FROM simulation_v1 ORDER BY id").fetchall()
        inputs = actors("SELECT effect,consumed_position,reconciliation,evidence,cause FROM inbox ORDER BY seq").fetchall()
        claims = actors("SELECT effect,attempt,mode FROM claims").fetchall()
        assert len(facts) == len(inputs) == len(claims) == revision - 2
        for i, (turn, invocation, src, request, proof) in enumerate(expected):
            effect, rev, name, adapter, raw, status, attempts = work[i]
            assert (rev, name, adapter, decode(raw)) == (turn, invocation, src, request)
            if turn == revision:
                assert (status, attempts) == ("pending", 0)
                continue
            assert (status, attempts) == ("complete", 1) and (effect, 1, "dispatch") in claims
            assert facts[i][:3] == (effect, src, raw) and facts[i][4] is None
            outcome = decode(facts[i][3])
            assert outcome["kind"] == "done" and outcome["receipt"] == proof
            assert inputs[i][:3] == (effect, turn + 1, "applied")
            assert decode(inputs[i][3]) == {"effect": effect, "adapter": src, "request": request,
                                               "event": "result/1", "outcome": outcome}
            cause = decode(rows[turn + 1][3])["cause"]
            assert decode(inputs[i][4]) == cause
            assert cause["worker"] == {"src": src, "request": request}
            assert cause["recorded"]["receipt"] == proof


def main(server, driver):
    if not __debug__:
        raise RuntimeError("Assertions required")
    normal(server)
    with provision() as state:
        with running(state, driver, "race", state) as h:
            winner, loser, cursors = race(h)
        evidence(state, winner, loser, 3)
        with running(state, driver, "resume", state) as h:
            resume(h, winner, loser, cursors)
        evidence(state, winner, loser, 4)
        print("Booking: cold r2, two feeds, lost r3 reply, conflict, restart, resume, M8/r4 and retry passed")


if __name__ == "__main__":
    main(*sys.argv[1:])
