# Native conformance runner

Run from the repository root with Bun 1.4.4. No dependencies or root configuration changes are needed.

```sh
# Harness plumbing only. Does not run Lean or establish parity.
bun formal/lean/harness/self-check.mjs

# With a native executable (default: formal/lean/.lake/build/bin/reprise):
bun formal/lean/harness/run.mjs --booking --compiled-input
bun formal/lean/harness/run.mjs --compiled-input
bun formal/lean/harness/run.mjs --booking
bun formal/lean/harness/run.mjs
bun formal/lean/harness/run.mjs --binary /path/to/reprise
```

`--booking` selects the four cases that load `examples/booking.machine.json` (40 turns). `--compiled-input` uses a copy of the TypeScript definition for native initialization and steps. It sends **no compile requests** and explicitly excludes negative compilation cases. Without `--booking`, that mode covers 22 cases and 121 turns, excluding 12 negatives. Only the default full run checks native compilation and interpretation across all 34 cases. `--binary` works with either flag.

The runner reads the existing [portable cases](../../../tests/cases) and sources with [the shared loader](../../../tests/case-files.mjs). It runs each case three times: original data, JSON round trips, and recursive object-key reversal. The full run compares 102 compile results and 363 decisions. Arrays stay ordered. Each side uses its own definition and returned checkpoint, including after a refusal. The runner checks both sides against [authored pointers and diagnostic requirements](../../../specs/core.md#language-neutral-cases), then compares the complete [contract](../../../src/contract.ts) results, ignoring only diagnostic message text. The first differing decision reports the case, variant, zero-based position, TypeScript revision and differing path. No intent is dispatched.

## Private child protocol

One process per run. Read one UTF-8 JSON object per line from stdin. Write and flush one LF-terminated JSON object to stdout before reading the next request. Exit with status zero on EOF. Use stderr for logs. No fixture names, expected results, or comparison metadata go to the child.

| Request (fields) | Success |
| --- | --- |
| `{v:1, op:"compile", machine, bindings?}` | `{v:1, result:CompileResult}` |
| `{v:1, op:"initialize", definition, input}` | `{v:1, result:Decision}` |
| `{v:1, op:"step", definition, snapshot, recorded}` | `{v:1, result:Decision}` |

Use `{v:1,error:string}` only for transport failures, including an unsupported operation. A rejected machine returns an ordinary `CompileResult` with `ok:false`. A rejected turn returns a `Decision`. The command fails on transport errors, timeouts (30 seconds per response or shutdown), malformed, missing or extra output, nonzero exit, empty or incomplete runs, and mismatches. There is no fallback to TypeScript for unsupported native operations. This is not a public actor endpoint or a journal test.

The separate self-check evaluates requests in memory with fresh TypeScript calls, injects regressions and probes the protocol with small child processes. It is not part of `bun test`. Its case and turn counts intentionally pin the current corpus; update them when adding cases.
