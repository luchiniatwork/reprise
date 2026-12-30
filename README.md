# Rewindable statecharts

Compile a JSON statechart, record a run, then replay or fork it locally. The [in-memory journal](specs/runtime.md) pins definitions and checks complete decisions, including ordered work requests. It cannot execute them.

Start with the [capability registry](docs/capabilities.md) for available operations, execution boundaries, examples and acceptance tests. The [roadmap](docs/roadmap.md) describes future work.

**One format, one set of decision rules.** In `statechart/1`, `/1` identifies the JSON format version. [Booking](examples/booking.machine.json) has just a root actor. [Proof](examples/proof.machine.json) adds parallel regions, children and timers without changing the format or API. A machine’s own `version` identifies its business definition: [Order](examples/order.machine.json) is version 2 and still uses `statechart/1`.

For a shared run, use the [native host](#run-the-native-host) and [TypeScript client](src/remote/README.md). The host persists decisions and runs simulated workers. The [Booking recovery demo](src/remote/README.md#simulated-booking-recovery) returns a confirmed booking to draft without erasing the original confirmation. No production providers, public rewind controls or cross-language SDKs.

Lean is the target execution engine. Its [Cedar selectors](specs/cedar.md) use the official Lean evaluator and type checker. The [Inventory example](examples/inventory.machine.json) combines these with [structured context and a pinned catalog](specs/model.md). [Quote](examples/quote.machine.json) prices repeated items with nested selectors and preserves the customer keys. [Stockroom](examples/stockroom.machine.json) uses [typed mutations](specs/mutations.md) to transfer items between protected racks. [Awards](examples/awards.cedar.json) shows [readable Cedar authoring](formal/lean/cedar/README.md#author-a-machine) for guards, selectors and computed writes. The TypeScript engine continues to run the shared subset. See the [migration gates](docs/typescript-engine.md) before choosing a runtime.

For local execution with Lean, use the [typed Bun client](src/README.md#run-a-private-lean-session) or `bun examples/local.mjs --lean` after the native build. This needs no running host. The default browser inspector uses the shared-subset interpreter. The separate [offline Lean inspector](formal/lean/browser/README.md) embeds Lean and Cedar as WebAssembly. Its [sandboxed Chromium walkthrough](docs/verification/chromium.md) is a separate gate.

## Verify a machine

Can an order ship without an earlier accepted payment? Check the [Order rules](examples/order.properties.json) with Bun 1.4.4 from a clean checkout. No Lean, install or services needed:

```sh
export VERIFIER_BUILD="$(git rev-parse HEAD):bun-$(bun --version)"
bun scripts/verify.mjs --demo order
bun scripts/verify.mjs --demo broken-order  # Expected exit 1: unpaid shipment at p1/r1
```

The first search is **Bounded**, not a proof. Follow the [machine verification guide](docs/verification/README.md) to replay the failure, check required worker IDs without a property file, or require Lean proofs for supported rules. The [custom Booking proof](formal/lean/Custom.md) is a separate, isolated specialist job.

## Stress-test a game

[Toy Battle: Castle Field](examples/toy-battle/README.md) version 3 runs on Lean with [readable Cedar, catalogs and protected tile transfers](examples/toy-battle.cedar.json). After the [native setup](examples/toy-battle/README.md#native-v3), run `bun examples/toy-battle/native.mjs 100 1` to check 100 seeded games against the independent oracle. For the unchanged [shared-subset v2 chart](examples/toy-battle.machine.json), `bun examples/toy-battle/monte-carlo.mjs 100 1` needs only Bun; add `--lean` before the count to compare v2 across kernels.

[Arimaa](specs/arimaa.md) uses [three historical rule versions](specs/arimaa.md#rule-versions) of the [two-player Lean/Cedar chart](examples/arimaa.cedar.json) and a local journal-backed referee. Run `bun examples/arimaa/play.mjs` after [native setup](specs/arimaa.md#play-and-verify). The [notation reader](specs/arimaa-records.md) is separate from the game rules. The [historical suite](specs/arimaa-history.md) downloads, screens and replays official archive files on demand.

## Open the local inspector

From the repository root with Bun 1.4.4, no install or server:

```sh
bun examples/local.mjs   # Booking, JSON restore, sandbox and shortest Order paths
bun run build            # Tests, then the static inspector
```

Open `build/examples/inspector.html` in a current browser. Keep `inspector.js` next to it. Use **the build output**, not the [source template](examples/inspector.html). The browser must allow local scripts and expose Web Crypto (`crypto.subtle.digest` requires a secure context), `TextEncoder`, `Object.hasOwn` and `Array.prototype.findLast`. Local-file support varies by browser and policy. If unavailable, use the Bun demo; there is no fallback history.

- **Booking:** `booking/b42` ends confirmed at r4 with seat A1. Select p1 and p3 to inspect pending inventory and mail; p2 and p4 show the simulated R7 and M8 receipts. Verify from genesis, or select p1 and verify from r1 to recompute the last three decisions.
- **Try A2:** select p0 → **Fork r0 into sandbox**. Enter `A2` for `seatId`, then **Send RESERVE**. Enter `fake-R` in both reservation fields and **Simulate success**. Send `CONFIRM`, then simulate success with message ID `fake-M`. Switch Timeline back to `booking/b42`: it still shows A1 at r4.
- **[Order](examples/order.machine.json):** on `order/o1`, fork p1 and send `CANCEL` from `open.readyToShip` instead of shipping.
- **[Proof](examples/proof.machine.json):** on `proof/p1` at p1, tick 5 replaces the renderer child and its pending request. At p2 a failed guard denies review without moving r1; p3 accepts it at r2. Fork p3 and simulate success with a proof ID to reach `ready`, or advance to absolute tick 10 first to restart both regions. Advances are separate inputs; send commands at a tick **after** advancing.

Event controls show only event types with a matching transition from an active state or its ancestors. Events blocked by an unconditional denial are hidden unless another parallel region can handle them. Payload-dependent guards are checked when you submit; a visible event is not a promise that every payload will pass. While a booking waits for inventory or mail, use the simulated worker response controls instead of sending another business event. Each history entry shows its resulting state: inventory success reaches **reserved**, then `CONFIRM` and mail success reach **confirmed**, where `ADMIT` becomes available.

The head and cursor show public projections. Private inspection includes inputs, context, traces and receipts, **without authorization or redaction**. Journal positions (`p`) count attempts. Revisions (`r`) advance on accepted turns starting at r0; refusals and unknowns keep the prior revision. Only a sandbox at its latest position accepts inputs. All worker outcomes are simulated. Reloading discards the session.

**Open counterexample** accepts a trusted private JSON file (up to 2 MiB) from the [verification CLI](src/README.md#search-for-a-counterexample), not a bare archive or draft. The inspector verifies it locally, selects the first failing attempt and keeps the evidence read-only. Follow the [counterexample walkthrough](src/README.md#open-a-private-witness) to try paying first or simulating a successful reservation in separate sandboxes.

## Run the native host

Follow the [build, provision and restart instructions](formal/lean/host/README.md) on trusted local disk. One Lean process owns HTTP and WebSocket via [Boost.Beast FFI](formal/lean/host/transport/README.md), runs decisions and commits each turn to [SQLite](formal/lean/host/store/README.md). No JavaScript gateway or private CLI on the serving path. Start with a **fresh** schema-2 store; older actor databases are rejected, not upgraded. Keep the actor database and simulated provider ledger together. This is a loopback implementation, not a production deployment.

- [Bun client](src/remote/README.md): create `booking/b42`, reserve A1, watch the show and subscribe to the booking. Wait for r2 before sending `CONFIRM`. The r3 receipt acknowledges the command; the simulated mail result takes the booking to r4. On a lost reply retry the identical request, not a new command.
- [Remote inspector](src/remote/README.md#browser-reads): use the separate `inspector-remote.html` and script on a trusted same-origin HTTPS endpoint with a short-lived read-only credential. It reads authorized public snapshots on request, not private history or a live feed. The native listener does not terminate TLS. Plaintext is only for isolated loopback tests or the trusted private hop from TLS.
- [Simulated recovery](src/remote/README.md#simulated-booking-recovery): run the [native checks](#milestone-3-checks) to see a disconnected phone catch up from confirmed r4 through release and correction to **epoch 2, draft r8**. Only the private test operator approves the rewind and replays r4 without sending mail. See the [v1 protocol and limits](specs/protocol.md) before writing a client.

## Try a booking

Run from the repository root with Bun 1.4.4. No install or services are needed.

```sh
bun - <<'JS'
import machine from './examples/booking.machine.json';
import bindings from './examples/booking.bindings.json';
import { compile } from './src/compiler.ts';
import { initialize, step } from './src/core.ts';

const result = await compile(machine, bindings);
if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
const { definition } = result;
const start = initialize(definition, { showId: 'S9', customerId: 'C7' });
if (start.outcome !== 'accepted') throw new Error(start.outcome);

const command = { type: 'RESERVE', seatId: 'A1' };
const next = step(definition, start.snapshot, { kind: 'event', event: command });
console.log(next.outcome, next.projection?.value[0], next.intents[0]?.src);
JS
```

This prints `accepted reserving inventory.reserve@1`. `value` always lists the active leaves, here `["reserving"]`. The chart requested work; it did **not** contact inventory or reserve a seat. The [binding manifest](examples/booking.bindings.json) supplies schemas, not workers.

When calling the core directly, wrap public commands in `kind: 'event'` yourself. The local actor's `send` does this for you. Only trusted code may supply `done`, `error` or `unknown` envelopes. See the [booking case](tests/cases/booking-admission.case.json) for recorded results and the [source guide](src/README.md) for the checkpoint boundary.

## Guides

- [Framework proposal](specs/framework.md) — design goals and the [implemented recovery subset](specs/recovery.md).
- [Statechart contract](specs/core.md) — compiler, interpreter, binding schemas and JSON case format.
- [Tree semantics](specs/extended.md) — parallel regions, history targets, deterministic owned children and virtual time.
- [Local runtime](specs/runtime.md) — journal, verified replay, sandbox forks and bounded exploration.
- [Safety properties](specs/verification.md) — [check a recorded run](src/README.md#check-a-recorded-run), [search for a counterexample](src/README.md#search-for-a-counterexample), [check required worker IDs](src/README.md#check-required-worker-ids) or [require a Lean kernel proof](src/README.md#require-a-kernel-proof) for eligible charts.
- [Actor protocol v1](specs/protocol.md) — hosting, permissions, subscriptions and [machine-scoped queries](specs/protocol.md#machine-scoped-queries).
- [Roadmap](docs/roadmap.md) — build order and acceptance scenarios.
- [Lean kernel](formal/lean/README.md) — native compiler, interpreter and private conformance CLI. See [proof coverage and open goals](docs/lean.md).
- [Machine verification](docs/verification/README.md) — author guide, supported subsets and [acceptance checklist](docs/verification/README.md#acceptance-checklist).
- [XState research](research/XSTATE.md) — v4, v5 and v6 beta behavior and a reproducible experiment.

## Local commands

Use [Bun](https://bun.sh/) for dependency management, scripts and tests. The version is pinned in `package.json`. The Bun tests and example build require neither installed dependencies nor a running host.

```sh
bun test tests/conformance.test.mjs  # Execute the hand-authored JSON cases
bun test                             # Bun suites including runtime, inspector and docs
bun check --strict --target=esnext --module=preserve --allowImportingTsExtensions --resolveJsonModule --lib esnext,dom src/compiler.ts src/core.ts src/runtime.ts src/verification.ts src/verification/target.ts src/lean.ts examples/inspector*.ts
bun run build                        # Run tests, then assemble static build/examples/
```

The build bundles the offline compiler, interpreter, runtime, inspector and example data in one classic script and writes the remote inspector separately. It also copies the authored machines and binding schemas and writes a machine manifest. Rebuild after editing sources.

To reproduce the optional XState experiment:

```sh
bun install --frozen-lockfile
bun run probe:xstate
```

The two pinned XState versions are development dependencies for research only. They are not part of the core or the example build.

### Milestone 3 checks

From a clean checkout on x86-64 Linux with Nix flakes enabled and trusted local storage (including `/tmp`), run from the repository root:

```sh
export LEAN_NUM_THREADS=2
nix flake check --no-update-lock-file
nix develop --no-update-lock-file
# Inside the shell:
bun run build
bun check --strict --target=esnext --module=preserve --allowImportingTsExtensions --resolveJsonModule --lib esnext,dom src/remote/*.ts examples/inspector*.ts
bash formal/lean/check.sh
bash formal/lean/host/check-all.sh
```

The [flake](flake.nix) pins Lean with Lake, Bun and Node 24 for comparison. Flake checks cover a native smoke build and SQLite, not the application. The [Lean suite](formal/lean/README.md#build-and-check) checks proofs, axioms and conformance. The [host suite](formal/lean/host/README.md#native-checks-and-driver-integration) also runs the milestone 4 client demo, crash tests and parity preflight, not benchmark sampling. For both inspector walkthroughs, append the path to a trusted Chromium executable to the last command after building. Chromium is not in the flake. The flake also defines ARM64 Linux and Apple silicon macOS environments; this is not host validation on those platforms.

## Repository map

| Path | Purpose |
| --- | --- |
| `specs/` | Local contract, proposed framework and v1 wire protocol. |
| [`src/`](src/README.md) | TypeScript contracts, compiler, interpreter, journal, inspectors and remote client. |
| [`formal/lean/`](formal/lean/README.md) | Lean compiler, interpreter, journal, proofs, native host and comparison tools. |
| `examples/` | Authored machines, binding schemas, demo inputs and inspector entry points. |
| `tests/` | Conformance runner and JSON cases, unit tests and repository checks. |
| `scripts/` | Build and maintenance commands. |
| `build/` | Generated output, ignored by Git. Edit the sources, never the copies. |
| `docs/` | Roadmap and development guidance. |
| `research/` | Prior art and experiments, kept separate from production code. |

When changing a contract, update its example and checks in the same change. Keep proposed behavior distinct from what the current tests actually exercise.
