# Local safety properties

A companion describes what to **check**, not what the machine may do. Supply it explicitly to [the local verifier](../src/verification.ts). It is not part of `statechart/1`, the definition fingerprint, `reprise-core/1`, the journal or the public projection. Checking cannot reject a turn, dispatch an intent or authorize recovery.

## Companion

[Order v2](../examples/order.properties.json):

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

Use the [core JSON domain, names and versions](core.md#source-language). All members shown are required; no others are allowed. Match the root definition's `id` and business `version` exactly. `properties` is a nonempty ordered array. Each `id` is a unique name within the file. Both `when` and `assert` are conditions.

Use [guard syntax and semantics](core.md#expressions-and-guards), including boolean literals, `not`, nonempty `and` and `or`, scalar `eq`, integer `gte` and `stateIn`. Only `$input.field` and `$context.field` on the **root** are available. Validate both operands and all branches, even when short-circuited. No event, worker result, error, receipt, request, child or draft scope. Two additional single-key conditions may appear anywhere a condition is allowed, not as scalar operands:

- `previouslyIn: path` tests whether an earlier observation had that root path active.
- `previouslyAccepted: type` tests whether an earlier observation accepted an external root event of that exact declared type. No wildcards or descriptor matching.

Both `stateIn` and `previouslyIn` use absolute dot-joined node paths in this definition, including ancestors and all active regions. For example, `open` and `open.readyToShip` are paths; `readyToShip` alone and `#shipped` are not. Never resolve a tag, alias or inline child's path. The [Booking companion](../examples/booking.properties.json) checks the private reservation ID in `reserved`; it makes no claim about later reads in a partially executed turn.

## Diagnostics

`await compileProperties(definition, companion)` takes a trusted [compiled definition](core.md#compilation) and a parsed value. It returns `{ok:true, program}` or `{ok:false, diagnostics}`. There is no partial program. Diagnostics have `code`, `path` (RFC 6901 JSON Pointer **within the companion**, empty at its root) and a human `message`. Sort by path then code using core string order. Report at least the primary defect, at the offending value, extra key or expected location of a missing key.

| Code | Defect |
| --- | --- |
| `shape` | Missing member, bad name/version syntax, non-JSON structure, wrong list or operator arity |
| `unsupported` | Extra member or unknown operator |
| `duplicate` | Repeated property ID, at the later `/properties/i/id` |
| `reference` | Wrong machine ID or version, unknown path, event, field, scope or bad dollar expression |
| `type` | Invalid scalar, non-condition or incompatible guard operand, e.g. `gte` on an ID |

## Observations

1. Start with empty history. Observe accepted initialization at p0/r0 and each accepted step exactly once, **after** the entire tree settles. Read root input and context from the private checkpoint and use its full active paths. This includes accepted advances, child deliveries and worker outcomes, even if the root leaf did not change.
2. For every rule, count the observation. If `when` holds, count one trigger and require `assert` there. Evaluate both against the current settled root and the **strictly earlier** history. Retain the first failure; continue counting through the end.
3. Only then remember the current paths and, for a top-level `{kind:"event", event:…}` envelope only, the event type. Initialization adds no event. Simultaneous payment and shipment fail the first Order rule. Internal raises, messages, child inputs, timers and worker replies never supply external root events. Do not observe intermediate entries or exits within a reaction.
4. Skip all other decisions, including `unknown`, denials, invalid inputs, stale deliveries, unhandled events and failed reactions. They still occupy their original journal positions. Never infer acceptance from a trace, repeated revision or non-null snapshot. Rebuild facts from genesis through a fork's retained prefix and then its own suffix, not from a checkpoint alone or the parent's discarded future.

## Run results and identity

`await verifyJournal(archive, companion, verifierBuild)` takes the parsed result of `await actor.export()`, **not** `inspect()`, a projection or a checkpoint. Supply a nonblank trusted build identifier for the exact verifier and execution code, for example a clean source revision and toolchain version. The caller supplies this provenance; the verifier does not inspect files or authenticate it. Capture data before yielding. Apply [full journal restore](runtime.md#api), including recompilation and comparison of every decision and cause from genesis, before using any observation. A malformed companion returns the diagnostics above. Invalid archives, invalid builds, divergence and verifier errors throw, never produce a verdict. The [journal trust and size limits](runtime.md#contract) apply.

On success return `{ok:true, evidence, results}`. In companion order report `id`, `path` (property pointer), `observations`, `triggers`, `firstFailure` (null if none) and `status` per property:

- **Violated**: at least one triggered assertion failed on the verified run. `firstFailure` gives `position`, `revision`, `assertion` (companion pointer), `cause` (pointer into the private archive), `states` (settled root leaf pointers) and `transitions` (root `take` pointers in trace order). Machine pointers use the compiled source map; they describe the observation, not necessarily its cause. Inspect inputs locally via the archive pointer.
- **Bounded**: one or more observations, no failure on this run. Zero triggers means the rule never applied here, not that the trigger is reachable or unreachable.
- **Unknown** with `reason: "no-accepted-initialization"`: no run to check, zero observations and triggers. Testing never returns **Proved**.

`evidence` identifies the machine (`machine` with ID and version), `profile`, definition `fingerprint` including bindings, `artifactDigest` of the complete compiled definition, `semantics` (`reprise-properties/1`) and `propertiesDigest` of `{semantics, companion}`. Use [canonical JSON and SHA-256](core.md#compilation) for each digest. Change the semantics identifier when rule meaning changes. Include `verifierBuild`, the TypeScript local `executionModel`, `assumptions` and `domain`: exactly one verified journal, with its entry count and digest over the entire restored journal including lineage, inputs, receipts, refusals and decisions (excluding archive-only `causes` and `seal`). No search, sampling or cache. Never transfer evidence by business version alone.

Keep reports, diagnostics, replay errors and records private. A result can reveal facts about private data even without embedding its values. Recorded inputs and outcomes are taken as supplied; replay does not establish that any external effect happened. See the [local usage guide](../src/README.md#check-a-recorded-run).
