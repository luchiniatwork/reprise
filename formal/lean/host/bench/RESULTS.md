# Milestone 3 · matched timings

**Retention did not consistently reduce end-to-end latency.** Booking retry
was faster with retention: the median paired difference was −7.093 ms for
the 14-position durable history and −0.440 ms for its six HTTP sends combined.
Booking, Order and Proof regressed on both measures. Even creates, which
cannot reuse a head, shifted between runs. These are observations from a
single ordered run, not an isolated cache effect. The automatic worker test
had no eviction comparison.

## Reproduce and read the tables

Measured clean `df8935ead36a2ee4a121d8be98ab2faf890a9a88` on 2026-12-21 UTC,
before this documentation commit. Follow the [build and run commands](README.md)
at that revision: fresh private scratch, `build.sh`, then `run.py --time`
with absolute driver and server paths. Full timing includes preflight.
Fixture SHA-256: `b439fff774319fe163c6ba69af4a47413a1b7a52f80a6957c3b40333b8a3493c`.

- Linux x64 7.0.0-1017-gcp, Xeon Platinum 8481C 2.70 GHz, 8 visible logical
  CPUs. Shared host, no parallel workflow builds or tests. Local `/tmp` on
  ext4 (`findmnt`; GNU `stat -f` reports the ext family as `ext2/ext3`).
- Pinned `nix develop --no-update-lock-file`, Lean 4.37.1 Release,
  `LEAN_NUM_THREADS=2`, Bun 1.4.4, Node v24.22.2 with TS transformation,
  Python 3.14.10, SQLite 3.54.0, GNU coreutils 9.12.
