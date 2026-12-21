"""Disposable clients and private barriers. Only the native executable serves."""
import contextlib
import http.client
import json
import os
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

from websockets.exceptions import ConnectionClosed, InvalidStatus
from websockets.sync.client import connect
from websockets.typing import Subprotocol


def decode(raw):
    try:
        return json.loads(raw)
    except (UnicodeError, ValueError) as exc:
        raise AssertionError("invalid JSON") from exc



OUT = Path(sys.argv[1])
CONFIG = OUT / "private.json"
DB = OUT / "actors.db"
FIXTURES = Path("specs/protocol/v1")
POS = decode((FIXTURES / "positive.json").read_text())
NEG = decode((FIXTURES / "negative.json").read_text())
REQ, CTRL = POS["Request"], POS["ClientFrame"]
HOST = "127.0.0.1"
GRANTS = [
    "discover:Order", "observe:Order", "create:Order:1", "create:Order:2",
    "send:PAYMENT_RECEIVED", "send:DISPATCHED", "send:CANCEL",
    "discover:booking", "observe:booking", "create:booking:1", "send:CONFIRM", "send:RESERVE",
    "discover:Proof", "observe:Proof", "create:Proof:1", "send:REVIEW",
]


def credential(principal, **kwargs):
    return {
        "tenant": "acme", "environment": "test", "generation": "1",
        "token": secrets.token_hex(32), "principal": principal, "refs": ["*"],
        "grants": GRANTS, "expiresMs": int(time.time()*1000) + 900000,
    } | kwargs


users = {
    "main": credential("main", customerId="C7", seatId="A1", showId="S9"),
    "other": credential("other"),
    "tenant": credential("main", tenant="other"),
    "env": credential("main", environment="other"),
    "reader": credential("reader", grants=["observe:Order"], refs=["order/o1"]),
    "finder": credential("finder", grants=["discover:Order"]),
    "sender": credential("sender", grants=["send:CANCEL"]),
    "expired": credential("main", expiresMs=1),
    "admit": credential("usher", grants=["observe:booking", "send:ADMIT"]),
}


def config():
    CONFIG.write_text(json.dumps(list(users.values())))
    CONFIG.chmod(0o600)


def auth(who):
    return {"Authorization": "Bearer " + users[who]["token"]}


class Host:
    def __init__(self, process):
        self.process = process
        line = process.stdout.readline()
        assert line.startswith("port "), line
        self.port = int(line.split()[1])

    def barrier(self, name):
        self.process.stdin.write(name + "\n")
        self.process.stdin.flush()
        assert self.process.stdout.readline() == "ok\n"

    def request(self, obj, who="main", **headers):
        conn = http.client.HTTPConnection(HOST, self.port, timeout=6)
        if isinstance(obj, dict):
            obj = json.dumps(obj)
        if isinstance(obj, str):
            obj = obj.encode()
        conn.request("POST", "/v1/actors", obj, {
            "Content-Type": "application/json", **auth(who), **headers,
        })
        return conn

    def post(self, obj, expected=200, who="main", **headers):
        with contextlib.closing(self.request(obj, who, **headers)) as conn:
            r = conn.getresponse()
            assert r.headers["Cache-Control"] == "no-store"
            if r.status == 401:
                assert r.headers["WWW-Authenticate"] == "Bearer"
            value = decode(r.read())
            assert r.status == expected, (r.status, value.get("code"), expected)
            assert value["v"] == 1
            if expected >= 400:
                assert value["op"] == "error"
                if value["code"] != "conflict":
                    assert set(value) == {"v", "op", "code"}
            return value

    def feed(self, who="main"):
        return connect(f"ws://{HOST}:{self.port}/v1/feed", additional_headers=auth(who),
                       subprotocols=[Subprotocol("reprise.v1.view1")], compression=None,
                       proxy=None, open_timeout=5, close_timeout=3)


