# Phase 4 · Inductive invariants

[Overview](README.md) · Requires [Verified static analysis](03-verified-analysis.md) · Next: [Custom Lean proofs](05-custom-proofs.md)

**Goal:** prove facts about context and worker requests over arbitrarily many turns, including retries. Start by asking whether [Booking](../../examples/booking.machine.json) can ever try to build a confirmation request with a null reservation ID. Infer this check from the [binding schemas](../../examples/booking.bindings.json) even when the author writes no rule.

## Why a settled-state check is not enough

In a test-only copy, change `reserving.invoke.onError.target` from `draft` to `reserved`. Start with show S9 and customer C7. Simulate a confirmed refusal of the first reservation.

| Position | Revision | Input | Outcome and settled state |
| --- | --- | --- | --- |
| p0 | r0 | Initialize | Accepted · `draft`, ID null |
| p1 | r1 | `RESERVE(A1)` | Accepted · `reserving`, ID null |
| p2 | r2 | `reserve/1.error(REFUSED)` | Accepted · `reserved`, ID null |
| p3 | r2 | `CONFIRM` | Failed · `type`, still `reserved`, no intents |

The [Phase 1 rule](01-properties.md#authoring-example) catches p2. At p3 the interpreter rolls back before publishing `notifying`. Every *published* confirmation request can be well typed even though the chart now fails to construct one. The new check must cover the value **at the required read**, including attempts that later roll back.

## Prove two distinct claims

- **State invariant:** whenever the settled root is `reserved`, `notifying`, `confirmed`, `admitting` or `admitted`, its `reservationId` is a nonempty ID. The user rule about `reserved` follows from this stronger invariant.
- **Use-site safety:** whenever execution evaluates `notifying.invoke.input.reservationId` for `mail.confirm@1`, the value satisfies the required `id` schema. Connect the settled facts to that point through selection, exit, assignments and entry. This does not guarantee successful delivery or rule out unrelated failures.

## Implementation plan

1. Extend eligibility to the flat, single-root Booking features: nullable fields, literal and reference assignments, invocations and correlated outcomes. Start with finite per-field facts such as null, non-null of a known type, or either. Track pending invocation ownership where needed. Do not enumerate every possible ID or generation.
2. Infer candidate facts per state from initialization, [assignment order and request capture](../../specs/core.md#selection-order-and-trace), binding schemas and incoming transitions. Join facts across branches and retries until stable. Keep inference separate from certificate checking. If facts are too weak, return **Unknown**, not a fabricated null witness.
3. Use Lean to check establishment at initialization, preservation by every allowed turn and implication of each claim. Prove the connection to the actual request evaluator; observing only published intents cannot discharge the use-site obligation. Reuse the [correlation and rollback results](../../formal/lean/KernelProofs.md#specific-executable-properties) where their premises hold.
4. Explain the successful derivation in source terms: the accepted `reserve` completion supplies a required ID, its assignment stores that ID, and no path to the confirmation read clears it. On failure, give the offending read and the earlier assignment or missing assignment. Require replay before calling a concrete fault **Violated**.

## Exit checks

- Check both claims on unmodified Booking, including the path from a mail error back to `reserved`. Demonstrate an actual confirmation request with [the admission case](../../tests/cases/booking-admission.case.json) to show the read is reachable.
- Reproduce p2 and p3 above as distinct findings. Also clear the ID on the `CONFIRM` transition in a separate fixture: the settled `reserved` rule can still hold while use-site safety fails. Attribute the failure to the specific read, not merely any `type` error.
- Exercise [retries](../../tests/cases/booking-retry.case.json), [unknowns and stale generations](../../tests/cases/booking-correlation.case.json), invalid results, rollback and counter bounds. No stale or refused completion may establish a new fact.
- Run the [Lean proof and axiom checks](../../formal/lean/README.md#build-and-check), cross-implementation fixtures and `bun test`. Keep any claims about actual reservations, matching provider receipts, live recovery and eventual delivery out of these theorems.
