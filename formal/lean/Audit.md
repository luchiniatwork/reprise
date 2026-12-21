# Independent Lean parity audit

Reviewed `b310511..bf3d0b3` against the [core](../../specs/core.md),
[tree](../../specs/extended.md) and [journal](../../specs/runtime.md) contracts.
No changes to `src/`, root tests or fixtures, examples, specs or Bun configuration.
This is a verification record for that revision plus the [audit test](tests/audit.mjs),
not a claim of equivalence for every input.

## Reproduce from the repository root

```sh
export LEAN_NUM_THREADS=2
nix flake check --no-update-lock-file
nix develop --no-update-lock-file --command bash formal/lean/check.sh
nix develop --no-update-lock-file --command bun test
nix develop --no-update-lock-file --command bash -c 'cd formal/lean && lake build repriseBench && bun bench/run.mjs --check'
```

On Linux x64, the pinned toolchain check, fresh Lake build, registered checks,
125 root tests and benchmark preflight passed. The flake check can reuse a cached
smoke derivation; it does not run the parity suite or test other platforms.

- The [native harness](harness/README.md) checked authored expectations and full
  results for 31 cases (11 negative), 93 compilations and 336 decisions across
  three variants. The separate TS-artifact run checked 336 decisions but no
  compilation. The four booking cases are a subset, not additional coverage.
- The [journal tests](tests/runtime.mjs) compared 547 operations, including 68
  archive checks and 49 divergences. The new audit adds five non-fixture machines,
  three negative compilations, 54 native decisions and seven journal operations.
  It checks ordered diagnostics by code/path, full definitions and each side's
  own checkpoint chain, including refusals. It varies region order and history,
  checks descriptor priority and tied deadlines, and follows two child lifetimes
  through rollback, replacement, stale mail, completion, replay and export.
- [Benchmark preflight](bench/README.md) matched Booking, Order, Proof and retry
  results across native Lean, Bun and Node 24. Compare like operations: typed
  kernel histories exclude IPC, wire uses captured lines, bridge includes host
  serialization and pipes, checked suffix replay includes checkpoint validation.
  Compilation includes different digest implementations. No timing rerun here.

## Findings at `bf3d0b3`

Two multi-defect probes disagreed on **which path to report**, not whether to
reject. A1: invalid state names `2` and `10` gave `shape` at `2` in TS and `10`
in Lean. A2: removing both history entries after leaving `a.b.c` produced a
first missing key of `a.b` in TS and `a` in Lean at the same journal position.

**Follow-up:** both reported cases now agree. The [compiler checks](tests/compiler.mjs)
exercise array-index ordering without changing canonical fingerprints. The
[journal checks](tests/runtime.mjs) remove nested history from archives and
checkpoints on first exit and re-entry. Existing keys use canonical order;
new keys follow the actor's exit trace. These changes affect diagnostic selection,
not acceptance or the equality test for evidence.

## Proof and trust boundaries

[KernelAxioms](tests/KernelAxioms.lean) covered all nine proof modules and the
policy scheduler: 434 theorem declarations including generated ones. A separate
`Lean.collectAxioms` scan across all 39 `Reprise` modules checked 793 such
declarations. Only `propext`, `Classical.choice` and `Quot.sound` appeared.
These counts are not independent properties. No custom axioms, proof holes,
unchecked implementations, fixture dispatch or TS fallback were found.

[Decision proofs](KernelProofs.md) establish soundness and uniqueness relative
to rules with executable primitives (including selection, reaction and settlement),
rollback and specific budget/correlation properties. Policy order is safe and a
permutation on successful scheduling, not a proof of compiler correctness.
[Replay and timer proofs](Evolution.md) require their stated history, boundary
and timer assumptions. The checkpoint theorem checks the local encoded point,
not parsing arbitrary bytes. Neither tests nor proofs establish TS refinement,
archive authenticity, host isolation or live recovery.

Use parsed JSON with unique keys, Unicode scalar strings and safe integers.
The [private bridge](README.md#private-server-integration) trusts the executable,
loader, digest helper, definitions, settled checkpoints and host-selected ingress.
Enforce access and resource limits outside it. The [local writer](Runtime.md)
requires serialized family access; nobody here dispatches worker intents.