@contextlib.contextmanager
def running(db=DB):
    with subprocess.Popen([OUT / "test", db, CONFIG], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, text=True) as p:
        try:
            assert p.stdin and p.stdout
            yield Host(p)
            p.stdin.write("end\n")
            p.stdin.flush()
            p.send_signal(signal.SIGTERM)
            assert p.wait(timeout=10) == 0
            assert p.stdout.readline() == "stopped\n"
        finally:
            if p.poll() is None:
                p.kill()


def send(ws, j):
    ws.send(json.dumps(j))


def receive(ws, op=None):
    value = decode(ws.recv(timeout=5))
    assert value["v"] == 1 and (not op or value["op"] == op), value.get("op")
    return value


def closed(ws, code=1008):
    try:
        ws.recv(timeout=5)
    except ConnectionClosed as exc:
        assert exc.rcvd and exc.rcvd.code == code
    else:
        raise AssertionError("expected close")


def invalid(h):
    for key, item in NEG["Request"].items():
        code = "upgradeRequired" if key == "version" else "invalid"
        assert h.post(item, 400)["code"] == code
    for raw in [*NEG["Raw"].values(), b"\xef\xbb\xbf{}", b'{"v":1,"op":"get","ref":"\xff"}',
                b'{"v":1,"op":"get","ref":"booking/b42"}\0', '{"v":1,"op":"get","ref":"booking/é"}']:
        assert h.post(raw, 400)["code"] == "invalid"
    for item in [*NEG["ClientFrame"].values(), CTRL["cancel"], REQ["get"]]:
        with h.feed() as ws:
            send(ws, item)
            closed(ws)
    for headers in [{"Authorization": "Bearer bad"}, {"Authorization": ""}]:
        h.post(REQ["get"], 401, **headers)
    h.post(REQ["get"], 401, "expired")
    h.post(REQ["get"], 403, Origin="null")
    try:
        with h.feed("expired"):
            raise AssertionError("expired authentication")
    except InvalidStatus as exc:
        assert exc.response.status_code == 401
    print("PASS raw, request and control vectors, strict schema, HTTP/WS auth")


def booking(h):
    assert h.post(REQ["booking"]) == POS["Response"]["created"]
    h.post(REQ["get"], 404, "tenant")
    h.post(REQ["get"], 404, "env")
    row = h.post(REQ["get"], Origin="https://inspector.example")["item"]
    assert row["view"] == {"showId": "S9", "seatId": None}
    with h.feed() as ws:
        send(ws, CTRL["subscribe"])
        ready = receive(ws, "ready")
        assert ready["items"] == [row]
        h.post(REQ["reserve"] | {"event": {"type": "RESERVE", "seatId": "A2"}}, 403)
        assert h.post(REQ["reserve"])["revision"] == "1"
        snapshot = receive(ws, "snapshot")
        assert snapshot["prev"] == ready["cursor"] and snapshot["item"]["revision"] == "1"
        get = h.post(REQ["byShow"])
        assert get["items"] == [snapshot["item"]]
        send(ws, CTRL["cancel"])
        assert receive(ws) == POS["ServerFrame"]["cancelled"]
        send(ws, CTRL["subscribe"] | {"after": ready["cursor"]})
        assert receive(ws, "resumed")["cursor"] == ready["cursor"]
        assert receive(ws, "snapshot")["item"] == snapshot["item"]
        send(ws, CTRL["subscribe"])
        closed(ws)
    admit = REQ["confirm"] | {"event": {"type": "ADMIT"}, "expectedRevision": "1"}
    h.post(admit, 403)
    assert h.post(admit, who="admit")["outcome"] == "rejected"
    h.post(REQ["proof"])
    assert h.post(REQ["approve"] | {"expectedRevision": "0"})["op"] == "receipt"
    print("PASS ownership, payloads, ADMIT, scoped get/find, subscribe, cancel and redelivery")


