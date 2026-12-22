# Phase 3 · Verified static analysis

[Overview](README.md) · Requires [Property declarations](01-properties.md) and [Counterexample discovery](02-counterexamples.md) · Next: [Inductive invariants](04-inductive-invariants.md)

**Goal:** establish the first **Proved** machine property without asking the author to write Lean. For [Order v2](../../examples/order.machine.json), every settled `shipped` state must have an earlier accepted `PAYMENT_RECEIVED` event. Cover all accepted initial inputs and all finite sequences of recorded inputs to the Lean kernel, not just the samples from Phase 2.

## Start with the smallest useful subset

Accept single-root charts with ordinary leaves, compound states with initial children, finals and unconditional exact event handlers with plain targets. Include inherited handlers and resolved aliases so Order needs no rewrite. Allow input fields copied into the public view, but no data-dependent control flow. Limit rules to state paths and the finite history predicates from Phase 1.

Check eligibility on the **compiled artifact**. Validate the structural facts the proof needs, including target resolution, initial descent and handler uniqueness. Reject unsupported features from this analysis, not from Reprise. Start without guards, wildcards, actions, eventless transitions, history targets, parallel regions, workers, children or timers. Return **Unknown** with the reason or run a separately labeled bounded check. Never remove an unsupported edge and proceed as if the graph were complete.

## Build a checker with a soundness theorem

1. Define reachable histories from the actual Lean [initialization and step operations](../../formal/lean/KernelProofs.md). Relate the Phase 1 predicates to those histories. A theorem about graph paths alone is insufficient.
2. Compute a finite set of pairs: active leaf and history bits. For Order, track whether payment was accepted. Start at the initial leaf with no prior payment. Check each successor against the **incoming** history bits, then update the bits for later steps. A transition that both accepts payment and ships must fail the rule. Retain this check even when the successor was visited before.
3. Show that the abstraction covers initialization and **every** concrete step. Account for leaf-first selection, inherited handlers, entry into initial children and final states. Show how invalid and unhandled attempts, rollback, overflow and quiet time advances preserve the relevant facts. Do not assume input completeness from a sample list.
4. Check a finite certificate: it covers initialization, is closed under the abstract steps and satisfies every observation obligation. Prove in Lean, by induction over runs, that acceptance implies the property for every reachable observation. The search that proposes the set can remain untrusted.
5. Have Lean check the application of that theorem to the exact typed definition, rule and certificate. Record the theorem and [evidence identity](README.md#what-a-result-means). A successful native computation or a proof of the generic theorem alone is not a checked application.

An overapproximation may contain impossible paths. Send a suspected violation to [concrete replay](02-counterexamples.md#reproduce-before-reporting). If it cannot be realized, refine the analysis or report **Unknown**. Never present a speculative path as a counterexample. Separately flag unreachable triggers: excluding a leaf from a sound overapproximation can prove it unreachable; inclusion alone does not prove reachability.

## Exit checks

- Prove the Order rule and independently replay a [positive shipping witness](../../tests/cases/order-ship.case.json). Prove the cancellation rule. Move dispatch to the parent and require the Phase 2 counterexample instead of a proof.
- Remove a required successor from the certificate, change the event name, and try a certificate from another definition. Reject each mismatch. Run a chart with a guard and [the parallel example](../../examples/proof.machine.json); neither may receive an unsupported proof.
- Add theorem imports to the [axiom audit](../../formal/lean/tests/KernelAxioms.lean) and register checks in [check.sh](../../formal/lean/check.sh). Run `nix develop --no-update-lock-file --command bash formal/lean/check.sh` and the Bun suites. Compare rule evaluations and concrete decisions across implementations as tests, not a TypeScript refinement proof.
- Document the supported subset, uncovered primitives and trusted conversion from authored JSON to the typed proof input under the [verification criteria](../lean.md#what-counts-as-verified). Keep the proof claim scoped to the executable Lean semantics.
