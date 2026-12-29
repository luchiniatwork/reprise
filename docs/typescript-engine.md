# Transition to one execution engine

**Direction, not a removal notice.** Lean is the target execution authority. New [Cedar selectors](../specs/cedar.md), [structured context and catalogs](../specs/model.md) and [typed mutations](../specs/mutations.md) are Lean-only. The existing TypeScript compiler and interpreter remain supported for the common subset while clients migrate. They reject unknown syntax. Do not introduce a second chart format, downgrade a chart, or catch a rejection and silently switch kernels. Old evidence stays bound to its original definition and semantics.

## Gates, in order

1. Establish the native extension in the ordinary Lean compiler, step, journal and CLI. Keep the existing portable cases and differential checks as regression evidence for the shared surface. Run Lean-only cases separately. Keep Cedar versions, limits, source snapshots and model assumptions reviewable.
2. Provide a single typed execution client with explicit kernel capabilities. Inventory all uses of the TypeScript compiler, interpreter, journal, property monitors, search, counterexample viewer, proof drivers and example builders. Migrate Bun consumers to a local Lean library or supervised process. Keep public remote clients as clients; no access to private journals through the public protocol.
3. Demonstrate browser inspection, offline replay, forks, command forms, worker simulation and counterexample verification with a locally executing Lean artifact. A hosted API alone does not replace offline inspection. Measure startup, bundle size and simulation throughput against the current offline and Monte Carlo examples. Document any approved product trade-offs before changing defaults.
4. Re-run portable histories including refusals, timers, workers and parallelism, verify retained archives, reproduce counterexamples, compare decisions and exercise proof gates. Replace TypeScript-based test oracles with independent authored expectations before losing differential coverage. Publish a compatibility matrix, migration guide and support window.
5. Only after those gates and an explicit removal decision, deprecate and eventually remove the duplicate TypeScript engine. Keep the SDK, browser UI, transport, test tooling and independent game oracle where useful. Removing an implementation is not permission to rewrite history.

No removal date, remote migration, storage upgrade or new production provider is implied.

## Consumer inventory and support window

Both implementations remain supported for the common subset throughout migration. No end date or deprecation is approved. Keep historical evidence and its execution dependencies available until a tested replacement exists and a separate decision sets a window. A missing capability is an error, not permission to call another kernel.

