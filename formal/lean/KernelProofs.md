# Decision proofs

Import `Reprise.Proofs.Kernel`; theorem names below are in `Reprise.Proofs`.
From the repository root:

```sh
LEAN_NUM_THREADS=2 nix develop --command bash -c '
  set -e
  cd formal/lean
  lake build
  lake env lean tests/KernelAxioms.lean
  lake env lean --run tests/Kernel.lean
  lake env lean --run tests/Turn.lean
'
```

The audit checks the transitive axiom dependencies of every theorem in the
imported `Reprise.Proofs` modules, including private and generated theorems.
It fails on an axiom declaration there or a dependency outside `propext`,
`Classical.choice` and `Quot.sound`. The two executables are tests, not proofs.

## Decision boundary

[Decisions](../../specs/core.md#decisions) take a compiled definition, raw JSON
and, for a step, a trusted settled checkpoint. The rules cover initialization,
flat event handlers and correlated worker replies as in
[booking](../../examples/booking.machine.json), including invalid inputs,
refusals and operational faults. The decision theorems quantify over **all**
typed definitions, snapshots and JSON values. They need no proof of compiler
success or reachability. Applying them to a real history still requires the
host to supply the correct definition, checkpoint and trusted envelopes.
Compatibility is not authentication.

- [Admission](Reprise/Proofs/Ingress.lean) separates routing from validation on the addressed actor. There is no selection or mutation on refusal.
- [Start and Execute](Reprise/Proofs/Booking.lean) use `Seq` derivations over intermediate drafts, with a separate rule for failure. They specify initial entry, selection trace, denial vs miss, event or worker scopes, consumption before reaction, and when to settle and drain. `start_exact` and `execute_exact` relate these rules in both directions to the executable operations. Private operation bodies are checked by definitional equality at the call sites.
- [LegalInit, LegalStep and Publish](Reprise/Proofs/Decision.lean) compose those rules. Publication distinguishes execution errors, refusals, revision overflow, projection failure and commit. `initialize_sound` and `step_sound` construct derivations for the executable results. Inverting **any** derivation determines the result (`LegalInit.determines`, `LegalStep.determines`), so `initialize_unique` and `step_unique` give equality of the entire `Decision`, including failure code, private tree, public projection and both ordered arrays. The relations do not use the two decision functions or their publication helper as premises.

This is a decision-level refinement, not an independent semantics of every
microstep. Primitives include `readInput`, `readOuter`, `readRecorded`,
`compatible?`, `Tree.initial`, chart and actor lookup, `Chart.select`, graph
and group lookup, trace append, `Tree.consumeWorker`, `Turn.react`,
`Turn.settle`, `Turn.drain`, `Turn.advance` and `project`. The rules fix how
their results compose, not, for example, which guard should pass or whether
every assignment, timer, invocation allocation and region priority is correct.
There is no proof of JSON codecs, compilation, cross-language equivalence,
worker execution, journal evidence or live recovery here.

## Specific executable properties

| Contract and corresponding test cases | Theorems and scope |
| --- | --- |
| [Envelopes](../../specs/core.md#envelope-validation-and-disposition); `booking-correlation`, `booking-retry`, `tree-workers` | `correlation_iff`, `selected_worker`, `delivery_correlated`: actual worker deliveries require both fields on the addressed actor. `step_stale`, `stale_replacement`, `step_unknown`: given compatibility, routing, chart lookup and generic parsing, an absent pair is stale regardless of worker schemas; a matching unknown retains the whole snapshot. `compatible_fresh` links the draft to the previous tree. `consume_pending` characterizes pending membership immediately after consumption; inferring a single removal requires unique generations. `step_receipt_independent` requires both receipts to pass ingress with the same actor, ID, generation and result. |
| [Decisions](../../specs/core.md#decisions); `booking-invalid-input`, `booking-admission`, `selection`, `initialization-limit`, `guarded-cycle`, `tests/Turn.lean` | [Rollback](Reprise/Proofs/Rollback.lean): `initialize_rollback`, `step_rollback` preserve the raw attempted trace, discard intents and retain only the prior checkpoint and its recomputed view (neither on initialization; no view on mismatch). `initialize_revision`, `step_revision` give 0 and exactly one safe increment respectively on acceptance. `step_overflow` requires an otherwise successful raw turn at or above the revision ceiling; it does not override earlier errors. |
| [Shared budget](../../specs/extended.md#ingress-checkpoint-and-budgets); `tree-budget`, `work-budget`, `tests/Kernel.lean` | [Budget](Reprise/Proofs/RollbackBudget.lean): `charge_success`, `charge_exhausted`, `local_exhausted`, `mail_exhausted`, `timer_exhausted` cover the shared draft at the operation boundary. `reaction_exhausted` proves by induction that an oversized batch traces exactly the funded prefix. `step_excess_winners` lifts this to a validated event and actual selection without assuming a limit error. The test compiles 101 regions and checks all 101 guard records followed by 100 takes and atomic rollback. `step_failure` covers any raw turn fault, including later exhaustion. No global cost or termination bound for arbitrary queue histories is inferred from the batch lemma. |

Case names refer to [portable cases](../../tests/cases); use the [comparison harness](harness/README.md) for differential tests.
