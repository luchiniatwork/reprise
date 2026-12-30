# Reprise capability registry

Start here before proposing a feature. This is the inventory of **current behavior**, not the [roadmap](roadmap.md). The linked contracts define semantics; use the linked checks to reproduce a claim. A feature available in a private session is not necessarily a public host operation. If a claim conflicts with code or a check, report the discrepancy and fix the inventory in the same change.

**Implemented** means available within the stated boundary. **Partial** means a named part is missing. **Experimental** means a runnable prototype without a release guarantee. **Planned** means future work, not an API. **Unsupported** means do not depend on it.

## Choose an execution boundary

| Need | Status and boundary | Contract | Implementation | Example | Check |
| --- | --- | --- | --- | --- | --- |
| Pure compilation and stepping | Implemented · private stateless calls supply the definition and checkpoint. No dispatch. | [Core](../specs/core.md) | [Lean](../formal/lean/Reprise/Core.lean) | [Order](../examples/order.machine.json) | [Parity](../formal/lean/harness/run.mjs) |
| Process-local writer | Implemented · resident in memory, one serial client. Export for use after exit. | [Session](../specs/runtime.md#private-lean-session) | [Local](../formal/lean/Reprise/Local.lean) | [Bun session](../examples/local.mjs) | [Live client](../formal/lean/tests/local.mjs) |
| Durable shared root | Implemented · pinned registry, bounded head cache, SQLite, authorization and simulated workers. Not a general-purpose chart upload service. | [Host](../specs/protocol.md) | [Commit](../formal/lean/host/commit/Commit.lean) | [Booking](../examples/booking.machine.json) | [Host checks](../formal/lean/host/check-all.sh) |
| Public discovery and subscriptions | Implemented · authorized projections, not journals, speculative commands or worker replies. | [Protocol](../specs/protocol.md) | [Directory](../formal/lean/host/public/Directory.lean) | [Remote client](../src/remote/README.md) | [Public checks](../formal/lean/host/public/check.py) |
| Offline inspection | Partial · classic TypeScript page by default; opt-in Lean/Cedar Wasm session. Bun module checks do not certify a sandboxed browser. | [Inspector](../specs/runtime.md#local-inspector) | [Wasm transport](../src/lean/wasm.ts) | [Offline page](../examples/inspector-wasm.ts) | [Module checks](../formal/lean/browser/check.mjs) |
| Live recovery | Experimental · private Booking simulation only; release before email correction, never rewind past admission. | [Recovery](../specs/recovery.md) | [Execution](../formal/lean/host/execution/Driver.lean) | [Booking correction](../examples/booking.rewind.json) | [Recovery](../formal/lean/host/execution/check.py) |

All three Lean execution paths use the same decision semantics. **Resident** means memory survives calls; **durable** means committed state survives process loss. The [TypeScript migration gates](typescript-engine.md) retain legacy clients, evidence and differential tests. Never use the TypeScript engine as a fallback for an unsupported Lean feature.

## What is atomic?

One input settles the whole actor tree or rolls back. This is not a transaction over several calls. A business draft can span accepted revisions, as in [Arimaa](../specs/arimaa.md#player-commands). The [per-call draft](../formal/lean/Reprise/Core/Tree/Draft.lean) is different: its derived indexes are rebuilt on resume and it does not survive the decision.

| Need | Status and boundary | Contract | Implementation | Example | Check |
| --- | --- | --- | --- | --- | --- |
| Hierarchy and concurrency | Implemented · ordered transitions, history, parallel regions and completion. No arbitrary cross-region targets. | [Selection](../specs/extended.md#selection-and-reaction) | [Turn](../formal/lean/Reprise/Core/Turn.lean) | [Proof](../examples/proof.machine.json) | [Selection](../formal/lean/tests/selection.mjs) |
| Actor trees and logical time | Implemented · inline children, mail and timers. Up to 32 actors including the root. Time advances by explicit input. | [Ingress](../specs/extended.md#ingress-checkpoint-and-budgets) | [Tree](../formal/lean/Reprise/Core/Tree.lean) | [Proof](../examples/proof.machine.json) | [Tree tests](../tests/runtime-tree.test.mjs) |
| Correlated worker outcomes | Implemented · declarative requests and recorded trusted replies. A public event cannot stand in for a worker reply. | [Decisions](../specs/core.md#decisions) | [Ingress](../formal/lean/Reprise/Core/Ingress.lean) | [Booking](../examples/booking.machine.json) | [Conformance](../formal/lean/harness/run.mjs) |
| Rollback | Implemented · 100 settlement operations per call. Failure preserves attempted trace but no partial effects or allocations. | [Budgets](../specs/extended.md#ingress-checkpoint-and-budgets) | [Draft](../formal/lean/Reprise/Core/Tree/Draft.lean) | [Budget case](../tests/cases/tree-budget.case.json) | [Kernel checks](../formal/lean/tests/Kernel.lean) |
| Bounded calculations | Implemented · shared value and graph operators; Lean adds typed reads and Cedar map, filter, reduce, any and all. Scalar accumulators only. | [Selectors](../specs/cedar.md#typed-reads) | [Evaluation](../formal/lean/Reprise/Selectors/Run.lean) | [Quote](../examples/quote.machine.json) | [Selector tests](../formal/lean/tests/selectors.mjs) |

## Private Lean session features

The first column contains the exact feature IDs negotiated by the [typed client](../src/lean/client.ts). `await client.describe()` reports the runtime boundary, discovery semantics, exploration strategy and limits. It does not grant authority or inspect an actor. [Native checks](../formal/lean/tests/local.mjs) compare the live service with this inventory. [Registry checks](../tests/capabilities.test.mjs) check the evidence links and the client feature list.

| Feature | Status and limit | Contract | Implementation | Example | Check |
| --- | --- | --- | --- | --- | --- |
| `model` | Implemented · private schemas, bounded records/maps/vectors/sets and immutable catalogs; public payloads remain scalar. | [Model](../specs/model.md) | [Model](../formal/lean/Reprise/Data/Model.lean) | [Inventory](../examples/inventory.machine.json) | [Model tests](../formal/lean/tests/model.mjs) |
| `cedar` | Implemented · scoped selectors and direct expressions. Text lowering at authoring time; no arbitrary callbacks. | [Cedar](../specs/cedar.md) | [Plans](../formal/lean/Reprise/Compiler/Selectors.lean) | [Awards](../examples/awards.cedar.json) | [Authoring](../formal/lean/tests/authoring.mjs) |
| `mutate` | Implemented · typed set, insert, remove and atomic move. No implicit merge of parallel writes. | [Mutations](../specs/mutations.md) | [Mutations](../formal/lean/Reprise/Core/Mutations.lean) | [Stockroom](../examples/stockroom.machine.json) | [Transfers](../formal/lean/tests/mutations.mjs) |
| `batch` | Implemented · independent runs from initialization with supplied inputs and worker outcomes. Not arbitrary checkpoint queries. | [Session](../specs/runtime.md#private-lean-session) | [Batch](../formal/lean/Reprise/Local.lean) | [Castle Field](../examples/toy-battle/native.mjs) | [Castle tests](../formal/lean/tests/castle.mjs) |
| `replay` | Implemented · recompute retained history from genesis or a verified checkpoint. Uses recorded worker answers; does not validate their truth. | [Journal](../specs/runtime.md) | [Replay](../formal/lean/Reprise/Runtime/Journal.lean) | [Local demo](../examples/local.mjs) | [History tests](../formal/lean/tests/runtime.mjs) |
| `fork` | Implemented · isolated writable prefix, same pinned definition, fresh namespace. No production effects. | [Journal](../specs/runtime.md) | [Fork](../formal/lean/Reprise/Runtime/Journal.lean) | [Takebacks](../examples/arimaa/replay.mjs) | [Isolation](../formal/lean/tests/local.mjs) |
| `eventTypes` | Implemented · structural event names at a revision, not evaluated payloads. | [Discovery](../specs/runtime.md#command-discovery) | [Chart](../formal/lean/Reprise/Core/Chart.lean) | [Inspector](../src/inspector/lean.ts) | [Selection](../formal/lean/tests/Selection.lean) |
| `explore` | Implemented · bounded breadth-first search over supplied samples. Includes refusals; no worker dispatch or automatic input generation. | [Exploration](../specs/runtime.md#bounded-exploration) | [Search](../formal/lean/Reprise/Runtime/Explore.lean) | [One-step checks](../src/README.md#run-a-private-lean-session) | [Session tests](../formal/lean/tests/local.mjs) |
| `check` | Implemented · check companion properties over accepted history. Not proof of all future executions. | [Verification](../specs/verification.md) | [Properties](../formal/lean/Reprise/Local/Properties.lean) | [Order rules](../examples/order.properties.json) | [Session tests](../formal/lean/tests/local.mjs) |
| `requests` | Implemented · inspect ordered required-ID reads and search hypothetical attempts, including rollback. No request values exposed. | [Read obligations](../specs/verification.md#required-request-reads) | [Requests](../formal/lean/Reprise/Local/Requests.lean) | [Booking](../examples/booking.machine.json) | [Native checks](../formal/lean/tests/local-requests.mjs) |
| `search` | Implemented · bounded, history-aware counterexample search. A search limit is not a proof of absence. | [Bounded search](../specs/verification.md#bounded-search) | [Properties](../formal/lean/Reprise/Local/Properties.lean) | [Broken demos](../examples/counterexamples.mjs) | [Witnesses](../formal/lean/tests/local-ui.mjs) |

## What can I send?

1. `actor.eventTypes(revision)` answers **which names have candidate handlers?** It cannot choose a square, amount or account for you.
2. `actor.checkEvents([command])` answers **what would this concrete command do now?** It uses the real interpreter through one-level `explore`, not a second guard evaluator. Check the outcome, including `failed`.
3. `(await actor.checkEvents(candidates)).accepted` answers **which of my supplied commands are accepted?** Its domain is exactly the input list, including duplicates. It does not union event names and commands. A negative result for a sample is not a negative result for every possible payload.

Levels 2 and 3 are client conveniences over the same operation. `checkEvents` accepts up to 256 candidates and returns the revision, individual outcomes and accepted commands. There is no zero-argument `enabledEvents()` enumerator. For a sequence use `explore`; for a retained alternative use `fork`. A command may start a worker wait. Neither acceptance nor a hypothetical worker result promises a legal final turn. For instance, [Arimaa](../specs/arimaa.md) allows undoing a draft even when `END` is denied. Machine-local `UNDO` is a new command, not a rewrite of evidence or a general runtime rewind.

## Historical business definitions

**Implemented in the Arimaa example, not a kernel date policy.** The [archive router](../examples/arimaa/versions.mjs) selects one of [three pinned rule versions](../specs/arimaa.md#rule-versions) by [end time](../specs/arimaa-history.md#version-selection). Each uses ordinary compilation, the same journal-backed referee, replay and forks. See the [native rules checks](../formal/lean/tests/arimaa.mjs) and [archive checks](../tests/arimaa-history.test.mjs). The cutoff dates are estimates, not proof of the server version of an individual game.

## Limits, evidence and future work

- **Partial:** [proof gates](verification/README.md) cover specific classes and pinned applications. Native speculative request reads are implemented. Specialist proofs require a separate trust review. See [verification support](typescript-engine.md#consumer-inventory-and-support-window).
- **Planned:** [local/host execution reuse](roadmap.md#resident-execution-consolidation), including measuring reuse of derived indexes. See the [bridge baseline](../formal/lean/bench/README.md), [host measurements](../formal/lean/host/bench/RESULTS.md) and [Arimaa workload](../specs/arimaa-history.md). These measure different boundaries.
- **Unsupported:** automatic exhaustive payload synthesis, a universal shortest-path proof from samples, general transactions across external commands, public recovery controls and production worker dispatch. Do not advertise these as existing methods.
