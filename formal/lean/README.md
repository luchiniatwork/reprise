# Reprise · Lean 4

The Lake library uses the same [local contract](../../specs/core.md), [tree semantics](../../specs/extended.md) and [JSON shapes](../../src/contract.ts) as TypeScript. It needs only Lean 4.37.1 (see `lean-toolchain`). If not using elan, put that release's `bin` first on `PATH`.

```sh
cd formal/lean
lake build
bun tests/data.mjs
```

The test streams existing compiler results and decisions from the portable cases and the Booking and Proof histories into `tests/Data.lean`. It checks structural round trips, canonical bytes, counter boundaries, nulls, omissions and bad shapes. It does not test Lean execution or prove equivalence. Nothing is generated in the source tree. Add library modules under `Reprise/`; the Lake glob includes them automatically. Build one with e.g. `lake build Reprise.Data`.

## Shared data API

```lean
import Reprise.Data
open Lean Reprise

def readCheckpoint (json : Json) : Except String Snapshot := fromJson? json
def writeDecision (d : Decision) : Json := toJson d
```

Use `Lean.fromJson?` and `Lean.toJson` for trusted artifacts. Keep **authored machine, bindings, initialization input and recorded ingress** as `Lean.Json` until their owning validators run. Decoding checks wire shapes, not reachability, compatibility, source validity or authority. In particular, preserve a mismatched `profile` or fingerprint for the interpreter to reject. `Reprise.profile`, `treeLimit`, `workLimit`, `maxSafe` are the shared constants. Counters are `Nat`; check arithmetic against `maxSafe` **before** publishing. Arrays retain execution order.

- [Json](Reprise/Data/Json.lean): `Scalar` is `.null | .bool Bool | .int Int | .str String`; `Fields` is `Std.TreeMap String Scalar`. `Dict α` is `Std.TreeMap String α`. `J.Read α` abbreviates `Except String α`. `J.obj`, `J.arr`, `J.field j key` (required, typed), `J.optional j key` (typed), `J.field? j key : Option Json` (raw) and `J.members j required [optional keys]` check/access JSON. `some .null` differs from absence. `J.safeInt`, `J.safeNat`, `J.positive` read exact bounded integers; `J.counter` and `J.serial` read nonnegative and positive fields. `J.fold scalar array object` and `J.depth` support total traversal.
- `J.canonical : Json → Except String String` returns compact JSON or the relative JSON Pointer of the first non-domain number. `J.pointer`, `J.quote`, `J.utf16Compare`, `J.utf16LE` and `J.sorted : J.Object → J.Pairs` implement the contract's pointer, escaping and ordering rules. Use `.toUTF8` on the canonical string for hashing, not `Json.compress`. Input is already parsed: keys must be unique and strings Unicode scalars. Invalid Unicode and duplicate keys cannot be recovered from `Lean.Json`.
- [Graph](Reprise/Data/Graph.lean): `Definition` has `graph : Graph`, `public : PublicContract`, `children : List (String × Definition)` and `child?`, `node?`, `edge?` lookups by slot, path and ID. `Node`, `Invoke`, `Child`, `SendTo`, `Actions`, `Edge`, `Trigger`, `History` mirror normalized fields. `Edge` extends `Actions` (`edge.toActions`). An `Option` field with trailing `?` is omitted when absent; other options are required nullable fields. Expression maps, guards, schemas, bindings and recovery metadata retain JSON syntax. `CompileResult.ok definition` or `.errors (Array Diagnostic)` uses `Code` for diagnostic codes.
- [Tree](Reprise/Data/Tree.lean): `Snapshot.actor? : Snapshot → Nat → Option Actor` uses incarnation, not array index. `Actor` stores ordered leaves, `Status`, `history : Dict (Array String)`, `pending : Array Invocation`, `queue : Array QueueItem`. `Snapshot` also stores timers and mail (`Array Timer`, `Array Message`). `.message actor sender event` carries `Fields` including `type`. `Intent` is `.invoke actor invocation` or `.stop actor id generation`.
- [Decision](Reprise/Data/Decision.lean): `Decision.mk outcome snapshot projection intents trace` takes `Outcome`, `Option Snapshot`, `Option Projection`, `Array Intent`, `Array Trace`. `.failed (error : Failure)` carries `.type`, `.limit` or `.overflow`; `outcome.name` and `outcome.error?` expose wire values. `Trace` constructors use the JSON kind, actor first, then payload in contract order (`.send actor (Option Nat) event`, `.message actor sender event`, etc.).