- All [preflight checks](README.md#checks-before-samples) and timed witnesses
  passed, including full recorded evidence, reopen, checked replays, sandbox
  forks, changed receipt detection and separate Order migration. Booking,
  Order, Proof and Booking retry have **5, 3, 4, 14** positions including
  create. Proof's denial at 2 and retry's stale delivery at 4 count.
- **p50/p95 · units/s** for timing cells: discard 10, keep 31; nearest ranks 16 and 30.
  Rate = total units / total measured seconds from raw nanoseconds throughout,
  including for the incumbent (not its reciprocal percentile rates).
  One serial client, not saturation throughput. No forced GC or page-cache flush.
- **Δ (wins)** = median of 31 retained minus evicted differences at the
  same sample index, followed by how often retention was faster. Negative
  favors retention. Pair before taking the median; sum times within each trial,
  never percentiles. Separate files and fixed order (retained first), not
  randomized pairs. Scheduler load, WAL checkpoints and sync variation can
  obscure differences, especially at p95.

## Durable service · ms per history

Same recorded script and SQLite WAL, `synchronous=FULL`, with a verified hit
or forced eviction before each non-create position. Eviction and checks are
untimed. Sum all service spans, including create. The last column repeats
the pairing **excluding** create as a sensitivity check.

| History | Retained | Evicted | Δ ms (wins) | After create Δ ms (wins) |
| --- | ---: | ---: | ---: | ---: |
| Booking | 14.177/21.108 · 66.6 | 13.394/16.881 · 72.2 | +0.376 (7) | +0.107 (14) |
| Order | 6.279/10.073 · 143 | 5.846/8.725 · 165 | +0.426 (4) | +0.121 (14) |
| Proof | 11.088/15.237 · 85.7 | 9.710/14.743 · 96.4 | +1.132 (9) | +0.156 (10) |
| Booking retry | 42.285/49.962 · 23.4 | 49.560/56.886 · 20.1 | -7.093 (26) | -6.654 (27) |

### Service and nested decision transaction · ms per position

Service includes command decoding, policy checks, queue, reads, decision,
writes, publication and reply, or the corresponding trusted operation.
Recorded worker facts include lookup and durable inbox insertion. The
transaction spans writer admission through COMMIT for the decision only:
**inside** service, not additive, excluding the earlier inbox insertion.
Retry denotes Booking retry. Position 0 is a control, not a cache hit.

| Position | Service retained | Service evicted | Δ ms (wins) | Tx retained | Tx evicted |
| --- | ---: | ---: | ---: | ---: | ---: |
| Booking 0 create | 2.519/5.939 · 309 | 2.364/4.909 · 381 | +0.178 (7) | 2.072/4.985 · 393 | 1.993/4.529 · 450 |
| Booking 1 reserve | 2.135/2.726 · 434 | 2.209/2.778 · 433 | -0.069 (18) | 1.620/2.257 · 561 | 1.552/2.035 · 615 |
| Booking 2 inventory OK | 3.227/5.350 · 291 | 3.146/3.898 · 301 | +0.112 (11) | 1.681/2.105 · 550 | 1.553/2.000 · 590 |
| Booking 3 confirm | 2.090/2.945 · 426 | 2.237/2.670 · 435 | -0.028 (18) | 1.617/2.181 · 586 | 1.574/1.991 · 618 |
| Booking 4 mail OK | 3.243/7.258 · 271 | 3.156/4.008 · 302 | +0.068 (10) | 1.719/2.976 · 506 | 1.572/2.063 · 588 |
| Order 0 create | 2.362/5.336 · 359 | 1.925/4.471 · 468 | +0.277 (2) | 1.909/4.074 · 500 | 1.594/4.151 · 554 |
| Order 1 payment | 1.956/2.578 · 492 | 1.970/2.260 · 505 | -0.004 (17) | 1.451/2.064 · 653 | 1.362/1.700 · 725 |
| Order 2 dispatch | 1.918/3.735 · 464 | 1.913/2.060 · 515 | +0.023 (15) | 1.409/2.164 · 650 | 1.340/1.448 · 739 |
| Proof 0 create | 3.574/6.331 · 258 | 2.803/6.724 · 314 | +0.566 (3) | 3.084/5.886 · 301 | 2.395/6.334 · 359 |
| Proof 1 advance | 2.792/4.489 · 335 | 2.503/3.085 · 381 | +0.326 (10) | 2.376/3.960 · 404 | 1.914/2.433 · 498 |
| Proof 2 denied | 1.874/3.790 · 493 | 1.882/2.119 · 523 | -0.078 (16) | 1.317/2.082 · 728 | 1.168/1.285 · 852 |
| Proof 3 approved | 2.614/4.969 · 361 | 2.512/3.418 · 378 | -0.099 (19) | 2.042/3.950 · 465 | 1.657/2.148 · 588 |
| Retry 0 create | 2.811/5.920 · 318 | 3.068/5.083 · 310 | -0.190 (19) | 2.182/4.271 · 395 | 2.545/4.561 · 382 |
| Retry 1 reserve | 2.307/4.635 · 374 | 2.840/3.411 · 343 | -0.418 (25) | 1.808/3.096 · 473 | 2.070/2.608 · 474 |
| Retry 2 inventory error | 3.353/4.274 · 287 | 3.912/6.742 · 244 | -0.400 (24) | 1.745/2.150 · 553 | 1.936/2.889 · 503 |
| Retry 3 reserve | 2.358/4.475 · 388 | 2.722/3.192 · 351 | -0.431 (24) | 1.809/3.794 · 502 | 1.879/2.227 · 524 |
| Retry 4 stale error | 2.666/3.260 · 372 | 3.038/5.138 · 315 | -0.465 (25) | 1.167/1.401 · 821 | 1.279/1.832 · 761 |
| Retry 5 inventory OK | 3.279/3.929 · 296 | 4.081/5.877 · 240 | -0.743 (25) | 1.754/2.177 · 552 | 1.966/3.200 · 488 |
| Retry 6 confirm | 2.316/2.897 · 409 | 2.737/4.413 · 341 | -0.324 (26) | 1.789/2.336 · 527 | 1.947/3.459 · 479 |
| Retry 7 mail error | 3.428/6.287 · 267 | 3.934/8.163 · 208 | -0.766 (24) | 1.790/2.133 · 521 | 2.028/5.122 · 404 |
| Retry 8 confirm | 2.420/4.757 · 390 | 2.815/5.388 · 326 | -0.569 (24) | 1.897/4.094 · 499 | 1.939/2.397 · 492 |
| Retry 9 mail OK | 3.528/6.216 · 274 | 3.849/5.333 · 247 | -0.550 (24) | 1.854/2.275 · 523 | 2.014/2.484 · 507 |
| Retry 10 admit | 2.331/5.315 · 376 | 2.809/5.876 · 317 | -0.416 (24) | 1.745/4.752 · 477 | 1.979/4.935 · 449 |
| Retry 11 entry error | 3.337/8.669 · 269 | 3.782/6.366 · 240 | -0.426 (26) | 1.722/2.302 · 512 | 1.941/2.841 · 499 |
| Retry 12 admit | 2.233/2.861 · 414 | 2.811/5.620 · 323 | -0.416 (27) | 1.717/2.205 · 528 | 2.048/2.717 · 478 |
| Retry 13 entry OK | 3.265/5.129 · 282 | 3.769/6.117 · 249 | -0.203 (26) | 1.759/3.695 · 506 | 1.973/3.340 · 485 |

## Public HTTP · ms per round trip

Python client encode, fresh loopback TCP connection, authenticated POST to
the native server, response through EOF and client decode. Not a browser,
Bun client, TLS or WebSocket measurement. Bytes are request/response, first
JSON alone then including HTTP headers (no TCP/IP). Private recorded inputs
run **between** requests. This is not whole-history elapsed time.

| Position | Retained | Evicted | Δ ms (wins) | JSON B | HTTP B |
| --- | ---: | ---: | ---: | ---: | ---: |
| Booking 0 create | 4.422/8.499 · 200 | 4.354/4.441 · 222 | +0.062 (6) | 118/92 | 329/207 |
| Booking 1 reserve | 4.354/7.307 · 218 | 4.313/4.379 · 225 | +0.039 (5) | 136/92 | 347/207 |
| Booking 3 confirm | 4.416/8.603 · 201 | 4.350/8.412 · 217 | +0.067 (7) | 122/92 | 333/207 |
| Order 0 create | 4.383/6.448 · 214 | 4.330/4.417 · 230 | +0.064 (6) | 101/92 | 312/207 |
| Order 1 payment | 4.359/7.065 · 212 | 4.317/4.440 · 228 | +0.040 (6) | 128/92 | 339/207 |
| Order 2 dispatch | 4.369/6.791 · 216 | 4.304/4.432 · 228 | +0.062 (5) | 122/92 | 333/207 |
| Proof 0 create | 4.427/8.600 · 177 | 4.342/6.399 · 220 | +0.096 (4) | 102/92 | 313/207 |
| Proof 2 denied | 4.408/7.701 · 199 | 4.364/4.670 · 222 | +0.046 (8) | 135/109 | 346/225 |
| Proof 3 approved | 4.375/6.487 · 216 | 4.312/8.255 · 218 | +0.056 (6) | 134/92 | 345/207 |
| Retry 0 create | 4.410/6.516 · 213 | 4.443/8.882 · 195 | -0.052 (19) | 120/92 | 331/207 |
| Retry 1 reserve | 4.356/8.458 · 205 | 4.381/6.489 · 209 | -0.026 (21) | 138/92 | 349/207 |
| Retry 3 reserve | 4.370/4.583 · 224 | 4.413/8.382 · 207 | -0.043 (21) | 138/92 | 349/207 |
| Retry 6 confirm | 4.394/8.540 · 198 | 4.432/8.528 · 197 | -0.044 (21) | 124/92 | 335/207 |
| Retry 8 confirm | 4.381/8.491 · 212 | 4.419/6.879 · 210 | -0.047 (22) | 124/92 | 335/207 |
| Retry 10 admit | 4.378/4.490 · 221 | 4.421/9.094 · 201 | -0.058 (23) | 123/93 | 334/208 |
| Retry 12 admit | 4.366/4.513 · 225 | 4.409/7.378 · 211 | -0.051 (21) | 124/94 | 335/209 |

Summing **sends only** per trial removes the create control. Retry's
individual paired median savings were just 26–58 µs, with mixed p95 results.

| Send set | Retained ms/set | Evicted ms/set | Δ ms (wins) |
| --- | ---: | ---: | ---: |
| Booking | 8.778/13.004 · 105 | 8.679/12.701 · 110 | +0.117 (6) |
| Order | 8.736/11.464 · 107 | 8.624/10.617 · 114 | +0.110 (6) |
| Proof | 8.802/12.776 · 104 | 8.685/12.701 · 110 | +0.118 (5) |
| Booking retry | 26.695/32.192 · 35.6 | 28.370/36.605 · 34.2 | -0.440 (20) |

## Automatic workers and memory

- Normal server, Booking create through observing r4 confirmed:
  **114.70/211.97 ms · 6.96 histories/s**. Includes three commands, two
  automatic simulated provider operations, 8–17 `get` polls and 10 ms
  backoffs. Journal and claims checked offline. No evicted counterpart;
  this does not measure retention's effect on automatic completion.
- Active Proof r0 roots, two passes in a fresh process: evict each, then
  retain. **961 hits out of 1,024 roots** in 8,192 slots. Linux
  `smaps_rollup` RSS and private clean + dirty each increased by 4,194,304 B,
  or **4,365 B per observed retained root**. One process delta, not a heap
  size; shared definitions, allocation reuse, SQLite and page granularity matter.

## Resident, serialization and restore · µs per unit

Resident creates a pinned root and collects decisions as journal entries
without storage or transport. Encoding converts prepared full entries to
canonical strings; bytes sum those strings. Both use batches of 10 histories,
so percentiles describe batch averages. Restore is one standalone evicted
final-head read and cache install, no startup or decision. Both runs evict
for this probe; neither restore column measures a hit.

| History | Resident | Encode | Entry B | Restore after retained | Restore after evicted |
| --- | ---: | ---: | ---: | ---: | ---: |
| Booking | 117.0/179.4 · 7606 | 397.6/633.9 · 2202 | 5933 | 406.7/994.9 · 2082 | 350.7/477.1 · 2750 |
| Order | 48.4/76.7 · 17777 | 208.1/323.5 · 4132 | 3113 | 417.0/481.0 · 2394 | 310.9/367.4 · 3224 |
| Proof | 141.0/215.8 · 6570 | 496.9/742.8 · 1842 | 8827 | 515.3/694.2 · 1814 | 411.1/476.1 · 2417 |
| Booking retry | 480.0/537.4 · 2205 | 1407.0/1798.0 · 677 | 16903 | 401.2/602.9 · 2095 | 435.0/561.5 · 1832 |

## Fresh private baseline · µs per history

The [unchanged incumbent](../../bench/README.md#measurement-boundaries)
ran in the same shell. Batches of 10, excluding startup and compilation.
Local kernels collect decisions without journaling. Wire is native parsing,
decision and serialization on captured requests, no pipes. The actual warm
private bridge awaits each exchange with a persistent child, sending the
definition each time and the snapshot on steps. Byte totals include LF.
None of these probes includes durable service; do not subtract their
percentiles or interpret their ratios to HTTP as speedups.

| History | Lean local | Bun TS | Node TS | Native wire |
| --- | ---: | ---: | ---: | ---: |
| Booking | 97.7/100.0 · 11621 | 243.9/429.4 · 3679 | 217.2/259.0 · 4478 | 672.3/1103.9 · 1282 |
| Order | 42.1/46.3 · 23433 | 118.8/269.7 · 7275 | 130.8/170.6 · 7910 | 216.7/348.0 · 4189 |
| Proof | 126.5/155.0 · 7318 | 317.9/526.6 · 2854 | 513.8/597.3 · 2111 | 853.9/1139.0 · 1128 |
| Booking retry | 170.8/177.4 · 5822 | 556.7/821.3 · 1759 | 650.0/1087.0 · 1340 | 1905.0/2055.5 · 518 |

| History | Bun → Lean | Node → Lean | Request/response B |
| --- | ---: | ---: | ---: |
| Booking | 1378.6/1714.4 · 697 | 1880.7/2384.6 · 519 | 29314/4984 |
| Order | 602.6/1231.4 · 1518 | 674.0/1006.9 · 1409 | 7956/2740 |
| Proof | 1291.6/1456.3 · 775 | 1889.1/2383.9 · 526 | 24981/8322 |
| Booking retry | 5078.1/5990.9 · 196 | 5324.6/6928.4 · 183 | 83121/14126 |

### Checked replay · µs per replay

Prepared journals, batches of 10. Suffix excludes the named revision but
checks its boundary. No live calls.

| History | Replay | Lean | Bun TS | Node TS |
| --- | ---: | ---: | ---: | ---: |
| Booking | Genesis | 1105.3/1432.8 · 871 | 681.2/824.0 · 1464 | 1189.9/1524.8 · 849 |
| Booking | After r2 (2 positions) | 682.5/943.0 · 1351 | 302.4/432.4 · 3003 | 469.6/824.0 · 1841 |
| Order | Genesis | 651.3/687.4 · 1708 | 448.5/650.4 · 2383 | 395.3/650.2 · 2342 |
| Order | After r1 (1 position) | 338.1/505.9 · 2778 | 155.7/336.6 · 5130 | 234.5/430.3 · 3511 |
| Proof | Genesis | 1355.3/1775.1 · 703 | 895.8/1297.4 · 1041 | 1373.4/2022.3 · 660 |
| Proof | After r1 (2 positions) | 1076.5/1495.3 · 852 | 611.7/913.6 · 1511 | 781.9/1363.9 · 1131 |
| Booking retry | Genesis | 2502.7/2851.0 · 388 | 1783.5/2507.7 · 521 | 2799.5/4268.0 · 324 |
| Booking retry | After r3 (10 positions) | 2044.3/2786.8 · 473 | 1700.2/2415.0 · 558 | 2187.0/3223.4 · 441 |
