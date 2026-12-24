"""Run one private operation per process. Inspect only disposable stopped pairs."""
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path

driver = sys.argv[1]
release, correct = "inventory.release@1", "mail.correct@1"


def decode(data):
    try:
        return json.loads(data)
    except json.JSONDecodeError as exc:
        raise AssertionError("invalid fixture JSON") from exc


example = decode(Path("examples/booking.rewind.json").read_text())


def run(directory, operation="step", ms=90000, point="", *, invalid=False):
    result = subprocess.run([driver, str(directory), operation, str(ms), point],
                            capture_output=True, text=True, timeout=10)
    if invalid:
        assert result.returncode != 0, result.stdout
        return {}
    assert result.returncode == 0, (directory, operation, result.stderr)
    return decode(result.stdout)


def rows(directory, sql, db="actors"):
    with closing(sqlite3.connect((directory / f"{db}.sqlite").as_uri() + "?mode=ro", uri=True)) as conn:
        return conn.execute(sql).fetchall()


def ledger(d):
    return rows(d, "SELECT effect,adapter,request,outcome FROM simulation_v1 ORDER BY id", "provider")


def claims(d):
    return rows(d, """SELECT ordinal,attempt,mode FROM remedies JOIN remedy_claims USING(effect)
                      ORDER BY ordinal,attempt""")


def check_item(item, revision, label, tags):
    draft = label == "draft"
    assert item == {**example["fence"], "epoch": "2" if draft else "1", "revision": str(revision),
                    "value": [label], "paths": [label], "tags": tags,
                    "view": {"showId": "S9", "seatId": None if draft else "A1"}}, item


def seed(root, name, mail=True):
    d = root / name
    d.mkdir()
    assert run(d, "seed" if mail else "reserved", 1000)["revision"] == ("4" if mail else "2")
    check_item(run(d, "fence", 1000), 5 if mail else 3, "recovering", ["fenced"])
    assert not claims(d)
    return d


def review(d, item, reason, revision, tags):
    check_item(item, revision, "needsReview", tags)
    assert rows(d, "SELECT phase,reason FROM recovery") == [("needsReview", reason)]
    before = ledger(d), claims(d)
    assert run(d, "retry") == run(d) == item
    assert (ledger(d), claims(d)) == before


def happy(root):
    d = seed(root, "happy")
    run(d, "gates")
    for expected in example["execution"]:
        item = run(d, "retry" if expected["revision"] == "5" else "step")
        check_item(item, int(expected["revision"]), expected["value"][0], expected["tags"])
        assert item["epoch"] == expected["epoch"] and item["view"]["seatId"] == expected["seatId"]
    effects = ledger(d)
    assert [x[1] for x in effects] == ["inventory.reserve@1", "mail.confirm@1", release, correct]
    assert claims(d) == [(0, 1, "dispatch"), (1, 1, "dispatch")]
    remedies = rows(d, "SELECT effect,forward_effect,adapter,request,status,outcome FROM remedies ORDER BY ordinal")
    assert len(remedies) == 2
    for i, (effect, forward, adapter, request, status, outcome) in enumerate(remedies):
        step = example["confirmed"]["steps"][i]
        assert decode(effect) == ["t", "test", "booking/b42", 1, 5+i, 0, 0]
        assert forward == step["effect"] and adapter == step["src"] and decode(request) == step["request"]
        assert status == "complete" and effects[2+i] == (effect, adapter, request, outcome)
        receipt = {"messageId": "M9"} if i else {"reservationId": "R7"}
        assert decode(outcome) == {"kind": "done", "result": {}, "receipt": receipt}
    records = rows(d, "SELECT kind,outcome,evidence FROM journal ORDER BY position")
    assert len(records) == 9
    before = decode(records[4][2])["decision"]
    feed = rows(d, "SELECT seq,epoch,revision,before_projection,projection FROM feed ORDER BY seq")
    assert len(feed) == 9
    b = None
    for revision in range(5, 9):
        kind, outcome, evidence = records[revision]
        assert (kind, outcome) == ("booking-recovery", "accepted")
        b = decode(evidence)
        seq, epoch, rev, prior, visible = feed[revision]
        assert (seq, epoch, rev) == (revision+1, 2 if revision == 8 else 1, revision)
        assert decode(prior) == decode(feed[revision-1][4]) == b["prior"]
        assert decode(visible) == b["visible"]
        assert b["before"]["clock"] == b["after"]["clock"]
        for counter in ("time", "generation", "occurrence", "incarnation"):
            assert b["after"]["snapshot"][counter] == before["snapshot"][counter]
    assert b is not None
    assert b["facts"] == {"target": 0, "targetPosition": 0,
                          "residuals": [example["confirmed"]["steps"][1]["residual"]]}
    assert b["after"]["snapshot"]["actors"] == decode(records[0][2])["decision"]["snapshot"]["actors"]
    assert run(d, "replay")["value"] == ["confirmed"]
    assert rows(d, "SELECT kind,outcome,evidence FROM journal ORDER BY position") == records
    assert ledger(d) == effects and len(rows(d, "SELECT effect FROM outbox")) == 2
    assert run(d, "reuse")["revision"] == "10"
    assert run(d, "retry")["epoch"] == "2" and run(d, "replay")["revision"] == "4"
    assert rows(d, "SELECT reconciliation,consumed_position FROM inbox WHERE provider_event='late/2'") == [
        ("review", None)]
    assert decode(ledger(d)[-1][0]) == ["t", "test", "booking/b42", 2, 9, 0, 0]

    d = seed(root, "release-only", False)
    check_item(run(d), 4, "recovering", ["released"])
    check_item(run(d), 5, "draft", [])
    assert [x[1] for x in ledger(d)] == ["inventory.reserve@1", release]
    assert run(d, "replay")["value"] == ["reserved"]
    check_item(run(seed(root, "background"), "background"), 8, "draft", [])