def seed(h):
    for name in ["legacy", "order", "completed", "cancel"]:
        h.post(REQ[name])
    hidden = REQ["order"] | {"ref": "order/hidden", "input": {"customerId": "C8"}}
    h.post(hidden, 403)
    h.post(hidden, who="other")
    h.post(REQ["order"] | {"ref": "order/hidden"}, 404)
    get = REQ["get"] | {"ref": "order/o1"}
    h.post(get, who="reader")
    h.post(REQ["all"], 403, "reader")
    assert not h.post(REQ["all"], who="finder")["items"]
    h.post(get, 404, "finder")
    h.post(REQ["order"] | {"ref": "order/o1"}, 403, "reader")
    h.post(REQ["cancel"], 404, "sender")
    h.post(REQ["pay"], 403, "reader")
    assert h.post(REQ["pay"] | {"commandId": "stale"}, 409)["code"] == "conflict"
    # Family-valid, pin-invalid. Does not reserve 'pay'.
    h.post(REQ["pay"] | {"expectedRevision": "0"}, 400)
    h.barrier("evict")
    assert [len(h.post(REQ[k])["items"]) for k in ("all", "tag", "state")] == [3, 2, 1]
    first = h.post(REQ["first"])
    assert first["items"][0]["ref"] == "order/o1"
    page = REQ["page"] | {"page": first["next"]}
    for other in ["other", "tenant", "env"]:
        assert h.post(page, 400, other)["code"] == "invalidPage"
    h.post(page | {"limit": 2}, 400)
    h.post(page | {"filter": REQ["tag"]["filter"]}, 400)
    print("PASS disjoint rights, hidden collision, indexed cold discovery 3/2/1, pin order")
    return page


def orders(h):
    direct = CTRL["subscribe"] | {"sub": "root", "ref": "order/o1"}
    limited = CTRL["tag"] | {"sub": "one", "limit": 1}
    requests = [CTRL["tag"], CTRL["state"], direct, limited]
    tokens = {}

    def changes(ws, expected):
        for _ in range(len(expected)):
            value = receive(ws)
            name = value["sub"]
            assert expected.pop(name) == value["op"]
            assert tokens[name] == value["prev"] and value["cursor"] != value["prev"]
            tokens[name] = value["cursor"]
            if name == "one" and value["op"] == "window":
                assert [x["ref"] for x in value["items"]] == ["order/o2"]
            if value["op"] == "leave":
                assert value["ref"] == "order/o1" and "item" not in value

    with h.feed() as ws:
        for j in requests:
            send(ws, j)
        for j in requests:
            ready = receive(ws, "ready")
            assert j["sub"] == ready["sub"]
            tokens[j["sub"]] = ready["cursor"]
        start = tokens.copy()
        # Exercise catch-up across multiple private scan batches: no observable
        # edits, no cursor advance on the wire, and >100 commits before resume.
        for n in range(101):
            hidden = REQ["order"] | {"ref": f"order/h{n}", "input": {"customerId": "C8"}}
            h.post(hidden, who="other")
        assert len(h.post(REQ["all"])["items"]) == 3
        with h.feed() as replay:
            # The 101 private changes span multiple pulls. A later commit
            # cannot overtake the acknowledgment or extend its initial cut.
            send(replay, limited | {"after": start["one"], "sync": True})
            receive(replay, "resumed")
            h.barrier("migrate")
            ack = receive(replay, "synced")
            assert set(ack) == {"v", "op", "sub", "prev", "cursor"}
            assert ack["prev"] == start["one"] != ack["cursor"]
            assert receive(replay, "update")["prev"] == ack["cursor"]
            send(replay, CTRL["tag"] | {"after": ack["cursor"], "sync": True})
            receive(replay, "reset")  # wrong limit
        h.barrier("again")
        changes(ws, {"open-orders": "update", "v2": "enter", "root": "snapshot", "one": "update"})
        assert h.post(REQ["pay"])["revision"] == "2"
        changes(ws, {"open-orders": "update", "v2": "update", "root": "snapshot", "one": "update"})
        assert h.post(REQ["ship"])["revision"] == "3"
        changes(ws, {"open-orders": "leave", "v2": "leave", "root": "snapshot", "one": "window"})
    assert h.post(REQ["get"] | {"ref": direct["ref"]}) == POS["Response"]["shipped"]
    assert h.post(REQ["pay"] | {"event": {"type": "CANCEL"}}, 409)["code"] == "idReused"
    print("PASS trusted migration, update/enter/leave, limited refill, per-sub prev chain")
    return direct, start


