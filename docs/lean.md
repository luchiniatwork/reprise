# Lean verification plan

**Local implementation available.** The [Lean 4 kernel](../formal/lean/README.md) compiles and runs the same `statechart/1` definitions as TypeScript. The [Lean journal](../formal/lean/Runtime.md) supports replay, archives, forks and bounded exploration. The [actor protocol](../specs/protocol.md) and live recovery remain proposals.

Run `nix develop --command bash formal/lean/check.sh` from the repository root. This builds the native executable, checks proofs and their axiom dependencies, and compares implementations. See the [paired benchmarks](../formal/lean/bench/README.md) for separate kernel, replay and host timings.

- **Proved:** the [decision rules](../formal/lean/KernelProofs.md) determine a unique complete result given their lower-level operations. They cover worker correlation, rollback and revision safety. The [recovery order](../formal/lean/Reprise/Compiler/Policies.lean) includes each non-boundary once, after its prerequisites.
- **Proved under recording and checkpoint assumptions:** [replay from a checked boundary](../formal/lean/Evolution.md) preserves the complete suffix, including refused attempts. Forks reject source-timeline references. The clock proof refines bounded advancement, not all timer scheduling.
- **Tested, not proved:** agreement with TypeScript, JSON parsing and archive exchange. The proofs do not cover every microstep, the entire compiler, native code generation or external services.

Target server-side execution first. Keep Lean's native interface private behind a versioned Reprise boundary. Remote clients exchange commands, receipts and authorized updates with a host, not private checkpoints. Running Lean directly in a browser or mobile app is a secondary objective. Neither the current TypeScript implementation nor its local inspector needs to change for this experiment.

## First deliverable: one booking through confirmation

The original acceptance criteria below use the [booking chart](../examples/booking.machine.json) and [local interpreter contract](../specs/core.md). The [comparison runner](../formal/lean/harness/README.md) now checks both TypeScript-compiled input and independent Lean compilation.

