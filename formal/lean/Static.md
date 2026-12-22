# Static certificates over the executable Lean kernel

## Semantics and eligibility

The claim for a typed `Definition d` and translated `Rule r` is `r.Safe d`
([history semantics](Verification.md)). The domain starts with **any accepted**
`Core.initialize d input` and continues with **any finite list of raw JSON**
arguments to `Core.step`, not a supplied checkpoint or finite input sample.
There is no claim about availability of a valid input, progress, external effects,
compiler correctness, the host or equivalence to another implementation.

The finite invariant is a list of pairs: one settled leaf and the `r.watch`
monitor **after** observing it. The concrete invariant also requires exactly one
parentless actor at incarnation 0, no pending work, local queue, timers or mail.
Input, context, captured history, clock, revision and logs are not analysis keys.
Only boolean combinations of `stateIn`, `previouslyIn`, `previouslyAccepted`
and boolean literals are in scope. A fact can become true on the same turn as
shipment but cannot discharge that turn's obligation.

Check the compiled chart, not just the authored syntax. Support ordinary leaves,
compound initial descent, top-level finals and unconditional, unique exact event
handlers with resolved plain targets, including aliases and inheritance. Reject
parallelism, history targets, guards, actions, denial, wildcard handlers,
eventless transitions, children, worker invocations and timers. Metadata and
public projections do not choose transitions. Additionally check the actual
kernel indexes and configurations used in the proof: reached configurations
must have a single leaf, no completion work, no eventless winners and no
entry or exit side effects.
Unsupported structure or failed closure cannot establish a property.

Use kernel chart operations for selection, exits, descent and active paths, not
a second interpreter. Cover all indexed handlers on the active path, including
shadowed ancestors. This covers every admitted event, without enumerating
names or payloads or proving handler priority. For every accepted event,
check the successor observation against **incoming** facts, then require its
pair with `advance` in the certificate, even on revisits. Check initial entry
with empty facts and no event. Include a no-event observation at every pair
for clock advances, including in final states. Nonacceptance (including invalid,
unhandled, failed and overflowing attempts) preserves the snapshot and facts by
rollback and monitor skip. `Rule.safe_of_invariant` lifts these obligations to
all histories. A rejected certificate is not a counterexample; use replay to
demonstrate violations. Membership alone does not establish reachability.

## Kernel connection

Import [Reprise.Proofs.Verification.Static](Reprise/Proofs/Verification/Static.lean).
The namespace is `Reprise.Verification.Static`. The only premise of `sound` is
`check d r cert = true`. There is no premise about compiler success, reachable
states, event coverage, a simulation relation, or correctness of the producer.

- [Selection](Reprise/Proofs/Verification/Static/Selection.lean) follows the
  nested loops of `Chart.select` and `Chart.winners`. From one leaf, selection
  yields no edges or a singleton from a consulted group. Every descriptor is
  the exact name or ends in `*`. Checking the actual group keys and their
  edges rules out wildcard matches and binds the event used in the monitor.
- [Chart](Reprise/Proofs/Verification/Static/Chart.lean) checks indexed nodes,
  proves completion is empty, and proves reduction-friendly versions of
  `active` and `exiting` equal to the kernel operations. Their only algorithmic
  difference is a structurally recursive merge sort proved equal to
  `List.mergeSort` for any comparator. Its fuel is derived from list lengths.
- [Reaction](Reprise/Proofs/Verification/Static/Reaction.lean) proves a frame
  invariant through `Turn.react` on initialization and on a single plain
  winner. It covers budget charges, exit captures, actions, entries, final
  status and descendant cleanup. `Batch.leaves` shows the actual
  `Chart.leaves` result depends only on the prior leaf and selected batch,
  not on input, context or captured history.
- [Coverage](Reprise/Proofs/Verification/Static/Coverage.lean) inverts the
  [decision rules](KernelProofs.md) on acceptance. Resuming the single root
  recovers its chart. A routed record targets that root; no worker can
  correlate. With no timers, an accepted advance changes neither leaf nor
  actor shape. Settlement and drain do not react again. The theorems
  `initial_cover` and `step_cover` thus recover the checked postcondition and
  single-root shape from the published snapshot.
- `sound` uses that coverage for the two obligations of
  `Rule.safe_of_invariant`. The rule fragment cannot read actor data, so
  using a dummy root in `observe` is justified by `independent`. The active
  paths and strict monitor are those of the kernel history.

## Check an application

[Order.lean](Reprise/Proofs/Verification/Static/Order.lean) contains the exact
compiled artifact and two explicit certificates. The kernel checks
`Order.paid : paidBeforeShipping.Safe Order.definition` and
`Order.cancelled : noShippingAfterCancellation.Safe Order.definition` by
reduction. [tests/Static.lean](tests/Static.lean) recompiles the current
authored Order with the ordinary Lean compiler and compares canonical bytes
for **all** serialized fields, checks both typed rules against the companion,
and runs the shipping case on the theorem input. These are boundary tests,
not proofs of compilation, translation or nonvacuity.

For arbitrary specializations, use the following pattern. This example checks
a fresh proposal rather than reusing the hand-listed Order points.

```lean
import Reprise.Proofs.Verification.Static.Order
import Reprise.Proofs.Verification.Static.Propose

open Reprise Reprise.Verification Reprise.Verification.Static
set_option maxRecDepth 8192
set_option maxHeartbeats 5000000

def chart : Definition := Order.definition
def rule : Rule := paidBeforeShipping
theorem generated : rule.Safe chart :=
  verify_sound (limit := 32) (by decide +kernel)
#print axioms generated
```

1. Compile and validate the machine, bindings and companion as usual. Check
   `eligible d` and `supported d` on **both** conditions. This checker is not
   an authored-input validator. It permits data declarations, projections and
   unused binding metadata, but no worker invocations or data predicates.