def policy(h, direct, cursors):
    resume = direct | {"after": cursors["root"]}
    for who in ["other", "tenant", "env"]:
        with h.feed(who) as ws:
            send(ws, resume)
            receive(ws, "reset")
    with h.feed() as ws:
        for item in [resume | {"ref": "order/o2"}, resume | {"after": "f_fake"},
                     CTRL["tag"] | {"after": cursors["one"]}, CTRL["tag"] | {"after": cursors["root"]}]:
            send(ws, item)
            receive(ws, "reset")
    with h.feed("reader") as ws:
        send(ws, CTRL["tag"])
        assert receive(ws, "error")["code"] == "forbidden"
        send(ws, direct | {"ref": "order/o2"})
        assert receive(ws, "error")["code"] == "notFound"
        send(ws, direct)
        receive(ws, "ready")
        h.barrier("revoke")
        closed(ws)
    h.post(REQ["all"], 401, "reader")
    with h.feed() as ws:
        for k in range(16):
            send(ws, direct | {"sub": str(k)})
            receive(ws, "ready")
        send(ws, direct | {"sub": "overflow"})
        closed(ws)
    print("PASS audience bindings, reset, live revocation, feed errors, 16-sub limit")


def displacement(h):
    # Separate environment so these changes cannot appear on main's feed.
    with h.feed("env") as ws:
        send(ws, CTRL["tag"] | {"limit": 1})
        assert not receive(ws, "ready")["items"]
        h.post(REQ["order"], who="env")
        assert receive(ws, "enter")["item"]["ref"] == "order/o2"
        h.post(REQ["legacy"], who="env")
        assert [r["ref"] for r in receive(ws, "window")["items"]] == ["order/o1"]
    print("PASS limited-window displacement")


def delayed(h):
    cmd = REQ["order"] | {"ref": "order/slow"}
    conn = h.request(cmd)
    assert h.process.stdout.readline() == "blocked\n"
    conn.close()
    assert h.post(REQ["get"])["item"]["revision"] == "1"
    h.barrier("release")
    # Verify without retry: disconnect did not cancel the admitted command.
    for _ in range(100):
        if any(x["ref"] == "order/slow" for x in h.post(REQ["all"])["items"]):
            break
    else:
        raise AssertionError("lost admitted command")
    revoked = cmd | {"ref": "order/revoked"}
    with contextlib.closing(h.request(revoked, who="other")) as waiter:
        assert h.process.stdout.readline() == "prepared\n"
        h.barrier("fence")
        assert waiter.getresponse().status == 401
    h.post(REQ["get"] | {"ref": revoked["ref"]}, 404)
    print("PASS delayed decision isolates peers, disconnect commits, precommit revocation blocks")


def restart(h, direct, cursors, page):
    assert h.post(REQ["pay"])["revision"] == "2"
    second = h.post(page)
    third = h.post(page | {"page": second["next"]})
    assert [x["ref"] for r in [second, third] for x in r["items"]] == ["order/o2", "order/o3"]
    assert third["next"] is None
    with h.feed() as ws:
        token = cursors["root"]
        send(ws, direct | {"sub": "changed", "after": token})
        assert receive(ws, "resumed")["cursor"] == token
        for rev in ["1", "2", "3"]:
            data = receive(ws, "snapshot")
            assert data["prev"] == token and data["item"]["revision"] == rev
            token = data["cursor"]
        send(ws, CTRL["tag"] | {"after": cursors["open-orders"]})
        receive(ws, "resumed")
        for op in ["update", "update", "leave"]:
            receive(ws, op)
        # Legacy resume sends no extra frames.
        send(ws, CTRL["cancel"] | {"sub": "open-orders"})
        receive(ws, "cancelled")
        limited = CTRL["tag"] | {"limit": 1, "sync": True}
        token = cursors["one"]
        for ops in [["update", "update", "window", "synced"], ["synced"]]:
            send(ws, limited | {"after": token})
            assert receive(ws, "resumed")["cursor"] == token
            for op in ops:
                edit = receive(ws, op)
                assert edit["prev"] == token != edit["cursor"]
                token = edit["cursor"]
            send(ws, CTRL["cancel"] | {"sub": limited["sub"]})
            receive(ws, "cancelled")
        with h.feed("other") as other:
            send(other, limited | {"after": token})
            receive(other, "reset")
        users["main"]["generation"] = "2"
        users["main"]["grants"] = [g for g in GRANTS if g != "send:PAYMENT_RECEIVED"]
        config()
        h.barrier("reload")
        closed(ws)
    h.post(REQ["pay"], 403)
    h.post(page, 400)
    with h.feed() as ws:
        send(ws, direct | {"after": cursors["root"]})
        receive(ws, "reset")
    print("PASS restart, stable paging, durable catch-up, changed policy rejects receipt and cursors")