1. Create a standalone Lake project in `formal/lean/`. Pin the Lean toolchain and add a separate CI job that runs `lake build` and the reference examples. Keep the existing Bun checks independent.
2. Define a typed subset of compiled machines: flat states, ordered event handlers, field assignments, invocations and correlated outcomes. Use the same `reprise-core/1` tree checkpoint even for one actor. Reject unsupported constructs explicitly. Start at the compiled definition boundary; the JSON compiler is not yet covered by proofs.
3. Implement pure `initialize` and `step`. A successful decision returns a settled private snapshot, public projection, ordered intents and trace. A failed step preserves the previous snapshot and returns an error and attempted trace with no intents. Model requests as data; only the host can dispatch them. Keep logical time, IDs and external outcomes explicit.
4. Run the [booking trace](../specs/framework.md#start-with-one-booking) from `draft` at revision 0 through `confirmed` at 4. Check every decision: request reservation at 1, consume receipt R7 at 2, request confirmation at 3, consume receipt M8 at 4. Extend through admission, confirmed failures, retries, invalid initialization and malformed outcomes. Prove that an unknown result preserves pending work and that a stale reply cannot complete a replacement. No worker runs.
5. State the legal decision rules independently of the algorithm. Prove that for any well-formed machine in this subset and each supported input, the executable decision satisfies the rules and no other legal decision differs in outcome, error, snapshot, projection, ordered intents or trace. Checking that a pure function equals itself would not establish that the rules are unambiguous.

**Exit:** run the native kernel from TypeScript against the four existing booking cases (40 turns). Check the independent expectations and compare complete decisions at each turn. Use the [compiler](../src/compiler.ts) output as input, not a second hand-written booking chart. Measure cold start, warm decision time, serialization overhead and artifact size. Extend the semantics once and record which proofs had to change.

## Extend the model with the roadmap

### 1. Complete the interpreter incrementally

The executable covers hierarchy, guards, internal queues, parallel selection, history, timers and child lifetimes under the same [tree semantics](../specs/extended.md). Extend the decision proof to cover the remaining primitive operations. Model microstep and message limits as explicit budgets. Prove that exhaustion leaves the committed tree unchanged and publishes no intents. Exercise the failure path with a cycle that stages work before exhausting its budget.

Target parity with the [local compiler and interpreter](../src/README.md), including negative compilation cases, not just successful booking traces. Reuse the [portable cases](../tests/cases) (currently 31 cases and 112 turns) and test additional inputs, counter bounds and malformed checkpoints separately. Check that the compiled recovery order respects prerequisites and excludes boundaries. This does not authorize live recovery.

### 2. Replay and forks

The [journal proofs](../formal/lean/Reprise/Proofs/Journal.lean) use the executable decision function without depending on individual transition features. The following goals include the remaining serialization and adapter work.

Prove that restoring a compatible checkpoint produced after any retained prefix and replaying the suffix yields the same complete entries **at every remaining journal position** as replay from genesis. Include refused attempts, which the [local journal](../specs/runtime.md) records without advancing the revision. Include a checkpoint round-trip proof: splitting a list of inputs alone does not show that serialization preserved pending invocations, timer occurrences or allocation counters.

Start at revision 1 with the reservation pending. Resume with R7 and verify that replay never dispatches a second reservation. Prove that a fork preserves its source and rejects source-timeline worker references, even for inherited pending work. Model replay without dispatch and forks with sandbox-only capabilities. Test the actual adapter wiring separately with production calls set to fail the test.

Check evidence separately from decisions. Two bookings can reach the same `confirmed` snapshot with identical decisions but different confirmation receipts (M8 vs M9). The [correction policy](../examples/booking.machine.json) needs the original message ID. Preserve the recorded cause, captured request and receipt across archive round trips. An export checksum detects accidental corruption, not a forged history.

### 3. Durable actors and real-time clients

#### Experiment: long-running Lean execution service

**Future work, not a deployed service.** The [private bridge](../formal/lean/README.md#private-server-integration) already reuses a process, but each step sends the whole definition and checkpoint. The [integrated benchmark](../formal/lean/bench/README.md#integrated-baseline) shows why this matters: native execution beat local TypeScript on all four flows, while calling Lean through the warm bridge was slower on every flow. Test whether keeping state in Lean closes that gap before changing the host runtime.

- Keep compiled definitions by pinned profile and fingerprint. Keep a bounded cache of settled actor trees by tenant, environment and root reference. Check the epoch and revision before reuse. Eviction or a process restart must restore the committed head from durable storage, not from client data.
- Route commands through the [host](../specs/protocol.md#one-process-first). Clients send an actor reference, epoch, command ID, expected revision and event, not a definition or checkpoint. Keep trusted worker outcomes and time advances separate. Return command receipts and stream authorized projections over resumable subscriptions. Never expose the private kernel interface.
- Serialize turns per root. Deduplicate authorized retries before checking the expected revision. Keep candidate state private until the [host transaction](../specs/protocol.md#one-process-first) commits. Discard it on conflict. If the commit result is unknown, reload the durable head and check for the saved receipt before retrying. Publish only committed updates.

**Exit test:** run Booking, Order, Proof and Booking retry through the service and the existing bridge with identical recorded inputs. Compare complete decisions and replay evidence internally, including refusals. Race two clients at one revision, evict the actor, and restart before and after commit. Verify one accepted command, no duplicate outbox work and correct subscriber resume. Replay must not dispatch; forks must remain isolated.

Measure warm command bytes, p50/p95 latency, throughput and memory per active root. Report cold restoration and durable commit costs separately. Compare like-for-like against the existing bridge and local TypeScript on the same host. Retain the current bridge for conformance; adopt state retention only if it improves end-to-end performance without weakening the checks above.

#### Host proof goals

Model one serialized root, two remote clients, a durable inbox/outbox and an unreliable network. Let the environment choose delivery order, duplicates, lost replies and crash points. Assume atomic durable commits. Prove invariants by showing that initialization and every allowed transition preserve them:

- Two distinct `CONFIRM` commands expecting revision 2 cannot both advance the head. An identical authorized retry within the retry window returns the saved decision without new work.
- An old epoch or child incarnation cannot complete a replacement invocation. A late success remains available for reconciliation.
- Subscribers see only committed changes. Check snapshot plus resume against the committed history, including duplicate delivery and reset after a gap.

Keep progress claims separate: eventual catch-up needs assumptions about reconnection, scheduling and delivery. Live updates do not imply a fixed latency bound. Test crashes against the real database; a host proof cannot guarantee exactly-once behavior at an external provider.

### 4. Live recovery

Model planning, approval, fencing, reconciliation and execution separately. Prove that a stale or blocked plan dispatches no remedies, unresolved admission prevents release, and a recorded admission blocks return to draft. Require evidence of release before sending a correction. Verify that failed correction cannot publish a clean draft or repeat a confirmed release.

Run both paths: successful recovery appends revisions 5–8 without erasing revision 4; if `ADMIT` wins the race after preview, the old approval cannot authorize release, even while the gate receipt is delayed. Check the new epoch on resumption. Provider receipts are evidence under the adapter contract, not proof of physical events.

### 5. Cross-language conformance

Export versioned fixtures with the definition, recorded inputs and expected decisions. Compare private state and intents in the runtime suite. Give TypeScript, Swift and Kotlin clients only the corresponding public views, receipts and stream frames. Check reconnect and authorization changes against those fixtures. Report the first differing journal position and revision; several attempts can share a revision.

## What counts as verified

For each claim, record the specification section, supported subset, assumptions, Lean theorem and matching conformance case. Count a theorem only after CI checks it without `sorry`, `admit` or unreviewed axioms. Label bounded searches and fixture comparisons as tests, not proofs. A separate implementation is not proved correct unless a refinement proof connects it to the model.

When behavior changes, update the relevant spec first, then the model, proofs, examples and checks together. If a proof exposes an ambiguity, resolve it in the spec rather than silently choosing a rule in Lean.
