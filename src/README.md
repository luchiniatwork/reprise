# Local compiler and interpreter

[contract.ts](contract.ts) defines the JSON types for the [statechart contract](../specs/core.md). See the [runnable booking example](../README.md#try-a-booking). Import these TypeScript modules directly; there is no published package.

- [compiler.ts](compiler.ts): `await compile(machine, bindings?)` accepts parsed values, not paths or adapters. Failure returns diagnostics with codes and JSON Pointers, **no definition**. Success returns a definition with a fingerprint, graph, source map, public contract and validated recovery declarations. Omit bindings for charts without workers, like [Order](../examples/order.machine.json).
- [core.ts](core.ts): `initialize(definition, input)` takes a raw input record. `step(definition, snapshot, recorded)` takes the previous settled checkpoint and one envelope. Both return a synchronous decision with an outcome, private snapshot, public projection, ordered intents and trace. Check the outcome: failed or invalid initialization has no checkpoint. A rejected step does not advance the revision.

Treat arguments as immutable. Use trusted definitions and their own snapshots; checking a fingerprint does not authenticate a checkpoint. The projection exposes active paths, tags and the declared view, not pending work or private context. It cannot resume execution.

## Actors and virtual time

Every machine uses `format: "statechart/1"` and the same entry points. A machine’s business `version` never selects semantics. For example, use the [parallel chart](../specs/extended.md#source-and-graph) to finish both regions at tick 5:

```ts
import { compile } from './src/compiler.ts';
import { initialize, step } from './src/core.ts';

const result = await compile(machine);
if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
const start = initialize(result.definition, {});
if (start.outcome !== 'accepted') throw new Error(start.outcome);
const end = step(result.definition, start.snapshot, { kind: 'advance', to: 5 });
console.log(end.projection?.value); // ['finished']
```

All snapshots contain `actors[0]` (root), other actors by incarnation, `timers`, counters and virtual `time`. Each actor has ordered active leaves and an array of pending workers. Record separate advances before commands at a tick. Only trusted code should wrap an event or worker envelope as `{kind:'deliver', actor:childIncarnation, recorded:envelope}`. Do not journal deterministic in-tree messages or timer firings as additional ingress. Pin inline child definitions with their owner. Local counters are not cross-timeline IDs.

## Commands and outcomes

Wrap public commands as `{ kind: 'event', event: command }`. Never accept the outer envelope from a public caller. A trusted source supplies invocation outcomes with the pending `id` and `generation`: `done` includes `result` and `receipt`, `error` means **confirmed no change**, and `unknown` leaves work pending. A timeout alone is not an error result.

An `invoke` intent captures a request; `stop` ends the local lifetime, not the effect. The core has no dispatch capability. It does not execute workers, schedule retries, apply recovery policies or persist history.

## Record and branch locally

Import `createActor`, `importJournal` and `Divergence` from [runtime.ts](runtime.ts). See the [local journal contract](../specs/runtime.md) for separate public and trusted ingress, checkpoint verification, sandbox identity and bounded exploration. Run `bun examples/local.mjs` for a [booking and Order demo](../examples/local.mjs). The journal is private, in memory and exportable as JSON; recording or branching never dispatches an intent.

## Check a recorded run

Write rules next to the machine, not inside it. See the [Order](../examples/order.properties.json) and [Booking](../examples/booking.properties.json) companions and the [syntax and results](../specs/verification.md). The verifier reads a private journal and checks only settled, accepted turns. It does not search other runs or prove a rule.

Try this from a clean checkout with Bun 1.4.4. Use the actual build identity for your code and toolchain; the verifier records what you supply.

```sh
BUILD="$(git rev-parse HEAD):bun-$(bun --version)" bun - <<'JS'
import machine from './examples/order.machine.json';
import companion from './examples/order.properties.json';
import { createActor } from './src/runtime.ts';
import { verifyJournal } from './src/verification.ts';

const actor = await createActor({ machine, timeline: 'order/o1', input: { customerId: 'C7' } });
actor.send({ type: 'DISPATCHED' }); // unhandled at p1/r0
actor.send({ type: 'PAYMENT_RECEIVED' });
actor.send({ type: 'DISPATCHED' });
const archive = await actor.export();
const report = await verifyJournal(archive, companion, process.env.BUILD);
if (!report.ok) throw new Error(JSON.stringify(report.diagnostics));
for (const rule of report.results) {
  console.log(rule.id, rule.status, rule.observations, rule.triggers, rule.firstFailure);
}
JS
```

Expect `paid-before-shipping Bounded 3 1 null`. The rejected dispatch occupies a position but adds no observation. The cancellation rule has zero triggers. To check a sandbox, pass its own export: the verifier rebuilds history from its retained prefix. To validate rules without running a journal, call `await compileProperties(definition, companion)` with a trusted compiler result.

`ok` distinguishes valid rules from diagnostics, **not** passing from failing rules. Read each status. For a violation, inspect `archive.entries[rule.firstFailure.position].cause` locally. The assertion pointer refers to the companion; state and transition pointers refer to the authored machine. A damaged archive throws instead of reporting a result. Never publish the archive, errors or private checks as a public view.

Internal consumers: use [monitorEntries](verification/monitor.ts) on verified entries from genesis, or `startMonitor(program)` then `advanceMonitor(program, before, entry)` for each decision, including initialization. Treat programs and monitor states as immutable. Check results **before** deduplicating. Pair the private snapshot key with `monitorKey(after)` for the same program; that key includes referenced history facts, not positions or counts. Only [verifyJournal](verification.ts) checks the recording itself.

## Inspect a timeline

Follow the [build and walkthrough](../README.md#open-the-local-inspector). The [browser entry](../examples/inspector.ts) compiles [the same scripted examples](../examples/histories.ts) used by the CLI, plus the [Proof tree](../examples/proof.machine.json) and [binding schemas](../examples/proof.bindings.json).

- [Inspector model](inspector/model.ts): keep one writer per timeline. Read the head from `getSnapshot()`, attempts from `inspect()` and accepted checkpoints from `at(r)`. The cursor selects a **position**, not a revision. Refresh after every attempt, not just accepted subscriptions. Use the pinned child graph under the parent definition's slot and check the incarnation's fingerprint.
- [DOM view](inspector/view.ts): the expandable state tree and transition list come from `definition.graph`; highlights use the decision trace, not another interpreter. Forms use public event and pending-worker schemas. Commands call `send`; simulated results use current sandbox references only. The virtual clock advances separately. There is no worker, state editor, storage or hosted connection.
- [Model checks](../tests/inspector.test.mjs) and [renderer checks](../tests/inspector-view.test.mjs) exercise real local timelines, form handlers and text-only output. The DOM recorder does not test browser layout, assistive technology or native keyboard behavior.

## Tested scope and next steps

The [Bun runner](../tests/conformance.test.mjs) checks the authored [cases](../tests/cases) and compares full decisions after JSON round trips and source key reordering. This tests deterministic local execution, not durable replay.

[Purity checks](../tests/purity.test.mjs) scan the compiler/interpreter dependency graph and trap selected ambient APIs during actual decisions. [Runtime tests](../tests/runtime-tree.test.mjs) also trap service, network, clock and other accesses during synchronous history, fork and exploration scenarios. These are regression tests, not a security sandbox or a proof for arbitrary code.

## Connect to a shared root

Use the [remote TypeScript client](remote/README.md) for [v1 commands, queries and subscriptions](../specs/protocol.md) against the [native Lean host](../formal/lean/host/README.md). Its optional Bun SQLite cache stores applied public views and cursors, not checkpoints or command authority. The [remote browser page](remote/README.md#browser-reads) supports read-only HTTPS requests. Neither adds network access to the offline inspector or dispatch to the local runtime.

Production providers and live rewind remain [roadmap work](../docs/roadmap.md). Keep XState comparisons in `research/`, outside the core dependency graph.
