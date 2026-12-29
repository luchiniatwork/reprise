# Reprise · Lean 4

The Lake library and private native process implement the [local compiler and interpreter contract](../../specs/core.md), [tree semantics](../../specs/extended.md) and [JSON shapes](../../src/contract.ts) alongside TypeScript. The separate [native host](host/README.md) uses that library directly, without a TypeScript fallback, CLI subprocess or JS gateway. Lean owns [HTTP and WebSocket handlers](host/public/README.md), decisions and [SQLite commits](host/commit/README.md); the [workers](host/workers/README.md) are simulated.

Lean also implements [Cedar selectors](../../specs/cedar.md), [structured private data](../../specs/model.md) and [typed mutations](../../specs/mutations.md). See the [offline build and example](cedar/README.md), [readable source authoring](cedar/README.md#author-a-machine) and [TypeScript transition plan](../../docs/typescript-engine.md). The portable harness still tests the shared language, not the Lean-only extension.

The [local journal](Runtime.md) is a Lean library, not a public endpoint. See [decision proofs](KernelProofs.md), [machine property semantics](Verification.md), [static certificates and Order proofs](Static.md), [data certificates and Booking proofs](Invariants.md), [replay, fork and timer proofs](Evolution.md), [single-root host proofs](HostProofs.md) and [recorded parity](host/bench/README.md) for evidence and limits. Atomic durability and faithful reload are assumptions, not verified properties of SQLite or the IO implementation.

## Build and check

From the repository root with Nix flakes enabled:

```sh
# The same checks as the separate Lean CI job.
nix develop --no-update-lock-file --command bash formal/lean/check.sh

# Or, inside `nix develop`, run individual checks:
export LEAN_NUM_THREADS=2
(cd formal/lean && bun cedar/prepare.mjs && lake build && lake build reprise)
node formal/lean/tests/bridge.mjs
bun formal/lean/tests/bridge.mjs
bun formal/lean/harness/run.mjs --booking
bun formal/lean/harness/run.mjs --compiled-input
bun formal/lean/harness/run.mjs
```

[check.sh](check.sh) checks tool versions, builds the library and executable with warnings treated as errors, runs focused tests including [guarded consumer coverage](../../docs/engine-coverage.md) and speculative ID reads, and exercises the [independent Bun harness](harness/README.md). `tests/data.mjs` checks codec round trips, canonical bytes and boundaries, not execution. `--compiled-input` skips native compilation and negative cases. The full run compares 34 cases (12 negative) in three variants: 102 compile results and 363 decisions, ignoring diagnostic message wording. These are tests, **not** a proof of equivalence or of live recovery. The [read-only job](../../.github/workflows/lean.yml) runs on pushes to `main` on Ubuntu, not on external PR input. It needs network access for tool downloads. Root `bun test` needs no Lean installation.

The [flake](../../flake.nix) supplies Lean 4.37.1 with Lake, Bun 1.4.4 and Node 24. The build-only preparation script fetches pinned Lean sources on first use. No JavaScript package install is needed for native execution. Add library modules under `Reprise/`; the Lake glob includes them automatically. Build one with e.g. `lake build Reprise.Data`. Register new test entry points explicitly in `check.sh` (not all Lean test files run standalone).

For the separate Linux server build, loopback clients, crash matrix and parity preflight, use the [milestone 3 commands](../../README.md#milestone-3-checks). The [native check entry point](host/check-all.sh) is separate from the Lean CI job. It runs the [baseline](bench/README.md) preflight, not the timing suite.

## Private server integration

**Local execution and conformance only.** Prefer the [typed Bun session](../../src/README.md#run-a-private-lean-session) for local actors and verification. This is the private CLI, not the [public server](host/Main.lean) or the [v1 client](../../src/remote/README.md).

Use [client.mjs](client.mjs) in a trusted Node 24 or Bun process. One callback owns one child. Await each call before the next. The callback result is returned after clean shutdown. Example from the repository root:

```js
import { readFileSync } from 'node:fs';
import { withReprise } from './formal/lean/client.mjs';

const machine = JSON.parse(readFileSync('examples/order.machine.json', 'utf8'));
await withReprise(async ({ compile, initialize, step }) => {
  const compiled = await compile(machine);
  if (!compiled.ok) throw new Error('Invalid Order definition');
  const start = await initialize(compiled.definition, { customerId: 'C7' });
  if (start.outcome !== 'accepted') throw new Error('Order did not start');
  const end = await step(compiled.definition, start.snapshot, {
    kind: 'event', event: { type: 'CANCEL' },
  });
  console.log(end.outcome);
});
```

`withReprise(run, { binary, timeout })` defaults to the adjacent `.lake/build/bin/reprise` and 30,000 ms per exchange or shutdown. Supply only a trusted executable path. A transport error rejects the call; framing errors and timeouts terminate the session. No automatic retries. The client uses JSON data only, **not** JavaScript objects with custom serialization. Use unique keys, Unicode scalar strings and safe integers. In particular, raw Lean JSON parsing can replace lone surrogate escapes; the JS client rejects such strings before transport. This is not a hardened parser for hostile bytes or unbounded input. The host must enforce size, resource and access limits.

[Main.lean](Main.lean) reads one UTF-8 JSON request per line, writes one LF-terminated response and flushes before the next request. EOF ends the process. No greeting, logs or trailer on stdout. [Bridge.lean](Reprise/Bridge.lean) routes the following **exact** v1 envelopes:

| Request | Result in `{v:1,result:…}` |
| --- | --- |
| `{v:1,op:"compile",machine,bindings?}` | `CompileResult` from `Reprise.Compiler.compile`. Omitted bindings use the empty manifest; explicit `null` is invalid. |
| `{v:1,op:"initialize",definition,input}` | `Decision` via `Reprise.Core.handleRequest` |
| `{v:1,op:"step",definition,snapshot,recorded}` | `Decision` via the same handler |
| `{v:1,op:"local",method,args}` | [Session operations](../../specs/runtime.md#private-lean-session) via [Local.lean](Reprise/Local.lean). Each process owns its handles. |

The original three operations are stateless. For them, malformed JSON, unsupported operations or versions, missing or extra fields, undecodable private artifacts and digest failures return `{v:1,error:string}`. An invalid source returns `ok:false` **inside the result**. Invalid input or recorded data and failed turns likewise produce ordinary decisions. Transport version `v:1` is separate from machine format `statechart/1`, business `version` and tree profile `reprise-core/1`.

Only send trusted compiled definitions, their settled private snapshots and host-selected recorded envelopes. Shape checks establish neither authority nor reachability. Do not forward the private API, snapshots, traces, intents or Lean ABI to remote users. A host must authenticate commands, construct ingress itself and expose only authorized public updates. Only local writer operations append in-memory entries. No bridge operation dispatches work or makes a durable commit.

**Distribution:** build for the destination OS and architecture. Keep the native loader and shared libraries available (including the Nix store loader on Linux); copying the executable alone is not a portable bundle. The [fingerprint helper](Reprise/Compiler/Fingerprint.lean) hashes canonical UTF-8 directly in Lean, including in the [optional offline browser build](browser/README.md). Do not allow caller-controlled binaries or search paths. Test a packaged installation in its target environment.

## Structured private data

After the native build, run `bun formal/lean/tests/model.mjs` from the repository root. [Inventory](../../examples/inventory.machine.json) uses a typed map of player records with unique racks, sets of labels, a move-only map of stacks, and tile keys validated against an immutable catalog. Send `SAVE` with `points: 19` to copy the roster and compute a bonus of 20 with Cedar. A value of 20 instead fails the bounded destination and rolls back the copy and round counter. `CLEAR` and `RESTORE` replace only the roster. `VERIFY` checks structural equality. No production service, new host registry entry or database upgrade is needed.

- [Schema](Reprise/Data/Schema.lean) and [Model](Reprise/Data/Model.lean): `Model.build schemas catalogs` validates the local graph. `model.resolve decl path` returns a `Field` (base type use, nullability, kind, mutation permissions). `Kind` holds bounds and child declarations. Resolve record fields with `J.field?`, map keys/values or vector/set items with `model.resolve (.str type)`. Do not expand the whole DAG. `Field.sameType` compares type names without nullability; check the actual destination with `model.normalizeField decl value path`. For new bounded values use `model.normalize field value path`. Whole replacement also needs `model.canReplace field`, which includes protected descendants. Leaf permissions are not authorization to bypass a parent.
- Use `J.sorted` on maps, `model.decodeKey` and `model.encodeKey` for typed keys. The key identifies an entry and is distinct from its value. On normalized data of one type, use `Model.identity` for structural keys. `Model.orderedSet` takes normalized elements; it rejects duplicates by default. Pass `false` for explicit deduplication only. Charge and bound intermediates as well as final outputs. Never infer a collection type from the runtime constructor: integer-only arrays (including empty sets or vectors) use `.ints`. All other containers use `.compound`. See [codec and write proofs](Reprise/Proofs/Model.lean) and [executable cases](tests/model.mjs).
- `Compiler.Scopes.records` holds use-site schemas and selector declarations. `Compiler.Scopes.model` is separate; never inject catalog contents into expression maps. At runtime get `model` from the **current actor's** `Chart.definition` (including in guards), not the root or a process registry. `Tree.act` passes the definition to `Core.writeActions` for assignments and mutations. [Selector paths](cedar/README.md#lean-integration) read catalogs via explicit `$catalog.name` references or `deref` on typed keys. `model.catalog name` returns the map field and immutable JSON; `model.lookup? name key` returns `.ok none` for missing, `.ok (some .null)` for present null and `.error diagnostics` for bad references/types. `Core.compatible?` revalidates each actor's context on resume. Only authored and compiled definitions contain catalogs; immutable lookups and derived metadata never enter a snapshot.

## Typed mutations

Initialize [Stockroom](../../examples/stockroom.machine.json) with `{}`. Send `{"type":"TRANSFER","src":"north","dst":"south","item":"b"}`. The source index selector reads the original rack. The destination becomes `["c","b"]`. A Cedar expression updates its visit count. The last selector reads the new rack and publishes `lastSize: 2`. Repeat the command: the missing item gives index −1 and the entire decision fails. No revision or inventory changes. Use `TAG` and `UNTAG` with a `name` for standalone set insertion and removal. Run `bun formal/lean/tests/mutations.mjs` after the native build.

- [Syntax and permissions](../../specs/mutations.md): use `mutate` after simultaneous assignment maps. Each operation can read earlier writes but neither end of a move observes a partial edit. Write permissions come from field declarations along the whole path. Give each protected inventory field `mutations:["move"]`; leave its enclosing map and record traversable. A map marked move-only transfers **entries**, not parts of their values.
- [Compiler](Reprise/Compiler/Mutations.lean): `Compiler.mutations` compiles scoped operands, including `$selectors.name`, and typed segment plans. `Mutation.target` is the normalized `at` or `to`; only moves have `source`. Each `WritePath` contains a root, steps and optional slot. Only set/insert values can use `Selector.directPlan` with the remaining credit. Other operands retain the ordinary reference/literal rules. Keep subplans visible to `Selector.checkUses`.
- [Interpreter](Reprise/Core/Mutations.lean): `Core.Mutations.run` shares credit across the ordered list. It resolves concrete positions once and joins sibling edits before validating affected roots. [Transfer](Reprise/Core/Transfer.lean) represents each occurrence as a pair of optional wire key and exact JSON value.
- [Conservation](Reprise/Proofs/Mutations.lean): `move_one`, `reorder_perm` and `move_conserves` prove exact transfer and multiset preservation for successful calls to the executable `Core.Transfer.move`, before packing and path reconstruction. Separate results cover standalone duplicate insertion, set collision and failed action writes. [Rollback](Reprise/Proofs/Rollback.lean) applies to the whole turn. Path resolution, encoding and application-specific inventory invariants are not proved by these lemmas. The restricted proof checkers reject mutation actions.

## Shared data API

```lean
import Reprise.Data
open Lean Reprise

def readCheckpoint (json : Json) : Except String Snapshot := fromJson? json
def writeDecision (d : Decision) : Json := toJson d
```

Use `Lean.fromJson?` and `Lean.toJson` for trusted artifacts. Keep **authored machine, bindings, initialization input and recorded ingress** as `Lean.Json` until their owning validators run. Decoding checks wire shapes, not reachability, compatibility, source validity or authority. In particular, preserve a mismatched `profile` or fingerprint for the interpreter to reject. `Reprise.profile`, `treeLimit`, `workLimit`, `maxSafe` are the shared constants. Counters are `Nat`; check arithmetic against `maxSafe` **before** publishing. Arrays retain execution order.

- [Json](Reprise/Data/Json.lean): `Scalar` has `.null | .bool Bool | .int Int | .str String` and private `.ints (Array Int) | .compound Json` via `J.readValue` and `J.readContext`; `Fields` is `Std.TreeMap String Scalar`. `Dict α` is `Std.TreeMap String α`. `J.Read α` abbreviates `Except String α`. `J.obj`, `J.arr`, `J.field j key` (required, typed), `J.optional j key` (typed), `J.field? j key : Option Json` (raw) and `J.members j required [optional keys]` check/access JSON. `some .null` differs from absence. `J.safeInt`, `J.safeNat`, `J.positive` read exact bounded integers; `J.counter` and `J.serial` read nonnegative and positive fields. `J.fold scalar array object` and `J.depth` support total traversal.
- `J.canonical : Json → Except String String` returns compact JSON or the relative JSON Pointer of the first non-domain number. `J.pointer`, `J.quote`, `J.utf16Compare`, `J.utf16LE` and `J.sorted : J.Object → J.Pairs` implement the contract's pointer, escaping and ordering rules. Use `.toUTF8` on the canonical string for hashing, not `Json.compress`. Input is already parsed: keys must be unique and strings Unicode scalars. Invalid Unicode and duplicate keys cannot be recovered from `Lean.Json`.
- [Graph](Reprise/Data/Graph.lean): `Definition` has `graph : Graph`, `public : PublicContract`, `children : List (String × Definition)` and `child?`, `node?`, `edge?` lookups by slot, path and ID. `Node`, `Invoke`, `Child`, `SendTo`, `Actions`, `Edge`, `Trigger`, `History` mirror normalized fields. `Edge` extends `Actions` (`edge.toActions`). An `Option` field with trailing `?` is omitted when absent; other options are required nullable fields. Expression maps, guards, schemas, bindings and recovery metadata retain JSON syntax. `CompileResult.ok definition` or `.errors (Array Diagnostic)` uses `Code` for diagnostic codes.
- [Tree](Reprise/Data/Tree.lean): `Snapshot.actor? : Snapshot → Nat → Option Actor` uses incarnation, not array index. `Actor` stores ordered leaves, `Status`, `history : Dict (Array String)`, `pending : Array Invocation`, `queue : Array QueueItem`. `Snapshot` also stores timers and mail (`Array Timer`, `Array Message`). `.message actor sender event` carries `Fields` including `type`. `Intent` is `.invoke actor invocation` or `.stop actor id generation`.
- [Decision](Reprise/Data/Decision.lean): `Decision.mk outcome snapshot projection intents trace` takes `Outcome`, `Option Snapshot`, `Option Projection`, `Array Intent`, `Array Trace`. `.failed (error : Failure)` carries `.type`, `.limit` or `.overflow`; `outcome.name` and `outcome.error?` expose wire values. `Trace` constructors use the JSON kind, actor first, then payload in contract order (`.send actor (Option Nat) event`, `.message actor sender event`, etc.).
