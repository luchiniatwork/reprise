# Native root commit service

`import Commit`; `open Reprise.Host Reprise.Host.Commit`. One private service per
process/database, not a listener or CLI. It joins the [resident](../resident/README.md),
[SQLite store](../store/README.md) and [executable rules](../../HostProofs.md) for the
[v1 contract](../../../../specs/protocol.md). No JavaScript driver.

## Run from the repository root

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash formal/lean/host/commit/check.sh
```

This builds native Lean with warnings as errors and runs [Test.lean](Test.lean)
as two processes on disposable local disk, using `REPRISE_TEST_DIR` or this
directory. For another executable, inside `nix develop --no-update-lock-file`:

```sh
set -euo pipefail
source formal/lean/host/commit/build.sh
out=$(mktemp -d)
trap 'rm -rf -- "$out"' EXIT
build_commit "$out/build"
# Standalone: substitute your entry point and any application objects for Test.
(cd "$commit_src" && lean -DwarningAsError=true -c "$out/Test.c" ./Test.lean)
leanc -o "$out/test" "$out/Test.c" "${commit_link[@]}"
# Alternatively, link the same driver with the transport objects (no listener):
bash formal/lean/host/transport/build.sh "$out" library
export LEAN_PATH="$out:$LEAN_PATH" # before compiling any import Transport
cc -I"$(lean --print-prefix)/include" -c "$out/Test.c" -o "$out/Test.o"
bash formal/lean/host/transport/link.sh "$out" "$out/combined" "$out/Test.o" "${commit_link[@]}"
"$out/combined" seed "$out/db"
"$out/combined" reopen "$out/db"
```

`build_commit` exports `LEAN_PATH`, sets `LEAN_NUM_THREADS=2`, and populates
`commit_link`, **including** `store_link`, Reprise and SQLite. Link once, after
application objects. Host modules live outside Lake; do not add them to the
private executable.

## Integration

- **Startup/shutdown:** `Service.start path "examples" policy settings` checks
  all four shipped pins and opens one `s.db`. Keep it alive through all producer
  and feed jobs. Stop network admission and producers, `s.close` to close root
  admission, finish outstanding reads/claims, then `s.stop` to drain root jobs
  before closing storage. `s.registry`, `s.cache`, `s.db` are private host data.
  `s.evict root` is safe between jobs; cache eviction never deletes receipts.
- **Public lane:** own wire validation, authentication, policy and transport in
  separate modules importing `Commit`. Call `s.submit principal wholeJson` only
  with a strictly decoded v1 create/send. Never pass reconstructed JSON, an
  event alone, or a principal from the body. `Principal` is `⟨scope,id,session,
  generation⟩` from server authentication; `scope` is `Store.Scope` (tenant,
  environment). `id` is stable across sessions. Use a private session handle,
  not a token. `Policy.check p root wholeJson` must revalidate session, expiry,
  generation, scope, observation rights, action/version, ownership, input and
  grants for that exact payload (including ADMIT). Return `.granted`, `.expired`
  (401), `.forbidden` (403), or `.hidden` (404). `Policy.observe p root item`
  must check visibility of the entire actual or proposed item; false hides the
  root, including collisions. Callbacks are live, fast, thread-safe and local:
  no SQL, providers, network or waits. They run before private lookup, before
  mutation, at the end of the write callback and before returning data. The
  transport must reauthorize again if disclosure is delayed. Implement reads,
  challenges, cursors, audit of denied accesses and socket delivery separately.
- **Admission:** both `s.submit` and `s.trusted` are nonblocking `BaseIO` calls.
  `Admission α` is `Option (Task (Except IO.Error α))`. `none` means full or
  closed, no admission (`Commit.unavailable`). Dropping the task never cancels
  a job. Consume asynchronously, not with `IO.wait` on the network loop. A
  client task returns `Store.Reply` (`status`, `response`); map an unexpected
  task error or timeout to `Commit.unknownCommit`, never a rejection. Never
  disclose exception text. Defaults are four FIFO stripes, 64 waiting per
  stripe and 256 direct-mapped cache slots. No recursive root jobs or DB jobs.
- **Worker lane:** use separate modules importing `Commit`. Use `s.db` for
  bounded scanning, claim/lookup and `Store.enqueue`, outside root jobs. Supply
  `Settings.adapterFor` at startup (default: versioned src). After successful
  enqueue or restart, select pending input sequences in order, then submit
  `s.trusted root (.deliver seq)` with a `Store.Root`. No naked outcomes.
  [CommitHead.lean](CommitHead.lean) joins that sequence to the original
  invocation and reconstructs and compares the entire cause. A local stale
  result is recorded and marked for review, not applied to a replacement.
  Foreign scope/epoch cannot complete work. Foreign timeline/epoch evidence
  stays in storage for review; v1 never changes either within a root. Handle
  adapter truth, evidence conflicts, reconciliation, leases, retries and stop
  acknowledgments outside this library. Never dispatch from a restored head.
- **Scheduler:** `s.trusted root .wake` rechecks the current snapshot and
  advances only when due. `Settings.clock` defaults to `.live 1000 unixMs`;
  the initial Unix milliseconds and positive milliseconds per tick persist
  per root. `Clock.due clock row` uses the persisted mapping. Scan timer rows
  on restart and wake; never fire by name. A new command or inbox input drains
  due work first in its own transaction, then reloads and repeats key/head
  checks. A failed advance is a recorded refusal, not permission to bypass it.
  On live roots the failed tip fences all fresh commands, automatic wakes
  and inbox consumption before sampling time, even after rollback or restart.
  Authorized saved results still win. Recover by explicitly advancing to a
  feasible intermediate tick. A backwards recovery returns .invalid without
  a turn; another failed advance replaces the failed tip and stays fenced.
  Only an accepted explicit advance releases it.
- **Matched histories:** use `.recorded` on a dedicated database throughout
  (origin 0, scale 1, no wall-clock sampling). Submit each recorded tick once
  via `s.trusted root (.advance n)`, including equal ticks. This is not an
  idempotent client command. `s.trusted root .migrateOrder` performs only the
  pinned v1 → v2 mapping. All trusted operations return `Commit.Result`:
  `.recorded stamp outcome` includes refusals, `.idle` means no due timer or
  no outstanding input at that sequence, `.invalid` means inapplicable,
  `.unavailable` means no requested turn, `.unknownCommit` requires durable
  reconciliation. A separate preceding advance may have committed. No trusted
  operation, hook, clock or definition is reachable through `s.submit`.

## Durability and test boundaries

One serialized job owns read, speculative decision, CAS and publication or
invalidation. `load db registry cache root` uses one read cut, the full stamp
and timeline. On a miss it checks the latest attempt and unique accepted
revision, including trailing refusals, against the typed head. A migration
boundary is recomputed from the pinned initialization and compared with the
stored evidence. The writer compares `Bundle.prior` against the entire encoded
predecessor before the independent stamp CAS. No history scan on the command
path. On a lost condition, discard and start over; on uncertain command commit,
reload and reauthorize the exact durable key before retry. Four passes total
including advances. Trusted uncertain turns require exact boundary evidence
(and consumption for inbox work), not just a revision. `Settings.notify root
seq` is a best-effort postcommit hint, never the feed. Missed hints are normal.

**Crash lane:** pass in-process `Settings.tests` callbacks only in a test binary.
`prepared root name` runs before writer admission, `beforeCommit` inside the
transaction after staging, `afterCommit` after successful COMMIT before cache,
hint and reply. Names: `create`, `send`, `reserve` (result only), `advance`,
`deliver`, `order-1-to-2`. Throwing before COMMIT rolls back; throwing after
COMMIT simulates lost confirmation. Never configure these from requests.

**Parity lane:** read `Store.history`, `Store.head?`, `Store.changes`, outbox
and inbox in a single `s.db.read` cut. See `verify` and `testBooking` for
full-entry comparison with `DB.install/submit/receive/drain/tick`. Use
`orderBoundary` to recompute the migration, not `Runtime.step`. The tests
exercise disk reopen, overlapping CONFIRMs, eviction, revoked/hidden access,
uncertainty, stale position and worker/child delivery, rollback, exact retries,
overdue work and migration. They assume trusted database contents, one writer,
server-controlled grants and honest adapters. This is not full history
verification at startup, IO refinement, abrupt crash testing, a socket test,
or an exactly-once provider guarantee.
