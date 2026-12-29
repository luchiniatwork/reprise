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

Use [guard syntax and semantics](core.md#expressions-and-guards), including boolean literals, `not`, nonempty `and` and `or`, scalar `eq`, integer `gte` and `stateIn`. Only scalar `$input.field` and `$context.field` references on the **root** are available. Machine-only vector operations and arithmetic are not property syntax. Validate both operands and all branches, even when short-circuited. No event, worker result, error, receipt, request, child or draft scope. Two additional single-key conditions may appear anywhere a condition is allowed, not as scalar operands:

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

`evidence` identifies the machine (`machine` with ID and version), `profile`, definition `fingerprint` including bindings, `artifactDigest` of the complete compiled definition, `semantics` (`reprise-properties/1`) and `propertiesDigest` of `{semantics, companion}`. Use [canonical JSON and SHA-256](core.md#compilation) for each digest. Change the semantics identifier when rule meaning changes. Include `verifierBuild`, the actual local `executionModel` (`typescript/reprise-local/1` or `lean/reprise-local/1`), `assumptions` and `domain`: exactly one verified journal, with its entry count and digest over the entire restored journal including lineage, inputs, receipts, refusals and decisions (excluding archive-only `causes` and `seal`). No search, sampling or cache. Never transfer evidence by business version alone.

Keep reports, diagnostics, replay errors and records private. A result can reveal facts about private data even without embedding its values. Recorded inputs and outcomes are taken as supplied; replay does not establish that any external effect happened. See the [local usage guide](../src/README.md#check-a-recorded-run).

## Bounded search

`await searchProperties(start, companion, search, verifierBuild)` checks a single initial input or retained prefix and its sampled continuations. Pass parsed, trusted local data as for `verifyJournal`. Choose exactly one start:

- `{timeline, machine, bindings?, input}` as for [createActor](runtime.md#api). Compile and initialize normally. Failed or invalid initialization means **Unknown** for each rule, with no search states or attempts. An accepted initialization can itself **violate** a rule at p0/r0.
- `{archive, revision, timeline}`: restore the **whole** archive, then fork through the accepted position of `revision`, inclusive, on the supplied fresh timeline. Keep lineage and every intervening attempt. Ignore the discarded future only **after** validation. Unavailable revisions, bad archives, timeline collisions and invalid options are errors, not partial checks. A checkpoint alone is not a start.

For CLI requests, use trusted UTF-8 JSON files with unique keys and exact integers. Reject invalid UTF-8 before parsing in both bounded and proof modes (exit 2); never substitute replacement characters in a target or sample. The [parsed JSON boundary](core.md#source-language) applies after decoding.

Use the [explorer's exact search options and sample order](runtime.md#bounded-exploration). Rebuild the monitor from genesis through the start. Count each retained accepted observation once. Traverse breadth first, applying the ordinary decision and worker correlation checks. Count every hypothetical attempt; refused attempts make no observation or successor. Check **each** accepted successor and increment each applicable trigger count **before** testing for a duplicate or a full state budget. Never add a node beyond that budget. Do not recount the shared path to an edge. The key is the canonical private snapshot except root revision, paired with all referenced history facts **after** observation. Neither counters nor past failures affect future tests.

Return companion diagnostics or `{ok:true, results, evidence}`. Report aggregate observations and triggers and the first failure per rule, in companion order. A failure in the retained prefix takes precedence (`sampleIndexes: []`). Otherwise report the first shortest accepted suffix **within this explored search**, breaking ties by sample order. `sampleIndexes` identifies just those accepted edges, not refusals on other paths. `position` and `revision` refer to the reproduced journal. A nonempty check without failure is **Bounded**, even when no limit was hit. Zero triggers never proves unreachability.

Use the same identity, build and execution model as run evidence. The private `domain` of kind `search` includes `start` (kind, position, revision, digest over the exact starting journal), the ordered `samples`, requested bounds, encountered `limits`, `states` (admitted unique nodes including the start), `depth` (greatest accepted suffix length checked), `steps` (attempts) and counts by `outcomes`. Bounds exclude the prefix. Do not infer coverage of other initial inputs, unsampled deliveries, timings or orders, or distance to revision overflow. There is no proof or result cache.

## Native companion checks

Use `bun scripts/verify.mjs --lean` before the ordinary arguments to select the [private Lean session](runtime.md#private-lean-session) explicitly. Supply executable JSON, not unlowered Cedar text. This client checks scalar companion conditions (including named scalar context fields), not collection operands or selector syntax. Use the native proof translator's maximum condition depth of 128. Reject unsupported input; never retry with a different kernel. Use `--lean --requests` to check speculative request reads with the same kernel. The existing shared-subset TypeScript workflows remain available.

Use the same accepted observations, ordered bounds, strict history facts, first-failure pointers and full witness reproduction as above. A local refusal can differ from a bare core step. Preserve those attempts in the archive, not in a portable draft that would alter the history. Native verification must reproduce existing valid counterexamples with the original identity. Never rewrite older reports or count a successful replay as a theorem. With `--require-proof`, recompile and validate using the selected kernel before the independent proof application.

## Required request reads

Opt in with `bun scripts/verify.mjs [--lean] [--require-proof] --requests REQUEST.json`. Supply `{start, search}` without a companion, or include `companion` to check both. Keep the companion results at the top level and a separate `requests` report for the inferred obligations. Check **every** `id` (not `id?`) request field of every compiled root worker invocation, in compiled node order then sorted field order. Do not infer obligations for child actors, receipts or recovery policies. There is no new author syntax. An empty set cannot pass the requested gate (exit 3).

A site is `{state, worker, src, field}`: absolute compiled node ID, invocation ID, versioned worker source and request key. Use the source pointer to the input expression as the result ID and identify its binding separately. At the evaluation of that key, require a present nonempty string in the actual entry scopes **after** exit, transition and entry actions. This includes initialization and failed attempts, even if no request is captured. Do not count a field skipped after an earlier fault. Do not infer safety or failure from a settled checkpoint, `enter`, a `type` error alone, or the list of intents.

Use the same search inputs, limits and ordinary decisions as above, without companion monitor bits. Count all attempts including initialization as observations and actual reads as triggers. Observe the retained prefix and each attempted edge before pruning. Report a failure only after replay from genesis reproduces the same decision and exact offending read. Include the failed attempt itself in `sampleIndexes` for a suffix failure. A failed initialization has position zero and null revision. Without a read failure or accepted start, report **Unknown**. With `--witness` and a read ID, save the private reproduced **archive**, not a companion counterexample; `--draft` is for companion rules only. No observation is added to the journal, trace, public projection, decision or checkpoint. Never run an adapter or service.

On the Lean path, record the required root fields in the evaluator's sorted order, including repeated invocations. Classify each evaluated ID as valid, null or invalid (including an expression error). Stop at the first evaluation or write error, even on an optional or unrelated field. Keep the reads when allocation, settlement or publication later fails. Local wrapper refusals and failed ingress make no reads. Recompute from genesis under the original issuers, including refusals. For a suffix failure fork under `<timeline>/read/<zero-based site index>`, verify each complete decision, then re-import and require the same first failing position and ordered reads there. A retained failure needs no new fork. Reject a failure candidate with zero triggers. Checking a returned witness does not establish that the trusted scan returned every failure. Keep the private observations out of the witness and summary. Bound proof requests across both obligation sets and revalidate targets with the selected kernel.

Use `reprise-request-ids/1` as the separate semantics. Hash `{semantics, sites}` as `propertiesDigest`. Bind each proof input by canonical SHA-256 of `{machine, definition, semantics, sites, index}` and bind the exact selected site as `ruleDigest`. The full artifact includes the request expression and all worker bindings. Supply state, field, transition, assignment and schema pointers for diagnosis; these source explanations are not separate proof claims. Never print evaluated values, literals, selector names or plans, raw samples or archives in the CLI report.

For direct context references, `derivation.writes` is a **structural** inventory of root transition, entry and exit writes. Point at the authored assignment field or mutation operation, preserving array indexes. Distinguish clears, literals, references, selectors and other computations without expanding dependencies. `firstFailure.route` follows root trace order, not write order. Include relevant lifecycle actions (including initialization) separately from selected transitions. Use only earlier accepted turns and the reproduced failing attempt. Selection alone does not establish that an action ran: omit uncertain write pointers. These partial explanations neither identify a unique causal write nor establish that a field was read. Only the evaluator observations determine reads.

## Local proof-required gate

`bun scripts/verify.mjs --require-proof REQUEST.json` (also `--require-proof --demo order`) takes the **same** request and optional witness outputs as bounded search. It requires a trusted checkout, exact `VERIFIER_BUILD` and the pinned Lean tools. It does not load proof packages, read previous results or accept certificates. Without the proof flag, **Bounded** is the strongest possible success. The default shared-subset search remains Bun-only.

Run the ordinary search including reproduction first. Recompile the original source with its bindings (for a prefix, the restored archive's source). Revalidate the complete companion against the original schemas. Require agreement with the search identity and rule order. For each rule check a fresh application on the complete typed artifact, not a projection or a graph chosen by ID. Compare the ordinary Lean compilation and serialized theorem inputs with the target. Translate the rule **including its ID**: preserve scalar types, decode escaped dollar literals and field references, fold nonempty `and`/`or` lists to the right (a singleton is its element), preserve all other syntax. No weakening, sampling, defaulting missing facts or discarding unsupported branches.

The [static checker](../formal/lean/Static.md) covers boolean combinations of paths and strict history facts on eligible single-root charts. Use its bounded producer (32 expanded points), **not** a bound on histories. A positive preflight is not evidence. Require a successful live Lean kernel check of `Rule.Safe` by `Reprise.Verification.Static.verify_sound` for the exact translated terms and audit the specialization's transitive axioms (only `propext`, `Classical.choice`, `Quot.sound`). This covers all accepted Lean `Core.initialize` inputs and all finite sequences of raw JSON `Core.step` attempts. No TypeScript equivalence, correctness of the source compiler or translator, assumption of trigger reachability, external effects or liveness follows.

For a state rule `stateIn state ⇒ not (eq ($context.key) null)`, also support [inductive ID certificates](../formal/lean/Invariants.md) with `Invariants.verify_sound` and the same exact `Rule.Safe` statement. For inferred reads require `Requests.verify_sound` at `Requests.Safe chart site`, covering **all** raw initialization inputs including failed entry and every raw step from any reachable snapshot. The certificate must establish the required schema and actual `Core.readExpr` result at `Tree.invoke` / `Core.evaluate`, without assuming acceptance or request success. Use at most 32 proposal passes, not a bound on executions. Restrict both inductive checks to flat single roots with plain unguarded transitions, zero or one singleton patch per edge and isolated worker waiting states with both outcome handlers. No child actors, nesting, timers, parallelism, history, node actions or internal events. Inconclusive joins (including propagation through a later rollback) cannot prove safety or establish a violation. Neither theorem asserts ID provenance, delivery or successful request construction.

Keep bounded `evidence`, counts and `searchStatus` distinct from `proofEvidence` and each result's `proof`. Include the same identity, trusted build, source digest, toolchain, execution model, assumptions, domain, checker and limit. `sourceDigest` hashes the canonical object mapping verifier source and build-input paths to their UTF-8 contents (see the [local adapter](../scripts/verify-proof.mjs)); this is provenance, not authentication. Bind each application by canonical SHA-256 of `{machine, definition, semantics, companion, index}` (`machine` is authored source, `index` zero-based), plus the digest of the translated rule (`id`, `when`, `assert`; scalar operands tagged `literal`, `input` or `context`). Record the checked theorem, statement, axiom dependencies and application source digest on success. These identify a check, **not** transferable proof credentials.

- **Proved** only on successful specialization and audit. Report observed triggers from bounded testing separately; zero is not an unreachability proof. The theorem does not require a successful sample initialization.
- **Violated** only for a reproduced failure. A proof and a violation on the same target are a verifier error. Do not skip proof checks just because a replay failed the rule.
- Otherwise **Unknown** with a reason (unsupported fragment, open obligations, point or resource limit). Even a successful **Bounded** search cannot satisfy the gate.

Exit 0 only if **every** requested rule and inferred read is proved, 1 for a reproduced violation, 3 for incomplete proof without a violation, 2 for invalid requests, unavailable tools, mismatches or verifier errors. Keep Lean diagnostics, proof inputs and witnesses private. The [local guide](../src/README.md#require-a-kernel-proof) describes resource limits and the trust boundary.

## Specialist proofs (opt-in only)

See the [specialist guide](../formal/lean/Custom.md) and [reviewed proposition](../examples/proofs/notice/Statement.lean).

`bun scripts/verify-custom.mjs --require-proof --trusted notice REQUEST.json` is a **separate trusted Linux job**, not a mode selected by a definition or imported file. Use the pinned Nix shell and `VERIFIER_BUILD` as above. Supply an initialization `start`, optional `companion`, `search`, and `attempts` (ordered local samples, at most 128, for a separate replay). Alternatively use `--demo booking` or `--demo mismatch` instead of the file. Require all companion, inferred request and custom proofs. Never run on untrusted checkouts or pull requests. The ordinary author CLI, CI, inspector and runtime neither discover nor load consumer packages.

The `reprise-custom/1` library exposes the exact Lean kernel attempts, accepted causes, settled roots and paths, ordered published intents and immutable requests. Histories are newest first. Include initialization, including unsuccessful initialization, and every raw step after accepted initialization, without bounds on the history. For `notice`, quantify over **every** published `.invoke 0 p` with `p.id = "notice"`. Require an earlier accepted root `done` for `reserve` with the matching pending ID and generation immediately before that success, and **no later such success before the notice**. Require its **result** and `p.request` to contain the same nonempty `reservationId`. A receipt, current context, same-turn success, attempted delivery, failure, unknown or stale reply cannot supply this evidence. This does not certify a provider, message delivery, compiler, TypeScript equivalence, recovery or liveness.

Review `Statement.lean` independently. A trusted registration, never a request, selects it, the proof source and an independent executable observer. Require the exact closed theorem `Proof.checked : Reviewed.Property Reviewed.chart`, with no extra premises or universe parameters. Bind its meaning to the complete reviewed statement source and its support dependencies. Compare the entire typed `Reviewed.chart`, including bindings, against live TypeScript and Lean compilation. Require kernel replay of the consumer declarations in a fresh environment and the same transitive axiom policy as built-ins. Package output, a theorem name, a prebuilt module or a stored report is not evidence.

Bind canonical SHA-256 identities to the original machine, compiled artifact, profile, fingerprint, semantics, property ID and reviewed source, consuming package, support sources, dependency and toolchain pins, verifier sources and build. Require separate trusted pins **before** running consumer code. Build from fresh sources each job. Check only reviewed code in disposable, resource-limited, network-disabled isolation without credentials, host home, services or package scripts. No fallback when isolation or pins are unavailable. An incompatible change requires review and a new check, not a new chart format.

Before reporting candidate pins or starting an isolated build, check the preprovisioned support Lake manifest, Cedar preparation recipe and exact Cedar and Batteries inventory against independently fixed digests. Require the complete import closure from both reviewed roots. Neither a local manifest nor a scan defines the expected inputs. Validate the flat path-to-digest map and its identity before formatting it, and check the exact manifest serialization before using listed paths. Reject missing, extra, linked, nonregular or changed inventory entries and unsafe paths as verifier errors (exit 2). Stage only the checked sources and build inputs. Never download, repair or repin dependencies during this check.

For both Statement and Proof, treat definite launch or transport failures as verifier errors (exit 2, no report or witness), even after a reproduced violation. This includes spawn errors, timeouts or overflow reported by the host, signals, malformed results, output beyond the 16 MiB pipe limit, stdout on failure, and either empty stdout or nonempty stderr on success. Only a clean exit 0 can supply an object for the next stage, never a verdict. With valid streams and no separate fault, a nonzero exit with empty stdout still gives the stage-specific **Unknown**, including normal source rejection. This is a known limitation: the launcher cannot distinguish all tool, isolation or resource failures from rejection. Never infer the cause from diagnostic text.

Add `custom` alongside the ordinary reports, with proof identity, domain, assumptions, reviewed statement link, audit and per-rule status. Keep the observer's restored journal identity, trigger count and first failure separate. Inspect published intents before remembering this attempt; check ordinary worker correlation. Report **Violated** only for a reproduced failure, never for a changed target, unavailable package, timeout or failed proof. Do not print private values; `--witness NEW_FILE` saves the reproduced custom violation archive privately. Reject contradictory proof and replay. Use the proof-required exits above, including 2 for invalid evidence or build errors and 3 for incomplete obligations.

## Replay and private handoff

For each **Violated** rule, reconstruct its suffix from the predecessor chain. Fork the starting actor in a separate namespace (`<timeline>/witness/<zero-based rule index>`; reserve these IDs too). Record each selected sample under that timeline without altering the envelope, actor, generation, capture or receipt. Require the complete decision at each step to match the search. Export the journal, verify it from genesis and recheck the rule at the same first failure, including its source pointers. Any divergence is an error; never report an unreproduced violation. No part of this operation dispatches work.

The result's `counterexample` is a private `reprise-counterexample/1` document: `archive`, `companion`, `identity`, `journalDigest` and the **single-run** `rule` result. This handoff carries no search, build or proof claim. `await openCounterexample(parsed)` restores it, recompiles the rules and recomputes the digests, result and pointers; require exact agreement. The returned `actor` is for local inspection only. Select `rule.firstFailure.position`, even if the retained recording continues. Highlight root `take` transitions from this entry and their mapped source locations. `previous` is the preceding **accepted** `{position,revision}`, or null at initialization. Fork there with a fresh ID to try alternatives, never edit the evidence. A fork still uses the pinned definition. Test a fix from fresh initialization.

The returned `draft` contains inline sources and [portable case](core.md#language-neutral-cases) inputs through the failure, not expectations. A refused local wrapper can become accepted if stripped of timeline or worker checks. Omit turns whose bare core decision differs and report their `omittedPositions` separately. Review and redact all data before sharing, supply independent expectations, and check the intended positive behavior too. Only open trusted, size-limited files locally; verification detects inconsistencies, not a replacement by another internally valid recording. See the [CLI and inspector handoff](../src/README.md#search-for-a-counterexample).
