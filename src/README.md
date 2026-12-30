# Local compiler and interpreter

[contract.ts](contract.ts) defines the JSON types for the [statechart contract](../specs/core.md). See the [runnable booking example](../README.md#try-a-booking). Import these TypeScript modules directly; there is no published package.

- [compiler.ts](compiler.ts): `await compile(machine, bindings?)` accepts parsed values, not paths or adapters. Failure returns diagnostics with codes and JSON Pointers, **no definition**. Success returns a definition with a fingerprint, graph, source map, public contract and validated recovery declarations. Omit bindings for charts without workers, like [Order](../examples/order.machine.json).
- [core.ts](core.ts): `initialize(definition, input)` takes a raw input record. `step(definition, snapshot, recorded)` takes the previous settled checkpoint and one envelope. Both return a synchronous decision with an outcome, private snapshot, public projection, ordered intents and trace. Check the outcome: failed or invalid initialization has no checkpoint. A rejected step does not advance the revision.

Treat arguments as immutable. Use trusted definitions and their own snapshots; checking a fingerprint does not authenticate a checkpoint. The projection exposes active paths, tags and the declared view, not pending work or private context. It cannot resume execution.

## Run a private Lean session

In the [pinned shell](../formal/lean/README.md#build-and-check), run these commands from the repository root:

```sh
bun formal/lean/cedar/prepare.mjs
(cd formal/lean && lake build --wfail && lake build reprise --wfail)
bun examples/local.mjs --lean
export VERIFIER_BUILD="$(git rev-parse HEAD):bun$(bun --version):lean$(lean -V)"
bun scripts/verify.mjs --lean --demo order
bun scripts/verify.mjs --lean --require-proof --demo order
bun scripts/verify.mjs --lean --requests --demo booking
bun scripts/verify.mjs --lean --require-proof --requests --demo booking
```

The [typed client](lean.ts) owns one child per callback, not an HTTP server. Use a trusted checkout and executable environment. The [opt-in browser build](../formal/lean/browser/README.md) runs the same session inside the page, without a child. Supply lowered machines and matching bindings, not Cedar source files. Check capabilities before using a new feature. Await **each** operation before the next, including across actors. Subscribe synchronously; an accepted write notifies observers before its promise resolves. Read the initial projection separately. Do not share handles across sessions.

```ts
import { withLean } from './src/lean.ts';
import machine from './examples/medals.machine.json';

await withLean(async client => {
  const original = await client.createActor({ machine, timeline: 'review', input: {} });
  await original.send({ type: 'COUNT', minimum: 2 });
  const saved = await original.export();
  await original.close();
  const reader = await client.importJournal(saved);
  const point = await reader.at(0);
  await reader.replay({ from: point });
  const alternative = await reader.fork(0, 'alternative');
  await alternative.send({ type: 'COUNT', minimum: 3 });
  console.log((await reader.getSnapshot())?.view.total, (await alternative.getSnapshot())?.view.total); // 16 12
});
```

To inspect the engine and test concrete commands without appending, use the existing resident writer before sending anything:

```ts
const description = await client.describe(); // private Lean runtime, not the HTTP host
const names = await original.eventTypes(0);   // ['COUNT']
const check = await original.checkEvents([
  { type: 'COUNT', minimum: 9 },
  { type: 'COUNT', minimum: 2 },
]);
// check.revision === 0; outcomes ['denied', 'accepted']; only the second command is in accepted
```

See [command discovery](../specs/runtime.md#command-discovery) and the [capability registry](../docs/capabilities.md). This is a filter over the provided candidates, not an exhaustive list of possible payloads.

For trusted low-level callers the session also exposes async `compile`, `initialize`, `step` and `batch`. Prefer writers for correlation, replay and forks. Use `actor.eventTypes(revision)` for structural candidates, not authority to send. Call `client.verifyJournal`, `client.searchProperties` and `client.openCounterexample` with the arguments described below. The Lean witness reader has no write methods. Fork before changing input. Keep private errors, snapshots, receipts and archives off the public protocol. See the [compatibility matrix](../docs/typescript-engine.md#consumer-inventory-and-support-window) before moving other consumers.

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

Write rules next to the machine, not inside it. See the [Order](../examples/order.properties.json) and [Booking](../examples/booking.properties.json) companions and the [syntax and results](../specs/verification.md). `verifyJournal` reads a private journal and checks only settled, accepted turns. It does not search other runs or prove a rule.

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

Internal consumers: use [monitorEntries](verification/monitor.ts) on verified entries from genesis, or `startMonitor(program)` then `advanceMonitor(program, before, entry)` for each decision, including initialization. Treat programs and monitor states as immutable. Check results **before** deduplicating. Pair the private snapshot key with `monitorKey(after)` for the same program; that key includes referenced history facts, not positions or counts. The monitor alone does not verify a recording.

## Search for a counterexample

Run the [local CLI](../scripts/verify.mjs) from a clean checkout with Bun 1.4.4. These [examples](../examples/counterexamples.mjs) modify disposable copies only. The two broken demos intentionally exit **1**. Use an unused, private directory; the CLI will not overwrite files.

```sh
export VERIFIER_BUILD="$(git rev-parse HEAD):bun-$(bun --version)"
mkdir -p -m 700 .local
bun scripts/verify.mjs --demo broken-order --witness paid-before-shipping .local/order.json --draft .local/order.draft.json
bun scripts/verify.mjs --demo order
bun scripts/verify.mjs --demo broken-booking --witness reserved-has-id .local/booking.json
bun scripts/verify.mjs --demo booking
```

Moving `DISPATCHED` to `open` lets Order ship without payment at p1/r1. Look for `sampleIndexes: [0]` and `/machine/states/open/on/DISPATCHED`. The unchanged chart refuses that command before payment and ships after payment (one trigger). In broken Booking, `reserve/1.error` reaches `reserved` without an ID at p2/r2. Fork at p1/r1 and simulate success instead. A fork cannot change the chart. Re-run from initialization on the corrected definition.

For your own machine, pass `bun scripts/verify.mjs REQUEST.json` with the same optional outputs. The file contains exactly `{start, companion, search}` as parsed data, **not paths**. For example, assemble it locally in Bun:

```js
import machine from './examples/order.machine.json';
import companion from './examples/order.properties.json';
import { searchProperties } from './src/verification.ts';

const start = { timeline: 'order/check', machine, input: { customerId: 'C7' } };
const search = {
  samples: ['DISPATCHED', 'PAYMENT_RECEIVED', 'CANCEL'].map(type =>
    ({ recorded: { kind: 'event', event: { type } } })),
  maxDepth: 2, maxStates: 16, maxSteps: 48,
};
const request = { start, companion, search };
const report = await searchProperties(start, companion, search, process.env.VERIFIER_BUILD);
```

Supply `start.bindings` for workers. To explore a recorded prefix instead, set `start` to `{archive: await actor.export(), revision: 1, timeline: 'fresh/check'}`. Use a fresh namespace including its `/witness/` descendants. Include the exact worker capture with each reply, as in the Booking demo. See [search options and scope](../specs/verification.md#bounded-search). The private report includes every supplied sample. The CLI prints a JSON summary with the count and digest instead; it excludes raw inputs, captures, receipts, journals and private error details. Even counts and digests can disclose information. Keep sensitive checks local.

Exit **0** means all rules are **Bounded**, **1** means a reproduced violation, **2** means an error (including bad arguments or an unavailable requested witness), and **3** means **Unknown**. Zero triggers do not establish reachability. Never use the default command to satisfy a proof requirement. Use the [opt-in gate](#require-a-kernel-proof) instead.

### Open a private witness

Generate the two `--witness` files [above](#search-for-a-counterexample), run `bun run build` and open `build/examples/inspector.html` locally. Use **Open counterexample** only for trusted files (UTF-8 JSON, up to 2 MiB; see [file limits](../specs/runtime.md#local-inspector)). The inspector replays the whole journal and rechecks the rule. This detects inconsistent evidence, not a replacement by a different valid recording. Nothing is uploaded. Keep files and screen contents private.

1. Choose `.local/order.json`. The inspector focuses **Violated · paid-before-shipping** at p1/r1. The root took `open:on:DISPATCHED:0` at `/machine/states/open/on/DISPATCHED` with no earlier accepted payment. Check **Trace** under **Private inspection**, then **Verify from genesis** (two entries).
2. Choose **Fork before failure · p0/r0** → **Send PAYMENT_RECEIVED** → **Send DISPATCHED**. The sandbox reaches `shipped` at r2. Switch **Timeline** back to the Order evidence: it still ships at r1.
3. Open `.local/booking.json`. At p2/r2 the error handler takes Booking to `reserved` with a null `reservationId` in **Private snapshot**. Choose **Fork before failure · p1/r1**. Enter `fake-R` in both reservation fields and choose **Simulate success**. Inspect the new ID and receipt, then switch back to the Booking evidence to see the original error.
4. For a longer recording, compare **Head** and **Cursor**. Browse other attempts, then use **Go to first failure**. The fork starts at the preceding accepted position, not a later refusal with the same revision. A violation at initialization has no earlier checkpoint. Forks try inputs, not fixes: they keep the file's definition and do not inherit its verdict. Reload to discard all timelines before opening another file with the same timeline ID.

For a programmatic handoff, import [openCounterexample](verification/counterexample.ts) from [verification.ts](verification.ts) in Bun or a browser. Pass parsed trusted local data from the CLI's witness file or a violated search result's `counterexample`. Limit file size before parsing. Reject errors; never fall back to displaying unverified metadata.

```js
import { openCounterexample } from './src/verification.ts';
const parsed = await Bun.file('.local/order.json').json();
const { actor, rule, previous, draft, omittedPositions } = await openCounterexample(parsed);
const failure = rule.firstFailure;
const entry = actor.inspect().entries[failure.position];
if (previous) {
  const alternative = actor.fork(previous.revision, 'local/pay-first');
  alternative.send({ type: 'PAYMENT_RECEIVED' });
  alternative.send({ type: 'DISPATCHED' });
}
```

Treat the returned actor as read-only even with sandbox lineage. Select by **position** and fork by **revision**. The [private handoff contract](../specs/verification.md#replay-and-private-handoff) maps root `take` items in `entry.decision.trace` to `failure.transitions` in order.

`--draft` writes the same `draft`: an incomplete, private [case](../specs/core.md#language-neutral-cases) through the failure. Review `omittedPositions` for local-only refusals. Replace the broken source with the intended fix, redact sensitive values, and add independent `compile` and per-turn `expect` entries, including `/outcome` and `/intents`. Test a positive path too, as in [Order shipping](../tests/cases/order-ship.case.json). Do not check the private files into source control.

## Check required worker IDs

Use `--requests` to infer a separate obligation for every required `id` request field on a root invocation. You need no property file. With the same `VERIFIER_BUILD` as above:

```sh
bun scripts/verify.mjs --requests --demo booking
bun scripts/verify.mjs --requests --demo broken-booking
bun scripts/verify.mjs --requests --demo cleared-booking
```

For the native path, [build the Lean session](#run-a-private-lean-session) and put `--lean` first. In that callback use `await client.searchRequests(start, search, verifierBuild)` or `await actor.reads()` for private ordered reads from genesis, one array per journal entry. The latter returns worker and field identifiers and fault classifications, not evaluated values. It includes speculative reads from failed turns. Neither call dispatches workers. For a native read witness use `await client.importJournal(archive)`, then `await actor.reads()` on that handle.

For your own chart pass `--requests REQUEST.json`. Supply `{start, search}` as in [bounded search](#search-for-a-counterexample); include `companion` only if you want those checks too. The demos include the Booking companion and add a `CONFIRM` sample. Look in `requests.results` for `/machine/states/notifying/invoke/input/reservationId`. `binding` points to the required schema. `triggers` counts actual reads, not requests sent. No service runs.

- **Original:** `reserve` success supplies an ID from `/bindings/workers/inventory.reserve@1/result/reservationId`. The `onDone` assignment stores it. `CONFIRM` does not overwrite it. A mail error preserves it on the way back to `reserved`. `derivation.writes` lists structural candidates, not executed writes. An `assignment` points to a field or a `mutate` operation. `firstFailure.route` follows trace order: selection comes before exits, even though transition actions run after exits. Lifecycle rows use `action` with `transition: null`, including at initialization. These partial explanations do not expand selectors or establish provenance. Only the proof below verifies preservation across all attempts. The [admission case](../tests/cases/booking-admission.case.json) also exercises a real captured request.
- **Broken** (exit 1): `results` reports the settled violation at p2/r2. The request report finds a separate failure at p3/r2. `firstFailure.route` shows that the reservation error went to `reserved` without assigning the ID. Reading that null value during `CONFIRM` fails with `type`. No intent is published.
- **Cleared** (exit 1): p2 has the ID. The p3 transition clears it before the read, then rolls back. No settled violation was observed. The proof checker conservatively propagates the speculative null through the retry edge, so the state proof is **Unknown**, not **Violated**.

To inspect the failed attempt locally, append `--witness /machine/states/notifying/invoke/input/reservationId .local/read.json` to the broken demo. Use `await importJournal(await Bun.file('.local/read.json').json())` from [runtime.ts](runtime.ts) and inspect `entries[3]` on its `inspect()` result. This is a **private archive**, not a companion counterexample for the inspector or `--draft`. Reserve fresh timeline names under `/read/` as well as `/witness/`. See the [read contract](../specs/verification.md#required-request-reads).

## Require a kernel proof

Use a clean, trusted checkout and the [pinned Lean shell](../formal/lean/README.md#build-and-check). From the repository root, try both Order rules without writing Lean:

```sh
export VERIFIER_BUILD="$(git rev-parse HEAD):bun-$(bun --version)"
nix develop --no-update-lock-file --command bun scripts/verify.mjs --require-proof --demo order
nix develop --no-update-lock-file --command bun scripts/verify.mjs --require-proof --requests --demo booking
```

For Order expect two **Proved** results. The proof domain is every finite [Lean kernel history](../formal/lean/Verification.md) from any accepted initialization, not the bounded samples. The separate search saw one shipping trigger and zero cancellation-history triggers. Neither proof establishes reachability. Keep a positive regression like [Order shipping](../tests/cases/order-ship.case.json). Try `--demo broken-order` instead: the first rule is **Violated** at p1/r1 (exit 1). Add the same optional `--witness` output as for bounded search.

For Booking expect one **Proved** state rule and five **Proved** read obligations, each with its own specialization. Reads include failed initialization and attempts from every reachable snapshot. This does not prove that a request contains the *right* ID, that a reservation exists, or that mail arrives. See [valid versus correct IDs](../docs/verification/README.md#valid-id-or-correct-id) for the separate, isolated specialist example. To check just the inferred obligations, pass `--require-proof --requests REQUEST.json` without a companion. An empty set of inferred reads cannot satisfy this gate.

For **proof-required CI**, pass your own [request](#search-for-a-counterexample) with a reviewed machine, bindings and complete companion. Use parsed JSON data, not paths to individual files. For example, save the `request` above with `writeFileSync('REQUEST.json', JSON.stringify(request), { flag: 'wx', mode: 0o600 })` from `node:fs`. Set the trusted build ID as above. Make this command a required step:

```sh
nix develop --no-update-lock-file --command bun scripts/verify.mjs --require-proof REQUEST.json
```

Only exit **0** passes: every supplied rule has a fresh Lean-checked application and transitive axiom audit. Pin which companion CI requires; a green result for a different rule set is irrelevant. Never consume an earlier report as proof. Keep `VERIFIER_BUILD` nonsecret. The summary exposes identifiers, pointers, counts and digests, but not raw values, samples, Lean logs or proof source. Keep sensitive runs local. Do not run untrusted code, build scripts or proof packages in this workflow.

- [Inductive proofs](../formal/lean/Invariants.md): required ID reads and `stateIn` implying `not` of `eq` between a context field and null. Flat single-root charts only, with unguarded plain edges, at most one singleton patch per transition and isolated worker waits with success and error handlers. No nested states, entry or exit actions, internal events, history, timers or children. Insufficient facts after 32 proposal passes cannot earn a proof.
- [Static proofs](../formal/lean/Static.md#semantics-and-eligibility): one root, ordinary and compound states, top-level finals, unconditional exact event handlers with plain targets (including aliases and inheritance). Combine `stateIn`, `previouslyIn`, `previouslyAccepted` and booleans. Guards, actions, workers, timers, parallelism, data comparisons and other unsupported constructs cannot earn a static proof.
- `evidence`, `searchStatus`, `observations` and `triggers` describe **only** bounded testing by the selected kernel. `proofEvidence` and each `proof` identify the [checked application](../specs/verification.md#local-proof-required-gate). The theorem does not certify TypeScript, compiler correctness, successful sample initialization or external effects.
- Exit **1** requires a replayed violation. Exit **3** means incomplete proof: unsupported input, no proposal within 32 points, open obligations or resource limit. Try a smaller chart or reproduce a suspected failure with more samples; more samples cannot prove a rule. Exit **2** means an error, including absent tools, invalid requests or proof/replay contradictions. See the [driver and limits](../formal/lean/Static.md#local-driver-and-limits).

## Inspect a timeline

Follow the [build and walkthrough](../README.md#open-the-local-inspector). The [browser entry](../examples/inspector.ts) compiles [the same scripted examples](../examples/histories.ts) used by the CLI, plus the [Proof tree](../examples/proof.machine.json) and [binding schemas](../examples/proof.bindings.json).

- [Inspector model](inspector/model.ts): keep one writer per timeline. Read the head from `getSnapshot()`, attempts from `inspect()` and accepted checkpoints from `at(r)`. The cursor selects a **position**, not a revision. Refresh after every attempt, not just accepted subscriptions. Use the pinned child graph under the parent definition's slot and check the incarnation's fingerprint.
- [DOM view](inspector/view.ts): the expandable state tree and transition list come from `definition.graph`; highlights use the decision trace, not another interpreter. Forms use public event and pending-worker schemas. Commands call `send`; simulated results use current sandbox references only. The virtual clock advances separately. There is no worker, state editor, storage or hosted connection.
- [Model checks](../tests/inspector.test.mjs) and [renderer checks](../tests/inspector-view.test.mjs) exercise real local timelines, form handlers and text-only output. The DOM recorder does not test browser layout, assistive technology or native keyboard behavior.

For the [headless browser check](../scripts/check-inspector.py), follow the [offline Chromium runbook](../docs/verification/chromium.md) with a positive sandbox preflight. The default command below tests the classic page. Use `--lean` before the executable path to require the separate Lean page after `bun run build:lean`. It runs the README walkthrough, generates disposable witnesses in a private temporary directory, opens them through the native file input, and checks replay, both forks, error handling, keyboard focus, labels, reduced motion and a narrow viewport. It uses a fresh profile and debugger pipes, not a server or a running host.

```sh
VERIFIER_BUILD="$(git rev-parse HEAD):bun-$(bun --version)" python3 scripts/check-inspector.py /path/to/chromium
```

## Tested scope and next steps

The [Bun runner](../tests/conformance.test.mjs) checks the authored [cases](../tests/cases) and compares full decisions after JSON round trips and source key reordering. This tests deterministic local execution, not durable replay.

[Purity checks](../tests/purity.test.mjs) scan the compiler/interpreter dependency graph and trap selected ambient APIs during actual decisions. [Runtime tests](../tests/runtime-tree.test.mjs) also trap service, network, clock and other accesses during synchronous history, fork and exploration scenarios. These are regression tests, not a security sandbox or a proof for arbitrary code.

## Connect to a shared root

Use the [remote TypeScript client](remote/README.md) for [v1 commands, queries and subscriptions](../specs/protocol.md) against the [native Lean host](../formal/lean/host/README.md). Its optional Bun SQLite cache stores applied public views and cursors, not checkpoints or command authority. The [remote browser page](remote/README.md#browser-reads) supports read-only HTTPS requests. Neither adds network access to the offline inspector or dispatch to the local runtime.

The [simulated Booking recovery demo](remote/README.md#simulated-booking-recovery) uses public progress only. Production recovery remains [roadmap work](../docs/roadmap.md). Keep XState comparisons in `research/`, outside the core dependency graph.
