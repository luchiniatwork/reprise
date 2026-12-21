# Rewindable statecharts

Compile a JSON statechart, record a run, then replay or fork it locally. The [in-memory journal](specs/runtime.md) pins definitions and checks complete decisions, including ordered work requests. It cannot execute them.

**One format, one interpreter.** In `statechart/1`, `/1` identifies the JSON format version. [Booking](examples/booking.machine.json) has just a root actor. [Proof](examples/proof.machine.json) adds parallel regions, children and timers without changing the format or API. A machine’s own `version` identifies its business definition: [Order](examples/order.machine.json) is version 2 and still uses `statechart/1`.

Durable hosting, production workers, shared clients, live recovery and SDKs are [roadmap work](docs/roadmap.md).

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

The head and cursor show public projections. Private inspection includes inputs, context, traces and receipts, **without authorization or redaction**. Journal positions (`p`) count attempts. Revisions (`r`) advance on accepted turns starting at r0; refusals and unknowns keep the prior revision. Only a sandbox at its latest position accepts inputs. All worker outcomes are simulated. Reloading discards the session. JSON archive import/export is a runtime API, not a browser control.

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

- [Framework proposal](specs/framework.md) — design goals, including future live recovery.
- [Statechart contract](specs/core.md) — compiler, interpreter, binding schemas and JSON case format.
- [Tree semantics](specs/extended.md) — parallel regions, history targets, deterministic owned children and virtual time.
- [Local runtime](specs/runtime.md) — journal, verified replay, sandbox forks and bounded exploration.
- [Proposed actor protocol](specs/protocol.md) — hosting, permissions, subscriptions and [machine-scoped queries](specs/protocol.md#machine-scoped-queries).
- [Roadmap](docs/roadmap.md) — build order and acceptance scenarios.
- [Lean kernel](formal/lean/README.md) — native compiler, interpreter and private Node/Bun client. See the [verification plan](docs/lean.md) for proof coverage and open goals.
- [XState research](research/XSTATE.md) — v4, v5 and v6 beta behavior and a reproducible experiment.

## Local commands

With Nix flakes enabled, run `nix develop` at the repository root for Bun, Node.js 24 and Lean with Lake. No Elan installation is needed. For a single command, run `nix develop --command bun test`. The flake targets x86-64 and ARM64 Linux and Apple silicon macOS. `nix flake check` builds and runs a native Lake executable on the current platform.

To build the parallel Lean implementation and check its proofs and agreement with TypeScript, run `nix develop --command bash formal/lean/check.sh`. The [paired benchmarks](formal/lean/bench/README.md) are separate from the test suite.

Use [Bun](https://bun.sh/) for dependency management, scripts and tests. The version is pinned in `package.json`. The checks and example build need no installed dependencies.

```sh
bun test tests/conformance.test.mjs  # Execute the hand-authored JSON cases
bun test                             # All tests, including runtime, inspector and docs
bun check --strict --target=esnext --module=preserve --allowImportingTsExtensions --resolveJsonModule --lib esnext,dom src/compiler.ts src/core.ts src/runtime.ts examples/inspector.ts
bun run build                        # Run tests, then assemble static build/examples/
```

The build bundles the compiler, interpreter, runtime, inspector and example data in one classic script. It also copies the authored machines and binding schemas and writes a machine manifest. Rebuild after editing sources.

To reproduce the optional XState experiment:

```sh
bun install --frozen-lockfile
bun run probe:xstate
```

The two pinned XState versions are development dependencies for research only. They are not part of the core or the example build.

## Repository map

| Path | Purpose |
| --- | --- |
| `specs/` | Local contract, proposed framework and draft wire protocol. |
| [`src/`](src/README.md) | TypeScript contracts, compiler, interpreter, journal and inspector. |
| [`formal/lean/`](formal/lean/README.md) | Lean compiler, interpreter, journal, proofs and comparison tools. |
| `examples/` | Authored machines, binding schemas, demo inputs and inspector entry point. |
| `tests/` | Conformance runner and JSON cases, unit tests and repository checks. |
| `scripts/` | Build and maintenance commands. |
| `build/` | Generated output, ignored by Git. Edit the sources, never the copies. |
| `docs/` | Roadmap and development guidance. |
| `research/` | Prior art and experiments, kept separate from production code. |

When changing a contract, update its example and checks in the same change. Keep proposed behavior distinct from what the current tests actually exercise.
