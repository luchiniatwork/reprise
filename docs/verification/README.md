# Verifying the machines people write

**Proposal · Five phases.** Reprise already checks properties of its [Lean execution kernel](../lean.md). This plan lets a machine author ask a different question: **can my machine break this business rule?** The author writes a rule alongside the chart. Reprise either explains why it holds, shows a run that breaks it, or says exactly what it could not establish.

## An order that ships without payment

In [Order v2](../../examples/order.machine.json), only `open.readyToShip` handles `DISPATCHED`. Move that handler up one level to `open` and the chart still compiles. The ordinary payment-then-dispatch path still works. But `open.awaitingPayment` now inherits the handler too.

The business rule should survive that refactor: **an order must not reach `shipped` unless the machine accepted `PAYMENT_RECEIVED` on an earlier turn.** An author could write it alongside the chart:

```json
{
  "id": "paid-before-shipping",
  "when": { "stateIn": "shipped" },
  "assert": { "previouslyAccepted": "PAYMENT_RECEIVED" }
}
```

This is proposed **companion-file** syntax, not a new member of `statechart/1`. The rule refers to an earlier accepted event, not a handler name, a submitted command or a payment provider's bank records.

Here's what a proposed `reprise verify` report for the changed chart could show:

```text
Order v2 · paid-before-shipping · Violated
  p0  r0  initialize(customerId: C7)  → open.awaitingPayment
  p1  r1  DISPATCHED                  → shipped
  No earlier accepted PAYMENT_RECEIVED.
  Handler: /machine/states/open/on/DISPATCHED
  Replay the two entries in the local inspector.
```

Fork at p0 to try paying first. The fork still uses the broken definition. To test a fix, compile the corrected chart and run the same inputs from initialization. The early dispatch should now be unhandled. Keep both that rejection and a successful shipment as regression tests, as in the [Order case](../../tests/cases/order-ship.case.json). Otherwise, deleting shipping altogether would also satisfy the safety rule.

## What authors get

- **Checks without annotations.** Find risks the definition already describes. For example, can a nullable context field reach a required worker request field? Point to the use and show the path that left it null.
- **Rules the compiler cannot infer.** State what must hold in a given state or what must have happened earlier. Check the same rule on a recorded run, during exploration and, where supported, by proof.
- **A way to investigate a failure.** Reproduce it with ordinary recorded inputs, not an invented checkpoint. Keep the private journal local; share a reviewed regression case instead.
- **An optional route for specialists.** Prove a domain-specific statement without making Lean part of everyday authoring or execution.

## What a result means

Report each property separately. A valid chart, a passing example and a universal proof answer different questions.

| Result | Required evidence |
| --- | --- |
| **Proved** | A Lean-checked theorem for the exact compiled definition and property, covering all runs in its stated domain. Show the assumptions and theorem. |
| **Violated** | A concrete run that replays and fails the property. Show the first failing position, inputs and source location. |
| **Bounded** | No failure on the specified runs or samples within the reported limits. Even a completed sample search is not a proof. |
| **Unknown** | No conclusion. Name the missing support, incomplete evidence or resource limit that prevented a result. |

Reject malformed machines and property files with diagnostics before verification. A broken verifier or a contradiction between proof and replay is an error, not a successful check. In CI, a rule marked “proof required” passes only with a matching **Proved** result. Report separately whether the rule's trigger was ever observed or was shown unreachable.

Bind evidence to the [definition fingerprint](../../specs/core.md#compilation) (including bindings), compiled artifact, profile, property content and semantics, verifier build, assumptions and execution model. Record the input domain and search settings where applicable. A business version alone cannot identify a verified build. Do not reuse stale evidence.

## Where Lean earns its keep

Prove the **checker** sound once, then check its application to each machine. For Order, a checker could track the active leaf and one bit: has an earlier payment event been accepted? Lean must establish that every relevant behavior of the executable kernel is covered by that analysis. A proof about an unrelated graph traversal would not establish the business rule.

Today the [decision proofs](../../formal/lean/KernelProofs.md) cover selected rules such as rollback and worker correlation. The [journal proofs](../../formal/lean/Evolution.md) address replay and forks under specific assumptions. The [explorer](../../specs/runtime.md#bounded-exploration) searches supplied samples. None currently proves the Order rule. Agreement with TypeScript is tested, not proved. A claim about the Lean kernel does not certify the TypeScript runtime, JSON compiler, host or external services.

Keep one authored machine, one [execution contract](../../specs/core.md) and one checkpoint shape. Verification observes that contract; it cannot dispatch work, change decisions or authorize live recovery. Start with safety rules that a finite run can violate. Claims such as “every paid order eventually ships” require separate assumptions about delivery and progress.

## Delivery plan

The five phases build on the local runtime and can proceed independently of the [host and SDK milestones](../roadmap.md).

| Phase | Deliverable | Exit demonstration |
| --- | --- | --- |
| 1. [Property declarations](01-properties.md) | Typed companion rules and a reference evaluator | Distinguish an accepted payment from an attempted one. |
| 2. [Counterexample discovery](02-counterexamples.md) | Bounded search, replay and inspector handoff | Reproduce unpaid shipping in one command after initialization. |
| 3. [Verified static analysis](03-verified-analysis.md) | A reusable Lean checker for control flow and ordering | Prove the original Order rule for all supported inputs. |
| 4. [Inductive invariants](04-inductive-invariants.md) | Facts about data, workers and request construction | Prove Booking cannot read a null reservation ID when preparing confirmation. |
| 5. [Custom Lean proofs](05-custom-proofs.md) | An opt-in proof interface for stronger domain rules | Show that confirmation uses the ID from the right reservation result. |

Phases 1–2 should be useful even if no proof backend is installed. Phases 3–5 must earn stronger labels without changing what a rule means. For each implementation, update the relevant spec first, then its examples and checks. These plans add no public API.