def faults(root):
    d = seed(root, "refused")
    run(d)
    review(d, run(d, "refuse"), "refused", 7, ["released"])
    assert claims(d) == [(0, 1, "dispatch"), (1, 1, "dispatch")]
    assert decode(ledger(d)[-1][3])["kind"] == "error"
    d = seed(root, "no-release")
    review(d, run(d, "refuse-release"), "refused", 6, [])
    assert claims(d) == [(0, 1, "dispatch")]

    for op, point in [("lost", ""), ("expire", "afterRemedyProvider"),
                      ("interrupt", "RemedySettleStaged")]:
        d = seed(root, op)
        check_item(run(d, op, point=point), 5, "recovering", ["fenced"])
        assert len(ledger(d)) == 3
        check_item(run(d, ms=91000), 6, "recovering", ["released"])
        assert claims(d) == [(0, 1, "dispatch"), (0, 2, "lookup")]
        assert len(rows(d, "SELECT seq FROM remedy_facts")) == 2
        assert run(d, "lost", 92000)["revision"] == "6"
        assert run(d, ms=93000)["revision"] == "7"
        check_item(run(d, ms=94000), 8, "draft", [])
        assert len(ledger(d)) == 4 and claims(d)[-1] == (1, 2, "lookup")

    d = seed(root, "absence")
    run(d, "interrupt", point="afterRemedyClaim")
    run(d)
    assert claims(d) == [(0, 1, "dispatch")] and len(ledger(d)) == 2
    assert run(d, ms=91000)["revision"] == "5"
    assert run(d, ms=92000)["revision"] == "6"
    assert claims(d) == [(0, 1, "dispatch"), (0, 2, "lookup"), (0, 3, "dispatch")]
    assert len(ledger(d)) == 3
    d = seed(root, "unknown")
    run(d, "lost")
    review(d, run(d, "unavailable"), "ambiguousLookup", 6, [])
    assert claims(d) == [(0, 1, "dispatch"), (0, 2, "lookup")]

    for point, count, tags in [("beforeRemedyClaim", 2, []), ("beforeRemedyDispatch", 2, []),
                               ("afterRemedyProvider", 3, ["released"]), ("beforeResume", 4, ["corrected"])]:
        d = seed(root, point)
        if point == "beforeResume":
            run(d)
            run(d)
        review(d, run(d, "inject", point=point), "forwardChanged", 8 if count == 4 else 6, tags)
        assert len(ledger(d)) == count
        assert rows(d, "SELECT consumed_position FROM inbox WHERE provider_event='late/2'") == [(None,)]

    d = seed(root, "abandoned")
    run(d, "interrupt", point="afterRemedyProvider")
    run(d, "late")
    review(d, run(d, ms=91000), "forwardChanged", 6, [])
    assert len(ledger(d)) == 3 and claims(d) == [(0, 1, "dispatch")]
    assert rows(d, "SELECT status,claim,expires_ms FROM remedies") == [("review", None, None)]

    # Stopped disposable corruption fixtures. No phase flag alone may authorize mail.
    for i, mutation in enumerate(["UPDATE remedies SET outcome='{}'", "DELETE FROM remedy_facts",
                                  "UPDATE remedy_claims SET mode='lookup'",
                                  "UPDATE journal SET evidence='{}' WHERE revision=5"]):
        d = seed(root, f"damage-{i}")
        run(d)
        with closing(sqlite3.connect(d / "actors.sqlite")) as db:
            db.execute(mutation)
            db.commit()
        run(d, invalid=True)
        assert len(ledger(d)) == 3


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(dir=os.environ.get("REPRISE_TEST_DIR")) as scratch:
        happy(Path(scratch))
        faults(Path(scratch))
    print("Simulated Booking remedy execution, cold restart and private replay passed")
