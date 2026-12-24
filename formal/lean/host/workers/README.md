# Native simulated workers and timers

`import Workers`; names below are under `Reprise.Host.Workers`. This private
library attaches to **one** [Commit.Service](../commit/README.md). No socket,
CLI, JS, worker credentials, SDK, production provider or actor authority here.
Use only on the live local host, **not** on recorded-history, replay or fork
stores. The [v1 protocol](../../../../specs/protocol.md#one-process-first) and
[Store schema](../store/README.md) are unchanged.

## Native check and assembly

From the repo root:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/workers/check.sh
```

[check.sh](check.sh) runs two native processes on temporary local disk under
`REPRISE_TEST_DIR` (default this directory), with a 60-second timeout each.
[Test.lean](Test.lean) uses real checked commands and trusted decisions. It
leaves roots on both sides of claim, provider, enqueue and delivery boundaries,
then reopens them together. It checks lease loss, lookup before safe retry,
unknown vs refusal, unavailable lookup, duplicate/conflicting/late callbacks,
per-root FIFO, scope and epoch fences, child replacement during dispatch,
overdue re-entry, cancellation, failed advance, cold restart, paused mail,
gate, lifecycle and dispatch isolation. The epoch test changes a disposable
head as a **negative fixture**, not a supported host operation. These are
controlled exceptions, races and clean process reopen, not external SIGKILL,
power-loss or exactly-once tests. No Bun suite or Lake target change.

For vertical assembly, inside `nix develop --no-update-lock-file`, from the
root, with an absolute scratch directory `$out`:

```sh
set -euo pipefail
export LEAN_NUM_THREADS=2
source formal/lean/host/commit/build.sh
source formal/lean/host/workers/build.sh
build_commit "$out/commit"
build_workers "$out/workers"
bash formal/lean/host/transport/build.sh "$out" library
export LEAN_PATH="$out:$LEAN_PATH"
# Build public/vertical modules here (lean -DwarningAsError=true, then cc or leanc -c).
# app_link is the caller's array of Main and other application objects.
bash formal/lean/host/transport/link.sh "$out" "$out/server" \
  "${app_link[@]}" "${workers_link[@]}" "${commit_link[@]}"
```

[build.sh](build.sh) prepends a directory to the existing `LEAN_PATH` and
sets `workers_link` to **only** Simulated, Dispatch, Remedies and Workers objects.
Don't rebuild Commit or link SQLite, Reprise or transport twice. No transport
needed for standalone tests. Lake alone does not discover the scratch oleans.

## Vertical and client handoff

`open Reprise.Host` in the host. Example lifetime (the vertical entry point
supplies `serve`, `policy`, and two distinct trusted filesystem paths):

```lean
let clock := Commit.unixMs
let s ← Commit.Service.start actors "examples" policy
  {clock := .live 1000 clock, adapterFor := Workers.adapterFor}
try
  let w ← Workers.start s ledger {nowMs := clock}
  try serve s finally w.stop
finally s.stop
```

- Start one worker service after opening Commit, before serving. Stop network
  admission, `w.close` (nonblocking) and `w.stop` (close and join), then close
  and drain Commit. `stop` waits for in-progress jobs, **not** an empty outbox.
  No provider call runs in a host DB callback, serializer stripe or network
  loop. Two dedicated tasks scan work and timers/inbox independently. The
  provider has a dedicated SQLite worker with capacity 4. One forward
  dispatch and one approved recovery action per work sweep; one timer root
  and one inbox candidate per timer/inbox sweep. Each loop sleeps `pollMs` (default 50, range 1–1000) between sweeps, even on
  failure. `w.errors` counts background exceptions without disclosing payloads.
  Queue refusal leaves durable work eligible. Never wait on the network loop.
- `Settings.nowMs : IO Nat` must be the **same trusted Unix-ms source** as
  Commit's live clock, safe for concurrent calls including DB callbacks, fast
  and nonblocking. Default `Commit.unixMs`. `leaseMs` defaults to 30000; use
  positive safe values. Timer scans use the persisted origin and tick scale,
  not the new host default. `.wake` rechecks current occurrences and drains
  `(deadline, occurrence)` through the kernel, including re-entry. No polling
  advances. After a failed advance, Commit fences fresh commands, automatic
  wakes and inbox delivery even for already queued jobs. No new dispatch on
  that root until a successful explicit trusted advance. Preserve pending
  evidence, lookup and stop work; unrelated roots can still progress.
- `manual := true` starts **no scan loops**. Call `w.step : IO Unit` off the
  socket loop to consider one timer root, recover one row per recovery class,
  try one forward effect, then consider one inbox input and one approved
  recovery action. It can do nothing. Check the durable head, not step
  count, for progress. Errors propagate; retry by
  rescanning durable state. Cursors are volatile keysets with a fixed upper
  cut per lap, not an eligibility ledger. No global root order. Blocked,
  disabled and future roots do not pin other roots. An input may not overtake
  an earlier pending input on its root. Scan/sort cost and retained evidence
  are not bounded. Recovery reads the whole scoped history.
- For `booking/b42`, create S9/C7 and `RESERVE` A1 through Commit. Supply
  `enabled := fun _ src => pure (src != "mail.confirm@1")` (default all
  enabled) before seeding. This gates both claim and delivery, not already
  running calls. In a fresh manual DB one step takes r1 to R7/r2. Check r2,
  evict, let both real clients race through the public service, verify the
  winning receipt and r3 retry after restart **with the same pause**. Resume
  via a trusted thread-safe gate or stop and restart Workers without the
  pause, keeping both files. Matching M8 produces r4; gate admission yields
  G9. These are fixture labels, **not provider keys**. Other refs use ledger
  sequence suffixes. The client sees only Commit's authorized receipts and
  projections/feed; no test controls, work, private receipts or time inputs.

[Remedies.lean](Remedies.lean) consumes only durable approved runs through a
separate lease and evidence ledger. Ordinary dispatch, callbacks and manual
lookup cannot select a remedy. See the [execution fixture](../execution/README.md)
for the private hooks and [recovery contract](../../../../specs/recovery.md)
for expiry, restart and review. The following worker details concern the
ordinary forward outbox.

## Durability, review and crash handoff

[Dispatch.lean](Dispatch.lean) uses `s.db`, `Store.claim`, `finishClaim` and
`enqueue`. The immutable effect key is the canonical scoped root, epoch,
revision, incarnation and ordinal from Store. The original capture and adapter
are fixed before claim. Versioned `src` is the adapter pin (Commit's default):
`inventory.reserve@1`, `mail.confirm@1`, `gate.admit@1`, `layout.render@1`.
Other pins pause for review. Claim tokens are per-effect attempt numbers.
Only a confirmed claim permits a call. Recheck token and expiry before the
call and again on settlement. A stop or expiry can still race an external
call. A lost lease cannot write settlement. Expired claims go to lookup;
uncertain host writes are never treated as known rollbacks.

[Simulated.lean](Simulated.lean) uses a **separate** SQLite WAL/FULL file for
idempotent provider truth. Keep one ledger permanently paired to one host
DB; protect both, including WAL and backups. Reject a missing schema after
claims exist. This cannot detect swapping in another valid ledger or an
inconsistent restore. No multi-host use. Each original key retains its
adapter, canonical request and result. A stop seals that key with its own
stop effect and returns any prior receipt, never reverses success. A crash
between files is recovered by status lookup or the stop job. A stop with
ambiguous lookup pauses for review. No general exactly-once guarantee.

- `simulate src lookup` defaults to `.normal`. Private tests may select
  `.refused` (terminal confirmed no change on new invocation), `.lostReply`
  (provider commits but reply is unknown), or `.unavailable` (no answer).
  Unknown is an inbox input, never `error`. After consumption it permits
  lookup, not blind dispatch. An ambiguous lookup stays paused for manual
  review. Only positive absence from this idempotent ledger permits same-key
  retry, and only below four attempts including lookups. `w.requestLookup
  root effect` explicitly moves paused work without outstanding inputs back
  to lookup, not dispatch. Applied results resolve prior unknown reviews.
- `w.callback root effect Workers.resultEvent outcome` is **private** simulated
  redelivery. It verifies the terminal fact against the ledger, returns true
  only for first insertion, deduplicates identical repeats and retains conflicts
  in private `audit` for review. Evidence, correlated input and fencing commit
  together. `s.trusted root (.deliver seq)` alone consumes, with the complete
  original capture rechecked by Commit. Foreign epoch/timeline facts stay in
  review outside the journal; local stale successes record a refused attempt
  with evidence, never complete a replacement. No automatic remedy.
- Crash binary only: `Settings.hook : String → Store.Root → String → IO Unit`
  receives point, root, effect (`""` for wake). Points: `beforeClaim`,
  `afterClaim`, `beforeDispatch` or `beforeLookup`, `afterProvider` (ledger
  committed for normal success), `beforeEnqueue`, `enqueueStaged` (**inside**
  the host writer before COMMIT), `afterEnqueue`, `beforeDeliver`,
  `afterDeliver`, `beforeWake`, `afterWake`. The after-delivery/wake hooks
  require a recorded turn. Use Commit's `beforeCommit`/`afterCommit` for
  `deliver` and `advance` to stop at the actual consumption boundary. Signal
  the external harness and block there for SIGKILL; don't nest DB jobs or
  block normal serving callbacks. Reopen both files, move the trusted clock
  past the lease, and inspect claims, inbox, audit, journal and ledger. Never
  select these hooks from requests or expose them to clients.
- Replay uses only recorded pure decisions and no worker service. Forks keep
  separate timeline and sandbox capabilities; never pass the live DB, ledger,
  callbacks or this dispatcher to a fork. Matched histories use Commit's
  recorded mode and explicitly supplied causes, with no automatic producers.
