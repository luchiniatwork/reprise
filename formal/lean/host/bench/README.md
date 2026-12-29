# Recorded parity and matched host measurements

Private Linux test code for the [native host](../README.md). No server or
protocol changes. The [incumbent](../../bench/README.md) is run **unchanged**,
not replaced with old numbers. See the [matched results](RESULTS.md) for the
measured revision, rates and retention comparisons. From the repository root:

```sh
LEAN_NUM_THREADS=2 nix develop --no-update-lock-file
# Inside that shell:
set -euo pipefail
export LEAN_NUM_THREADS=2
bench=formal/lean/host/bench
work=$(mktemp -d /tmp/reprise-bench.XXXXXXXX)
export REPRISE_TEST_DIR="$work"
bash "$bench/build.sh" "$work"
python3 "$bench/run.py" --check "$work/driver" "$work/server" > "$work/check.json"
python3 "$bench/run.py" --smoke "$work/driver" "$work/server" > "$work/smoke.json"
# Once, on an otherwise idle host, from a clean revision:
python3 "$bench/run.py" --time "$work/driver" "$work/server" > "$work/results.json"
```

Choose a **trusted local persistent disk** with working WAL and sync. Replace
`/tmp` above if volatile. The runner uses `REPRISE_TEST_DIR` (default Python
temp directory), creates private disposable subdirectories, stops children,
and removes test state on normal return or exception. Check free space first;
keep the output outside the checkout. An abrupt kill can leave children or
state; stop children before removing **only your own** work directory. Do not
publish policy files or database contents. No real providers or credentials.
Use only complete JSON after exit 0. The build, host, CLI and benchmark must
all be from the reported revision; `HEAD` alone cannot detect stale binaries
or uncommitted edits.

With `source formal/lean/host/build.sh`, `build_host "$work/lib"` and
`link_host "$host_src/Main.lean" "$work/server"` already done in this shell,
replace the `bash` build above with:

```sh
source "$host_src/bench/build.sh"
link_bench "$work/driver"
(cd formal/lean && bun cedar/prepare.mjs && lake build --wfail reprise repriseBench)
```

Link serially. The two scratch modules and driver use `LEAN_PATH` from
`build_host`; neither the editor nor Lake alone sees those imports. No new
Lake target, install, Lean dependency in `bun test`, or test switch in Main.

## Checks before samples

