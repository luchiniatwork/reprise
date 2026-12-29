# Verify a machine

Use a [companion file](../../specs/verification.md#companion) to check a business rule without turning it into a guard. Or infer required ID checks from worker invocations and bindings without a rule file. Neither changes the machine, journal or decisions. **Start with Bun.** Lean is optional for shared-subset bounded checks. After the [native setup](../../src/README.md#run-a-private-lean-session), use `--lean` first on the same CLI for companion checks and `--requests`, including the optional proof gate. Use the [offline Lean build](../../formal/lean/browser/README.md) rather than the default inspector for Lean-only companion witnesses.

## Find an unpaid shipment

[Order v2](../../examples/order.machine.json) handles `DISPATCHED` in `open.readyToShip`. Moving that handler to `open` also lets `open.awaitingPayment` ship. Both versions compile. This rule in [order.properties.json](../../examples/order.properties.json) distinguishes them:

```json
{
  "id": "paid-before-shipping",
  "when": { "stateIn": "shipped" },
  "assert": { "previouslyAccepted": "PAYMENT_RECEIVED" }
}
```

Only a **strictly earlier accepted external root event** counts. A refused payment, an internal raise or a payment that ships on the same turn does not count. This checks machine history, not bank records.

From the root of a clean, trusted checkout with Bun 1.4.4, no install or server:

```sh
export VERIFIER_BUILD="$(git rev-parse HEAD):bun-$(bun --version)"
bun scripts/verify.mjs --demo order
private=$(mktemp -d)
bun scripts/verify.mjs --demo broken-order --witness paid-before-shipping "$private/order.json"
```

The original reports **Bounded**, with one shipping trigger. The broken demo changes only a disposable copy. Expect exit **1**: sample 0 takes `/machine/states/open/on/DISPATCHED` at position 1, revision 1. The CLI prints a JSON summary; the witness contains **private** data.

Run `bun run build`, open `build/examples/inspector.html` locally and choose **Open counterexample** → `order.json`. Verify from genesis, then **Fork before failure** at p0/r0. Send `PAYMENT_RECEIVED`, then `DISPATCHED`. The sandbox ships at r2 without changing the evidence. A fork keeps the broken definition. Test the fix from initialization: reject early dispatch **and** show that paid shipping still works, as in the [shipping case](../../tests/cases/order-ship.case.json). See the [walkthrough and regression draft](../../src/README.md#open-a-private-witness).

## Check your own chart

- **Recorded run:** pass `await actor.export()`, your companion and the build ID to [verifyJournal](../../src/README.md#check-a-recorded-run). Rebuild history from the verified journal, not a checkpoint. `ok` means valid input, not that every rule passed.
- **Search:** save the `request` object from the [request example](../../src/README.md#search-for-a-counterexample) as a private JSON file. Run `bun scripts/verify.mjs REQUEST.json`. Supply `{start, companion, search}` as JSON **values**, not filenames. Match the machine ID and business version. Include bindings for workers. Choose one initial input or a recorded prefix, ordered samples and explicit depth, state and step limits. The first failure is shortest only within that explored sample search.
- **Required reads:** run `bun scripts/verify.mjs --requests REQUEST.json`. The companion is optional. `requests.results` covers required `id` fields on root worker invocations, not nullable fields, child actors or recovery policies. No worker runs.

Use trusted, size-limited UTF-8 JSON with distinct keys. Keep inputs, local reports, errors, drafts, witnesses and inspector screens private. CLI summaries omit raw values but expose identifiers, pointers, counts and digests. A digest does not authenticate a file.

## What a result means

Read **each** result. For proof runs, `searchStatus` (or custom `replayStatus`) and trigger counts describe only bounded observations. Check `executionModel`: the default uses TypeScript, `--lean` uses Lean. The specialist observer is separate. Zero triggers do not establish unreachability.

| Result | Evidence |
| --- | --- |
| **Bounded** | No violation on this run or sampled search. Not a proof, even if no limit was hit. |
| **Violated** | A concrete failure reproduced by replay. Inspect `firstFailure` by position: a failed attempt can keep the earlier revision. |
| **Unknown** | No conclusion. Check `reason`, for example no accepted initialization, unsupported features, an open obligation or a resource limit. |
| **Proved** | A live Lean-checked theorem for the exact typed target, under the stated assumptions and domain. Not evidence that the trigger occurs. |

Exit **0** means all requested checks passed in the selected mode. **1** means a replayed violation, **3** an incomplete check without a violation (including no required reads with `--requests`), **2** an error such as invalid input, unavailable tooling, replay divergence or contradictory evidence. Never treat a failed proof as a counterexample.

## Require proofs

Keep `VERIFIER_BUILD` set as above. Use the [pinned Nix shell](../../formal/lean/README.md#build-and-check) on trusted code and inputs. For a required check, replace `--demo order` with the reviewed `REQUEST.json`; pin which companion and bindings you require. Only exit **0** with `--require-proof` passes the proof gate.

```sh
nix develop --no-update-lock-file --command bun scripts/verify.mjs --require-proof --demo order
nix develop --no-update-lock-file --command bun scripts/verify.mjs --require-proof --requests --demo booking
```

To run the same built-in gates with Lean search, follow the [private session commands](../../src/README.md#run-a-private-lean-session) including Cedar preparation and the build ID with both tool versions. Order gets two proofs. Booking gets one [settled state rule](../../examples/booking.properties.json) and five inferred read proofs. Companion rules cover every accepted initialization and all finite raw step histories of the [Lean kernel](../../formal/lean/Verification.md). Read obligations also cover failed initialization and attempted reads before rollback. Proposal limits bound the checker, not the histories in a successful proof.

Compare `proofEvidence` and each `proof` with the intended [target and scope](../../specs/verification.md#local-proof-required-gate): full compiled artifact, fingerprint including bindings, profile, rule or site, semantics, checker, build, toolchain, assumptions and domain. A business version, theorem name or previous report is insufficient. The verifier trusts the checkout, supplied build identity, compilation and translation. It does **not** prove compiler correctness, TypeScript equivalence, host behavior, delivery, progress or live recovery.

### Valid ID or correct ID?

With `--requests --demo broken-booking`, a simulated reservation refusal leaves a null ID in `reserved` at p2/r2. `CONFIRM` then fails at the actual request read at p3/r2 with no intent. With `--requests --demo cleared-booking`, a transition clears the ID before rollback. Only the read has a reproduced violation. The settled rule is **Bounded** in search and **Unknown** in proof mode. A [read witness](../../src/README.md#check-required-worker-ids) is a private archive for `importJournal`, **not** an inspector counterexample.

Substituting `$input.customerId` for the reservation ID still supplies a valid `id`. The separate [reviewed notice proposition](../../examples/proofs/notice/Statement.lean) requires the immutable published request to match the latest strictly earlier accepted, correlated `reserve` **result**, not a receipt or current context. The isolated `mismatch` demo proves the type check but reproduces C7 instead of R7. The original custom proof does not apply to that changed target.

## Implementation and limits

The five phase plans below are the original design record. Use the [current contract](../../specs/verification.md) for behavior.

| Plan | Delivered scope and checks |
| --- | --- |
| 1. [Properties](01-properties.md) | [Root guard and strict history monitor](../../src/verification/monitor.ts) on settled accepted entries; [run tests](../../tests/verification.test.mjs). |
| 2. [Counterexamples](02-counterexamples.md) | [History-aware bounded search](../../tests/search.test.mjs), genesis replay and [read-only inspector handoff](../../tests/inspector-view.test.mjs). No arbitrary starting snapshot or exhaustive coverage. |
| 3. [Static analysis](03-verified-analysis.md) | [Control-flow certificates](../../formal/lean/Static.md) for path/history booleans on eligible single roots, including compound initial descent, inherited unconditional exact handlers and plain targets. No guards, actions, workers, parallelism or timers. [Live tests](../../formal/lean/tests/proof.mjs). |
| 4. [Invariants](04-inductive-invariants.md) | [Inductive certificates](../../formal/lean/Invariants.md) for non-null context checks in a given state (via ID facts) and required request ID reads. Flat single root, plain unguarded edges, at most one singleton patch per edge and isolated worker waits. No nesting, children or node actions. [Live tests](../../formal/lean/tests/requests.mjs). |
| 5. [Custom proofs](05-custom-proofs.md) | [Versioned Lean interface and isolated consumer](../../formal/lean/Custom.md) for the pinned Booking notice rule only. The observer checks one supplied journal. [Specialist tests](../../formal/lean/tests/custom.mjs) are opt-in, never ordinary CI. |

## Acceptance checklist

Run from the repository root with the build ID above. Each check below expects exit **0**, including checks that assert negative CLI exits internally.

1. **Local checks:** `bun test tests/verification-acceptance.test.mjs` checks the [private handoff](../../tests/verification-acceptance.test.mjs), rollback, redaction and bad input. Run `bun run build` for all Bun checks and the offline bundle. Then `python3 scripts/check-inspector.py /path/to/chromium` exercises the [browser walkthrough](../../scripts/check-inspector.py) with disposable local fixtures. Follow the [sandboxed Chromium runbook](chromium.md) for both pages.
2. **Built-in proofs:** `LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bun formal/lean/tests/acceptance.mjs --builtins` checks the [real gates and target identities](../../formal/lean/tests/acceptance.mjs) on Order, Booking, broken variants and an unsupported rule. For the full proof, axiom and conformance suites run `nix develop --no-update-lock-file --command bash formal/lean/check.sh`.
3. **Specialists only (blocked):** support, driver and toolchain inputs have changed since the protected pins. Do not run or repin without independent review and separate authorization. First follow [statement review, pins and isolation requirements](../../formal/lean/Custom.md#run-the-separate-trusted-job). Lean packages can execute code. Never use an untrusted checkout, PR job or unreviewed package. Only on the specified isolated, credential-free x86-64 Linux host, run `LEAN_NUM_THREADS=2 nix develop --no-update-lock-file --command bun formal/lean/tests/acceptance.mjs --trusted notice` for both real CLI demos, then the [isolated negative checks](../../formal/lean/Custom.md#focused-checks). Stop on changed pins; review and recheck rather than automatically updating them.
