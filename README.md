# Rewindable statecharts

An independent framework proposal for deterministic state machines that can run locally or as durable, shared actors. The goal is to let web and mobile clients find, observe and interact with the same instance, and let operators replay a run without repeating its side effects.

**Stage: design and experiments.** The specs, example charts, interactive sketch and XState research probe exist. The interpreter, host and SDKs do not yet exist.

## Start here

- [Framework](specs/framework.md) — machine definitions, execution semantics, replay and live recovery.
- [Actor protocol](specs/protocol.md) — hosting, permissions, subscriptions and [machine-scoped queries](specs/protocol.md#machine-scoped-queries).
- [Roadmap](docs/roadmap.md) — build order and acceptance scenarios.
- [XState research](research/XSTATE.md) — v4, v5 and v6 beta behavior and a reproducible experiment.

Open [the inspector sketch](examples/inspector.html) directly in a browser. Try rewinding a [booking](examples/booking.machine.json), then reset and admit the guest to see a recovery boundary. The sketch uses simulated clients, not a server. The [Order chart](examples/order.machine.json) illustrates filtering a collection by state, tag and definition version.

## Local commands

Use [Bun](https://bun.sh/) for dependency management, scripts and tests. The version is pinned in `package.json`. The checks and example build need no installed dependencies.

```sh
bun test             # Check local documentation links, JSON snippets and example contracts
bun run build        # Run checks, then assemble build/examples/
```

To reproduce the optional XState experiment:

```sh
bun install --frozen-lockfile
bun run probe:xstate
```

The two pinned XState versions are development dependencies for research only. They are not part of the proposed runtime or the example build.

## Repository map

| Path | Purpose |
| --- | --- |
| `specs/` | Draft behavior and wire contracts; update these first when behavior changes. |
| [`src/`](src/README.md) | Reserved for framework code, with planned component boundaries. |
| `examples/` | Hand-authored machine files and the standalone inspector sketch. |
| `tests/` | Repository checks today; shared conformance cases as the runtime grows. |
| `scripts/` | Build and maintenance commands. |
| `build/` | Generated output, ignored by Git. Edit the sources, never the copies. |
| `docs/` | Roadmap and development guidance. |
| `research/` | Prior art and experiments, kept separate from production code. |

When changing a contract, update its example and checks in the same change. Keep proposed behavior distinct from what the current tests actually exercise.