| Consumer | Available now | Retirement requirement |
| --- | --- | --- |
| Local compiler, core and journal | [Typed private session](../src/README.md#run-a-private-lean-session); [CLI demo](../examples/local.mjs) with `--lean`. The existing synchronous API and [shared histories](../examples/histories.ts) stay intact. | Migrate each caller to awaited operations and scoped handles. Verify replay, worker capture and forks without changing old artifacts. |
| Authoring and simulation | The [authoring CLI](../formal/lean/cedar/machine.mjs) and [Castle v3](../examples/toy-battle/native.mjs) use the typed client. The [v2 driver](../examples/toy-battle/monte-carlo.mjs) retains TS simulation, differential comparison and native-only compact replay. | Keep the independent board, policy, oracle, rejection checks and v2 evidence. Measure representative batches before changing defaults. |
| Companion validation, monitors and bounded search | [Native checks](../formal/lean/Reprise/Local/Properties.lean) use the ordinary journal, shared search traversal, Lean rule translator and strict-history monitor. `--lean` replays each violation, including private witness and draft checks. | Keep [frozen digest and differential tests](../formal/lean/tests/local.mjs). The [new theorems](../formal/lean/Reprise/Proofs/Local.lean) cover refusal exclusion and history-bit sufficiency, not parsing, serialization, BFS completeness or application rules. |
| Proof drivers and worker reads | `--lean --require-proof` revalidates companion targets before the existing kernel check. [Read discovery](../src/verification/requests.ts) still instruments TS turns. [Specialist jobs](../formal/lean/Custom.md) remain isolated and separately pinned. | Observe actual ordered ID reads on speculative Lean drafts, including faults and skipped keys. A trace or final snapshot cannot replace this. Require independent review of changed support and driver digests before rerunning specialist packages. |
| Local inspector | [Async model](../src/inspector/lean.ts) and [renderer](../examples/inspector-lean.ts) take a trusted live local client. [DOM tests](../formal/lean/tests/local-ui.mjs) use the actual supervised process, not a browser runtime. The shipped classic script still runs the TS subset only. | Supply a reviewed local browser build of Lean, Cedar and canonical hashing. Run the sandboxed network-blocked `file:` walkthrough, including a fresh Cedar input on a fork. Measure startup, size and throughput. No hosted fallback. |
| Discovery, feeds and recovery | [Native host](../formal/lean/host/README.md) already owns public discovery, version pins and simulated rewind. Keep the [SDK, transport and remote inspector](../src/remote/README.md) public-only. [TS recovery](../src/recovery.ts) still checks private planner parity. | Retain both Order pins, crash and two-client tests. No new public operations or storage migration. |
| Parity, benchmarks and tests | [Portable runner](../formal/lean/harness/README.md), [bench drivers](../formal/lean/bench/README.md), focused native tests and Bun suites still exercise TS independently. | Replace each oracle with independently authored decisions and fault controls before removal. Never count a same-kernel comparison as independent evidence. |

### Measure the local boundary

After the [Castle setup](../examples/toy-battle/README.md#native-v3), run `bun formal/lean/bench/session.mjs` from the root. The [probe](../formal/lean/bench/session.mjs) checks complete Booking, Order and Proof journals and compares seeded game counters before reporting. On one shared Linux x86-64 development machine with Bun 1.4.4, median setup and inspection of the three histories over five trials took 8 ms in Bun versus 63 ms including native child launch and exit. Seeds 1–30 with the oracle and one job took 2.37 s for TS v2 and 8.00 s for Lean v3, excluding compilation. Different charts and process costs make this a deployment comparison, not a kernel benchmark.

The shared-subset browser script measured 134,323 bytes. The new UI module was 41,103 bytes **without** a transport or runtime. The separate native executable was 139,977,488 bytes before runtime dependencies. Neither is a Lean browser bundle. The native toolchain supplies target-specific libraries, and the current digest helper launches GNU `sha256sum`. Browser packaging, canonical digest parity, offline walkthroughs and browser measurements are still required before changing defaults.

### Migrate without rewriting history

1. Preserve the exact authored or lowered machine, bindings, definition, journal, cause digests and seal. Import the archive with the selected session. A fingerprint alone does not authenticate state.
2. Compare every position from genesis and from retained checkpoints, including refusals and trailing unknowns. Fork under fresh names. Do not reuse a parent worker reference on a fork.
3. Reopen counterexamples using their original companion and definition. Verify the exact identity, journal digest, failure and source pointers. Keep old reports with their original execution model. Only fresh proof jobs establish new proof evidence.
4. Keep the public SDK and offline application separate. Do not ship private histories in the example bundle. Do not select the kernel from a business version or expose the private bridge over the network.

## Legacy expression migration

1. **Supported now.** Preserve [shared guard and value operators](../specs/core.md#expressions-and-guards), including `$$` escapes, in both kernels. Preserve existing raw EST and named selector plans in Lean. Prefer [explicit Cedar source](../formal/lean/cedar/README.md#author-a-machine) for new Lean-only scalar computations. No implicit conversion, fallback, deprecation warning in decisions or feature switch by business version.
2. **Opt-in replacements.** Inventory uses per definition. For each candidate, author a separate new business version; retain the old machine, bindings, artifact and history. Compare independently expected results, refusals, attempted traces, intents, rollback and boundary cases on both versions. Verify old evidence under its original fingerprint; a migrated checkpoint does not inherit that identity. Only recommend a rewrite when the differences below are absent or explicitly intended.
3. **Possible future deprecation.** After clients can detect capabilities and the compatibility gates above pass, consider authoring-only warnings for operators with proven or tested replacements. Publish scope, alternatives and a support window before any removal decision. Keep a verified replay path for every retained historical artifact. No automatic archive edits or legacy execution changes.

| Existing behavior | Migration check |
| --- | --- |
| `eq`, `gte`, `and`, `or`, `not`, `stateIn` | Nullable comparisons and state membership are not implicit Cedar attributes. Test `has` explicitly, retain state predicates where needed, and remember that captures run before Cedar short circuiting. |
| `add`, `div`, `mod` | Legacy invalid arithmetic yields null. Cedar Long overflow and out-of-range results fail the decision, even for nullable writes. No automatic division or remainder substitute. |
| Ordered vectors, indexing, set-like operations, `neighbors` | Preserve occurrence order, duplicates, index bounds, empty and missing cases. Typed selectors distinguish Missing from null; Cedar sets discard order and duplicates. Keep legacy operations if a rewrite would change those rules. |
