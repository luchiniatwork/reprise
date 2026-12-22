# Phase 1 · Property declarations

[Overview](README.md) · Next: [Counterexample discovery](02-counterexamples.md)

**Goal:** let authors state safety rules and see exactly when they apply to an existing run. This phase needs only the [local compiler](../../specs/core.md) and [journal](../../specs/runtime.md). No search or Lean installation is required.

## Authoring example

Propose an optional `order.properties.json` next to [Order](../../examples/order.machine.json). Supply it explicitly to verification tooling. Do not embed rules in the machine or make them guards: a guard can prevent the very behavior a property should detect.

```json
{
  "machine": { "id": "Order", "version": "2" },
  "properties": [
    {
      "id": "paid-before-shipping",
      "when": { "stateIn": "shipped" },
      "assert": { "previouslyAccepted": "PAYMENT_RECEIVED" }
    },
    {
      "id": "no-shipping-after-cancellation",
      "when": { "previouslyIn": "cancelled" },
      "assert": { "not": { "stateIn": "shipped" } }
    }
  ]
}
```

For [Booking](../../examples/booking.machine.json), an individual property can reuse existing guard expressions:

```json
{
  "id": "reserved-has-id",
  "when": { "stateIn": "reserved" },
  "assert": { "not": { "eq": ["$context.reservationId", null] } }
}
```

Check `reserved` rather than just `notifying`. A missing ID can fault during entry to `notifying` and roll back, leaving no such committed state to inspect. [Phase 4](04-inductive-invariants.md) checks the read itself.

## Define the observation point

1. Start with empty history. Check successful initialization and every accepted step **after** settlement, on the private root snapshot. Evaluate `when`; if true, require `assert`. Keep counts of observations and triggers. No accepted initialization means no run to check.
2. Reuse the [guard rules](../../specs/core.md#expressions-and-guards) for root input, context and active paths, including ancestors. Exclude event, result, error, receipt and draft scopes. Resolve absolute paths against the selected business version, not tags or aliases.
3. Define `previouslyAccepted` as a strictly earlier accepted **external root event** of the given type. Define `previouslyIn` as an earlier settled root path. Read those facts before adding the current event and paths to history. A single step that accepts payment and enters `shipped` does not satisfy the example.
4. Keep refusals, unknown outcomes and failed attempts in the journal but do not advance the monitor on them. Internal raises, attempted traces and worker deliveries are not accepted external root events. A fork inherits only its retained prefix. Rebuild monitor facts from that prefix, never from the checkpoint alone.

## Implementation plan

- Specify the companion document, permitted expressions and diagnostics alongside the [local contract](../../specs/core.md). Add reviewed examples and positive and negative fixtures. Keep `statechart/1`, `reprise-core/1` and the definition fingerprint unchanged.
- Validate machine identity, unique property IDs, field types, paths and event names against the compiled definition. Reject unknown keys and operators. Locate errors by JSON Pointer into the companion file. Keep a separate digest for the properties and their semantics.
- Implement a pure evaluator over verified journal entries. Return per-rule observations, trigger counts and the first failing position and revision. Keep history bits outside the actor. Do not rewrite a decision, change an intent or expose private fields in a public projection.

## Exit checks

- Run the [shipping](../../tests/cases/order-ship.case.json) and [cancellation](../../tests/cases/order-cancel.case.json) inputs. Shipping must trigger the first rule. Cancellation alone must report zero shipping triggers, not evidence that shipping is possible.
- Add cases for an invalid payment payload, a denied payment, a simultaneous payment and shipment, and an initial trigger at position zero. Only a prior acceptance counts. Verify identical results after replay and after a fork at the same prefix.
- Reject a misspelled state, an unknown event, duplicate IDs and a companion for another version. Changing only the rules must leave machine fingerprints, decisions and journal bytes unchanged for identical inputs and timelines.
- Run focused evaluator tests, `bun test tests/docs.test.mjs` and `bun test`. A clean finite run is at most **Bounded**, never **Proved**.
