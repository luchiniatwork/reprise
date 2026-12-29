# Inductive data certificates for flat charts

## Statement and scope

Fix the complete typed `Definition` and the [kernel history semantics](Verification.md).
For **every** accepted initialization and every finite sequence of arbitrary raw
JSON step arguments, including refused, faulty and overflowing attempts, check
facts about the private root of the current published snapshot. In particular,
when any of `reserved`, `notifying`, `confirmed`, `admitting` or `admitted` is
active in Booking, `context.get? "reservationId"` must return `some (.str s)`
with `s` nonempty. This implies the translated `reserved-has-id` companion
rule. The stronger statement includes the retry cycle. There is no starting
checkpoint premise or bound on histories, IDs or generations.

Use a finite map of field facts at each leaf. A definite ID means a present
nonempty string; definite null means a present null; unknown entails nothing.
Join conflicting facts to unknown. Read initial context directly and infer IDs
from required `id` schemas for input, event and correlated outcome payloads.
Never infer a result from a receipt or an uncorrelated reply. A successful
assignment updates the targeted fact; a failed turn publishes no new fact.
Treat inference as a proposal. Check the actual chart indexes, initial facts,
all possible selected edges, post-assignment facts and closure independently.
Insufficient precision, ineligible structure or exhausted proposal fuel gives
**no proof**, never a witness of failure.

Restrict this analysis to one parentless actor, flat leaves and top-level
finals, unconditional exact event transitions, plain targets, single-field
literal/reference patches and worker-only waiting states. Exclude parallelism,
history, child actors, timers, internal events and node entry/exit actions.
Check the pending owner's identity and source, not the set of possible
payloads or generation numbers. An accepted advance has no data effect.
A nonacceptance preserves the old snapshot by kernel rollback.

Keep the transfer to **entry** separate from publication. The context after
successful assignments and before `Tree.invoke` is relevant even if evaluating
the request, incrementing a counter, projection or publication subsequently
fails. A settled theorem alone does **not** prove required reads safe. Nor does
an ID type imply equality with an earlier result. These are separate claims.
No theorem here certifies compilation, translation, the TypeScript runtime,
external services, successful initialization, progress or live recovery.

## State certificates

Import [Reprise.Proofs.Verification.Invariants](Reprise/Proofs/Verification/Invariants.lean).
Names are in `Reprise.Verification.Invariants`.

- [Fields](Reprise/Proofs/Verification/Invariants/Fields.lean) proves the
  interpretation of schema evidence using the loop in `Core.matchesSchema`.
  [Transfer](Reprise/Proofs/Verification/Invariants/Transfer.lean) connects
  `decode` to `Core.readExpr` and `transfer` to `Core.assign`. Only zero
  patches or one patch with exactly one key are eligible. Never serialize
  simultaneous writes as sequential singleton patches. The reserved event
  field `type` is not inferred from payload schemas.
- [Check](Reprise/Proofs/Verification/Invariants/Check.lean) provides
  `propose d limit`, `eligible d` and `check d rows visit`. The producer
  scans transitions until a full pass no longer changes the rows. The
  default 32-pass limit is a cost bound, not a bound on steps. The checker
  takes arbitrary rows. It ignores producer order, requires coverage of
  initialization and of all indexed successors, and checks **each** row,
  including duplicates. The default `visit` accepts every landing.
