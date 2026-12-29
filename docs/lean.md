# Lean verification: coverage and open goals

**Local implementation available.** The [Lean 4 kernel](../formal/lean/README.md) compiles and runs the same `statechart/1` definitions as TypeScript. The [Lean journal](../formal/lean/Runtime.md) supports replay, archives, forks and bounded exploration. The [native host](../formal/lean/host/README.md) implements the [milestone 3 actor protocol](../specs/protocol.md) locally. Live rewind is limited to the [private Booking simulation](../specs/recovery.md).

Follow the [verification commands](../README.md#milestone-3-checks). The Lean suite builds the conformance CLI, checks proofs and their axiom dependencies, and compares implementations. The separate host suite builds the server and native drivers.

- **Proved:** the [decision rules](../formal/lean/KernelProofs.md) determine a unique complete result given their lower-level operations. They cover worker correlation, rollback and revision safety. The [recovery order](../formal/lean/Reprise/Compiler/Policies.lean) includes each non-boundary once, after its prerequisites.
- **Proved under recording and checkpoint assumptions:** [replay from a checked boundary](../formal/lean/Evolution.md) preserves the complete suffix, including refused attempts. Forks reject source-timeline references. The clock proof refines bounded advancement, not all timer scheduling.
- **Proved for a model:** [host safety](../formal/lean/HostProofs.md) for one serialized root under atomic commit and trusted input assumptions.
- **Tested, not proved:** agreement with TypeScript, JSON parsing, archive exchange, storage, network and restart behavior. The proofs do not cover every microstep, the entire compiler, native code generation or external services.

The host owns execution. Remote clients exchange commands, receipts and authorized projections, never private checkpoints. The default offline inspector still runs TypeScript. The [typed private session](../src/README.md#run-a-private-lean-session) uses a supervised local Lean process or an [in-page Wasm instance](../formal/lean/browser/README.md), not the host.

## Machine properties

The [author guide](verification/README.md) separates bounded checks (shared TypeScript subset or opt-in Lean) from the [proof-required gate](../specs/verification.md#local-proof-required-gate). Eligible rules use checked applications of soundness theorems over [executable kernel histories](../formal/lean/Verification.md), not just a graph traversal or a sample run.

- [Static certificates](../formal/lean/Static.md) prove both Order rules, including payment strictly before shipping. The proof covers every finite sequence of raw step attempts after accepted initialization; [positive shipping](../tests/cases/order-ship.case.json) is a separate test.
- [Inductive certificates](../formal/lean/Invariants.md) prove Booking's settled ID invariant and required ID reads. The latter cover actual evaluation before possible rollback, including failed initialization. They do not prove where the ID came from.
- The [specialist notice proof](../formal/lean/Custom.md) relates the published ID to the latest earlier correlated reservation success for one reviewed target. This is a separate trusted, isolated check, not part of ordinary CI.

See [supported subsets and checks](verification/README.md#implementation-and-limits). None of these proofs certifies source translation or provider behavior.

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

Target parity with the [local compiler and interpreter](../src/README.md), including negative compilation cases, not just successful booking traces. Reuse the [portable cases](../tests/cases) (currently 34 cases and 121 turns) and test additional inputs, counter bounds and malformed checkpoints separately. Check that the compiled recovery order respects prerequisites and excludes boundaries. This does not authorize live recovery.

### 2. Replay and forks

The [journal proofs](../formal/lean/Reprise/Proofs/Journal.lean) use the executable decision function without depending on individual transition features. The following goals include the remaining serialization and adapter work.

Prove that restoring a compatible checkpoint produced after any retained prefix and replaying the suffix yields the same complete entries **at every remaining journal position** as replay from genesis. Include refused attempts, which the [local journal](../specs/runtime.md) records without advancing the revision. Include a checkpoint round-trip proof: splitting a list of inputs alone does not show that serialization preserved pending invocations, timer occurrences or allocation counters.

Start at revision 1 with the reservation pending. Resume with R7 and verify that replay never dispatches a second reservation. Prove that a fork preserves its source and rejects source-timeline worker references, even for inherited pending work. Model replay without dispatch and forks with sandbox-only capabilities. Test the actual adapter wiring separately with production calls set to fail the test.

Check evidence separately from decisions. Two bookings can reach the same `confirmed` snapshot with identical decisions but different confirmation receipts (M8 vs M9). The [correction policy](../examples/booking.machine.json) needs the original message ID. Preserve the recorded cause, captured request and receipt across archive round trips. An export checksum detects accidental corruption, not a forged history.

### 3. Durable actors and real-time clients

#### Experiment: long-running Lean execution service

**Implemented locally, not deployed.** The [private bridge](../formal/lean/README.md#private-server-integration) sends the definition and checkpoint per step for conformance. The server instead loads [pinned definitions and a bounded root cache](../formal/lean/host/resident/README.md). The [commit service](../formal/lean/host/commit/README.md) rechecks the durable stamp, including journal position, and authorizes retries before checking the expected head. It publishes only committed changes. [Simulated workers](../formal/lean/host/workers/README.md) scan pending work and wake due timers; they do not run during replay or forks.

- [Vertical test](../formal/lean/host/vertical/check.py): evict a booking, race two authorized clients at r2, lose the winning HTTP reply, reopen, retry and resume to r4. [Process-kill tests](../formal/lean/host/crash/README.md) separately exercise recovery at controlled barriers, not power loss.
- [Recorded parity](../formal/lean/host/bench/README.md#checks-before-samples): compare Booking, Order, Proof and Booking retry by position, including rejections, stale delivery, full receipt evidence, genesis and suffix replay, isolated forks and disk reopen. The [earlier baseline](../formal/lean/bench/README.md#integrated-baseline) measures a different boundary. See the [matched timings](../formal/lean/host/bench/RESULTS.md) for the fresh baseline and retained versus evicted comparisons. Preflight checks correctness, not speed; keep timing and adoption decisions separate.

#### Host proof goals

The [host theorems and assumptions](../formal/lean/HostProofs.md) cover finite histories after installation with a fixed pin, epoch and timeline. The model permits lost replies and reordered or duplicate submissions. It assumes serialized access, atomic durable commits, faithful reload and correct authorization.

- At most one distinct command expecting r2 can advance that head. Reauthorized identical retries return the saved result without new work, with no receipt expiry.
- A mismatched epoch or child incarnation cannot complete replacement work. Late evidence is retained.
- A direct subscription applies only committed entries. Applying the full retained suffix from a valid cut agrees with a fresh snapshot. Mismatch or reset discards progress.

These are not refinement proofs for SQLite, IO, the FFI, authentication, cursor handling or watch windows. The [commit tests](../formal/lean/host/commit/Test.lean) compare concrete histories to the model; [socket tests](../formal/lean/host/public/README.md) check policy, discovery and feeds.

Keep progress claims separate: eventual catch-up needs assumptions about reconnection, scheduling and delivery. Live updates do not imply a fixed latency bound. Test crashes against the real database; a host proof cannot guarantee exactly-once behavior at an external provider.

### 4. Live recovery

The [Booking safety proofs](../formal/lean/Reprise/Proofs/Recovery.lean) use the executable [planner and acceptance](../formal/lean/Reprise/Recovery.lean) and [reconciliation and progress gates](../formal/lean/Reprise/Recovery/Execution.lean). They cover decisions for the [private simulation](../specs/recovery.md#safety-boundary), not IO. The [axiom audit](../formal/lean/tests/KernelAxioms.lean) checks the whole proof module, including helper declarations.

| Gate | Checked implication in `Reprise.Recovery.Safety` | Matching checks |
| --- | --- | --- |
| New approval | `stale_or_blocked`: an expired offer, different identity or digest, or blocked plan fails `accepts`. `admission_clear` and `admission_blocks`: every gate capture in a ready plan must be complete with an applied refusal and no success. A pending or successful gate excludes approval of the whole return to draft. | [Planner cuts](../tests/recovery.fixture.mjs) include late admission, buffered success and a second gate after refusal. [Fence tests](../formal/lean/host/fence/Test.lean) change claims or conflicts without moving the head. |
| Live forward evidence | `changed_forward`: a failed full effect or conflict comparison before resume permits only review or idle and prevents settlement from advancing. Approval expiry is **not** a live progress condition. | [Execution faults](../formal/lean/host/execution/check.py) inject late inventory before dispatch, after the provider and before resume. |
| Ordering and resume | `correction` and `receipt`: the sole confirmed result must match the prerequisite release request. `resume` requires one validated success per approved step. `mail_receipt` checks the correction ID against the original. | [Executable fixtures](../formal/lean/tests/Recovery.lean) exercise a missing dependency, wrong reservation, original message ID and failed mail. |
| Reconciliation | `completion` and `retry` require fresh evidence and a live lease. Retry requires bounded lookup with positive absence. `refused` and `refused_stays` exclude completion and retry, including after expiry and further lookups. `no_repeat`, `failed_mail` and `review` exclude another release or draft after failed correction. | [Process kills](../formal/lean/host/execution/crash.py) interrupt both remedies, including refused mail, lost replies and abandoned lookups. |

Assume the host verifies authority, scope, root, pin, complete journal and cut, binds the accepted plan to the same run, and retains its exact steps and monotone confirmed prefix. Comparisons concern the executable canonical bytes and JSON predicates; the proofs do not certify parsing, hashing, the policy evaluator, database contents or provider behavior. A release receipt is evidence under the adapter contract, not proof of a physical event.

The [native suite](../formal/lean/host/execution/README.md#process-kill-matrix) separately tests serialization, cold restart and epoch fencing with SQLite and the paired simulator. It races approval against `ADMIT` in both orders, checks revisions 5–8 without erasing revision 4, and attempts to complete new work with old-epoch evidence. These tests do not extend the fixed-epoch host proof above.

### 5. Cross-language conformance

Export versioned fixtures with the definition, recorded inputs and expected decisions. Compare private state and intents in the runtime suite. Give TypeScript, Swift and Kotlin clients only the corresponding public views, receipts and stream frames. Check reconnect and authorization changes against those fixtures. Report the first differing journal position and revision; several attempts can share a revision.

## What counts as verified

For each claim, record the specification section, supported subset, assumptions, Lean theorem and matching conformance case. Count an in-tree theorem only after CI checks it without `sorry`, `admit` or unreviewed axioms. Require the same standard for custom theorems in the [separate isolated gate](../formal/lean/Custom.md#what-the-verifier-trusts); never load consumer packages in ordinary CI. Label bounded searches and fixture comparisons as tests, not proofs. A separate implementation is not proved correct unless a refinement proof connects it to the model.

When behavior changes, update the relevant spec first, then the model, proofs, examples and checks together. If a proof exposes an ambiguity, resolve it in the spec rather than silently choosing a rule in Lean.