2. Replace the Order import with
   `Reprise.Proofs.Verification.Static.Literal`. Replace the chart RHS with
   `compiled% <Lean string literal>` containing the complete compiled definition
   JSON, not a wrapper, path or source. This [elaborator](Reprise/Proofs/Verification/Static/Literal.lean)
   uses the ordinary artifact codec, checks round-trip JSON and emits typed
   data, rebuilding maps from their entries. It rejects children. Use trusted,
   size-limited data with unique keys. Quote strings as Lean data, e.g. via
   Lean's string `repr`; never splice unescaped data into Lean source.
3. Translate the validated rule to the [typed terms](Verification.md) including
   its ID, nesting boolean lists as binary connectives. Use fresh fixed Lean
   declaration names. Compare the generated values back to the compiler and
   companion, as in the Order test. The codec, quotation, companion translation,
   toolchain and source-to-artifact binding are trusted outside the theorem.
4. [Propose](Reprise/Proofs/Verification/Static/Propose.lean) provides
   `propose d r limit : Option Certificate` and `verify d r limit : Bool`.
   The limit bounds **points to expand**, not histories in the theorem.
   Alternatively supply `⟨d.fingerprint, r, points⟩` and apply
   `sound (cert := cert) (by decide +kernel)`. A point is a leaf and the true
   facts in `r.watch` order, after observation. Duplicate or extra points
   cannot bypass checks. Run `lake env lean -DwarningAsError=true` on the
   generated application and audit its axiom dependencies too. A native
   preflight alone is not a proof. Unsupported input, resource exhaustion or
   an unclosed proposal gives no proof. Treat translation, verifier or
   evidence inconsistencies as errors, not successful checks.
5. For an independent trigger-exclusion proof, prove `(exclude rule).Safe chart`
   with its own certificate, then apply `never_triggered`. Otherwise report
   trigger observations from concrete replay separately.
6. External evidence must pin the full theorem name and checked application,
   full compiled-artifact digest, profile, definition fingerprint (including
   bindings), property content/digest and semantics, verifier and toolchain
   build, model, assumptions and input domain. The certificate compares the
   fingerprint and rule **and recomputes** obligations against the given
   artifact. It does not authenticate the digest. Never transfer results by
   version, fingerprint alone, or matching abstract points.

## Local driver and limits

The [author and CI command](../../src/README.md#require-a-kernel-proof)
uses [this adapter](../../scripts/verify-proof.mjs), not the native bridge.
It requires a trusted local checkout, build cache, PATH, tools and build ID.
It builds only the in-tree application module and its dependencies with
Lake (rehash, no downloaded build cache), then runs a fresh Lean process per
rule. No author-supplied build, path, package, module or argument is evaluated.
Lean is not a sandbox; use an isolated job with no credentials. Verify only
trusted, size-limited, unique-key JSON files, not an untrusted repository.
The [parsed JSON boundary](../../specs/core.md#source-language) applies.

1. [prepareTargets](../../src/verification/target.ts) revalidates the **whole**
   companion against the full compilation, checks identity against the live
   search and pins each property by index. Keep these targets private.
   For [inductive checks](Invariants.md), use the same function for
   companion rules and `prepareReadTargets` for inferred root worker ID reads.
   `Target.definition` rechecks the full source and artifact; `Target.readSite`
   independently infers and compares the entire ordered site list. `site%`
   quotes the selected typed site, not an expression supplied separately.
   The author inputs and translated rule have [separate digests](../../specs/verification.md#local-proof-required-gate).
2. Only hex-encoded canonical UTF-8 data varies in the fixed stdin command.
   [Target.read and Target.rule](Reprise/Proofs/Verification/Target.lean)
   compare the Lean compilation with the artifact and translate the original
   rule. A negative preflight can decline to prove, never certify a result.
   [Application](Reprise/Proofs/Verification/Application.lean) constructs
   string literal syntax nodes for `compiled%` and `property%` and reserializes
   the resulting typed values. The Bun adapter checks the digests, including
   its independent expectation for the translated syntax.
3. `Reprise.Local.checked` specializes `verify_sound` by kernel reduction in
   that process. `Application.audit` requires the precise closed statement
   and walks transitive axioms. Require success with warnings treated as
   errors. Reuse the data boundary and audit for other checkers, but supply
   the independently expected statement and bind any additional specification
   and build inputs. The command name or a digest alone certifies nothing.

Proof mode accepts regular UTF-8 requests up to 1 MiB, nesting depth 96
for start, search and individual rules, at most 16 obligations total (256
JSON values per authored rule including containers), and search bounds of 128 depth, 512 states and
4096 attempts. Over-budget requests are input errors. Per application the
target may use up to 128 KiB. Lean uses two threads, a 2048 MB memory
setting, 8192 recursion depth, five million heartbeats and a 60 s process
timeout (180 s total specialization budget). Exceeding these limits never
passes; recognized exhaustion gives **Unknown**, build/driver failures are
errors. The 32-point proposal limit does not bound the safety theorem.

Focused checks inside the pinned shell from `formal/lean/`:

```sh
export LEAN_NUM_THREADS=2
lake build Reprise.Proofs.Verification.Static.Order Reprise.Proofs.Verification.Application --wfail
lake env lean -DwarningAsError=true tests/KernelAxioms.lean
lake env lean -DwarningAsError=true --run tests/Static.lean
bun tests/target.mjs
bun tests/proof.mjs
bun tests/requests.mjs
```

The [differential checks](tests/target.mjs) compare translated syntax, full
decisions and every prefix report, including refusals, rollback and positive
shipping. These and the [end-to-end checks](tests/proof.mjs) test the trusted
boundary; they are not a refinement proof.
