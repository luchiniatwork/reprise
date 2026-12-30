# Arimaa historical regression corpus

Opt-in, local research using the [official archives](https://arimaa.com/arimaa/download/) and the [existing playable chart](arimaa.md), not a new engine or execution profile. Keep all downloaded records, reports and failure evidence private. Never check game data into Git. The [Howdah release](https://github.com/Janzert/howdah-game-database/tree/1faa20fd9582193ec74694cce80cf231f7fbb02c) supplies the reference **set of 426,703 IDs**, not the moves. Its manifest is a point-in-time target, not a claim about today's raw file count.

## Acquisition

The [fetcher](../examples/arimaa/fetch.py) reads `allgamesYYYY.tgz` for 2002–05 and monthly `allgamesYYYYMM.tgz` after that, through December 2026. Only named public files are needed, not a directory listing. Each must contain one bounded regular member. Read the [header](https://arimaa.com/arimaa/download/gameData/ReadMe) by name, not fixed offsets. Keep only game ID, end timestamp, winner, termination, corruption flag and move list. Record raw and projected digests, source and row count. Reuse only complete verified local periods. Do not drop malformed games or convert the archive corruption flag into a successful test. Account for duplicate, missing and additional IDs independently of replay success.

## Run

From the repository root use Bun 1.4.4 and Python 3. The first command is the only networked corpus step. It reads approximately 1.08 GB of compressed data sequentially for a full snapshot. It verifies the pinned ID list, reads only the expected tar member, and writes the moves-only projections in a private, ignored directory. Never run the fetcher against a directory supplied by an untrusted party. For a small trial replace `all` with `2002 202606`. The coverage audit expects the full corpus.

```sh
D=.local/arimaa/2026-12-29
python3 examples/arimaa/fetch.py "$D" all
bun examples/arimaa/history.mjs screen "$D" --jobs 6
# Complete the native setup linked below before running either of the next commands.
bun examples/arimaa/history.mjs replay "$D" --flagged --sample 1 --jobs 6
bun examples/arimaa/audit.mjs "$D"
```

- [Screen](../examples/arimaa/screen.mjs) parses the record and evaluates it with the independent JS rules model, not Reprise. It verifies the declared winner and reason only for observable endings. It does not prove native replay.
- [Native replay](../examples/arimaa/historical-replay.mjs) requires [Lean and Cedar](arimaa.md#play-and-verify). It plays the normalized record through the existing game, checks annotations and replays the retained journal from genesis. Takebacks fork a new prefix. A verdict mismatch can have a verified journal; a rejected score sheet is not counted as verified.
- [Runner](../examples/arimaa/history.mjs): `--flagged` selects screen statuses illegal, notation, victory and divergence after a complete screen. `--sample N` adds the first N rows of every selected period. This is deterministic coverage, not a random estimate of error frequency. Repeat `--period YYYYMM` to restrict periods. `--limit N` tests at most N **new** records with one worker. `--id ID` rechecks a game and reports its classification and line. `--report` reads counters for the selected periods, not just the last invocation. `--force` rechecks the selected rows.
- [Progress](../examples/arimaa/corpus.mjs) lives in `regression.sqlite`, keyed by mode and implementation digest, period, projected content digest and physical row. The replay key includes the native binary. Use one coordinator per cache. Native results commit after each game, screen results in groups of 100. Repeat a command after interruption. A crash or infrastructure failure is not a successful classification: the worker fails, and that row remains retryable. Historical changes to published files require a **new** snapshot directory. Digests detect changes; they do not authenticate the server or recover older raw files.
- [Audit](../examples/arimaa/audit.mjs) compares ID coverage against the pinned reference, counts native rows and journal completions separately, and compares classifications, failure lines and verified outcomes. It exits 1 for missing required coverage or disagreements, not for known archive differences agreed on by both models. It reports stable timing-independent input and screening digests for comparing runs. It never treats a dropped or missing game as a pass. The two implementations share normalization and notation grouping; matching classifications alone do not validate that shared code.

For an explicit full native campaign (expensive), omit both selection options and require the exhaustive audit. A successful exhaustive classification still does not mean all games can be replayed to the end.

```sh
bun examples/arimaa/history.mjs replay "$D" --jobs 6
bun examples/arimaa/history.mjs replay "$D" --report
bun examples/arimaa/audit.mjs "$D" --all
```

Example investigation:

```sh
bun examples/arimaa/history.mjs replay "$D" --period 2002 --id 10
bun examples/arimaa/profile.mjs "$D" 202606 670204
```

The [profiler](../examples/arimaa/profile.mjs) separates the live score-sheet path from three paired, full-decision comparisons using identical **already recorded** envelopes. The latter include worker answers, so the batch timing is not the cost of proving fresh turns legal. Work seconds sum elapsed game checks across jobs; invocation seconds are wall time including setup. Use a consistent load and compare like-for-like.

## Version selection

The [archive router](../examples/arimaa/versions.mjs) uses the original game **end timestamp** in UTC, not the download period, move contents, winner or termination. Do not retry a failure under different rules. Freeze the selected [business definition](arimaa.md#rule-versions) for the whole game, including speculation, replay and forks.

- Before 2005-05-28 00:00 UTC: version 1. The official source gives only a date; midnight UTC is an explicit approximation.
- From that date until 2008-06-18 18:50 UTC (exclusive): version 2.
- From 2008-06-18 18:50 UTC (1213815000): version 3. [Howdah](https://github.com/Janzert/howdah/blob/main/docs/DATABASE.md) reports this empirical server boundary before the July 1 rules announcement. The previous screening heuristic used 1213813800 (18:30), not the documented time. July and August are not a separate ruleset.

These are reproducible assignments, not authoritative per-game tags. Games straddling a change remain uncertain. Reject missing or invalid timestamps in the dated corpus. For an undated standalone score sheet or a moves-only TSV, use an explicit version or the current default. The CLI for a single dated record reports its version. Native and independent results are keyed by the routing code; the native key also pins all three definitions. Never reuse results from the current-only baseline.

## Interpretation

Normalize the server's literal backslash-n delimiters, final bare turn label and old `resign` spelling at the archive boundary only. Keep the standalone notation parser strict. Do not invent a resignation, a loss or any steps from a result column. A goal (`g`), elimination (`e`) or immobilization (`m`, including repetition-only immobility) must match both winner and reason. `w`/`b` winners mean Gold/Silver. A resignation without an actual resignation command, a timeout, an illegal submission or another out-of-band termination is not a rules win inferred from the move list. Report such legal prefixes separately.

For versions 1 and 2, `p` must match a completed repetition loss and `n` must match a draw with result `d`. Never infer either from the date alone. In version 3, the only repetition loss is lack of a legal reply (server immobilization). Report incompatible outcomes as discrepancies, not passes. The original current-only screen's historical candidates below are baseline evidence, not exceptions for the versioned replay.

Keep notation errors, illegal actions, victory mismatches, historical candidates, corrupt records, replay divergence and infrastructure failures distinct. The independent rules model is a screening tool only. Native verification must use the official Reprise chart, not the screen's predictions or server outcomes to select its moves. Report which stage ran, exact coverage, timing, first failing line where available and resumable identifiers. No network dependency in the default test suite.

## Reference run: 29 December 2026

This baseline predates [Arimaa@3](arimaa.md#rule-versions) and its action-level undo. It is evidence for the original prototype only. Do not transfer its native verification counts to a new definition or binary.

With Bun 1.4.4 and Lean 4.37.1, 256 raw files matched the pinned 426,703 IDs exactly. No records or player data are bundled. The projected corpus digest was `d8d0ac3db0dc0a5af8c942d58f4c432a294f27a3e35d9f4d2f41915a06a50427`. The screen outcome digest was `297a49ddae6e85b524abdb047140698f5e78d453181bc355f1d437381f6b294e`. Both are emitted by the audit. A digest change requires investigation; these observations are not an official rules oracle.

The independent screen found 293,700 matches, 128,652 externally determined or incomplete endings, 4,251 possible historical differences, 41 server corruption flags, 19 move discrepancies, 34 result discrepancies and 6 notation problems. Six workers took about 150 seconds including existing checkpoints for 1,308 records. The targeted native run (all 59 flags plus one record from each period) classified 315 records in about 259 seconds. It verified 289 journals from genesis, including 34 that disagreed with the archived result or reason. Other records stopped before journal verification. All 315 classifications agreed with the screen. The remaining 426,388 records have **not** been checked in native mode.

One record per period is not a representative random sample. A full run estimate of roughly three days on six workers assumes the same throughput and workload mix. Profile real records before committing that compute. The referee uses stateless steps, sending the definition and checkpoint on each probe. Compare the [existing resident exploration path](runtime.md#bounded-exploration) first, including the cost of hypothetical worker replies. See the [consolidation plan](../docs/roadmap.md#resident-execution-consolidation).