- [Selection](Reprise/Proofs/Verification/Invariants/Selection.lean) uses
  actual ingress, `selected_worker`, single-root routing and the [event
  selection proof](Static.md#kernel-connection). A worker state must have
  a single success and a single error handler and no external handler.
  The previous invocation is consumed before exit. No other path to an
  assignment is assumed. [Coverage](Reprise/Proofs/Verification/Invariants/Coverage.lean)
  recovers the same root, input schema, context facts, active leaf and
  pending ownership invariant from publication. `invariant` and
  `valid_root` quantify over [Reachable](Verification.md#domain).
- `ids_sound` lifts `ids rows states key` to `HasId d states key`.
  `sound` and `verify_sound` handle the companion shape
  `stateIn state ⇒ not (eq ($context.key) null)` by proving the stronger ID
  claim. This is incomplete, e.g. even a definitely non-null integer is
  not an ID. Unreachable rows can also cause a false alarm.

[Booking](Reprise/Proofs/Verification/Invariants/Booking.lean) pins a full
`compiled%` literal. `Booking.checked` verifies the generated rows by kernel
reduction. `Booking.reservationId` checks all five states;
`Booking.companion` derives `reservedHasId.Safe Booking.definition`.
The `reserve` success stores the required result field. The initial
`reserved` entry and the path back from a mail error both establish the
same ID type. No confirmed reservation failure leads there. The source
and companion are compared against the pinned terms in the
[tests](tests/Invariants.lean), not trusted as hypotheses in these theorems.
When `CONFIRM` clears the ID, actual request failure rolls back. The
checker conservatively propagates even that speculative context through
the retry edge: loss of proof is not evidence of a settled violation.

## Specialization and proof-driver handoff

```lean
import Reprise.Proofs.Verification.Invariants.Booking
open Reprise.Verification Reprise.Verification.Invariants
set_option maxRecDepth 8192
set_option maxHeartbeats 5000000

theorem generated : reservedHasId.Safe Booking.definition :=
  verify_sound (limit := 32) (by decide +kernel)
#print axioms generated
```

For other charts use the [same complete artifact and rule quotation, identity
checks and transitive axiom audit](Static.md#check-an-application). Import
`Reprise.Proofs.Verification.Invariants` and
`Reprise.Proofs.Verification.Static.Literal`, not a named chart. After
ordinary validation, preflight `eligible`, `supported`, `propose`, `check`
and `impliesRule`. A positive Boolean is not proof: require the checked
specialization of `verify_sound` with the exact `Rule.Safe` statement.
The row certificate is not an evidence identity: always bind the complete
artifact, bindings, rule, semantics, checker and build. Do not choose the
checker by machine name. The [local CLI](../../src/README.md#require-a-kernel-proof)
uses the same theorem and quotation as this example.

## Proving a required read

Import [Reprise.Proofs.Verification.Requests](Reprise/Proofs/Verification/Requests.lean).
`Requests.Safe d site` is a statement about raw kernel executions, independent
of the producer, facts and certificate. `Booking.confirmation` proves it for
`Booking.noticeId` (notifying, notice, mail.confirm@1, reservationId). To
specialize it on another compiled artifact, use `Requests.verify_sound
(limit := 32) (by decide +kernel)` at that exact statement. Inspect the
transitive axioms of the resulting theorem, not just `verify_sound`.

1. `Requests.bound_sound` pins the indexed node, invocation ID and source,
   exact request schema lookup and an actual occurrence in the sorted map.
   `Requests.visit` checks each occurrence against **incoming** facts.
   `knownId_sound` uses `Models.get`, `required_sound` or literal classification
   and `read_eq` on the expression. No entry actions are allowed.
2. [Attempts](Reprise/Proofs/Verification/Invariants/Attempts.lean) exposes
   `initial_entry` for every input that parsed, and `step_entry` for
   `StepEntry`: a reachable predecessor, successful compatibility, ingress,
   actual event selection or correlated worker group, target and successful
   patch. There is **no premise on the outcome** of entry, the raw turn or
   publication. Use `AtEntry` to obtain the visit, concrete scopes and the
   equation for the remaining execution. Unfold `enterThen`, rewrite
   `TreeM.run_bind` and [enter_eq](Reprise/Proofs/Verification/Invariants/Entry.lean).
   In the invocation branch unfold `Core.Tree.invoke` to see the actual
   `Tree.request` before the generation check. `entry_safe` proves the
   equations to this exact loop and continuation on the actual draft. In
   these scopes **every** occurrence of the field would return a present
   value fitting `id`, even if an earlier field faults before it is read.
3. `execution_safe` and `sound` split all raw inputs, including failures at
   initialization, compatibility and ingress. `Published` relates the raw
   result to the decision after `Tree.attempt` discards tentative work.
   For exhaustiveness use `Valid.branch`, `advance_eq`, `event_miss`,
   `along_sound` and `raw_suffix`. The [reaction
   reduction](Reprise/Proofs/Verification/Invariants/Reaction.lean)
   discharges charge, exit, assignment and descent on the actual draft.
   Assignment error stops before entry. `enter_ok`, `Static.settle` and
   `Static.drain` rule out further reactions after a successful entry;
   failures stop the sequence. No successful completion of the turn may
   be assumed to justify the observation.

### Private observations

[Reads](Reprise/Proofs/Reads.lean) proves that erasing the ordered log
gives the same field loop, state/error bind and complete initialization and
step decisions. The log is separate from the draft: no continuation can
inspect it and an error stops the sequence without discarding earlier reads.
`Requests.invoke_reads` identifies the exact log of `Tree.invoke` with that of
the shared field loop, including allocation failures. `ReadSafe.observed`
connects the original per-entry certificate to the absence of a fault for
the certified key in that log. These are not proofs of coverage, transport
integrity or search completeness. [Native checks](tests/local-requests.mjs)
exercise replay and the private evidence boundary.

## Proving a result-to-capture relationship

Induct on `Reachable`, tracking the last accepted success on the earlier
history. Use `accepted_init` and `accepted_step`; use `Verification.rollback`
on nonacceptance. `Transition` retains the exact admitted command,
`Selected` with correlated generation and payload, the successful
`Core.assign` equation, and `Capture` on the **entire ordered** published
intent array (empty or a singleton here). [Values](Reprise/Proofs/Verification/Invariants/Values.lean)
provides `event_checked`, `assign_preserved`, `assign_from` and
`evaluate_from`. `Booking.reserve_result` relates the actual result ID to
the stored field; `Booking.notice_capture` relates entry at `notifying` to
the captured request field. These local lemmas do not establish that every
notice has a particular earlier success. Prove that history assertion and
exclude other sources of notices separately. The [specialist guide](Custom.md)
shows how a separate package does this for the complete Booking artifact.

From `formal/lean/` in the [pinned environment](README.md#build-and-check):

```sh
export LEAN_NUM_THREADS=2
lake build Reprise.Proofs.Verification.Invariants.Booking --wfail
lake env lean -DwarningAsError=true --run tests/Invariants.lean
lake env lean -DwarningAsError=true tests/KernelAxioms.lean
```

For a clean checkout build the entire library before the axiom test; it
also imports other proof suites. Run the root `formal/lean/check.sh` for
the full checks. The portable cases exercise actual retries, stale and
unknown replies, invalid results and successful requests. The separate
synthetic limit probes test rollback, not reachability.
