# Rewindable statecharts

The [local implementation](src/README.md) includes a compiler, interpreter, in-memory journal and inspector. Milestone 3 adds a [Lean-native host](formal/lean/host/README.md) with SQLite and simulated workers, plus a [Bun client and separate read-only inspector](src/remote/README.md). Milestone 4 adds a [local Booking recovery demo](src/remote/README.md#simulated-booking-recovery). Use only fresh disposable schema-2 stores and their paired simulators. No upgrades or public recovery controls. Production providers and cross-language SDKs remain [roadmap work](docs/roadmap.md).

## Capability discovery (required)

Before proposing or adding an architectural primitive, read the [capability registry](docs/capabilities.md) and [roadmap](docs/roadmap.md). Check the relevant contract, implementation and tests, including the actual execution path the caller uses. Run the narrowest existing example or probe when feasible. Record what you found in the proposal or handoff:

1. What behavior is required, and at which boundary?
2. Which shipped capabilities already provide it? Cite code and a check.
3. Can the caller compose them? Try that first.
4. If not, can an existing primitive be extended? State the precise gap.
5. Only propose a new primitive with evidence that both alternatives fall short. Distinguish an untested assumption from an observed limit.

A feature change is incomplete without the registry update, specification, runnable example and checks in the same change. Update private capability metadata for runtime changes. Keep limitations and relevant benchmarks current. Run `bun test tests/docs.test.mjs tests/capabilities.test.mjs` and the applicable live tests. Do not treat a roadmap item or an unavailable environment as proof that a feature does not exist.

## Git history

Keep Git history linear. Always rebase; never create merge commits.

- To update a branch, use `git fetch` followed by `git rebase <remote>/<base>`. To pull from its upstream, use `git pull --rebase`. Never use `git merge` or plain `git pull`.
- If a rebase would rewrite published commits, ask for approval first. Do not merge instead.
- For pull requests, use **Rebase and merge** only. If that option is unavailable, stop and ask.

## Statechart versioning

- Use `statechart/1` for all machines, including inline children. The suffix identifies the JSON format version.
- Use one compiler, interpreter and checkpoint shape (`reprise-core/1`). Never introduce another format or execution mode to enable a feature.
- Keep the business `version` independent of the format. Order version 2 still uses `statechart/1`.
- Number historical business rulesets in chronological order, older rules first. Preserve published identities and fingerprints; never assign an older artifact a different meaning. Treat uncertain rule boundaries as research, not a reason to invent a ruleset.
- Propose a new format version only for an incompatible change to the authored JSON. Follow the [format versioning rules](specs/core.md#format-versioning) first.

## Contract changes

Update the relevant spec first: [local core](specs/core.md), [machine semantics and recovery](specs/framework.md) or [actor protocol](specs/protocol.md). Update the corresponding example and checks in the same change.

- `examples/*.machine.json` are hand-authored definitions, not XState input. Keep `id` + `version` unique and list only `publicView` fields in `indexes`. Keep worker code and credentials out of machine files.
- For booking, distinguish replay (no service calls) and forks (no production access) from live recovery. Release the reservation before correcting the email. Admission blocks rewind to draft.
- For Order discovery, distinguish a version-specific state path from a cross-version business tag. See [machine-scoped queries](specs/protocol.md#machine-scoped-queries).

## Verification

Run from the repository root with Bun 1.4.4 (pinned in `package.json`). Bun tests and the example build need no dependency install or native host.

| Command | Coverage |
| --- | --- |
| `bun test tests/docs.test.mjs` | Checks relative inline links, Markdown anchors and fenced JSON in `README.md`, `AGENTS.md` and Markdown under `docs/`, `specs/`, `src/` and `research/`. Other root Markdown files are not scanned. |
| `bun test tests/examples.test.mjs` | Checks top-level `examples/*.machine.json` identities and indexes, booking recovery and Order v2 transitions. It does not execute the charts. |
| `bun test` | Runs Bun suites, including compiler, interpreter, conformance, runtime, protocol fixtures, remote client and inspector checks. |
| `bun run build` | Runs the Bun suite, then `scripts/build.mjs` deletes and recreates `build/examples/` with both inspectors, charts and generated `manifest.json`. Edit `examples/`, not the bundle. |

For inspector changes, run `bun run build`. Open `build/examples/inspector.html` and follow the [inspector walkthrough](README.md#open-the-local-inspector).

For native verification follow [the host checks](README.md#milestone-3-checks), including the two-client recovery test: the Lean proof and conformance suite and the Linux host suite are separate. The latter takes an optional Chromium path for the [browser walkthroughs](src/remote/README.md#checks).

Only the [XState comparison](research/XSTATE.md) needs `bun install --frozen-lockfile` followed by `bun run probe:xstate`. Keep the `xstate5` and `xstate6` aliases confined to research.
