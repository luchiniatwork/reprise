import assert from 'node:assert/strict';
import { compile } from '../../src/compiler.ts';
import { initialize, step } from '../../src/core.ts';
import machine from '../toy-battle.machine.json';
import bindings from '../toy-battle.bindings.json';
import { slots, regions } from './board.mjs';
import { apply, legal, start, strength, verify } from './oracle.mjs';

export async function build() {
  const result = await compile(machine, bindings);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.definition;
}

// Mulberry32, with rejection sampling for bounded integers (including XB-42).
function random(seed) {
  return n => {
    let x;
    do {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);
      x = (t ^ (t >>> 14)) >>> 0;
    } while (x >= 2 ** 32 - (2 ** 32 % n));
    return x % n;
  };
}
export function deal(rand, castles = true) {
  const input = { redStarts: !!rand(2), castles };
  for (const p of ['red', 'blue']) {
    const ids = Array.from({ length: 24 }, (_, i) => i + (p === 'red' ? 0 : 24));
    for (let i = 0; i < 20; i++) input[p + i] = ids.splice(rand(ids.length), 1)[0];
  }
  return input;
}
function event(command) {
  const payload = { ...command };
  if ('slot' in payload) payload.slot = slots.indexOf(command.slot);
  return { kind: 'event', event: payload };
}
function command(recorded) {
  if (!recorded.event) return recorded;
  const action = { ...recorded.event };
  if ('slot' in action) action.slot = slots[action.slot];
  return action;
}
const pick = (rand, list) => list.length ? list[rand(list.length)] : undefined;
const bump = (counts, key) => counts[key] = (counts[key] ?? 0) + 1;

// Mix uniform play with expansion (capture/region races) and effect-heavy play.
function choose(game, options, rand, policy) {
  if (policy === 0) return pick(rand, options);
  if (game.phase !== 'turn' && rand(5)) options = options.filter(m => m.type !== 'SKIP');
  if (game.phase === 'turn' && rand(5) === 0 && options.some(m => m.type === 'DRAW')) return { type: 'DRAW', player: game.turn };
  const plays = options.filter(m => m.type === 'PLACE');
  if (!plays.length) return pick(rand, options);
  if (policy === 1) {
    const capture = plays.find(m => m.slot.endsWith('HQ'));
    if (capture) return capture;
    const expand = plays.filter(m => !game.stacks[m.slot].length);
    if (expand.length) return pick(rand, expand);
  } else {
    const special = plays.filter(m => m.slot.includes('Castle') || [2, 3, 5].includes(strength(m.tile)));
    if (special.length) return pick(rand, special);
  }
  return pick(rand, options);
}

// Include well-shaped but illegal moves, not just malformed envelopes. Reject
// accidental legal mutations using the oracle's complete list, never the chart.
function probe(game, options, rand) {
  const player = game.turn;
  const wrong = { ...pick(rand, options), player: player === 'red' ? 'blue' : 'red' };
  const slot = pick(rand, slots);
  const mutant = pick(rand, [wrong, { type: 'DRAW', player }, { type: 'USE', player }, { type: 'SKIP', player },
    { ...pick(rand, options), slot: 'missing' }, { type: 'PLACE', player, tile: -1, slot },
    { type: 'PLACE', player, slot: player + 'HQ', tile: game[player].rack[0] ?? -1 },
    { type: 'PLACE', player, slot, tile: pick(rand, game[player].rack) ?? -1 },
    { type: 'PLACE', player, slot, tile: rand(50) - 1 }, { type: 'DISCARD', player, slot },
    { type: 'RETREAT', player, slot, source: pick(rand, game.pending) ?? -1 },
    { type: 'PLACE', player, tile: 1 }, { type: 'done', player }, { type: 'DRAW', player, extra: true }]);
  return event(options.some(m => Bun.deepEquals(m, mutant)) ? wrong : mutant);
}

function checkAttempt(previous, next, accepted) {
  if (accepted) {
    assert.equal(next.outcome, 'accepted', next.error ?? 'legal move refused');
    assert.equal(next.snapshot.revision, previous.snapshot.revision + 1);
  } else {
    assert.ok(['invalid', 'unhandled', 'denied', 'stale'].includes(next.outcome), 'unexpected probe outcome: ' + next.outcome);
    assert.ok(Bun.deepEquals(previous.snapshot, next.snapshot), 'refusal changed checkpoint');
    assert.ok(Bun.deepEquals(previous.projection, next.projection), 'refusal changed projection');
    assert.equal(next.intents.length, 0);
  }
}

export function replay(definition, { input, attempts }) {
  let current = initialize(definition, input);
  const game = start(input);
  verify(game, current);
  for (const { recorded, accepted } of attempts) {
    const next = step(definition, current.snapshot, recorded);
    checkAttempt(current, next, accepted);
    if (accepted) apply(game, command(recorded));
    verify(game, next);
    current = next;
  }
  return current;
}

