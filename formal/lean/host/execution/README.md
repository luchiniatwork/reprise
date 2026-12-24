# Private simulated Booking recovery

Run the [execution checks](check.py) from the repository root on Linux:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/execution/check.sh
```

The [driver](Driver.lean) links a **test-only** operator on top of the
[fence fixture](../fence/Fixture.lean). It does not authenticate a real user,
take the live directory lock or expose a server. Use fresh, private, disposable
directories only, one stopped pair per scenario. Never point it at a running
host or an existing user's database. No control is added to the public binary.
The [contract](../../../../specs/recovery.md) covers one approved run per root,
one local scanner and the paired simulation ledger, not real services.

## Step the example

Inside the pinned shell, from the root:

```sh
set -euo pipefail
umask 077
source formal/lean/host/build.sh
source formal/lean/host/fence/check.sh
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
build_host "$work/lib"
build_fixture
link_host "$host_src/execution/Driver.lean" "$work/driver" "$host_out/Fixture.o"
mkdir "$work/pair"
"$work/driver" "$work/pair" seed 1000
"$work/driver" "$work/pair" fence 1000
for op in step step step replay retry; do "$work/driver" "$work/pair" "$op"; done
```

Each process prints one public item for `t/test`, `booking/b42`. Expect confirmed
r4, fenced r5, released r6, corrected r7, then draft r8 in epoch 2. The default
clock is 90000 ms: the already accepted run survives offer expiry. `replay`
verifies the original journal through r4 with no workers; `retry` reauthorizes
the saved commands and still sees r8. On a new pair, replace `seed` with
`reserved` to exercise r2 → r3 → r4 → r5 without mail. Replace the second
`step` of the confirmed path with `refuse` for fenced review after release.
Use `background` instead of manual steps on a fresh successful fenced run
to exercise automatic scans to resume.

## Fault hooks

`driver DIR OP [nowMs [point]]` uses 100 ms leases for manual steps. `lost`
commits the simulated result and loses the dispatch reply. `unavailable`
returns no answer. `inject` appends a late forward fact at a named **outside**
hook. `expire` moves the clock forward one lease there. `interrupt` throws
at the hook. `barrier` prints `blocked POINT` and waits for the test harness to
kill the process. Never select hooks from requests. Reopen the same stopped
pair past expiry and check lookups, not only the final public label.

- For each of `RemedyClaim`, `RemedySettle`, `RecoveryReview` and `Resume`,
  the points are `beforeX` (before root admission), `XStaged` (inside the
  actor writer before commit, no nested jobs) and `afterX` (after commit,
  before cache refresh). Review can be staged during claim or settlement
  if a new fact races the cut.
- `beforeRemedyDispatch` / `beforeRemedyLookup` precede the final read and
  lease check. `afterRemedyProvider` follows the simulator call, before actor
  settlement. No host writer or root stripe spans the call.
- `remedy_claims` retain attempts. Each settled attempt has one correlated
  observation in `remedy_facts`, keyed by effect and `remedy/N`; the
  simulator retains one terminal result per effect. Missing observations
  on abandoned claims become unknown before lookup. A refusal or unresolved
  lookup cannot advance to draft. No review resolution control exists.

## Process-kill matrix

The standalone script and `host/check-all.sh` also run [crash.py](crash.py).
`gate-first` and `fence-first` queue both requests behind a held root stripe,
then release it. In the first order the delayed gate response cannot reopen
the stale approval. In the other, the command cannot cross the fence.

Each scenario starts from a fresh, disposable pair. The harness waits for
`blocked POINT`, sends `SIGKILL`, verifies the exit signal, checks both stopped
databases and reopens the **same** pair. It never removes the WAL or reseeds
an interrupted run. There are 36 kills:

- 3 around approval (`fence-barrier` with `beforeApproval`, `ApprovalStaged`,
  `afterApproval`). A rolled-back attempt leaves no key or work. A committed
  approval survives loss of its reply and subsequent expiry.
- 16 around claim, dispatch, provider and settlement for release and mail.
  An unexpired abandoned claim must wait. Positive absence allows a same-key
  dispatch. An existing result requires lookup, not another dispatch.
- 6 in lost-reply, interrupted lookup and ambiguous lookup cases. `barrier`
  takes an optional final fixture mode (`lost`, `unavailable` or `refuse`).
- 4 after simulated mail refusal through settlement. Reopening cannot repeat
  release or publish draft. The public label retains `released`.
- 4 with changed inventory evidence, including a provider result ahead of the
  actor and all three `RecoveryReview` boundaries.
- 3 around resume, followed by retries, replay, an old-epoch command, a late
  old delivery and a new epoch-2 reservation.

Check the [proof scope](../../../../docs/lean.md#4-live-recovery) separately.
The matrix compares committed effects, attempts, observations, heads and
public changes at selected cuts. One terminal row per stable simulator key
is not an exactly-once delivery guarantee, a proof of IO or a power-loss test.
