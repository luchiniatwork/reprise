# Abrupt process recovery and stopped restore

From the repository root, on trusted local disk with WAL, sync and directory locks:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/crash/check.sh
```

[check.sh](check.sh) builds one **test-only** executable outside the checkout.
To reuse the [host build](../README.md#native-checks-and-driver-integration),
run these lines in the **same pinned shell**, after `build_host "$work/lib"`
and serially with other `link_host` calls:

```sh
link_host "$host_src/crash/Driver.lean" "$work/crash"
LEAN_NUM_THREADS=2 python3 -B "$host_src/crash/check.py" "$work/crash"
```

Use an absolute private scratch path for `work`. Keep Python assertions on.
Lake/editor search paths alone do not include `Native.olean`; `build_host`
sets `LEAN_PATH`. The harness has a 180 s deadline excluding compilation,
bounded socket operations, pipe barriers and process waits. A timeout **fails**
the test; elapsed time never selects a crash point.

## What runs

[Driver.lean](Driver.lean) uses `Native.withHost`, one Commit service, the real
`Public.serve` listener on `127.0.0.1:0`, and the paired SQLite simulation.
The [external harness](check.py) uses [the vertical clients](../vertical/check.py)
for authenticated HTTP and WebSocket requests. Private stdin steps run the
normal worker scans in manual mode, not the background polling loops. An
injected millisecond clock drives leases and ticks, not credential expiry.
No hooks, clock inputs or trusted commands exist on the wire.

The harness arms exactly one hook, waits for its flushed marker, sends
**SIGKILL** to that process while the callback is blocked and checks the wait
status. Only then does it inspect storage or start another owner. No exception,
clean stop or dropped connection counts as a crash. Each scenario gets a fresh
private directory under `/tmp`, generated test credentials, and new ephemeral
ports. Reopens keep both databases, WAL/sidecars and policy. Offline checks use
read-only SQLite with `integrity_check` and `foreign_key_check` on **both**
stores. The only deliberate database edit is the isolated negative epoch case.
The harness removes its own disposable state after stopping the processes.

## Evidence matrix

42 scenarios, 51 process kills per complete run. The names below correspond to
[Commit](../commit/README.md#durability-and-test-boundaries) and
[Workers](../workers/README.md#durability-review-and-crash-handoff) hooks.

| Scenario / barrier | Kills | Required evidence |
| --- | ---: | --- |
| `command_crash`: create, RESERVE, CONFIRM and stale CONFIRM (`reserve` is a result-only transaction); each at `prepared`, `beforeCommit`, `afterCommit` | 12 | No HTTP reply. Before commit, no partial command, turn, work or advertisement. After commit, original durable response. Retry unchanged, reject changed ID use and unauthorized send. Watch creation from empty; resume root and show feeds. For committed CONFIRM read both publications before killing, but resume from last applied r2. |
| `worker_crash`: both reservation and mail, `beforeClaim`, `afterClaim`, `beforeDispatch` | 6 | Pending or leased, no ledger fact. Expired lease requires lookup; only positive absence permits a second dispatch with the original effect key. |
| Both effects, `afterProvider`, `beforeEnqueue`, `enqueueStaged` | 6 | Provider success survives without settlement, inbox or consumption. Even staged writes roll back. Expiry leads to lookup, **not** redispatch. |
| Both effects, `afterEnqueue`, `beforeDeliver`, `beforeCommit.deliver` | 6 | Exactly one queued correlated fact, unconsumed, paused claim, no new revision. Restart consumes it once. |
| Both effects, `afterCommit.deliver`, `afterDeliver` | 4 | Consumption, head, feed and complete work survive together. At `afterDeliver` wait for both publications before kill. Resume from the older cursor in either case. |
| `proof`: each of `beforeWake`, `beforeCommit.advance`, `afterCommit.advance`, `afterWake`, bracketed by kills at child `afterProvider` and cancellation `afterCommit.send` | 12 | One advance to tick 11 drains deadlines 5 and 10. Incarnation 1 success is stale, retained for review; only 3 completes layout. Replay missed frames without a stale revision. Retry REVIEW beyond canceled deadline 15: ready at r3, no extra advance. |
| `ambiguous`: `beforeLookup`, then `afterDeliver` of unknown lookup | 2 | Lost simulated reply after R7, expired lookup, unavailable lookup. Two unknown attempts at r1, no feed advance. Remain paused even with provider available. Explicit private review requests lookup only. Both unknowns resolve; repeated callbacks add no turn and conflicting evidence gets one audit record. |
| `foreign_epoch`: `afterEnqueue` | 1 | While stopped, change only the disposable head epoch. On reopen quarantine the old fact without consumption or feed advance. This is not an epoch change API. |
| `isolation`: `afterProvider` | 1 | Same ref, principal and IDs in two tenants, different seats. Separate receipts and provider keys; no cross-tenant discovery or cursor resume. |
| `restore`: mail `afterProvider` | 1 | Recover the complete stopped pair as described below. |

Each normal Booking run checks the private committed prefix at the crash cut
and again at r4: head and journal positions, directory, feed, exact command
records including r3 conflict, requests, effect IDs, claims, settlement, ledger,
inbox and journal causes. Require one reservation **effect** and one notice
**effect**, R7 and M8, not necessarily one claim. The public checks use the
[v1 projections and cursor chains](../../../../specs/protocol.md#discover-and-attach),
not private receipts. For precommit cuts drain the subscribed socket through
connection failure and check the durable prefix, not a sleep for silence.

## Restore drill and limits

After mail ledger success but before actor settlement, reopen at the same
clock and stop normally with the claim still live. Copy the **whole** state
directory to a private backup and from there to a fresh restore path. Compare
file bytes and permissions (0700 directories, 0600 files), including policy
and any sidecars. Never start the original or backup again. Check the restored
cut, start only the restored authority past lease expiry, retry the original
winner and conflict, look up M8, resume both pre-backup r3 cursors through r4,
and recheck the pair offline. Never combine different backups or run live
copies. This does not detect arbitrary mismatched valid files.

These are process deaths after initial provisioning, not torn-write, power-loss,
first-boot, production provider, or exactly-once guarantees. `afterProvider`
is after the simulated call and independent ledger commit, before the host
records its answer; `.lostReply` separately models an answer that never reaches
the host as success. No kill inside the provider transaction. See the separate
[vertical check](../check.sh) for the cold two-client race and normal binary,
[worker checks](../workers/check.sh) for background scans, blocked advances,
stale pending dispatch and callback races, and [public checks](../public/check.sh)
for policy changes, gaps, malformed messages and Order migration. This matrix
does not run those suites or prove crash safety for all interleavings.
