# Phase 2 · Counterexample discovery

[Overview](README.md) · Requires [Property declarations](01-properties.md) · Next: [Verified static analysis](03-verified-analysis.md)

**Goal:** turn a failing rule into a reproducible journal, a local inspector session and a regression test. Use the real interpreter. Do not wait for a proof engine.

## First demonstration

In a test-only copy of [Order](../../examples/order.machine.json), move the `DISPATCHED` handler from `open.readyToShip` to `open`. Keep its `#shipped` target. Start with `customerId: C7` and supply these [exploration samples](../../specs/runtime.md#bounded-exploration):

```json
{
  "samples": [
    { "recorded": { "kind": "event", "event": { "type": "DISPATCHED" } } },
    { "recorded": { "kind": "event", "event": { "type": "PAYMENT_RECEIVED" } } },
    { "recorded": { "kind": "event", "event": { "type": "CANCEL" } } }
  ],
  "maxDepth": 2,
  "maxStates": 16,
  "maxSteps": 48
}
```

The first sample now reaches `shipped` at p1/r1. Map the selected transition `open:on:DISPATCHED:0` through the compiled source map to `/machine/states/open/on/DISPATCHED`. With the original chart the same command is unhandled; payment followed by dispatch reaches `shipped` safely.

## Search without losing history

1. Specify a verification search alongside the [journal contract](../../specs/runtime.md). Start at accepted initialization or reconstruct a verified prefix and its monitor. Check the starting observation too. Never substitute an arbitrary private snapshot for a reachable starting point.
2. Reuse the existing breadth-first traversal and decision logic. Check every accepted successor **before** deduplication, even on a state-limit edge. For history rules, key the search by the private snapshot **and monitor facts**. Two paths can reach identical machine data with different payment histories. Scanning only the existing explorer's representative paths would miss violations. Keep the ordinary `actor.explore` API unchanged.
3. Keep the [explorer's bounds](../../specs/runtime.md#bounded-exploration) explicit. Count accepted depth, visited states and attempted steps separately. Report supplied samples, start, observed triggers, encountered limits and the existing revision abstraction. Do not claim coverage of unsampled inputs, delivery orders or distance to overflow.
4. Retain predecessor and sample indexes. Break ties in sample order. Describe the first failing path as shortest by accepted depth **within the explored sample search**, not among all possible executions. Preserve attempted entries from any recorded prefix.

## Reproduce before reporting

Build a private [local journal](../../specs/runtime.md#api) from initialization, or fork at the verified starting boundary to preserve an existing prefix and its lineage. Use the exact input, definition, bindings, recorded envelopes, worker captures and receipts. Give hypothetical samples the sandbox timeline, preserving actor IDs, generations and requests. Never retarget a stale reply to current work. Replay from genesis, compare complete decisions and re-evaluate the rule at the same position. Report **Violated** only after reproduction. Treat divergence as an error.

Offer a trusted local handoff to the [inspector](../../specs/runtime.md#local-inspector). Open at the failing attempt, highlight the selected transition and allow a sandbox fork at the preceding accepted boundary if one exists. Never dispatch intents. Keep raw inputs, receipts and private snapshots out of shared CI output. Offer a draft input sequence for a [portable case](../../specs/core.md#language-neutral-cases); the author supplies independent expectations for the intended behavior.

## Exit checks

- Reproduce the one-command Order failure and its source pointer. Run the same input on a fresh instance of the fixed chart. Return **Bounded** with coverage, not **Proved**, even when no limit was hit.
- Exercise converging paths with different history bits, a failing initialization observation, each search limit, a stale worker reply and a corrupted replay. Verify deterministic tie-breaking and no source mutation or service calls.
- Use the [Booking retry](../../tests/cases/booking-retry.case.json) to distinguish a stale reply from the accepted entry at the same revision. Separately, reproduce the [missing ID at p2](04-inductive-invariants.md#why-a-settled-state-check-is-not-enough) using the Phase 1 rule. Fork at p1 and simulate success instead, without altering the evidence.
- Run the runtime and inspector suites, then `bun run build` and the [inspector walkthrough](../../README.md#open-the-local-inspector), including the new replay and fork flow.
