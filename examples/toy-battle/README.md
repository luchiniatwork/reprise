# Toy Battle · Castle Field

One [terrain and ruleset](../../specs/toy-battle.md), two **business versions** of `ToyBattleCastleField`. Only v3 below uses the Lean-native extensions. Do not substitute one machine for the other in a history. Both use `statechart/1`, `reprise-core/1` and the unchanged [chance binding](../toy-battle.bindings.json). Neither needs a host, production worker or PDF.

## Native v3

Start at the repository root. Enter `nix develop --no-update-lock-file` (Bun 1.4.4, Lean 4.37.1, Node 24). First-time setup needs the pinned build dependencies. In that shell:

```sh
export LEAN_NUM_THREADS=2
bun formal/lean/cedar/prepare.mjs
(cd formal/lean/cedar && bun install --frozen-lockfile --ignore-scripts)
(cd formal/lean && lake build --wfail && lake build reprise repriseBatch --wfail)
bun formal/lean/tests/castle.mjs
(cd formal/lean && lake env lean -DwarningAsError=true tests/Castle.lean)
bun examples/toy-battle/native.mjs 30 1
bun examples/toy-battle/native.mjs 3000 1 6  # games, first seed, concurrent batches (1–8)
bun examples/toy-battle/native.mjs 1 538     # retreat gives the opponent victory
```