`--check` runs the incumbent preflight, the differential suite and one
validation pass of every host probe. `--smoke` adds one discarded and two
reported host trials (not for inference). `--time` repeats preflight, then
runs the full incumbent and host suite **serially** in the same shell. The
incumbent includes native kernel, native wire, real bridge on Bun and Node,
local TS on both, and checked genesis and suffix replay. It has its own
[definitions of units and witnesses](../../bench/README.md#measurement-boundaries).

[capture.mjs](capture.mjs) imports the incumbent generator. Each independent
trial keeps the original ref/timeline, bindings, input, worker captures and
recorded causes; only its authorized tenant scope changes. Each command ID
is `turn-<position>` within a new scoped root. `Public.decodeRequest`, real
policy and `Service.submit` handle create/send. [Parity.lean](Parity.lean)
uses `.recorded`, **no worker service** and no automatic ticks. Only the
private script selects `.advance` or looks up an original invocation (including
actor, generation, source and request), enqueues a provider event keyed by
position, then submits `.deliver` by durable sequence. The two generation-1
errors are different events, not a duplicate command. No outcome, clock,
checkpoint or migration is a client operation.

| Flow | Positions | Checked from r (exclusive) | Suffix | Public positions |
| --- | ---: | ---: | ---: | --- |
| Booking | 5 | 2 | 2 | 0, 1, 3 |
| Order | 3 | 1 | 1 | 0, 1, 2 |
| Proof | 4 | 1 | 2 | 0, 2 (denied), 3 |
| Booking retry | 14 | 3 | 10 | 0, 1, 3, 6, 8, 10, 12 (stale outcome at 4) |

For each recorded run, compare pinned and stored definitions, authored
sources, bindings, complete SQLite evidence by position (including refusals,
private snapshots, traces, intents and receipts), saved public replies, head,
feed, work and consumed inbox facts. Recompute entries from genesis. Compare
against the same TS expectations checked by the native and both TS drivers;
this is differential testing, not proof. Recheck even timed histories outside
timing. The preflight also stops Commit, runs both checked replays with exact
entries and checkpoints, rejects a changed boundary, imports archived evidence,
and reopens the DB. All four sandbox forks simulate the remaining script with
the timeline changed, retaining the same decisions. Fork at the replay cut
except Booking r1, to inherit pending inventory. Reject source references for
all inherited work, including Proof's replacement child. No
live dispatch capability exists in replay/fork code; the source listener
counts and throws on any notification. Check the source journal and reopened
durable state, including zero claims. Altering M8 to M9 must fail at position
4's cause digest despite the same decision. This tests accidental edits, not
forgery. Separately cold-load the Order 1→2 host boundary (recompute v1 and
mapping), reject repeat migration and verify the v2 payment suffix. Migration
is neither a local journal turn nor part of a timed history.

## Reading the JSON

Environment and baseline are under `incumbent`; host metadata also includes
binary sizes, disk, SQLite path, Python version and capture digest. For
`host` metrics `rawNs` is in execution order after warm-up. Nearest-rank
`p50UnitUs` and `p95UnitUs` divide each batch by `repeats`; `unitsPerSecond`
is total units / total measured seconds (serial service rate, not saturation
throughput). Full run: discard 10 then keep 31. No forced GC or OS page-cache
flush. Compare corresponding sample indices and positions, not divided
percentiles of unrelated flows.

- `warm.<flow>.resident` and `encodeEntries`: batches of **10 histories**.
  Pinned `Resident.create` then `Head.decide` on its own accepted state,
  including runtime data checks and collecting entries, no wire marshaling,
  queues or DB. Separately encode prepared complete entries to canonical
  strings (no decoding or IO). Witnesses: same revision/trace/intent score
  as the incumbent, and total UTF-8 entry bytes. These probes are not a
  decomposition by subtraction.
- `warm` vs `cold`: same program, order, credentials shape, separate fresh
  WAL/FULL files, one history per trial. Assert cache hits vs evict and check
  misses **outside** the clock before every non-create turn. `positions[i]`
  has individual `service` times (strict command decode from regenerated JSON,
  submission, policy, queue, read, decision, write, publication, reply; for
  worker facts includes lookup and durable enqueue too). `transaction` is a
  nested hook span from prepared to after COMMIT: writer admission, checks,
  mutations and sync for the decision only, not preceding inbox insertion.
  `history` sums service times, not hook spans, excluding probes and checks.
  `restore` is a standalone eviction then timed read through `Commit.load`
  at the final head, with cache installation but no process start or decision.
- `http` vs `httpCold`: same cache pairing through actual `Public.serve` on
  isolated `127.0.0.1:0`. A pipe steps the fixed trusted script **between**
  requests. Each public position measures **one** Python encode, TCP connect,
  POST, native authorization, transaction, response through EOF, and client
  decode. `bodyIn/Out` are compact JSON bytes, `httpIn/Out` also count actual
  headers, not TCP/IP or TLS. No bridge, worker HTTP injection or WebSocket.
- `workers.booking`: separate normal Main, automatic simulated workers and
  paired ledger. Create through observation of confirmed r4, including 3 POST
  commands, both provider operations, polling GETs (`getCounts`) and 10 ms
  backoff. Verify actual journal and claims offline. Not command latency.
- `memory`: seed 1,024 active Proof r0 roots via authorized creates. In a
  fresh process with 8,192 slots, read all while evicting each, then retain on
  the second pass. Linux `smaps_rollup` RSS and private clean + dirty byte
  deltas divided by **observed retained hits**, not attempts. One estimate,
  not heap accounting; shared pins, allocator reuse, SQLite, collisions and
  page granularity matter. Small validation runs can show zero or noise.

Service, socket and worker histories include different costs from the local
kernel and private bridge. Do not report their ratios as speedups. Even the
paired warm/cold comparisons are ordered runs, not randomized trials: filesystem
sync, WAL checkpoints, scheduler and shared-host noise can dominate, especially
at p95. This does not test crashes, hostile clients or production providers.
