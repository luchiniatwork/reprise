# Machine properties over kernel histories

Import `Reprise.Proofs.Verification`. Names below are in `Reprise.Verification`.
This is the Lean meaning of the [Phase 1 observations](../../docs/verification/01-properties.md),
not a new machine format, checkpoint, interpreter or public API.

## Domain

Fix one typed `Definition` `d`. `Reachable d h s` relates a **nonempty** list of
attempts, newest first, to the current private `Snapshot`. There are two rules:

1. For **any** raw `Lean.Json` input, take `Core.initialize d input`. Start only
   if it accepted, with its actual snapshot. No accepted initialization means
   no history, not a passing check. A caller cannot supply a starting checkpoint.
2. For **any** raw recorded `Lean.Json` value `x`, take `Core.step d s x`.
   Prepend the attempt, including refusals and faults. Use the snapshot in
   that decision. It exists even on failure: the [rollback theorem](KernelProofs.md)
   gives exactly `some s` and no intents on every nonacceptance.

`run d input xs` takes recorded inputs **in chronological order**. Its outputs
are exactly the reachable histories. A cause retains the raw input or raw
recorded value; for a step it also identifies the command admitted by the
kernel's `compatible?` and `Turn.ingress`, if any. Admission is not acceptance.
Keep the complete `Decision`, including trace and ordered `intents`; an
`.invoke` carries the immutable request. The decision's `snapshot.actor? 0`
is the private root. Successful publication requires this lookup to succeed.
“Settled” means the published result of the kernel call, not a separate proof
that every queue was drained correctly.

## Observations and strict history

At `a :: past`, the position is `past.length`; the revision is the snapshot's
revision. Observe **only** an accepted decision, including initialization,
worker completions, child deliveries and time advances. Use the post-turn
root's `input` and `context`, and `(Core.Chart.build d).active root.value`
(all active paths, including ancestors). Do not inspect drafts, the public
view, transient visits, event scopes or worker payloads to evaluate guards.

For each validated rule, evaluate `when` and, only if true, `assert`. A false
`when` is an observation but not a trigger. Boolean connectives, scalar equality,
integer `gte` (false on null) and absolute `stateIn` have the
[guard semantics](../../specs/core.md#expressions-and-guards). The Lean terms
are the translated syntax: literals are already unescaped, data references can
only name input or context fields, and n-ary `and`/`or` use binary nesting.
Companion validation, names, schema checks, paths, escape decoding and the
translation to these terms are outside this proof boundary.

The following existential tests range over **`past` only**, never `a`:

- `previouslyAccepted e`: an accepted step whose external command was
  `deliver 0 (event fields)` with type `e`. No initialization, child delivery,
  raise, mailbox message, timer, worker outcome, refused command or attempted
  trace contributes an event.
- `previouslyIn p`: an accepted initialization or step whose settled root
  included `p`. A single turn can contribute both kinds of facts, but neither
  can justify that turn's own assertion.

The monitor stores only the true facts among the fixed list read by the rule.
It starts empty. Check against the incoming bits, **then** add the current
facts. Nonaccepted attempts count as positions but do not change the bits,
observation count or trigger count. Rebuild bits from exactly the retained
history after truncation; a snapshot is insufficient.
The proof relates membership to the existential tests and relates evaluation
with these bits to evaluation against the full earlier history.

## Proof and test interface

- [History](Reprise/Proofs/Verification/History.lean): `reachable_iff` and
  `run_exists` connect the relation and the executable runner.
  `Reachable.root` and `Reachable.snapshot` recover the private result;
  `recorded_event_iff` characterizes `Attempt.event?` by actual ingress.
  `Reachable.earlier` retains a prefix. `Reachable.invariant` propagates a
  snapshot invariant, `Reachable.extend` permits any next input, and
  `Reachable.before` recovers a step's reachable predecessor even on failure.
- [Monitor](Reprise/Proofs/Verification/Monitor.lean): use `advance` with an
  accepted event (or `none`) and active paths. `monitor_sublist`, `monitor_iff`
  and `seen_iff` give the bound and exact interpretation. `update_skip`
  covers every nonacceptance.
- [Rules](Reprise/Proofs/Verification.lean): `paidBeforeShipping`,
  `noShippingAfterCancellation` and `reservedHasId` are the three example
  terms. `Rule.check` takes a fact lookup, active paths and root. `Rule.scan`
  returns outgoing bits and a report (attempts, observations, triggers, first
  failing position/revision). `Rule.check_eq`, `Rule.scan_monitor` and
  `Rule.scan_report` connect this pass to the history semantics.
  `Rule.safe_of_invariant` supplies the obligations of the [static checker](Static.md);
  `Rule.safe_iff_no_failure` quantifies over **all** reachable reports.

Inside the [pinned shell](README.md#build-and-check), from `formal/lean/`:

```sh
export LEAN_NUM_THREADS=2
bun cedar/prepare.mjs
lake build Reprise.Proofs.Verification --wfail
lake env lean -DwarningAsError=true --run tests/Verification.lean
lake env lean -DwarningAsError=true tests/KernelAxioms.lean
```

The [tests](tests/Verification.lean) compile the authored charts and reuse
[portable case](../../tests/cases) inputs, including stale attempts. Negative
variants change source JSON in memory and compile again. Agreement between
translated scalar conditions and `Core.passes` is tested, not proved.

## Safety and limits

`Rule.Safe` quantifies over every reachable observation. Every nonempty prefix
is itself reachable. Prove safety by establishing an invariant at initialization,
preserving it on accepted steps, and checking the current observation against
**incoming** facts at each of these points. Rollback discharges the skipped
cases. For obligations *inside* a turn, instead use the reachable pre-step
snapshot and **all** raw inputs, without an acceptance hypothesis. Apply the
[decision rules](Reprise/Proofs/Decision.lean) to the raw execution, including
its error branch. A rule about settled `reserved` cannot by itself guarantee
that constructing a request in `notifying` never faults.

The scope is the Lean kernel, not validation of authored JSON, the compiler,
archive or timeline checks, host, TypeScript equivalence, delivery or progress.
The executable examples here are finite tests. The separate [static checker](Static.md)
proves both Order rules over all kernel histories for the pinned artifact. It
does not prove the Booking data predicate or request-site safety. For a
separate data checker, the settled Booking proof and the proof of attempted
ID reads (including failed initialization), see [inductive certificates](Invariants.md).