The [source](../toy-battle.cedar.json) is hand-authored. The [client](native.mjs) uses the [standard authoring tool](../../formal/lean/cedar/README.md#author-a-machine) to parse tagged expressions and asks Lean to compile the lowered JSON. For a reproducibility check:

```sh
mkdir -p build
bun formal/lean/cedar/machine.mjs examples/toy-battle.cedar.json examples/toy-battle.bindings.json > build/castle.machine.json
bun formal/lean/cedar/machine.mjs --check examples/toy-battle.cedar.json build/castle.machine.json examples/toy-battle.bindings.json
```

The [typed client](../../src/lean.ts) uses the [private batch operation](../../formal/lean/Reprise/Local.lean), which decodes one trusted definition for a group of independent histories. It calls the ordinary `Core.initialize` and `Core.step`, always starting at genesis and using only its own last accepted snapshot. The client never supplies a checkpoint or an expected outcome to Lean. No JS game code runs inside the chart. All worker outcomes are recorded data. The [seeded policy](policy.mjs) uses the [oracle](oracle.mjs) and its own deterministic RNG, not native state, to choose attempts. Replay of the first game and every hundredth thereafter compares every native decision, including refusals, traces and intents. [Native tests](../../formal/lean/tests/castle.mjs) also compare the ordinary CLI and batch driver, import and replay journals, and fork with `pick` pending. A parent's worker reference is stale on its fork.

A mismatch exits nonzero. The first stderr line for a failed game is a **private** JSON prefix: save only that line locally. Run `bun examples/toy-battle/native.mjs --replay path/to/failure.json` to recheck it without sampling. Use `1 SEED` to reproduce a budget failure. The 500-decision test limit is not a game rule. Neither the prefix nor the private test runner is a player API. Do not publish inputs, journals, snapshots, attempted envelopes or worker data.

### How the chart settles

- The immutable catalogs hold all 48 physical faces, eight strengths, adjacency, castles and weighted regions. `pack` bridges the original 40 flat dealer fields to a temporary order; Cedar has no ordered vector constructor. The guarded deal loop transfers one tile at a time from the initial box into each player's rack or deck. No bulk write can seed a move-only collection. The order is cleared on success.
- `turn` computes the least reachable frontier from the active HQ through visible friendly tiles. A guarded, targetless step repeats the same selector until the monotone set stops growing (at most 17 vertices). The bounded selectors do not have transitive closure. No graph algorithm, card effect or special predicate lives in the kernel. Basic `eq` guards still handle identity, including wrong player IDs too long for a Cedar capture. Cedar handles cover strength, movement, eligibility, chance bounds and scores.
- Real tiles move between protected collections. The final element of each stack is visible. On placement or uncovering, a filter and map rebuild top references, then control sets. A map preserves claimed regions and awards **all** completed ones; two folds total the scores before any optional effect. Trigger IDs are references, not inventory. Returning a covering tile can make an earlier trigger visible again. The `random` state retries a bad index or worker error with a new generation; only a valid trusted result moves the opponent's tile.

### Comparison and proof boundary

| Metric | Shared v2 | Lean v3 |
| --- | ---: | ---: |
| States / compiled transitions | 26 / 63 | 16 / 50 |
| Context fields | 42 | 28 |
| Authored machine bytes | 17,934 | 25,463 |
| Compiled JSON bytes (compact) | 27,598 | 48,765 |
| Randomly exercised transitions | 60 | 47 |

V3 has fewer control states but more schema, catalog and compiled expression data. The region-scan loop is gone. Both versions reached all remaining edges with focused cases (bad deal, bad index and worker error). Coverage counts taken and explicitly denied branches, not all possible paths or guard combinations.

For seeds 1–3000 we compared **330,850 boundaries**, including initialization. The original v2 decisions and independently chosen scenarios were frozen before the port. V3 matched dispositions, public projections except version, revisions, pending chance requests and intents. The oracle checked private rack and reserve order, all stacks, discards, captured tile, triggers, control, permanent claims and results. V3 also checked all 48 unique tile IDs including the box. Internal traces and checkpoint layouts intentionally differ between versions. The commands above regenerate the scenarios locally; no saved private data is required.

All 3,000 games ended: 431 HQ, 418 medals, 1,705 blocked on points and 446 blocked ties. Longest: 136 accepted steps. Of 327,850 attempts, 237,822 were accepted and 90,028 refused (31,187 denied, 29,216 unhandled, 17,674 invalid, 11,951 stale). All eight troops, every optional phase and both starter colours occurred. There were 11,951 random completions and 30 full-game replays. Seventeen additional scripted runs and nine setup cases checked such edges as simultaneous awards, off-turn victories, buried triggers, retry generations and no-castle play. The native suite includes a negative control that breaks a draw and reproduces the discrepancy.

[Lean proofs](../../formal/lean/tests/Castle.lean) use the actual `Core.Transfer.move` and `place` operations: any sequence of successful two-location moves from the 48-tile stock preserves its exact multiset when the remaining locations are unchanged. Successful rack appends preserve order and respect capacity eight. Removing the last tile for a retreat or Jumbo leaves the entire buried stack in order and appends that same tile. The chart's initial stock, field declarations, addressing, projection, rules and complete histories are **tested**, not proved. The proofs do not certify the compiler, path writer, parser, Cedar predicates or equivalence of all possible games.

## Shared v2

Run from the repository root with Bun 1.4.4. No packages, host, network or PDF files needed at runtime.

```sh
bun test tests/toy-battle.test.mjs
bun examples/toy-battle/monte-carlo.mjs 3000 1
bun examples/toy-battle/monte-carlo.mjs 1 73     # isolate seed 73
```

To compare every decision, including full checkpoints, traces and intents, with the Lean kernel, use the pinned Lean shell:

```sh
(cd formal/lean && bun cedar/prepare.mjs && lake build reprise)
bun examples/toy-battle/monte-carlo.mjs --lean 30 1
bun examples/toy-battle/native.mjs --v2 30 1   # Lean alone, unchanged v2 chart
```

With `monte-carlo.mjs --lean`, both engines compile the chart and advance their own checkpoints using identical recorded inputs. Re-run a native discrepancy with `--lean 1 SEED`. The plain `--replay` command checks a prefix with TypeScript only. Use `--lean --replay file.json` to replay that same compact v2 recording under Lean alone, with the independent oracle. Neither option rewrites the recording for v3.

For a native-only v2 simulation, use `native.mjs --v2` as above, or `native.mjs --v2 --replay file.json` for a compatible compact scenario. This path needs the native executable but no Cedar text parser install. The independent policy chooses all inputs before execution. The v2 oracle checks rack order, physical tile links, pending work and scores. Omit `--v2` for the separate v3 board and inventory checks. A compact scenario supplies ingress, not a versioned archive.

### What runs in v2

- [Hand-authored chart](../toy-battle.machine.json) and [bindings](../toy-battle.bindings.json): [Castle Field](../../specs/toy-battle.md), including the optional introductory variant. Both kernels use the same JSON with bounded private vectors and pure expressions. No generator, game-specific operators or JavaScript callbacks.
- [Monte Carlo client](monte-carlo.mjs): consecutive unsigned 32-bit seeds select the shuffle, starting player, policy, probes and random discards. Policies rotate between uniform legal commands, expansion and effect-heavy play. Every tenth seed disables special bases. Not an AI strength or balance benchmark.
- [Test oracle](oracle.mjs): independently enumerates legal actions using a flood fill, simulates moves with arrays, and compares the phase, pending request, tile locations, stack order, racks, reserves, discards, permanent claims, points and result after each decision. The [oracle board](board.mjs) is independent of the numeric paths and regions in the chart. Both could still misinterpret the photo. [Focused tests](../../tests/toy-battle.test.mjs) also exercise specific layouts and sequences.

The client mixes in malformed and well-formed illegal events, stale worker results and post-game attempts. Refusals must leave both checkpoint and projection unchanged with no intents. It replays a JSON round trip of the first game and every hundredth game thereafter. A discrepancy, deadlock or 500-decision budget failure exits nonzero. On a simulation failure, **the first stderr line** contains private JSON with the deal, seed and attempted envelopes (including worker replies and expected acceptance), followed by the error. Save just that line as a local JSON file and run:

```sh
bun examples/toy-battle/monte-carlo.mjs --replay path/to/failure.json
```

Replay checks the recorded prefix without running a policy or sampling chance. For a budget failure it shows the last position; use the seed to rerun the bound. The compact recording is not an inspector journal. Keep it private: it reveals both players’ hidden tiles.

The summary counts accepted decisions (including effects and random replies, not just turns), refusal outcomes, uses and skips by phase, placements by strength, region claims in board order and win reasons. `coverage` counts distinct compiled branch IDs taken or explicitly denied, not individual guard predicates. `missed` includes defensive and possibly unreachable edges, such as invalid deals. Import `simulate` to inspect every transition count in `edges`. A clean run is bounded evidence, not a proof.

### V2 reference run (Bun 1.4.4, seeds 1–3000)

All 3,000 games finished: 431 HQ captures, 418 medal wins, 1,705 wins on points after a block and 446 blocked ties. The longest took 136 decisions. The client checked 237,822 accepted decisions, 90,028 refusals and 30 replayed games. It found no disagreement or deadlock.

Random play hit 60 of 63 transition IDs. Focused tests check the other three: a malformed deal, an out-of-range random index and a worker error. Seeds 1–30 also matched across both kernels for 3,406 complete decisions including initialization. This covers every branch, **not** every guard combination or game. A negative control breaks the normal draw in a disposable chart and checks that the client finds and replays the discrepancy.

### Drive v2 directly

```js
import { randomInt } from 'node:crypto';
import { initialize, step } from './src/core.ts';
import { build, deal } from './examples/toy-battle/monte-carlo.mjs';

const definition = await build();
const start = initialize(definition, deal(n => randomInt(n)));
const player = start.projection.view.turn;
const next = step(definition, start.snapshot, { kind: 'event', event: { type: 'DRAW', player } });
console.log(next.outcome, next.projection);
```

For a [local journal](../../src/README.md#record-and-branch-locally) pass the same machine and bindings JSON to `createActor({ machine, bindings, input, timeline })`. Only trusted code should inspect `snapshot.actors[0].context`. `hand` and `deck` belong to the active player; `other` and `reserve` to the opponent. Read `tops[slot]` then follow `below[tile]` down to -1. A link of -2 marks a discard. `claims` records first claimants (-1 unclaimed, 0 red, 1 blue). In `turn`, `extra` means a Cap’n placement or skip instead of a regular turn. Do not send private snapshots or random envelopes to players.
