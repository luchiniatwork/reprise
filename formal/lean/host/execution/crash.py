"""Kill the private driver at a flushed hook. Inspect only stopped, disposable pairs."""
import os
import select
import signal
import subprocess
import tempfile
from pathlib import Path

from check import (
    check_item,
    claims,
    correct,
    decode,
    driver,
    example,
    ledger,
    release,
    rows,
    run,
    seed,
)

DISPATCH = [(0, 1, "dispatch"), (1, 1, "dispatch")]
FORWARD = ["inventory.reserve@1", "mail.confirm@1"]


def kill(d, point, fault="", op="barrier"):
    print(d.name, point, fault, flush=True)
    args = [driver, str(d), op, "1000" if op == "fence-barrier" else "90000", point, fault]
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as p:
        try:
            assert p.stdout and select.select([p.stdout], [], [], 10)[0], point
            assert p.stdout.readline() == f"blocked {point}\n".encode(), point
            p.kill()
            assert p.wait(timeout=5) == -signal.SIGKILL
            assert p.stderr and not p.stdout.read() and not p.stderr.read()
        finally:
            if p.poll() is None:
                p.kill()
                p.wait(timeout=5)
    for db in ("actors", "provider"):
        assert rows(d, "PRAGMA integrity_check", db) == [("ok",)]
        assert not rows(d, "PRAGMA foreign_key_check", db)


def boundary(d, rev, phase):
    epoch = 2 if phase == "resumed" else 1
    assert rows(d, "SELECT epoch,revision,position FROM heads") == [(epoch, rev, rev)]
    assert rows(d, "SELECT phase,epoch,revision,position FROM recovery") == [(phase, epoch, rev, rev)]
    assert rows(d, "SELECT command_id FROM receipts WHERE command_id IN ('gate','rewind')") == [("rewind",)]
    journal = rows(d, "SELECT position,revision,outcome FROM journal ORDER BY position")
    assert journal == [(i, i, "accepted") for i in range(rev + 1)]
    feed = rows(d, "SELECT epoch,revision,before_projection,projection FROM feed ORDER BY seq")
    assert [(e, r) for e, r, _, _ in feed] == [(2 if i == 8 else 1, i) for i in range(rev + 1)]
    assert all(before == feed[i-1][3] for i, (_, _, before, _) in enumerate(feed) if i)
    assert rows(d, "SELECT epoch,projection FROM directory") == [(epoch, feed[-1][3])]
    assert rows(d, "SELECT count(*) FROM outbox") == [(2,)]


def finish(d, expected=DISPATCH, *, refused=False):
    # Extra scans and an identical approval retry after reopening must be inert.
    end = 7 if refused else 8
    committed = ledger(d)
    [(rev,)] = rows(d, "SELECT revision FROM heads")
    for n in range(rev + 1, end + 1):
        assert run(d, ms=93000)["revision"] == str(n)
    boundary(d, end, "needsReview" if refused else "resumed")
    effects = ledger(d)
    assert effects[:len(committed)] == committed
    assert [x[1] for x in effects] == FORWARD + [release, correct]
    assert claims(d) == expected
    assert rows(d, "SELECT count(*) FROM remedy_facts") == [(len(expected),)]
    remedies = rows(d, "SELECT effect,adapter,request,outcome,status FROM remedies ORDER BY ordinal")
    assert len(remedies) == 2
    for i, (*work, status) in enumerate(remedies):
        assert tuple(work) == effects[i + 2]
        assert decode(work[0]) == ["t", "test", "booking/b42", 1, 5 + i, 0, 0]
        assert decode(work[2]) == example["confirmed"]["steps"][i]["request"]
        failure = refused and i == 1
        assert status == ("review" if failure else "complete")
        assert decode(work[3])["kind"] == ("error" if failure else "done")
    before = rows(d, "SELECT evidence FROM journal ORDER BY position")
    item = run(d, "retry", 94000)
    if refused:
        assert rows(d, "SELECT reason FROM recovery") == [("refused",)]
        expected_item = example["failedCorrection"]
        check_item(item, end, "needsReview", ["released"])
        assert expected_item == {"revision": item["revision"], "epoch": item["epoch"],
                                 "value": item["value"], "tags": item["tags"],
                                 "seatId": item["view"]["seatId"]}
    else:
        check_item(item, end, "draft", [])
    assert run(d, ms=95000) == item and run(d, "replay", 96000)["revision"] == "4"
    assert ledger(d) == effects and claims(d) == expected
    assert rows(d, "SELECT evidence FROM journal ORDER BY position") == before


