"""Provision an isolated, one-hour Booking demo. Print only the directory."""
import json
import os
import secrets
import stat
import tempfile
import time
from pathlib import Path


def provision(parent):
    os.umask(stat.S_IRWXG | stat.S_IRWXO)
    state = Path(tempfile.mkdtemp(prefix="reprise-", dir=parent))
    expires = time.time_ns() // 1_000_000 + 3_600_000
    records = []
    for principal in ("phone", "desk", "inspector"):
        grants = ["observe:booking", "discover:booking"]
        if principal != "inspector":
            grants.extend(["create:booking:1", "send:RESERVE", "send:CONFIRM"])
        records.append({
            "token": secrets.token_hex(32), "expiresMs": expires,
            "tenant": "acme", "environment": "test", "principal": principal,
            "generation": "1", "refs": ["booking/b42"], "grants": grants,
            "showId": "S9", "customerId": "C7", "seatId": "A1",
        })
    with (state / "policy.json").open("x", encoding="utf-8") as file:
        json.dump(records, file)
    return state


if __name__ == "__main__":
    # mkdtemp creates an exclusive owner-only directory outside the checkout.
    print(provision("/tmp"))  # noqa: S108