function play(definition, seed, stats, maxSteps) {
  const rand = random(seed), input = deal(rand, seed % 10 !== 0);
  const attempts = [], record = { seed, input, attempts };
  let current;
  function send(recorded, accepted) {
    attempts.push({ recorded, accepted });
    const next = step(definition, current.snapshot, recorded);
    checkAttempt(current, next, accepted);
    for (const t of next.trace) if (t.kind === 'take' || t.kind === 'deny') bump(stats.edges, t.transition);
    bump(stats.outcomes, next.outcome);
    current = next;
  }
  try {
    const game = start(input);
    current = initialize(definition, input);
    assert.equal(current.outcome, 'accepted');
    for (const t of current.trace) if (t.kind === 'take') bump(stats.edges, t.transition);
    verify(game, current);
    while (!game.winner) {
      assert.ok(current.snapshot.revision < maxSteps, 'decision budget exhausted');
      const phase = game.phase;
      let recorded;
      if (phase === 'random') {
        const { id, generation, request } = current.snapshot.actors[0].pending[0];
        recorded = { kind: 'done', id, generation, result: { index: rand(request.size) }, receipt: {} };
        send({ ...recorded, generation: generation + 1 }, false);
      } else {
        const options = legal(game);
        assert.ok(options.length, 'deadlock: ' + phase);
        if (rand(3) === 0) send(probe(game, options, rand), false);
        recorded = event(choose(game, options, rand, seed % 3));
      }
      send(recorded, true);
      bump(stats.actions, phase + ':' + (recorded.event?.type ?? recorded.kind));
      if (recorded.event?.type === 'PLACE') bump(stats.placements, strength(recorded.event.tile));
      apply(game, command(recorded));
      verify(game, current);
    }
    send(event({ type: 'DRAW', player: game.turn }), false);
    if (stats.games % 100 === 0) {
      const restored = replay(definition, JSON.parse(JSON.stringify(record)));
      assert.ok(Bun.deepEquals(restored, current), 'replay divergence');
      stats.replays++;
    }
    stats.maxDecisions = Math.max(stats.maxDecisions, current.snapshot.revision);
    bump(stats.ends, game.reason);
    bump(stats.wins, game.winner);
    game.claims.forEach((p, i) => { if (p) stats.claims[i]++; });
    stats.games++;
    return record;
  } catch (error) {
    error.record = record;
    throw error;
  }
}

function counters(seed) {
  return { games: 0, seed, replays: 0, maxDecisions: 0, outcomes: {}, ends: {}, wins: {}, actions: {},
    placements: {}, claims: regions.map(() => 0), edges: {} };
}

function report(definition, stats) {
  const ids = definition.graph.transitions.map(edge => edge.id);
  const missed = ids.filter(id => !stats.edges[id]);
  return { ...stats, coverage: { hit: ids.length - missed.length, total: ids.length, missed } };
}

export function simulate(definition, games, seed = 1, maxSteps = 500) {
  const stats = counters(seed);
  for (let i = 0; i < games; i++) play(definition, (seed + i) >>> 0, stats, maxSteps);
  return report(definition, stats);
}

// Feed the same recorded ingress to both kernels, each using its own checkpoints.
async function compareKernels(definition, games, seed) {
  const { withReprise } = await import('../../formal/lean/client.mjs');
  return withReprise(async native => {
    const result = await native.compile(machine, bindings);
    assert.deepEqual(result, { ok: true, definition });
    const stats = counters(seed);
    let comparisons = 0;
    for (let i = 0; i < games; i++) {
      const record = play(definition, (seed + i) >>> 0, stats, 500);
      let position = 0;
      try {
        let ts = initialize(definition, record.input);
        let lean = await native.initialize(result.definition, record.input);
        assert.deepEqual(lean, ts);
        comparisons++;
        for (const { recorded } of record.attempts) {
          position++;
          ts = step(definition, ts.snapshot, recorded);
          lean = await native.step(result.definition, lean.snapshot, recorded);
          assert.deepEqual(lean, ts);
          comparisons++;
        }
      } catch (error) {
        error.record = { ...record, attempts: record.attempts.slice(0, position) };
        throw error;
      }
    }
    return { ...report(definition, stats), comparisons };
  });
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const native = args[0] === '--lean';
  if (native) args.shift();
  const [count = '100', first = '1', ...extra] = args;
  try {
    const definition = await build();
    if (count === '--replay' && !native && args.length === 2) {
      const result = replay(definition, await Bun.file(first).json());
      console.log(result.projection);
    } else {
      if (extra.length || ![count, first].every(x => /^\d+$/.test(x) && Number(x) <= 0xffffffff) || !Number(count)) {
        throw new Error('Usage: bun examples/toy-battle/monte-carlo.mjs [--lean] [games [firstSeed]] | --replay file.json');
      }
      const run = native ? compareKernels : simulate;
      const { edges: _edges, ...summary } = await run(definition, Number(count), Number(first));
      console.log(JSON.stringify(summary, null, 2));
    }
  } catch (error) {
    if (error.record) console.error(JSON.stringify(error.record));
    console.error(error.stack);
    process.exitCode = 1;
  }
}