def confirmed(root, name):
    d = root / name
    d.mkdir()
    assert run(d, "seed", 1000)["revision"] == "4"
    return d


def approval(root):
    for point in ("beforeApproval", "ApprovalStaged", "afterApproval"):
        d = confirmed(root, point)
        kill(d, point, op="fence-barrier")
        assert not claims(d) and len(ledger(d)) == 2
        if point != "afterApproval":
            assert not rows(d, "SELECT 1 FROM recovery")
            assert not rows(d, "SELECT 1 FROM receipts WHERE command_id='rewind'")
            assert run(d)["revision"] == "4"  # no speculative work
            run(d, "fence")
        boundary(d, 5, "fenced")
        check_item(run(d, "retry", 91000), 5, "recovering", ["fenced"])
        finish(d)

    d = confirmed(root, "gate-first")
    check_item(run(d, "gate-first"), 5, "admitting", ["busy"])
    check_item(run(d, "lost"), 5, "admitting", ["busy"])
    effects = ledger(d)
    assert [x[1] for x in effects] == FORWARD + ["gate.admit@1"]
    admitted = run(d)
    assert admitted["value"] == ["admitted"] and admitted["revision"] == "6"
    assert run(d) == admitted
    assert ledger(d) == effects and not claims(d) and not rows(d, "SELECT 1 FROM recovery")
    assert not rows(d, "SELECT 1 FROM receipts WHERE command_id='rewind'")
    d = confirmed(root, "fence-first")
    check_item(run(d, "fence-first"), 5, "recovering", ["fenced"])
    finish(d)


# The actor and provider transactions do not commit together. Classify the
# durable cut before restarting rather than merely checking the final label.
CUTS = {"beforeRemedyClaim": "none", "RemedyClaimStaged": "none",
        "afterRemedyClaim": "claimed", "beforeRemedyDispatch": "claimed",
        "afterRemedyProvider": "called", "beforeRemedySettle": "called",
        "RemedySettleStaged": "called", "afterRemedySettle": "settled"}


def staged(root, name, ordinal):
    d = seed(root, name)
    if ordinal:
        check_item(run(d), 6, "recovering", ["released"])
    return d


def dispatch(root, i, point, cut, refused=False):
    name = "failed-mail" if refused else ("correction" if i else "release")
    d = staged(root, f"{name}-{point}", i)
    kill(d, point, "refuse" if refused else "")
    settled = cut == "settled"
    rev = 5 + i + settled
    phase = "needsReview" if refused and settled else ["fenced", "released", "corrected"][rev-5]
    boundary(d, rev, phase)
    assert claims(d) == DISPATCH[:i + (cut != "none")]
    assert rows(d, "SELECT count(*) FROM remedy_facts") == [(i + settled,)]
    before = ledger(d)
    assert len(before) == 2 + i + (cut in ("called", "settled"))
    extra = []
    if cut in ("claimed", "called"):
        assert run(d, ms=90099)["revision"] == str(rev)
        assert claims(d) == DISPATCH[:i+1] and ledger(d) == before
        item = run(d, ms=91000)
        extra.append((i, 2, "lookup"))
        assert ledger(d) == before and claims(d) == DISPATCH[:i+1] + extra
        if cut == "claimed":
            assert item["revision"] == str(rev)
            assert rows(d, "SELECT status FROM remedies ORDER BY ordinal")[-1] == ("pending",)
            extra.append((i, 3, "dispatch"))
        else:
            assert item["revision"] == str(rev+1)
    finish(d, DISPATCH[:i+1] + extra + DISPATCH[i+1:], refused=refused)


