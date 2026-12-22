# Phase 5 · Custom Lean proofs

[Overview](README.md) · Requires [Inductive invariants](04-inductive-invariants.md)

**Goal:** let teams prove a stronger business rule than the built-in checks express. Keep specialist code out of machine definitions, the runtime, the inspector and the default Bun development path.

## A rule worth writing by hand

[Phase 4](04-inductive-invariants.md) proves that a confirmation request can read a non-null reservation ID. A different non-null ID could still identify the wrong reservation.

For [Booking](../../examples/booking.machine.json), require that **every published root `notice` invocation carries the reservation ID from the most recent earlier accepted, correlated `reserve` success on that history**. Require that such a success exists. Read the ID from the worker **result**, not the receipt, and compare it with the immutable request, not the current context. Stale replies cannot replace the remembered result. A mail failure followed by a retry must preserve it.

Use this as the first external proof package. In a negative fixture, change the request expression to `$input.customerId`. Both fields have type `id`; the non-null check can still pass. Replay customer C7 with reservation R7 and show the mismatched request. No provider has to run.

## Design a small proof interface

- **Export a pinned target.** Provide the actual typed definition and binding data, property identity and a specification of the intended proposition. Connect the target to the [evidence identity](README.md#what-a-result-means). Never maintain a second hand-written Booking graph. Explain what is checked versus trusted in the export.
- **Expose stable observations.** Offer a Lean library of reachable histories, accepted causes, settled paths, field reads, ordered intents, captured requests and correlation facts. Provide induction and rollback lemmas tied to the executable kernel. Keep private draft layouts, the [native bridge](../../formal/lean/README.md#private-server-integration) and transport details out of the public proof API.
- **Separate statement from proof.** Review the business proposition and its assumptions independently. Require a theorem of that exact type for the pinned target. A theorem with a matching name, weaker conclusion, additional premise or different definition does not count. A general custom proposition need not be decidable; require a separate executable observer to search for concrete violations.
- **Version the library independently.** Pin the Lean toolchain, dependencies, support-library revision and execution semantics. On incompatible changes, explain the failed obligation and require rechecking. Never select a new chart format or interpreter to keep an old proof green.

## Check and present evidence

Build proof packages only in an explicit, isolated, trusted workflow. Lean elaboration, macros and build scripts can execute code. Do not auto-load a package from an imported journal, untrusted chart or pull request. Use a disposable environment without credentials, production adapters or network access during checking, with pinned dependencies and resource limits.

Check the theorem and its transitive dependencies against the [axiom policy](../../formal/lean/KernelProofs.md). Reject proof holes, unaudited axioms and unapproved dependencies. Record the exact theorem statement, assumptions, build inputs and result. An audit of axioms does not sandbox a build or show that the statement captures the intended business rule.

Show the rule in the same report as built-in checks, with a link to its reviewed statement. A timeout, missing package or failed proof is not a counterexample. Reject invalid evidence, fail any required-proof gate and never reuse a stale success. If a replay contradicts a checked theorem on the same target, stop and investigate the statement, adapter and evidence.

## Exit checks

1. Build the example as a separate consumer using only the proposed public proof library. Prove the ID relationship, then exercise mail retries and stale outcomes with the ordinary [Booking cases](../../tests/cases/booking-retry.case.json).
2. Demonstrate the C7/R7 mismatch on the changed definition. Reject the old proof, a theorem about the wrong target, an extra premise assuming the desired result, a proof hole and an unapproved transitive axiom.
3. Rebuild from pinned inputs in isolation. Test that a proof-library update invalidates cached results until rechecked. Run the [Lean checks](../../formal/lean/README.md#build-and-check) and verify the normal `bun test` path still needs no Lean installation.
4. Publish an author guide covering statement review, reproducible checks, upgrades and the limits of the claim. A correct request ID does not establish that inventory accepted the reservation or that mail reached the customer.
