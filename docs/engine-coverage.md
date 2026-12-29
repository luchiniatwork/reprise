# Engine consumer and evidence matrix

Scope: the common subset at `13f8af6`, plus the opt-in paths below. This is an inventory and a reproducible test plan, **not** a list of passing gates. See the [support window and migration rules](typescript-engine.md#consumer-inventory-and-support-window). Keep TS, both business versions and their original evidence. No deprecation, host upgrade or default change.

## Run the independent checks

From a trusted checkout, enter `nix develop --no-update-lock-file`. Run from the repository root with Bun 1.4.4. The frozen parser install is for v3 authoring. Use only disposable examples, never customer artifacts. The driver prints counts, not archives. Keep failures local too.

```sh
export LEAN_NUM_THREADS=2
test "$(bun --version)" = 1.4.4
bun formal/lean/cedar/prepare.mjs
(cd formal/lean && lake build --wfail && lake build reprise repriseBatch repriseBench --wfail)
(cd formal/lean/cedar && bun install --frozen-lockfile --ignore-scripts)
bun formal/lean/tests/coverage.mjs
bun --preload ./formal/lean/tests/coverage/no-engine.mjs examples/local.mjs --lean
bun --preload ./formal/lean/tests/coverage/no-engine.mjs examples/toy-battle/native.mjs --v2 30 1 1
```

The [driver](../formal/lean/tests/coverage.mjs) installs a [Bun import tripwire](../formal/lean/tests/coverage/no-engine.mjs) before loading the clients. A forbidden import must fail at load time. This is a regression check, not a sandbox. The client still uses TS for transport, JSON validation, hashing and evidence packaging. Type-only imports, `compiler/data.ts`, `runtime/divergence.ts` and `verification/contract.ts` do not run a chart. The test checks **observations against independent values**. Equality between two Lean runs checks consistency only.

| New check in `bun formal/lean/tests/coverage.mjs` | Oracle, observed scope and fault controls | What this does not establish |
| --- | --- | --- |
| [Portable compiler and direct execution](../formal/lean/tests/coverage/portable.mjs) | All 34 [authored cases](../tests/cases), 12 negative; diagnostic code and pointer, no partial definition, independent canonical source and child hashes. Direct initialize/step checks 121 decisions against the authored pointers, including full intents. Reassemble the raw stream independently and match the same frozen archive hashes as the writer. Mutated pin, missing diagnostic and lost invoke must fail. | Not all fields have authored expectations. Keep complete differential comparisons and all source-order variants. |
| [Portable journals](../formal/lean/tests/coverage/portable.mjs) | Record the same turns with captures from the **authored** intents, not returned work. Check positions, revisions, exact causes, rollback, seal and 22 frozen whole archives. Import from JSON, replay from genesis and from each accepted checkpoint (82 suffixes, including empty ones). | Same 121 turns, **not** 121 additional semantic cases. No retention or authenticity guarantee. |
| [Limits](../formal/lean/tests/coverage/limits.mjs) | Child type rollback, four counter overflows, deadline overflow, vector length/depth and nullable arithmetic, malformed input and serialization hooks. A raised payment is not external payment and a transient leaf is not observed. | Not the entire compiler diagnostic space or JS immutability/purity suite. |
| [Companions and BFS](../formal/lean/tests/coverage/evidence.mjs) | Authored verdicts and trigger counts, failed initialization, initial violation, invalid short-circuited reference, equal private states with different prior payments, changed sample order, step vs state cap and failed speculative turn. | No proof of coverage outside these bounds, no worker-read instrumentation. |
| [Witness handoff and replay](../formal/lean/tests/coverage/evidence.mjs) | Broken Order p1/r1 and Booking p2/r2; exact transition, assertion and cause pointers, previous checkpoint, draft and fixed path. Independently pinned whole witnesses. Reject forged verdicts, metadata, receipts, traces, artifact, lineage, seal, timer order, trailing refusal and truncated or discarded future. | Not a proof certificate or verification of external effects. |
| [Proof tree](../formal/lean/tests/coverage/evidence.mjs) | Timer replaces the child; both parallel completion orders converge. Stopped child, foreign timeline, wrong/missing capture, unknown and denial leave r1 unchanged. Local-only refusals at p3–5 are omitted from the draft, retained in the journal. The fork does not alter the parent. | Local input only, no worker or feed. |
| [Booking recovery](../formal/lean/tests/coverage/rewind.mjs) | Assemble 26 synthetic cuts **without either engine** from [authored turns](../tests/cases/booking-admission.case.json). Run the private [Lean driver](../formal/lean/tests/Recovery.lean). Check [worked plans](../examples/booking.rewind.json), release before correction, uncertain gate then refusal or admission, identity bytes and blocked empty schedules on contradictory or incomplete evidence. | Not a replacement for all 59 differential cuts, transactional fencing, provider or crash tests. Some blocked cases check code and empty schedule, not exact reason. |
| [Benchmark and public fixtures](../formal/lean/tests/coverage.mjs) | Four TS baseline digests plus authored outcomes and retry expectations. Compare Booking, Proof and both Order versions to [wire fixtures](../specs/protocol/v1/positive.json), including tag vs versioned path and migration revision. | The migration revision is a fixture, not a live migration. No socket, authentication, storage or timing claim. |
| [Castle Field](../examples/toy-battle/native.mjs) | Seed 1 generated from the independent [board](../examples/toy-battle/board.mjs), [policy](../examples/toy-battle/policy.mjs) and [game oracle](../examples/toy-battle/oracle.mjs). V2 checks linked stacks, v3 checks physical inventory. Break a link and duplicate a boxed tile; both must be detected. | One shared input, **not** independent implementations of the rules. V3 is not a v2 oracle. No comparison to the private 3,000-game corpus. |

### Evidence provenance

- The SHA-256 constants are compatibility checks, **not authored semantics**. Before changing producers, the `13f8af6` TS recorder exported each executable case with the repository-relative case path as timeline. Correlate worker replies by `(actor,id,generation)` across all prior invokes, using `{src:'missing@1',request:{}}` if absent. Hash the entire canonical export including entries, causes and seal. The independent runner rebuilds these synthetic runs in memory; it does not import historical private files.
- The four [benchmark anchors](../formal/lean/bench/inputs.mjs) hash the TS `inputs()` results' `expected` objects, including both replays. The private recovery anchors hash the TS fixture cuts and Booking definition, not decisions made by the planner under test. The two counterexample hashes and Proof seal predate the typed migration; [local.mjs](../formal/lean/tests/local.mjs) also checks the historical journals, seals and witnesses against the live TS producers.
- If an anchor fails, stop. Recover the original source, manifest, version, recorded input and trusted producer. Investigate each differing field. **Do not regenerate expectations from Lean**, substitute a current machine by name, or silently omit old cases. For a distinct authoring change use a separate business version and retain the old evidence and runner.

## Runtime consumers

Commands below are additional gates or examples, not included in the new counts. Use the same shell and root. For verifier commands set `export VERIFIER_BUILD="$(git rev-parse HEAD):bun$(bun --version):lean$(lean -V)"` at a clean trusted revision. Keep witness output private. `--lean` is explicit, not a fallback.

| Consumer and dependency | Exact command or entry | Evidence and remaining dependency |
| --- | --- | --- |
| `src/compiler.ts`, `core.ts`, `runtime.ts` → `runtime/decision.ts`, `journal.ts`, `explore.ts` | `bun examples/local.mjs` and `bun examples/local.mjs --lean` | Default and `examples/histories.ts` callers use TS. The Lean demo loads the native writer through `lean-histories.ts` without loading TS execution. See portable journals above. Keep sync API and default. |
| `examples/toy-battle/monte-carlo.mjs` | `bun examples/toy-battle/monte-carlo.mjs 30 1` and `bun examples/toy-battle/monte-carlo.mjs --lean 1 1` | V2 default and differential still require TS; `--lean --replay` executes compact ingress natively but the module imports TS. Keep both checkpoint streams and the game oracle. |
| `examples/toy-battle/native.mjs` | `bun examples/toy-battle/native.mjs --v2 30 1 1` and `bun examples/toy-battle/native.mjs 30 1 1` | Explicit v2 simulation and compact replay without TS execution or text parser; unchanged default v3 uses Cedar authoring. Keep distinct machine and archive pins. |
| `formal/lean/cedar/{author,machine}.mjs` | `bun formal/lean/tests/authoring.mjs` | Parser, reviewed source, EST and archive checks; compiler rejection in TS is still a negative control. |
| `formal/lean/bench/{inputs,run,driver}.mjs` and `host/bench/capture.mjs` | `(cd formal/lean && bun bench/run.mjs --check && bun bench/run.mjs --lean-inputs --check && bun host/bench/capture.mjs --lean-inputs >/dev/null)` | Optional Lean flow generation. `leanInputs()` alone is checked above. Differential expectations **still** come from live TS. Bun/Node in-process drivers, startup import probe and host `bench/run.py` default still need TS. |
| `formal/lean/bench/session.mjs` | `bun formal/lean/bench/session.mjs` | Deployment comparison of three histories and seeded counters. TS histories and Monte Carlo are intentional comparators; timings are not correctness claims. |
| `src/verification.ts` → `compile`, `run`, `monitor`, `search`, `counterexample` | `bun scripts/verify.mjs --lean --demo order` and `bun scripts/verify.mjs --lean --demo broken-booking` (exit 1) | Native companion execution and witness recheck above. At the audited base `scripts/verify.mjs` also loads TS statically through `runtime/decision`, verification and request imports; `verify-summary` imports `compiler/definition` for hashing. Execution selection alone does not remove imports. |
| `verification/{requests,sources,target}.ts`, `scripts/verify-proof.mjs` | `bun formal/lean/tests/acceptance.mjs --builtins` | Separate read and proof gate. Base TS observer runs a disposable `Turn`; `target` also imports runtime, rule and request compilers. No claim here about ordered speculative reads, proof applications or axiom audits. |
| `scripts/verify-custom.mjs`, `scripts/custom/`, `formal/lean/tests/custom.mjs` | **Not run**; [isolation and review requirements](../formal/lean/Custom.md) | TS runtime, targets and verifier; independent pin review and authorization required. No pin change or specialist inference from built-ins. |
| `scripts/build.mjs` → `examples/inspector.ts` → `histories.ts`, `inspector/model.ts` | `bun run build`; `python3 scripts/check-inspector.py "$CHROMIUM"` | Classic offline bundle uses TS, including `Chart` and witness verification. Browser driver creates fixtures via verifier CLI. Native DOM checks are not an offline browser gate. |
| `examples/inspector-lean.ts`, `src/inspector/lean.ts` | `bun formal/lean/tests/local-ui.mjs` | Typed UI and live process; no browser runtime or deployment evidence from this lane. |
| `src/recovery.ts`, `tests/recovery.fixture.mjs` | `bun test tests/recovery.test.mjs` and `bun formal/lean/tests/recovery.mjs` | Keep TS planner and TS-generated `decide` cuts as differential evidence, separate from the synthetic cuts above. |
| `src/remote/`, remote inspector, host client and recovery | `bun test tests/remote.test.mjs`; `bash formal/lean/host/check-all.sh` | Public wire and SDK, no private TS kernel. Native host suite separately exercises simulated stores and clients, **including** TS-dependent benchmark preflight. Never expose local handles to the SDK. |

## Retained test consumers

The [Lean job](../.github/workflows/lean.yml) calls `bash formal/lean/check.sh`; the [host suite](../formal/lean/host/check-all.sh), built-in acceptance and root `bun test` are separate. Keep the originals. In the table, `T name` means `bun test tests/name.test.mjs`; `N name` means `bun formal/lean/tests/name.mjs`. Each comma-separated name is a separate command with that prefix.

| Consumer commands | Independent check and remaining gap |
| --- | --- |
| T `compiler`, `core`, `extended`, `value-operations`, `conformance` | Portable authored pointers and limits above; TS-specific API, object freezing, malformed JS and extended boundary cases remain. |
| T `runtime`, `runtime-tree`, `purity` | Portable journals and proof tree above. Keep traps, dependency scans, TS notifications, aliasing and ambient API tests. No purity proof. |
| T `properties`, `verification`, `search`, `verify-cli` | Evidence checks above. Keep standalone TS programs, incremental monitor keys, CLI exits, file handling, redaction and browser bundle checks. |
| T `requests`, `proof-target`, `verification-acceptance` | Worker draft instrumentation, target construction and author workflow still need separate independent gates. |
| T `inspector`, `inspector-view`, `protocol`, `toy-battle` | TS real histories, renderer, projections and v2 simulation remain; independent public fixtures and oracle are partial substitutes only. |
| T `cases`, `contract`, `examples`, `docs` | Data, schema and documentation checks; not execution oracles. |
| `bun formal/lean/harness/self-check.mjs`; `bun formal/lean/harness/run.mjs` with no flag, `--booking`, `--compiled-input`, or both | `parity.mjs` and injected faults use TS. Keep three variants and complete decisions including TS-compiled input. New counts exclude all variants. |
| N `compiler`, `data`, `selection`, `audit`, `runtime`, `local`, `recovery` | TS artifacts, histories, low-level driver controls, generated scenarios and parity. New bounded coverage is not exhaustive over these inputs or divergences. |
| N `cedar`, `selectors`, `mutations`, `castle`, `authoring` | Retain old-compiler rejection checks, native extension cases, game oracle and historical archive checks. N `model`, N `bridge` and `node formal/lean/tests/bridge.mjs` exercise native paths without using the TS execution engine. |
| N `target`, `requests`, `proof`; `bun formal/lean/tests/acceptance.mjs --builtins` | TS reference monitor, read targets, input translation and proof checks. A reproduced violation or passing native sample is not a theorem. |
