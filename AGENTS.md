# Rewindable statecharts

The [local implementation](src/README.md) includes a compiler, interpreter, in-memory journal and inspector. The host and SDKs are [roadmap work](docs/roadmap.md).

## Git history

Keep Git history linear. Always rebase; never create merge commits.

- To update a branch, use `git fetch` followed by `git rebase <remote>/<base>`. To pull from its upstream, use `git pull --rebase`. Never use `git merge` or plain `git pull`.
- If a rebase would rewrite published commits, ask for approval first. Do not merge instead.
- For pull requests, use **Rebase and merge** only. If that option is unavailable, stop and ask.

## Statechart versioning

- Use `statechart/1` for all machines, including inline children. The suffix identifies the JSON format version.
- Use one compiler, interpreter and checkpoint shape (`reprise-core/1`). Never introduce another format or execution mode to enable a feature.
- Keep the business `version` independent of the format. Order version 2 still uses `statechart/1`.
- Propose a new format version only for an incompatible change to the authored JSON. Follow the [format versioning rules](specs/core.md#format-versioning) first.

## Contract changes

Update the relevant spec first: [local core](specs/core.md), [machine semantics and recovery](specs/framework.md) or [actor protocol](specs/protocol.md). Update the corresponding example and checks in the same change.

- `examples/*.machine.json` are hand-authored definitions, not XState input. Keep `id` + `version` unique and list only `publicView` fields in `indexes`. Keep worker code and credentials out of machine files.
- For booking, distinguish replay (no service calls) and forks (no production access) from live recovery. Release the reservation before correcting the email. Admission blocks rewind to draft.
- For Order discovery, distinguish a version-specific state path from a cross-version business tag. See [machine-scoped queries](specs/protocol.md#machine-scoped-queries).

## Verification

Run from the repository root with Bun 1.4.4 (pinned in `package.json`). Tests and the example build need no dependency install.

| Command | Coverage |
| --- | --- |
| `bun test tests/docs.test.mjs` | Checks relative inline links, Markdown anchors and fenced JSON in `README.md`, `AGENTS.md` and Markdown under `docs/`, `specs/`, `src/` and `research/`. Other root Markdown files are not scanned. |
| `bun test tests/examples.test.mjs` | Checks top-level `examples/*.machine.json` identities and indexes, booking recovery and Order v2 transitions. It does not execute the charts. |
| `bun test` | Runs all suites, including compiler, interpreter, conformance, runtime and inspector checks. |
| `bun run build` | Runs the full suite, then `scripts/build.mjs` deletes and recreates `build/examples/` with the inspector, charts and generated `manifest.json`. Edit `examples/`, not the bundle. |

For inspector changes, run `bun run build`. Open `build/examples/inspector.html` and follow the [inspector walkthrough](README.md#open-the-local-inspector).

Only the [XState comparison](research/XSTATE.md) needs `bun install --frozen-lockfile` followed by `bun run probe:xstate`. Keep the `xstate5` and `xstate6` aliases confined to research.
