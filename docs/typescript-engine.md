# Transition to one execution engine

**Direction, not a removal notice.** Lean is the target execution authority. New [Cedar selectors](../specs/cedar.md), [structured context and catalogs](../specs/model.md) and [typed mutations](../specs/mutations.md) are Lean-only. The existing TypeScript compiler and interpreter remain supported for the common subset while clients migrate. They reject unknown syntax. Do not introduce a second chart format, downgrade a chart, or catch a rejection and silently switch kernels. Old evidence stays bound to its original definition and semantics.

## Gates, in order

1. Establish the native extension in the ordinary Lean compiler, step, journal and CLI. Keep the existing portable cases and differential checks as regression evidence for the shared surface. Run Lean-only cases separately. Keep Cedar versions, limits, source snapshots and model assumptions reviewable.
2. Provide a single typed execution client with explicit kernel capabilities. Inventory all uses of the TypeScript compiler, interpreter, journal, property monitors, search, counterexample viewer, proof drivers and example builders. Migrate Bun consumers to a local Lean library or supervised process. Keep public remote clients as clients; no access to private journals through the public protocol.
3. Demonstrate browser inspection, offline replay, forks, command forms, worker simulation and counterexample verification with a locally executing Lean artifact. A hosted API alone does not replace offline inspection. Measure startup, bundle size and simulation throughput against the current offline and Monte Carlo examples. Document any approved product trade-offs before changing defaults.
4. Re-run portable histories including refusals, timers, workers and parallelism, verify retained archives, reproduce counterexamples, compare decisions and exercise proof gates. Replace TypeScript-based test oracles with independent authored expectations before losing differential coverage. Publish a compatibility matrix, migration guide and support window.
5. Only after those gates and an explicit removal decision, deprecate and eventually remove the duplicate TypeScript engine. Keep the SDK, browser UI, transport, test tooling and independent game oracle where useful. Removing an implementation is not permission to rewrite history.

No removal date, remote migration, storage upgrade or new production provider is implied.
