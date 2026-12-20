# Rewindable statecharts

This is a design and experiments repository. [The source layout](src/README.md) describes proposed components, not installed packages. There is no interpreter, host or SDK yet. Use the [roadmap](docs/roadmap.md) for milestone acceptance scenarios, not as a list of passing tests.

## Git history

Keep Git history linear. Always rebase; never create merge commits.

- To update a branch, use `git fetch` followed by `git rebase <remote>/<base>`. To pull from its upstream, use `git pull --rebase`. Never use `git merge` or plain `git pull`.
- If a rebase would rewrite published commits, ask for approval first. Do not merge instead.
- For pull requests, use **Rebase and merge** only. If that option is unavailable, stop and ask.

## Contract changes

Update [machine semantics and recovery](specs/framework.md) or the [actor protocol](specs/protocol.md) first, then change the corresponding example and checks in the same change.

- `examples/*.machine.json` are hand-authored definitions, not XState input. Keep `id` + `version` unique, use `statechart/1`, and list only `publicView` fields in `indexes`. Keep worker code and credentials out of machine files.
- For booking, distinguish replay (no service calls) and forks (no production access) from live recovery. Release the reservation before correcting the email. Admission blocks rewind to draft.
- For Order discovery, distinguish a version-specific state path from a cross-version business tag. See [machine-scoped queries](specs/protocol.md#machine-scoped-queries).

## Verification

Run from the repository root with Bun 1.4.4 (pinned in `package.json`). Tests and the example build need no dependency install.

| Command | Coverage |
| --- | --- |
| `bun test tests/docs.test.mjs` | Checks relative inline links, Markdown anchors and fenced JSON in `README.md` and Markdown under `docs/`, `specs/`, `src/` and `research/`. Other root Markdown files are not scanned. |
| `bun test tests/examples.test.mjs` | Checks top-level `examples/*.machine.json` identities and indexes, booking recovery and Order v2 transitions. It does not execute the charts. |
| `bun test` | Runs both suites. |
| `bun run build` | Runs the full suite, then `scripts/build.mjs` deletes and recreates `build/examples/` with the inspector, charts and generated `manifest.json`. Edit `examples/`, not the bundle. |

For inspector changes, open `examples/inspector.html` directly. Preview and apply a rewind, then reset, admit the guest and verify that rewind is blocked. The sketch uses a hard-coded history, not the JSON charts; the build only copies the HTML.

Only the [XState comparison](research/XSTATE.md) needs `bun install --frozen-lockfile` followed by `bun run probe:xstate`. Keep the `xstate5` and `xstate6` aliases confined to research.
