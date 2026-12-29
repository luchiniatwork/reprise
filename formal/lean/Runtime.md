# Lean local journal

[Local contract](../../specs/runtime.md) · [Lean implementation](Reprise/Runtime.lean) ·
[TypeScript oracle](../../src/runtime.ts)

This library records private, in-memory histories. It is not an actor protocol,
network service, clock, scheduler, worker dispatcher or live recovery tool.
Only expose projections to public readers. Receipts, inputs, snapshots,
diagnostics, divergence evidence and journals can contain private data.

## Using a writer

```lean
import Reprise.Runtime
open Lean Reprise

def booking (machine bindings : Json) : Runtime.Action Json := do
  let actor ← Runtime.createActor (json% {
    "timeline": "booking/b42", "machine": $(machine), "bindings": $(bindings),
    "input": {"showId": "S9", "customerId": "C7"}})
  let _ ← actor.send (json% {"type":"RESERVE","seatId":"A1"})
  let point ← actor.at (toJson 1)
  let some effect := point.pending[0]? | throw (.invalid "Expected inventory request")
  let _ ← actor.resolve (toJson effect) (json% {
    "kind":"done", "result":{"reservationId":"R7"}, "receipt":{"reservationId":"R7"}})
  let saved ← actor.export
  let restored ← Runtime.importJournal saved
  let replayed ← restored.replay (json% {"from": $(toJson point), "to": 2})
  return toJson replayed
```

Run an action with `.run : IO (Except Runtime.Error α)`. Invalid wrappers and
unavailable boundaries return `.invalid message` without recording. Replay or
import mismatches return `.divergence evidence` with position, cause, JSON
Pointer, recorded and computed values. Missing values are `none`, distinct
from `some Json.null`. System digest failures escape as IO errors.
Ordinary refused, failed and unknown decisions are **successful appends**.

- `createActor` takes parsed options as above; omit `bindings` for the empty
  manifest. Only `send event` is public ingress. Trusted callers can use
  `advance tick`, `resolve effect outcome` or `record cause`. Arguments are
  `Lean.Json`; results are typed `Entry` values. Worker references need the
  original actor incarnation, timeline, id, generation, src and request.
- `getSnapshot : IO (Option Projection)` and `inspect : IO Journal` read the
  head projection and entire recording. `at revision` yields a checkpoint.
  `replay` takes an optional object with a complete `from` checkpoint
  (exclusive) and/or accepted `to` revision (inclusive). Omit `to` to
  include all trailing attempts. A failed initialization is exportable
  and replayable but has no checkpoint and cannot take more writes.
- `fork revision fresh` returns an independent sandbox. Read `timeline`
  and `sandbox` on the writer. References from `at` belong to this writer,
  including inherited pending work. A connected family shares **only** its
  ID registry. Imported writers start a new registry seeded by lineage;
  ensure uniqueness across independent writers externally.
- `explore search` takes explicit `samples` without timelines, `maxDepth`,
  `maxStates` and `maxSteps`. It returns nodes, attempted edges, samples
  and encountered limits. Deduplication omits only snapshot revision; it
  ignores distance to revision overflow. This is not a reachability proof.
- `Runtime.newListener : (Projection → IO Unit) → IO Listener` gives a
  callback identity. Reuse the handle for duplicate subscriptions.
  `actor.subscribe listener : IO (IO Unit)` returns the unsubscribe action.
  Read the initial projection separately. The callback list is fixed for
  each accepted append, which commits before notification. IO exceptions
  cannot veto writes. Reentrant writes fail; reads and forks are allowed.
  Serialize access to each family on one thread as in the JS event loop.
  Run unsubscribe actions when finished, especially if closures capture
  their writer. Lean immutable values need no defensive deep copies.

## Pure API, replay and archives

`import Reprise.Runtime.Journal` for pure code in `Reprise.Runtime`.
`Result α` abbreviates `Except Error α`. `Journal.start` requires trusted
compiler output and matching source. `Journal.append cause` returns an entry
and new journal. `decide` calls `turn` (initialize or checked `step`), checks
settlement, then uses `entryOf`. `disposition` handles provenance before
`Core.step`; no adapter is supplied to the interpreter.

`Journal.push` indexes only accepted positions. `Journal.checkpoint` uses that
index; `Journal.checkBoundary` compares the whole supplied checkpoint and
returns the *local* value. `Journal.replay` is the checked public operation.
`replayFrom` takes a trusted optional point and exclusive stop position.
`replayN position soFar n` recurses on the number of positions. `replayStep`
uses `verify` and `extend`: consume the recomputed decision, retain every
entry, change checkpoint only on acceptance. `Journal.fork` checks the name
and revision before `branch` extracts the prefix; callers of the pure API
must thread their own family registry. These are proof interfaces, not an
assertion of equivalence or a guarantee about hand-constructed journals.

`Runtime.createJournal options` and `Runtime.restore archive` return actions
producing a trusted journal. `Journal.archive` returns an action producing
`reprise-local/1` JSON. Use `J.canonical`, not JSON printing, for canonical
bytes. Import recompiles, compares the entire definition, validates lineage,
recomputes every entry from genesis, checks each cause digest in order and
checks the header seal. Never resume from archive snapshots. Hashes detect
accidental edits, not intentionally replaced histories. The [SHA-256 helper](Reprise/Compiler/Fingerprint.lean)
runs in Lean without launching another process. Measure
source compilation and archive hashing separately from warm pure replay.

Use parsed JSON with unique keys and scalar strings. Safe-integer validation
covers rejected payloads too. JS-only proxies, functions and accessors do
not exist in Lean JSON. Apply size, resource and trust limits externally.
Object member order is not preserved; compare structures and canonical
fingerprints, not arbitrary serialized bytes.

## Checks

From the repository root:

```sh
LEAN_NUM_THREADS=2 nix develop --command bash -c 'cd formal/lean && lake build && bun tests/runtime.mjs'
nix develop --command bun test
```

The [focused runner](tests/runtime.mjs) drives a [test-only Lean adapter](tests/Runtime.lean)
and the TypeScript API independently. It exercises the portable turns,
Booking, Order, Proof, trees, observer and exploration behavior, checks
complete journal/replay results, imports in both directions, independently
hashes causes and seals, and tests corrupt histories and receipt-only edits.
No production endpoint or generated fixture is needed.
