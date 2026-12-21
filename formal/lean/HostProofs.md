# One durable root: host safety in Lean

[Protocol](../../specs/protocol.md) · [Proof goals](../../docs/lean.md#host-proof-goals) ·
[Executable rules](Reprise/Proofs/Host/Rules.lean) · [Scenarios](tests/HostProofs.lean)

Import `Reprise.Proofs.Host`; names below are in `Reprise.Proofs.Host`.
From the repository root:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bash -ec '
  cd formal/lean
  lake build Reprise.Proofs.Host --wfail
  lake env lean -DwarningAsError=true tests/KernelAxioms.lean
  lake env lean -DwarningAsError=true --run tests/HostProofs.lean
'
```

[check.sh](check.sh) includes these checks in the full suite. The [audit](tests/KernelAxioms.lean)
checks transitive dependencies of all imported proof theorems, private helpers
and generated theorems included. Only `propext`, `Classical.choice` and
`Quot.sound` are allowed. Declaration counts are not independent properties.

## Model and results

`DB.install` models a successful create after a serialized absence check.
`History s t` permits any finite sequence of `Step`s from that cut. Clients
may reorder, duplicate or lose requests and replies. A failed condition or
crash before commit leaves the DB alone. A lost reply or crash after commit
leaves the entire transaction in the DB. No reply, broadcast or speculative
candidate is an input to reconstruction. `Step.provider` durably inserts a
fact; `Step.restartInput` selects an inbox row to process now or after restart.
`Step.clock` supplies one trusted recorded advance. `DB` is a mathematical
materialization, not a proposed cache or storage layout.

| Contract and focused test | Theorems and scope |
| --- | --- |
| [Journal](../../specs/runtime.md#contract), [atomic transaction](../../specs/protocol.md#one-process-first); `verify`, `testBooking`, `testChild` | [Recording](Reprise/Proofs/Host/Recording.lean): `installed`, `Sound.record`, `History.preserved`, `Sound.replay`. Initialization is epoch 1, r0, position 0. Every recorded attempt uses `Runtime.decide` and `Journal.push`. `recorded_position` preserves the exact cause at the next position. The invariant links the resident decision and revision to a [recorded history](Evolution.md#replay-at-any-retained-position) and the number of accepted projections. Genesis replay recovers **all** entries, including refusals, plus that decision. |
| [Commands and retries](../../specs/protocol.md#errors-and-retries); `race` in both orders, `testBooking` | [History](Reprise/Proofs/Host/History.lean): `submitted`, `Step.extendsDB`, `History.extendsDB`, `single_winner`, `booking_r2`, `loser_conflict`. After an advance, a second command expecting that same head cannot advance, even with intervening steps. A fresh authorized loser gets a saved conflict and no interpreter turn. `retry_after_submit`, `retry`, `reused`, `revoked`: reauthorized identical create/send returns the original result (including rejected, conflict and exists) with the **entire DB unchanged**. No expiration. The theorem does not require eventual success of either contender. |
| [Work and fencing](../../specs/protocol.md#one-process-first); `testBooking`, `testChild` using [tree-workers](../../tests/cases/tree-workers.case.json) | [Work](Reprise/Proofs/Host/Work.lean): `current_iff`, `record_fences`, `lost_condition` include profile and latest position even on refusal. `accepted_batch` appends ordered intents with the projection; `refusal` does neither. `correlated_pending`, `stale_epoch`, `stale_incarnation`, `stale_drain` prevent a mismatched completion changing the last decision, head, outbox or feed. `late_evidence`, `duplicate_fact`, `applied_once` retain the first full fact per provider event and prevent a second journal turn on redelivery. |
| [Direct subscription](../../specs/protocol.md#discover-and-attach); `stream` | [Stream](Reprise/Proofs/Host/Stream.lean): `History.feed_suffix`, `committed_only`, `Stream.Session.safe`, `Stream.Valid.committed` link each applied cut to an accepted journal entry across delayed frames and offline periods. `Stream.resume_exact` gives exactly the suffix after a snapshot; `Stream.caught_up` equates applying the entire retained suffix after **any valid applied cut** to a fresh snapshot. `Stream.delivery`, `duplicate`, `gap`, `unavailable` allow one step, ignore a current duplicate, or discard progress on mismatch/reset. |

## Commit-path integration

1. Import `Reprise.Proofs.Host.Rules` for `route`, `current`, `correlated`.
   Look up `Key` by separate tenant, environment, ref, stable principal and
   command ID. `Command.canonical` is `J.canonical` of the **whole** validated
   request; `expected` is `none` only for create. `Saved.reply` represents the
   original status/body by outcome, head and reason; the key supplies the ID.
   Reauthorize. Call `route` with the authoritative optional record and head
   before deciding. `.respond` does not write, `.reserve` stores only a result.
   `.create` and `.send` still require validation against the pinned source.
2. At the same scoped root compare `current observed authoritative` and enforce
   the equivalent conditional write in SQLite, including record uniqueness.
   Repeat the lookup after a lost condition. Resolve ambiguity from durable
   state. Model `DB.submit` executes *inside* serialization, not on a stale
   copy. Only after commit may the server reply, publish, dispatch or cache.
3. Use the immutable effect row for `Fact.capture` (`Runtime.Effect`), its
   `EffectId` and provider event ID, never reconstruct from a slot. Check
   `correlated scope epoch (Runtime.pending snapshot timeline) fact` before
   allowing a completion. The model keeps foreign-epoch evidence outside the
   local journal. In-scope stale attempts may be recorded via the actual
   `Runtime.workerCause` and decision, never by forging a stale entry.
4. For a correspondence test, drive the same validated inputs into SQLite
   and `DB.install`/`submit`/`receive`/`drain`/`tick`. Compare after **each**
   transaction: stamp, saved result, canonical full `journal.entries`,
   `last`, accepted `feed`, `outbox` batches and retained/consumed identities.
   Map the zero-based intent index in a batch to the stable ordinal. Repeat
   after dropping the winning reply and reopening the database. Compare
   direct subscription data after decoding server-owned cursors to per-sub
   progress, not to global sequence numbers. See `race` and `testChild`.

## Assumptions and limits

- One serialized root, unique ref, fixed pin, timeline and epoch. No migration,
  rewind, deletion, pruning, cross-root ordering or concurrent policy changes
  inside a transaction. Assume atomic durability, honest reload, exact scoped
  lookups, validated safe inputs, trusted compiler output, canonicalization,
  matching decoded command fields and authorization at each required boundary.
  These are not proofs of the SQLite, network, cache, parser or IO implementation.
- The host authenticates provider evidence and its binding to an issued effect,
  enforces immutable captures and fresh incarnations, and schedules due time
  correctly. `sameWork` uses the typed request equality test. No proof of
  claims, adapter retries, timer scheduling, physical effects or exactly-once
  provider behavior. Pure replay has no dispatcher.
- One authorized direct stream; internal offsets count committed items, **not**
  wire cursors or revisions. Assume authentic scoped handles, correct availability
  and retention checks, and atomic persistence of applied item and cursor. No
  proof of token generation, watch windows, queue management or revocation IO.
- Safety only. Catch-up requires an available suffix, reconnection, scheduling
  and successful delivery; otherwise reset and obtain a new consistent cut.
  No fixed latency, fairness or eventual completion follows from the proofs.
