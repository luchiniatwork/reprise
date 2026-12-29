# Resident roots

Import `Reprise.Host.Resident`; names below are in `Reprise.Host.Resident`. This
is private host code, not a network handler, transaction manager or actor writer.
Run from the repository root:

```sh
nix develop --no-update-lock-file --command bash -ec '
  export LEAN_NUM_THREADS=2
  cd formal/lean
  bun cedar/prepare.mjs
  lake build Reprise.Host.Resident Reprise.Runtime.Journal --wfail
  lake env lean -DwarningAsError=true --run tests/Resident.lean
'
```

## Startup and lifetime

- `Registry.load examplesDir` compiles four fixed host paths with their bindings
  and checks the shipped identities and fingerprints. Use a trusted directory.
  The compiler computes SHA-256 in process. `registry.pins` and `registry.resolve pin`
  give the source `artifact.machine`, `artifact.definition.bindings` and compiled
  `artifact.definition` for retention. `registry.pin? machine version` is for
  creation; never substitute a newer version when restoring a root.
- Share one `Serializer.start stripes capacity` and `Cache.new slots` across
  all producers. Limits are positive host settings (defaults 4, 64, 256).
  The direct-mapped cache retains at most one accepted decision per slot.
  Collisions can evict before capacity. No journal or saved result lives here.
- `serializer.submit root fun key => ...` returns `none` on full/closed (known
  non-admission) or `some task`. Observe `Task (Except IO.Error α)` off the
  network loop. An admitted job runs even if its response is dropped. Different
  roots may share a FIFO. Do not recursively wait on serializer jobs, call a
  provider or block on a socket in one. `serializer.close` stops admission;
  `serializer.stop` closes, drains and joins. Keep storage alive until it returns.

## Inside one serialized job

Follow the [conditional transaction contract](../../../../specs/protocol.md#one-process-first).
Key **all** work by `Root` (separate tenant, environment and ref). Use a stable
host timeline, e.g. the ref within that scope. Keep the job through publication:

1. Reauthorize and look up the principal's command ID against canonical bytes
   of the **whole** command, before any existence or expected-head check. Keep
   saved results in the store for its lifetime. Resolve due advances separately
   before new input. Duplicates, conflicts and preflight errors never call
   `Head.decide`.
2. Get authoritative metadata, including **latest attempt** position, not the
   last accepted position. On a miss decode the **last accepted** `Decision`
   with `fromJson?` from the same trusted cut. Check the store's journal tip and
   checkpoint agree with its metadata. Restoration checks local consistency,
   not authenticity, corruption of all evidence or historical reachability.

   ```lean
   import Reprise.Host.Resident
   open Lean Reprise Reprise.Host.Resident

   def loadHead (cache : Cache) (registry : Registry) (root : Root) (timeline : String)
       (stamp : Stamp) (readAccepted : IO Json) : IO Head := do
     if let some head ← cache.lookup root timeline stamp then return head
     let decision ← IO.ofExcept (fromJson? (← readAccepted))
     let head ← IO.ofExcept (Head.restore registry root timeline stamp decision)
     discard <| cache.installCommitted head stamp
     return head
   ```

3. `create registry root timeline pin input` expects absence; failed initialization
   has evidence but no head. `head.send event` accepts only a public payload after
   wire validation. For trusted clock and provider jobs use `head.advance tick`
   and `head.worker effectRoot effectEpoch effect outcome` with the **original**
   `Runtime.Effect` and outcome without id/generation. Preserve foreign facts in
   the inbox for reconciliation. `head.decide cause` is for trusted complete
   recorded causes, including replay. No publication or dispatch occurs here.
4. Compare `candidate.expected` (absence or full stamp: pin including profile,
   epoch, revision, position). Persist **all** of `toJson candidate.entry`,
   including cause, plus the receipt and other required changes atomically.
   `candidate.next` retains the prior accepted decision on refusal; only the
   position changes. Never redispatch intents from `head.accepted`. Only a newly
   accepted **entry** contributes work and feed changes. A migration is a host
   boundary, not a `Runtime.Entry`; restore its checked mapped decision under
   the new pin.
5. After successful commit call `cache.installCommitted next confirmedStamp`,
   then signal committed changes and finish the job. On a lost condition or
   uncertain outcome call `cache.invalidate root` and discard speculation.
   Recheck saved results and reload the authoritative head before retrying.
   Never infer a non-commit from a job exception or a cache miss.

[Focused tests](../../tests/Resident.lean) show canonical cold reload, worker
correlation, journal comparisons and a gated commit with overlapping admissions.
They simulate the storage boundary; they do not test SQLite durability or HTTP.
