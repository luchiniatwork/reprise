# Reprise SQLite store · schema 2

Private native library for the [single-process host](../../../../specs/protocol.md#one-process-first), not a server. `import Store`; names below are in `Reprise.Host.Store`. The DB and **all** callback inputs are trusted; protect the file, WAL, backups, and diagnostic access. Do not expose SQL, handles, causes, snapshots or provider data over the wire.

## Build and test

From the repository root:

```sh
nix develop --no-update-lock-file --command bash formal/lean/host/store/check.sh
```

[check.sh](check.sh) uses a temporary directory on the checkout volume (override `REPRISE_TEST_DIR`), builds with two Lean threads and warnings as errors, and runs [Test.lean](Test.lean) as two native processes. It uses real Proof and Order decisions, disk reopen, full evidence comparison, concurrent reader/writer cuts, competing commands, stale stamps, rollback after side writes, deferred commit error, durable retries, claims, stopped child delivery, timers, cursor isolation and unsupported schema tests. No network, abrupt crash or power loss simulation.

In a host build inside the same shell:

```sh
set -euo pipefail
source formal/lean/host/store/build.sh
build_store "$out/store" # use a dedicated output directory
# Compile application modules with lean -DwarningAsError=true and the exported LEAN_PATH.
# For a non-transport executable:
leanc -o "$out/server" "$out/Main.o" "${store_link[@]}"
```

`store_link` includes Store objects, `Reprise:static` and [sqlite_link](../sqlite/build.sh). Don't add those twice. With transport pass this array **after** application objects to [link.sh](../transport/link.sh). No Lake target or CLI changes. The schema is embedded; keep the `./` in `./StoreBase.lean` for `include_str`.

## Transaction boundary

- Start **one** `Database.start path` at startup (one [writer](../sqlite/README.md), default two independent readers, maximum 16, bounded queue per connection). Use local storage with working WAL and sync. `Database.stop` drains and joins. [StoreBase.lean](StoreBase.lean) installs [schema.sql](schema.sql) only in an empty DB, otherwise checks exact catalog DDL and `store_version`. No automatic upgrade, pruning or other schema users. Use a fresh disposable actor and simulator pair. Old catalogs are incompatible. Validation is not data authentication or a full replay.
- `d.submit` takes `Sqlite.Connection → IO α` and returns `IO (Task (Except Store.Failure α))`. `d.write` waits for that same result. `submitRead`/`read` use round-robin read-only transactions; errors are IO errors. A callback **is** the transaction. Do not escape the connection, catch write errors inside it, nest jobs, dispatch or wait on external work there. Returning a normal value (even `Except.error` as data) requests COMMIT. Throw to abort. SQL helpers all take the borrowed connection first.
- **Only** `.ok` after task resolution permits ack, cache replacement, publication or dispatch. `.retry` means lost condition: discard the speculative result and start over with key and head checks. `.unavailable` is a known pre-commit failure (including admission failure); `.unknownCommit` conservatively covers errors after the callback returned. Reload the head and look up the receipt on a new cut; never assume rollback. Don't block the socket loop on task waits. Never disclose exception text.

## Commit path

`Scope` = tenant and environment; `Root` adds ref. `stamp?` checks epoch, revision, latest journal position **including refusals**, profile and fingerprint. Cache keys also need the root. `head?` restores the typed settled snapshot, projection, timeline and clock. `artifact` reads the pinned authored machine and full compiled definition including bindings; `register` is insert-or-compare. Supply matching trusted compiler output; registration does not compile. `history` reads ordered batches of complete canonical `Runtime.Entry` JSON or explicit migration records. Verify replay separately from the stored causes and pinned definitions, comparing entire entries, not just decisions.

1. Validate, authorize (including collisions and retries), and serialize per root. Before fresh input, handle any due trusted advance as **its own** transaction; a failed advance blocks bypass. `receipt?` can short-circuit a retry. Recheck permissions inside the writer before mutation and again before disclosure. Use `audit` for additional policy and access events.
2. For public writes use `applyCommand db root ⟨principal,wholeRequestJson⟩ build` in the writer. It checks the scoped principal/ID and canonical **whole** request first. Reuse returns the saved status/body or `idReused`; visible `exists`/`conflict` are saved without a turn. Missing send returns 404 without reserving the key. `build : Option Stamp → IO Bundle` runs only for a new applicable request. Validate the event against the current pin here; throw on preflight failure and map that known failure outside. A precomputed candidate must carry its **original** `root` and `expected` stamp, never relabel it. Use `genesis := some ⟨artifact,clock⟩` only for accepted initialization; no root or receipt for bad initialization. This is not the local archive API.
3. For trusted turns use `commit db root principal action bundle` directly. Supply a settled `Runtime.Entry` from the resident kernel; the store checks consistency and conditions, not reachability. `Written.change` is the scope feed sequence only on acceptance. A refusal records the complete attempt and advances only position; an inbox attempt also marks that input consumed. `applyCommand` returns `Result.reply` and `written := none` for no new turn. Save the public response, not the private entry, on the client.
4. `migrateOrder` is trusted only. Verify the fixture pins **before** calling; supply the pinned v1 expected stamp, v2 artifact and idle v2 initialization with unchanged input and snapshot/projection revisions set to 1. The store checks idle shapes, versions, identity, input and CAS, retains both definitions and records `order-1-to-2` with full before/after heads and input. Replay must recompute this mapping, not call `Runtime.step` for the boundary.

## Simulated Booking boundaries

[StoreRecovery.lean](StoreRecovery.lean) verifies the approved ordinary prefix,
rebuilds accepted host boundaries from [remedy claims and facts](StoreRemedy.lean)
and verifies subsequent ordinary turns independently. The head remains a real
kernel checkpoint. During recovery use the directory projection, not that
frozen business state, for current public progress. [Store.lean](Store.lean)
records the approval and each later visible change in its own conditional
transaction, preserving command keys and all prior evidence. See the
[contract](../../../../specs/recovery.md) and [native checks](../execution/README.md).

## Worker and feed seams

[StoreWork.lean](StoreWork.lean) derives `outbox` (immutable intent, invocation capture, `adapterFor src` defaulting to versioned src), `work` and `timers` from accepted decisions. `effectId` encodes `[tenant,environment,ref,epoch,revision,actor,ordinal]` canonically. Stops have separate IDs and fence their original work, not its evidence. On restart scan `work JOIN outbox USING(effect)` by status, `inbox JOIN outbox USING(effect)` by unconsumed seq or reconciliation state, and `timers JOIN heads USING(tenant,environment,ref)` by scope/root. Use bounded batches. `Clock.originMs` is trusted Unix milliseconds at tick zero, `tickMs` positive, fixed per root; calculate due ticks with checked arithmetic outside SQLite. Recheck current occurrences with `timers` and the stamp before a separate advance.

`claim` persists an attempt and lease; dispatch **after** success. `expireClaims` fences leases to lookup. `finishClaim` checks the token; only return to pending if the adapter establishes safe retry. For provider results call `enqueue` with the effect key, provider event ID, outcome object (`kind` and payload, no local identity fields) and full evidence. It builds the cause from the immutable invocation, deduplicates the event, pauses dispatch and retains even late evidence. Use `inputs` in order, verify correlation against the current head and pass its exact cause and `inbox := some seq` to the trusted turn. Nonaccepted evidence stays in review, not redispatch. The worker lane owns adapter truth, correlation, lookup, stop acknowledgments, review transitions and scheduling; use bound `db.query` with `Root.params`, `num`, `encode`, `conditional` and `audit` for additional transactions. No exactly-once provider guarantee.

[StoreFeed.lean](StoreFeed.lean): in **one** read callback get `highWater` plus `item?` or `candidates`. These are private scan batches: authorize before limiting, continue by last scanned ref. `changes` returns each scoped sequence strictly after a cut with prior and replacement projections. `scanAt` reconstructs the full sorted directory at any retained cut by keyset batches, including rows outside the previous window. Apply filter and visibility before taking a page/window. Never substitute latest for a historical cut. The feed lane supplies unguessable handles and the complete `Audience` (canonical filter or ref in `target`); persist `saveCursor` in a writer before exposing it. `cursor?` checks all bindings. Reauthorize, check sequence continuity, reset gaps and compute window edits in the feed lane. No retention gaps by design: retain all feed rows, cursors, journal evidence and command results; bound admission externally.
