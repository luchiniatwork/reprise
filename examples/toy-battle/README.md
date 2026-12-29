# Toy Battle · Castle Field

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
```

Both engines compile the chart and advance their own checkpoints using identical recorded inputs. Re-run a native discrepancy with `--lean 1 SEED`. The plain `--replay` command checks a prefix with TypeScript only.

## What runs

- [Hand-authored chart](../toy-battle.machine.json) and [bindings](../toy-battle.bindings.json): [Castle Field](../../specs/toy-battle.md), including the optional introductory variant. Both kernels use the same JSON with bounded private vectors and pure expressions. No generator, game-specific operators or JavaScript callbacks.
- [Monte Carlo client](monte-carlo.mjs): consecutive unsigned 32-bit seeds select the shuffle, starting player, policy, probes and random discards. Policies rotate between uniform legal commands, expansion and effect-heavy play. Every tenth seed disables special bases. Not an AI strength or balance benchmark.
- [Test oracle](oracle.mjs): independently enumerates legal actions using a flood fill, simulates moves with arrays, and compares the phase, pending request, tile locations, stack order, racks, reserves, discards, permanent claims, points and result after each decision. The [oracle board](board.mjs) is independent of the numeric paths and regions in the chart. Both could still misinterpret the photo. [Focused tests](../../tests/toy-battle.test.mjs) also exercise specific layouts and sequences.

The client mixes in malformed and well-formed illegal events, stale worker results and post-game attempts. Refusals must leave both checkpoint and projection unchanged with no intents. It replays a JSON round trip of the first game and every hundredth game thereafter. A discrepancy, deadlock or 500-decision budget failure exits nonzero. On a simulation failure, **the first stderr line** contains private JSON with the deal, seed and attempted envelopes (including worker replies and expected acceptance), followed by the error. Save just that line as a local JSON file and run:

```sh
bun examples/toy-battle/monte-carlo.mjs --replay path/to/failure.json
```

Replay checks the recorded prefix without running a policy or sampling chance. For a budget failure it shows the last position; use the seed to rerun the bound. The compact recording is not an inspector journal. Keep it private: it reveals both players’ hidden tiles.

The summary counts accepted decisions (including effects and random replies, not just turns), refusal outcomes, uses and skips by phase, placements by strength, region claims in board order and win reasons. `coverage` counts distinct compiled branch IDs taken or explicitly denied, not individual guard predicates. `missed` includes defensive and possibly unreachable edges, such as invalid deals. Import `simulate` to inspect every transition count in `edges`. A clean run is bounded evidence, not a proof.

## Reference run (Bun 1.4.4, seeds 1–3000)

All 3,000 games finished: 431 HQ captures, 418 medal wins, 1,705 wins on points after a block and 446 blocked ties. The longest took 136 decisions. The client checked 237,822 accepted decisions, 90,028 refusals and 30 replayed games. It found no disagreement or deadlock.

Random play hit 60 of 63 transition IDs. Focused tests check the other three: a malformed deal, an out-of-range random index and a worker error. Seeds 1–30 also matched across both kernels for 3,406 complete decisions including initialization. This covers every branch, **not** every guard combination or game. A negative control breaks the normal draw in a disposable chart and checks that the client finds and replays the discrepancy.

## Drive the chart directly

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
