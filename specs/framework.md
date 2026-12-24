# A rewindable, shared statechart framework

**Design proposal · local execution and milestone 3 hosting implemented.** [Repository guide](../README.md) · [XState research and runnable probe](../research/XSTATE.md) · [Example machine](../examples/booking.machine.json) · [Client and host protocol](protocol.md) · [Local inspector](../README.md#open-the-local-inspector)

Write one deterministic machine file. Run it locally without a server, host many instances of it, or step through any recorded run without touching a service. A browser, a phone and the operator console can all follow the same instance. Only its host commits changes.

Two design decisions shape this proposal:

- **Independent format and interpreter.** Keep XState's mental model, not its package API. No XState runtime dependency. Use XState as a reference for behavior tests, with intentional differences documented.
- **The machine author defines what undo means.** An inventory reservation can be released. A sent confirmation can be corrected, not erased. A person who has entered a venue cannot be made to have never entered. These are three different outcomes and the API must say which happened.

Every machine uses `format: "statechart/1"`. `/1` is the JSON format version. A simple chart is an actor tree with just a root. Adding parallel regions, children or delays does not change the format or API. `version` identifies a business definition such as Order 2, not an interpreter release. See the [core](core.md), [tree semantics](extended.md) and [local journal](runtime.md) contracts. The offline inspector can reproduce revisions 0–4 below with simulated receipts, verify replay and fork. The [native host](../formal/lean/host/README.md) also runs that booking with simulated workers and shared clients. The [local recovery demo](../src/remote/README.md#simulated-booking-recovery) uses that host and its paired simulator. Production rewind, the proposed SDK and the combined operations console remain future work.

## Start with one booking

An operator finds `booking/b42` among bookings for tonight's show. A customer has just realized they chose the wrong seat. Both people see the same confirmed booking.

| Revision | Committed input | Settled state | Work requested by this decision |
| --- | --- | --- | --- |
| 0 | Created for show S9 | `draft` | — |
| 1 | Customer: `RESERVE {seatId: "A1"}` | `reserving` | Reserve A1 |
| 2 | Inventory: success, reservation R7 | `reserved` | — |
| 3 | Customer: `CONFIRM` | `notifying` | Send confirmation |
| 4 | Mail: success, message M8 | `confirmed` | — |

The operator can **inspect 1** and see the pending invocation, **replay through 4** using the two receipts, or **fork 0** and try A2 with fake inventory. None changes what the customer sees. None sends email.

**Simulated live recovery:** the private test operator previews **rewind 4 → 0**. The plan says: release R7, then send a correction referencing M8, then return to `draft`. If approved against the same head and evidence, the desk sees `recovering` at 5, the release at 6, the correction at 7 and `draft` at **8** in epoch 2. A disconnected phone catches up through the same [public progress](protocol.md#booking-recovery-progress). The separate remote inspector can read the latest authorized projection, never the private journal. The original messages and all eight changes are still accounted for. The result is **remedied**, not “the email never happened.”

If the gate instead admits the customer at revision 6 on the original path, that admission is a **boundary**. A preview targeting 0 shows the boundary and offers no destructive steps. Nothing is released just because the planner found a remedy for an earlier effect. A historical fork remains available.

## 1. The machine file is the product

The canonical artifact is a reviewable `*.machine.json` document with a versioned format. [The full booking file](../examples/booking.machine.json) is the proposed notation, not JSON accepted by XState. A typed builder can emit the same format for people who prefer TypeScript. Pick one authored source per machine; don't maintain two competing graphs. The visualizer, interpreter, schema generator and test explorer consume the same compiled definition.

```json
{
  "reserving": {
    "tags": ["busy"],
    "invoke": {
      "id": "reserve",
      "src": "inventory.reserve@1",
      "input": { "showId": "$input.showId", "seatId": "$context.seatId" },
      "onDone": { "target": "reserved", "assign": { "reservationId": "$result.reservationId" } },
      "onError": { "target": "draft", "assign": { "seatId": null } }
    }
  }
}
```

- **Definition:** stable node and transition IDs, descriptions and tags; explicit targets, typed input, context, events, output, optional state-local input, child logic, delays, recovery policy and public views. In the sketch, `id` is a nonempty string, `?` allows null, `$context.x` is a field reference, and `$$` escapes a literal dollar. Bindings declare typed request, result, error and receipt schemas. A failure branch means *confirmed no change*, not an ambiguous timeout.
- **Pure decisions:** immutable assignments, parameterized guards (`and`, `or`, `not`, `stateIn`), named predicates/transforms, selectors and delays compile to a small, total expression language. For example `{"gte":["$context.available","$event.quantity"]}`. Specify numeric bounds, missing vs null, string comparisons, iteration order, and limits. Avoid dynamic evaluation, implicit time, random IDs, captured mutable variables and I/O. Named helpers expand to the same expressions. No escape to arbitrary code in durable transitions. This costs some flexibility and buys reliable inspection and replay.
- **Implementations:** `setup` binds typed contracts, `provide` supplies real, fake or recorded adapters at the edge. A separate worker implements `inventory.reserve@1` and its remedy `inventory.release@1`. Their code, credentials, retries, database and transport do not belong in the chart. Replacing pure behavior creates a new definition. Swapping a compatible adapter never changes old receipts.
- **Compiler:** resolve references and schemas, check state configurations, ordered branches, target sets, event visibility, effect coverage, remedy dependencies and eligible landing states. Reject missing policies, impossible target configurations, unbounded unconditional cycles we can prove, and incomplete graph exports. Order is stored explicitly, never inferred from JSON object key order. Output a content-addressed definition, source map, graph, public contract and test fixtures. The client gets only the allowed subset.

Keep the common surface small: `createMachine`, `createActor`, `start`, `stop`, `send`, `subscribe`, `select`, `getSnapshot`, `matches`, `hasTag`, `can`/`check`, `waitFor`, `ask` and `inspect`. An actor ref encapsulates state. A remote ref additionally has connection status and asynchronous receipts. Disconnecting a client must never stop a hosted actor.

## 2. One deterministic interpreter

```text
initialize(definition, recordedInput) → snapshot + ordered intents + trace
step(definition, snapshot, recordedInput) → snapshot + ordered intents + trace
```

The interpreter has **no capability to execute an intent**. The local runtime, durable host, debugger, test runner and replay verifier call the same functions. A host decides whether to execute new work; replay cannot accidentally do it.

1. **Select.** Start at each active leaf, then search ancestors. Prefer exact events, then specific wildcards, then `*`. Take the first passing guarded alternative. Explicit denial stops fallback. Deduplicate shared candidates. Nonconflicting parallel transitions can co-exist; overlapping exit sets prefer the deeper source, then explicit region/transition order. Guards read the same pre-step state. Reject ambiguous parallel writes at compile time unless an explicit merge rule exists.
2. **Apply.** Exit inside out, run transition actions, enter outside in. Apply assignments in order. Targetless changes preserve children; deliberate re-entry restarts the relevant lifetimes. Support compound, parallel, final, shallow/deep history, entry/exit, `always`, delayed and completion transitions. A final child completes its region; all regions must finish to complete a parallel parent. History is a re-entry instruction, not time travel.
3. **Settle.** Prefer enabled eventless transitions, then drain raised and completion events FIFO, repeating to stability before the next external message. Each internal transition is a *microstep*. A complete reaction is a *macrostep*. Bound both microsteps and message cascades. Exhaustion fails the decision atomically and surfaces a trace; never publish a partial state or dispatch its intents.
4. **Compose.** `invoke` owns a child for a state's lifetime; `spawn` owns a dynamic child until it completes, is stopped or loses its parent. `raise` is internal, `sendTo` addresses a mailbox, `emit` notifies observers, `ask` correlates a reply. Timers carry occurrence IDs; child refs carry incarnations. Stopping cancels future delivery, not past effects. Promise, callback and stream adapters report outcomes as recorded inputs. Delivery-critical notifications use durable sends, not observational `emit`.
5. **Commit at a stable boundary.** One hosted root and its owned children form the first consistency unit. Drain immediate in-tree messages deterministically between child macrosteps; publish one revision for the settled tree. Keep the trace of each actor's microsteps for inspection. A separately hosted root gets its own ordering, never an implicit shared transaction. Bound tree size and work per turn.

An actor snapshot needs more than `value` and `context`: include status, input/output/error, active paths, history memory, state input, child topology and generations, registry, logical clock, pending timers, messages, effect correlations and allocation counters. The public snapshot is a projection, **not** this private checkpoint.

## 3. Time travel without lying about the world

| Operation | Meaning | Real I/O? |
| --- | --- | --- |
| `at(revision)` | Read the settled tree at a retained revision. Trace individual microsteps, but don't resume from half a transition. | No service calls |
| `replay(from, to)` | Fold recorded inputs under their original definitions and compare state and ordered intent fingerprints at each commit. | No service calls |
| `fork(revision)` | Isolated timeline, virtual clock, private IDs, scripted or manual outcomes. Divergent requests never borrow unrelated old results. | No production capabilities |
| `planRewind(target)` | Compute the consequences, residual facts, approvals, uncertainties and safe boundaries at a specific head. | Read-only |
| `applyRewind(plan)` | Start a durable recovery workflow, then append a new live revision on success. | Only authorized recovery work |

**The journal records causes, not just clicks.** Persist initialization, ordered external commands and relevant verified claims, exact external results/errors, operator decisions, message deliveries from other roots, time advances, cancellations, migrations and recovery facts. Record nondeterministic values at ingress. Timers have absolute deadlines and unique occurrences; the scheduler wakes sleeping roots. Advance logical time monotonically, processing due timers by deadline and insertion order before a command at the same instant. Replay the recorded advances, not fresh wall time. Do not feed deterministic raised events or local child messages in a second time.

**Checkpoints accelerate, the journal explains.** Persist the full latest tree and periodic historical checkpoints. Seek from the nearest compatible earlier checkpoint, or genesis for full verification. Pin definition, expression semantics, child definitions and recovery contract versions. Record migrations as explicit transformations with before/after fingerprints, keep old artifacts, and stop at the first divergence with the input and differing intent. Do not silently replay old history through new code. A redacted or expired interval must be labeled unavailable for exact replay; don't pretend retention and deletion policies are free.

**Effect records are first-class.** Each external action, invocation, emitted integration event or independent-root send needs a declared policy. The framework also tracks built-in child and timer lifetimes. Store the immutable request, owner incarnation, causal dependencies, attempt history, outcome, provider receipt and adapter version. An effect ID is derived from root, execution epoch, originating revision, actor path and ordinal. Transport retries reuse it. A correction or release gets its own stable key linked to the original, never one key per attempt.

| Policy | Example | What the planner does |
| --- | --- | --- |
| Read only | Fetch availability | Reuse recorded result; no remedy. |
| Cancel pending | Timer, subscription, in-flight call | Withdraw unsent work; request cancellation or reconcile if already dispatched. Classify completed work separately. |
| Compensate | `inventory.release(reservationId)` | Restore the declared business invariant and retain its receipt. |
| Remedy | `mail.correct(inReplyTo)` | Perform the explicit substitute and show what remains true. |
| Boundary | Gate admitted someone | Stop before crossing; propose the nearest eligible point on this side or refuse. |
| Manual | Provider cannot confirm outcome | Pause for an authorized decision with evidence, never silently assume success. |

**Where does the rollback function live?** Alongside the forward worker, not inside the deterministic transition. The machine names the policy; a worker provides the functions. Both operations use the same durable invocation machinery. For example, in illustrative TypeScript:

```ts
provide({
  'inventory.reserve@1': {
    async run({ input, key, signal }) {
      const { id } = await seats.reserve(input, { idempotencyKey: key, signal });
      return { result: { reservationId: id }, receipt: { reservationId: id } };
    },
    reconcile: ({ key }) => seats.lookupRequest(key)
  },
  'inventory.release@1': {
    run: ({ input, key }) => seats.release(input.reservationId, { idempotencyKey: key }),
    reconcile: ({ key }) => seats.lookupRequest(key)
  }
});
```

The chart's `reserve` policy maps `$receipt.reservationId` to release input. A cancellation signal asks local work to stop; it is not a release receipt. For a service without idempotency or lookup, an uncertain outcome must pause for review. Local UI effects such as focusing a field stay in a client-local machine. They are not replayed on a subscriber's reconnect.

### Live rewind is itself a state machine

The [private Booking rewind](recovery.md) implements planning, durable acceptance, simulated remedies and verified resume for one pinned booking. It exposes no public control. The local operator fixture runs only on a stopped disposable pair. The example keeps its prior history for worker-free verification; clients cannot request that replay.

`preview → authorized → fenced → reconciling → remedying → verifying → resumed` with `blocked`, `retrying` and `needsReview` branches. Record boundaries in the same host journal. The remote inspector shows public progress, not the plan or worker evidence. Recovery actions are recorded as durable facts, not recursively undone by the next rewind.

1. **Plan before modifying.** Check the requested historical configuration against declared landing rules. Walk the effect ledger and downstream dependencies, including work requested *before* the target but completed *after* it. Account for later edits by other users. Show affected people, exact work, residuals and boundaries. No partial execution of a blocked plan. Offer a different safe target only for explicit confirmation.
2. **Fence and reconcile.** Bind approval to root, head, epoch, policy version, plan fingerprint and expiry. Expiry gates acceptance only; the same accepted run survives restart. Atomically recheck authority and head, fence ordinary writes and pause normal dispatch. Drain or reconcile outstanding calls. If forward evidence changes, stop further destructive work. A stale preview needs a fresh one; after acceptance the local demo stays fenced for review. Buffer external facts durably while fenced; never discard a late success just because it is stale for the chart.
3. **Run the remedy dependency graph.** Default to reverse causal order, but let explicit business prerequisites override it. Here release must succeed *before* the correction claims the booking is canceled. Persist each outcome. If mail fails after release, show `needsReview` or retry only mail; do not release again, show a clean draft, or reopen writes as if nothing happened. No automatic distributed rollback: each root owns its decisions; another root needs its own approved compensating protocol, otherwise it is a boundary.
4. **Resume deliberately.** Verify postconditions and buffered facts. Append the new business configuration, original target reference, residual facts and fresh epoch. Do not run historical entry actions again, resurrect completed calls, rewind the host clock or erase earlier revisions. Require explicit rebind/remaining-time rules for pending resources; initially permit only quiescent declared landing states. Reconcile buffered deliveries against the new epoch. A prior recovery is a boundary unless the machine explicitly models another remedy. Redo in a sandbox is playback; a new live purchase is a new command.

## 4. Hosted actors and clients

[Protocol v1](protocol.md) runs on one Lean process with SQLite. Cold roots remain searchable and resume on commands, deliveries or timers. The [Bun client](../src/remote/README.md) supports create, send, get, find, subscribe and watch. The generated interfaces and rewind controls below are proposals, not that client's API.

```ts
// Proposed SDK, not executable XState code. The connection supplies the tenant.
const queue = client.actors.watch({ machine: 'booking', showId: 'S9', tag: 'awaiting-entry' });
const booking = await client.actors.connect('booking/b42');
const stop = booking.select(s => s.value).subscribe(render);
const plan = await booking.planRewind({ to: '0', expectedRevision: '4' });
// An authorized operator reviews the exact plan before explicitly applying it.
```

### Each machine is a queryable collection

One [Order machine](../examples/order.machine.json) describes the lifecycle of a sales order. Each hosted instance represents one order. The generated `Order` descriptor selects the **whole family**, not just the latest deployed definition. There's no need to know actor IDs or maintain a separate list of sales orders.

```ts
const orders = client.actors.of(Order);
const all = await orders.find();                                      // first page, all versions
const open = orders.watch({ tag: 'open' });                           // live across versions
const v2 = await orders.find({ version: '2', state: 'open' });         // includes nested states
const ready = await orders.find({ state: 'open.readyToShip', customerId: 'C7' });
const first = ready.items[0];
if (first) await orders.connect(first.ref);
```

Use **state** for a particular part of the chart and **tag** for a business category. In v2, the parent `open` has the tag `open`, so both `open.awaitingPayment` and `open.readyToShip` qualify. A v1 order in a flat `pending` state with the same tag also qualifies for the live query. Shipping or cancellation removes the order from that query, not from the collection. Sleeping orders remain discoverable. See [query semantics and wire examples](protocol.md#machine-scoped-queries).

## 5. One inspector for development and operations

This is a design goal. Today the [offline inspector](../README.md#open-the-local-inspector) handles local timelines and simulation. The separate [remote page](../src/remote/README.md#browser-reads) reads authorized public snapshots on request, not private history.

- **Explorer:** select a machine (e.g. Order), then filter its instances by state, tag, definition version and indexed fields. Save “Open orders” as a live query or open an instance by reference. See state, tags, revision, connection status, pending work, errors and sleeping actors. Follow parent/child and cross-root causal links subject to permission.
- **Chart:** render the pinned definition, not a reconstructed guess. Highlight active nested/parallel regions, selected edges, guard outcomes, lifetimes, timers and effect IDs. Explain why an event was denied. Provide a keyboard-accessible event list and state tree alongside the graph.
- **Timeline:** scrub read-only history while the live head continues. Compare context and effects, expand microsteps and jump from a receipt to the decision that requested it. Fork a failing trace into a reproducible test with input redaction.
- **Controls:** local simulation has virtual time and mock outcomes; a sandbox cannot reach production workers. Live starts read-only. An authorized user can submit schema-checked business events through the ordinary command endpoint. Recovery is a separate preview/approval flow. No raw state editing, forged completions or `goto` on a live root.

See the [implementation roadmap and exit tests](../docs/roadmap.md) for the first end-to-end demo.
