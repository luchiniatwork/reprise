# Same-flow native benchmark

In the [original reference run](#reference-run) the **in-process Lean kernel**
used 19–48% of the TypeScript kernel's median time. **Using the current bridge**
took 4.26–10.21× the time of local TypeScript, even with a warm child. Do not extrapolate
the typed kernel result to a JS server. Checked replay was much closer than
kernel execution, and validating a checkpoint could cost more than replaying
a short history from genesis. Compilation paid for external hashing.

## Reproduce

From the repository root, with Nix flakes enabled:

```sh
export LEAN_NUM_THREADS=2
nix develop --no-update-lock-file --command bun formal/lean/cedar/prepare.mjs
nix develop --no-update-lock-file --command bash -c 'cd formal/lean && lake build --wfail && lake build reprise repriseBench --wfail'
nix develop --no-update-lock-file --command bash -c 'cd formal/lean && bun bench/run.mjs --check'
nix develop --no-update-lock-file --command bash -c 'cd formal/lean && timeout 300 bun bench/run.mjs'
```

To generate the four flows via the typed Lean session instead, run
`(cd formal/lean && bun bench/run.mjs --lean-inputs --check)` inside the
[pinned shell](../README.md#build-and-check), after Cedar preparation and
the same native build. Omit `--check` for timing. The optional
[host capture](../host/bench/capture.mjs) takes the same `--lean-inputs`
flag and emits private data; do not publish it. In either case the native
flows must match the frozen TS captures; every expected result still
comes from a separate live TS run. No benchmark default changes.

The default timing run repeats the preflight and took about one minute here.
The report includes versions, revision, sizes, validated counts, raw ordered
batch nanoseconds, percentiles, rates and ratios. Use only on success.
No install, build, input generation or fixture I/O is timed. Neither benchmark
entry point is a production interface or part of the default Lake build.

[inputs.mjs](inputs.mjs) runs [the real scripts](../../../examples/histories.ts)
in Bun (they import JSON without Node import attributes) and reconstructs
[retry](../../../tests/cases/booking-retry.case.json) with captured worker
references, including the earlier generation. It checks every retry expectation.
All drivers get identical parsed machines, explicit bindings (including the
empty Order manifest), initialization, complete recorded causes and checkpoint
revision. No worker runs. The four histories are measured separately:

| History | Positions incl. init | From revision (exclusive) | Suffix positions |
| --- | ---: | ---: | ---: |
| Booking through reservation and mail confirmation | 5 | 2 | 2 |
| Order through payment and shipment | 3 | 1 | 1 |
| Proof advance to 5, replace child 1 with 2, denied review at position 2, approved retry | 4 | 1 | 2 |
| Booking inventory, notice and admission errors and retries, stale reply at position 4 | 14 | 3 | 10 |

Before any timing, [run.mjs](run.mjs) checks the full results of the
[native executable](Bench.lean), [both real TS runtimes](driver.mjs) and
[private clients](../client.mjs). Each compiles its own definition and runs
initialize + all steps from its own last accepted snapshot. Check exact
structural equality of definitions including children and hashes, all decisions
including private snapshots, traces and intents, and, for both in-process
implementations, independently recorded journals (including causes), replay
entries and final checkpoints. Both checked replay paths must reject a changed
checkpoint position. The wire probe's replies are also checked. These are
paired examples, not an equivalence proof.

## Measurement boundaries

- **hash:** the production fingerprint function over identical precomputed
  canonical strings (child then parent for Proof). Includes UTF-8, SHA-256
  and formatting. The historical reference run used GNU `sha256sum` per
  digest. Current Lean computes SHA-256 in process; TS uses Web Crypto. **compile:** actual compiler on parsed data, including canonical
  encoding and those hashes. Hash is an independent probe, not subtracted.
- **kernel:** full in-memory histories, no bridge, journal or recompilation.
  Includes implementation costs such as TS snapshot canonicalization, copying
  and freezing. Both collect all decisions. No extra timed JSON comparison.
- **genesis / suffix:** [Journal.replay](../Reprise/Runtime/Journal.lean)
  versus [replay(journal, interval)](../../../src/runtime/journal.ts) on
  prepared journals. Includes recomputation, canonical evidence comparison,
  entries and checkpoint construction and, for suffix, full boundary checking.
  Lean also checks the interval's data domain; TS here excludes the defensive
  deep copies in the public actor wrapper. No archive import/export or hashing.
- **wire:** auxiliary native `Bridge.respond` over captured v1 request strings
  for each position: JSON parsing, typed decoding, kernel, encoding and JSON
  printing. Not threaded execution or IPC. **bridge:** actual threaded history
  through `withReprise`, one awaited exchange per decision, definition sent
  every time, one persistent child per host/flow. Includes validation, client
  encoding/decoding, pipes, scheduling and native processing. Compile and
  process lifetime excluded. Comparing kernel → wire → bridge indicates
  boundary costs; differences of independent medians are not isolated timings.
- Each engine/flow runs in a fresh process in sequence (Lean, Bun, Node).
  Each warmed metric discards **10 batches of 10**, then measures **31
  batches of 10** with monotonic wall clocks (`IO.monoNanosNow` or
  `process.hrtime.bigint`). No concurrent requests or forced GC.
  Lean's non-inlined measurement loop calls an IO action reading a ref each
  iteration so pure work cannot float outside the loop. Both sum small result
  witnesses (e.g. revisions and trace/intent sizes); every measured batch
  must match the independently derived total and take positive time.
- **p50/p95** below are nearest ranks 16/30 of 31 batch durations, divided by
  repetitions. They are **not** individual request latencies. Rates are
  reciprocals of normalized durations; ratios divide corresponding percentiles
  of elapsed time, not throughput. JSON `batchUs` is the whole batch,
  `unitUs` one history, replay, compilation, digest set or startup, and
  `averageCallUs` further divides by positions (or hashes for hash).
  E.g. Booking kernel p50 was 635.4 µs/batch, 63.5 µs/history, 12.7 µs/decision.

## Integrated baseline

Rerun at `7de76f5` on the same Linux x64 host and pinned versions as the
[reference run](#reference-run). All four histories matched before timing.
Median µs per complete history, excluding compilation and startup, from
31 batches of 10 after warm-up. The last column counts request bytes including
line feeds, not replies.

| History | Lean in process | TS on Bun | TS on Node | Bun → Lean | Node → Lean | Request bytes |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Booking | 71.9 | 256.5 | 211.8 | 1,978.1 | 1,453.2 | 29,314 |
| Order | 27.7 | 140.9 | 173.1 | 680.4 | 631.0 | 7,956 |
| Proof | 84.8 | 245.4 | 504.8 | 1,734.7 | 1,537.8 | 24,981 |
| Booking retry | 174.9 | 605.4 | 617.9 | 3,503.2 | 5,063.1 | 83,121 |

The bridge already reused one process per flow. It still sent the definition
on every call and a private checkpoint on every step. These numbers motivate
testing state retention, but do not isolate its potential savings. Rerun the
current bridge alongside any alternative rather than treating these shared-host
measurements as a performance threshold.

## Reference run

Kernel/runtime baseline `ca51553c2fa86281b9e578fe5669d6abdd10198c` plus
these benchmark files. Linux x64 7.0.0-1017-gcp, Intel Xeon Platinum 8481C
2.70 GHz, 8 visible logical CPUs, Lean 4.37.1 Release (Lake native build,
`LEAN_NUM_THREADS=2`), Bun 1.4.4, Node v24.22.2
(`--experimental-transform-types` for TS parameter properties), GNU coreutils
9.12. Shared machine, no affinity or cache eviction. JIT, GC, subprocesses
and host contention affect measurements; small differences and p95 are noisy.
Booking and retry compile the same source in separate runs.

### In process · µs/unit p50/p95

| History | Operation | Lean | Bun TS | Node TS | Lean/Bun | Lean/Node |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| booking | hash | 1564.4/4647.1 | 34.3/42.7 | 35.4/61.1 | 45.64/108.72 | 44.24/76.06 |
| booking | compile | 1979.4/3241.1 | 455.3/647.5 | 489.8/1025.9 | 4.35/5.01 | 4.04/3.16 |
| booking | kernel | 63.5/100.4 | 257.3/341.6 | 219.1/353.6 | 0.25/0.29 | 0.29/0.28 |
| booking | genesis | 926.0/1458.2 | 930.7/1068.5 | 931.2/1478.5 | 0.99/1.36 | 0.99/0.99 |
| booking | suffix | 570.3/885.3 | 314.5/466.9 | 439.5/588.3 | 1.81/1.90 | 1.30/1.50 |
| order | hash | 1330.9/1982.1 | 29.3/47.8 | 29.4/47.9 | 45.38/41.47 | 45.20/41.39 |
| order | compile | 1399.9/1891.0 | 166.4/292.6 | 154.8/252.5 | 8.41/6.46 | 9.04/7.49 |
| order | kernel | 27.2/31.2 | 146.0/256.8 | 98.1/133.3 | 0.19/0.12 | 0.28/0.23 |
| order | genesis | 436.7/697.9 | 401.7/502.6 | 380.1/435.7 | 1.09/1.39 | 1.15/1.60 |
| order | suffix | 372.1/559.8 | 176.3/323.5 | 223.9/233.6 | 2.11/1.73 | 1.66/2.40 |
| proof | hash | 2672.7/3589.7 | 61.8/84.2 | 61.1/201.3 | 43.21/42.66 | 43.76/17.83 |
| proof | compile | 3314.3/5548.5 | 402.8/869.7 | 374.7/427.5 | 8.23/6.38 | 8.84/12.98 |
| proof | kernel | 132.7/135.1 | 326.4/436.7 | 276.7/310.5 | 0.41/0.31 | 0.48/0.44 |
| proof | genesis | 1103.5/1784.6 | 854.9/1210.9 | 1070.8/1157.9 | 1.29/1.47 | 1.03/1.54 |
| proof | suffix | 1548.7/2533.8 | 600.4/872.3 | 725.7/870.5 | 2.58/2.90 | 2.13/2.91 |
| retry | hash | 1268.4/2296.2 | 33.6/54.7 | 36.1/132.2 | 37.80/41.99 | 35.10/17.37 |
| retry | compile | 2023.4/2873.1 | 476.3/1033.5 | 593.3/962.5 | 4.25/2.78 | 3.41/2.99 |
| retry | kernel | 257.4/270.4 | 905.0/1335.2 | 668.7/1112.1 | 0.28/0.20 | 0.38/0.24 |
| retry | genesis | 2857.8/4056.4 | 2599.6/3273.3 | 2679.6/3864.5 | 1.10/1.24 | 1.07/1.05 |
| retry | suffix | 2309.7/3022.2 | 1813.7/2208.3 | 2250.9/3342.1 | 1.27/1.37 | 1.03/0.90 |

### Warm native boundary · µs/history p50/p95

Ratios use each host's local TS kernel as denominator.

| History | Native wire | Bun bridge | Node bridge | Bun bridge/TS | Node bridge/TS |
| --- | ---: | ---: | ---: | ---: | ---: |
| booking | 663.4/874.5 | 1916.5/2587.5 | 2236.7/3323.1 | 7.45/7.57 | 10.21/9.40 |
| order | 256.8/350.7 | 681.2/1040.4 | 424.3/556.7 | 4.66/4.05 | 4.33/4.18 |
| proof | 772.7/1074.2 | 1694.3/2521.4 | 1179.6/1342.7 | 5.19/5.77 | 4.26/4.33 |
| retry | 2550.3/3077.2 | 5193.8/6073.8 | 3797.9/6134.2 | 5.74/4.55 | 5.68/5.52 |

Average µs/decision (same percentiles); total UTF-8 bytes per history
including LF, request/reply. For example, on Booking, native processing with
marshaling used 132.7 µs/decision versus 12.7 typed, and a full Bun round
trip averaged 383.3 µs/decision at p50.

| History | Lean kernel | Wire | Bun bridge | Node bridge | Bytes |
| --- | ---: | ---: | ---: | ---: | ---: |
| booking | 12.7/20.1 | 132.7/174.9 | 383.3/517.5 | 447.3/664.6 | 29314/4984 |
| order | 9.1/10.4 | 85.6/116.9 | 227.1/346.8 | 141.4/185.6 | 7956/2740 |
| proof | 33.2/33.8 | 193.2/268.6 | 423.6/630.4 | 294.9/335.7 | 24981/8322 |
| retry | 18.4/19.3 | 182.2/219.8 | 371.0/433.8 | 271.3/438.2 | 83121/14126 |

Whole histories/s at p50:

| History | Lean kernel | Bun TS | Node TS | Bun bridge | Node bridge |
| --- | ---: | ---: | ---: | ---: | ---: |
| booking | 15738 | 3886 | 4563 | 522 | 447 |
| order | 36729 | 6848 | 10194 | 1468 | 2357 |
| proof | 7537 | 3064 | 3613 | 590 | 848 |
| retry | 3885 | 1105 | 1495 | 193 | 263 |

### Startup and deployment

Startup uses one fresh process per sample (10 discarded, 31 measured),
**not** a cold filesystem. Spawn through exit, measured by Bun:
native `reprise` on EOF 43.2/54.6 ms; Bun importing compiler and core
6.8/10.9 ms; Node importing those TS sources 176.6/236.4 ms (including
type transformation). These are deployment probes, not equivalent workloads.

From a running client, cold = spawn native through first initialize response
(excludes teardown), warm = same initialize on an existing child using normal
batches. No compilation in either; p50/p95, note different units.

| History | Bun cold ms | Node cold ms | Bun warm µs | Node warm µs |
| --- | ---: | ---: | ---: | ---: |
| booking | 41.7/52.4 | 43.0/50.2 | 278.3/387.9 | 357.6/479.6 |
| order | 43.0/52.2 | 37.9/45.4 | 177.5/256.0 | 118.6/133.6 |
| proof | 36.8/38.7 | 47.9/56.7 | 228.4/299.3 | 347.5/482.5 |
| retry | 41.3/53.0 | 38.8/50.6 | 360.8/417.3 | 201.2/285.1 |

On-disk executable bytes, **not** total closures, RSS or incremental cost:
`reprise` 137,797,080 (unstripped ELF with debug info), test-only
`repriseBench` 137,989,856, Bun 107,313,032, Node 76,238,304,
`sha256sum` 1,712,784. `readelf -l -d formal/lean/.lake/build/bin/reprise`
shows a Nix-store glibc loader and libc, libpthread, libdl, librt, libm and
ld-linux-x86-64. Keep the matching loader/libraries and a trusted hash helper
on PATH; the JS bridge needs **both** runtimes. See [deployment caveats](../README.md).