def main():
    os.umask(0o077)
    CONFIG.write_text("[]")
    CONFIG.chmod(0o640)
    result = subprocess.run([OUT / "test", DB, CONFIG], check=False, timeout=5, capture_output=True)
    assert result.returncode and not DB.exists()
    CONFIG.chmod(0o600)
    config()
    with running() as h:
        invalid(h)
        booking(h)
        page = seed(h)
        direct, cursors = orders(h)
        policy(h, direct, cursors)
        displacement(h)
        delayed(h)
    with contextlib.closing(sqlite3.connect(f"file:{DB}?mode=ro", uri=True)) as db:
        audit = db.execute("select action,cause,outcome from audit where action like 'public:%'").fetchall()
        assert any(outcome == "forbidden" for _, _, outcome in audit)
        assert not any(users["main"]["token"] in cause or cursors["root"] in cause for _, cause, _ in audit)
    # Offline fault injection in a disposable copy only.
    gap = OUT / "gap.db"
    shutil.copyfile(DB, gap)
    with contextlib.closing(sqlite3.connect(gap)) as db:
        assert db.execute("delete from feed where ref='order/o1' and revision=2").rowcount == 1
        db.commit()
    with running(gap) as h, h.feed() as ws:
        assert h.post(page, 400)["code"] == "invalidPage"
        send(ws, direct | {"after": cursors["root"]})
        receive(ws, "reset")
    # A valid contiguous prefix ends exactly at the cached r0 cut. The
    # migration, pay and shipment are still in the independent journal.
    tail = OUT / "tail.db"
    shutil.copyfile(DB, tail)
    scope = (users["main"]["tenant"], users["main"]["environment"])
    with contextlib.closing(sqlite3.connect(tail)) as db:
        cut, = db.execute("select cut from cursors where token=?", (cursors["root"],)).fetchone()
        assert db.execute("delete from feed where tenant=? and environment=? and seq>?", (*scope, cut)).rowcount >= 3
        db.commit()
    with running(tail) as h, h.feed() as ws:
        assert h.post(REQ["get"] | {"ref": direct["ref"]}) == POS["Response"]["shipped"]
        assert h.post(REQ["pay"])["revision"] == "2"  # saved reply
        for j in [direct, CTRL["tag"]]:
            send(ws, j | {"after": cursors[j["sub"]]})
            receive(ws, "reset")
            send(ws, j)
            receive(ws, "reset")
        assert h.post(page, 400)["code"] == "invalidPage"
        assert h.post(REQ["first"], 503)["code"] == "unavailable"
        fresh = REQ["order"] | {"ref": "order/new"}
        assert h.post(fresh, 503)["code"] == "unavailable"
        assert h.post(fresh, who="env")["revision"] == "0"
        with h.feed("env") as other:
            send(other, CTRL["tag"])
            receive(other, "ready")
    with contextlib.closing(sqlite3.connect(tail)) as db:
        assert db.execute("select max(seq) from feed where tenant=? and environment=?", scope).fetchone() == (cut,)
    print("PASS redacted audit, gap and tail reset, no sequence reuse, scope isolation")
    users["main"]["token"] = secrets.token_hex(32)
    config()
    with running() as h:
        restart(h, direct, cursors, page)


if __name__ == "__main__":
    main()