def ambiguous(root, i):
    d = staged(root, f"lost-{i}", i)
    kill(d, "afterRemedySettle", "lost")
    effects = ledger(d)
    assert len(effects) == 3 + i and claims(d) == DISPATCH[:i+1]
    assert rows(d, "SELECT status FROM remedies ORDER BY ordinal")[-1] == ("lookup",)
    kill(d, "beforeRemedyLookup")  # abandoned lookup must itself be looked up
    assert ledger(d) == effects and claims(d) == DISPATCH[:i+1] + [(i, 2, "lookup")]
    finish(d, DISPATCH[:i+1] + [(i, 2, "lookup"), (i, 3, "lookup")] + DISPATCH[i+1:])

    d = staged(root, f"unknown-{i}", i)
    run(d, "lost")
    effects = ledger(d)
    kill(d, "afterRemedySettle", "unavailable")
    boundary(d, 6+i, "needsReview")
    assert rows(d, "SELECT reason FROM recovery") == [("ambiguousLookup",)]
    item = run(d, "retry", 91000)
    check_item(item, 6+i, "needsReview", ["released"] if i else [])
    assert run(d, ms=92000) == item and ledger(d) == effects
    assert claims(d) == DISPATCH[:i+1] + [(i, 2, "lookup")]


def changed(root):
    for point in ("beforeRecoveryReview", "RecoveryReviewStaged", "afterRecoveryReview"):
        d = staged(root, point, 1)
        run(d, "late")
        kill(d, point)
        if point == "afterRecoveryReview":
            boundary(d, 7, "needsReview")
        else:
            boundary(d, 6, "released")
        check_item(run(d, ms=91000), 7, "needsReview", ["released"])
        assert rows(d, "SELECT reason FROM recovery") == [("forwardChanged",)]
        assert rows(d, "SELECT consumed_position FROM inbox WHERE provider_event='late/2'") == [(None,)]
        assert len(ledger(d)) == 3 and claims(d) == DISPATCH[:1]
    d = seed(root, "abandoned")
    kill(d, "afterRemedyProvider")
    effects = ledger(d)
    run(d, "late")
    check_item(run(d, ms=91000), 6, "needsReview", [])
    assert run(d, "retry", 92000) == run(d, ms=93000)
    assert len(effects) == 3 and ledger(d) == effects and claims(d) == DISPATCH[:1]


def resume(root):
    for point in ("beforeResume", "ResumeStaged", "afterResume"):
        d = staged(root, point, 1)
        run(d)
        effects = ledger(d)
        kill(d, point)
        if point == "afterResume":
            boundary(d, 8, "resumed")
        else:
            boundary(d, 7, "corrected")
        finish(d)
        assert ledger(d) == effects
        assert run(d, "reuse", 97000)["epoch"] == "2"
        assert run(d, ms=98000)["revision"] == "10"
        assert ledger(d)[:-1] == effects and claims(d) == DISPATCH
        assert decode(ledger(d)[-1][0]) == ["t", "test", "booking/b42", 2, 9, 0, 0]
        assert rows(d, "SELECT reconciliation,consumed_position FROM inbox WHERE provider_event='late/2'") == [
            ("review", None)]


def main():
    if not __debug__:
        raise RuntimeError("Assertions required")
    os.umask(0o077)
    with tempfile.TemporaryDirectory(dir=os.environ.get("REPRISE_TEST_DIR")) as scratch:
        root = Path(scratch)
        approval(root)
        for i in (0, 1):
            for point, cut in CUTS.items():
                dispatch(root, i, point, cut)
            ambiguous(root, i)
        for point, cut in CUTS.items():
            if cut in ("called", "settled"):
                dispatch(root, 1, point, cut, refused=True)
        changed(root)
        resume(root)
    print("Booking approval, remedy and resume SIGKILL recovery passed")


if __name__ == "__main__":
    main()
