import assert from 'node:assert/strict';
import { compile } from '../../src/compiler.ts';
import { initialize, step } from '../../src/core.ts';
import machine from '../toy-battle.machine.json';
import bindings from '../toy-battle.bindings.json';
import { regions } from './board.mjs';
import { random, deal, event, command, choose, probe } from './policy.mjs';
import { apply, legal, start, strength, verify } from './oracle.mjs';

export { deal } from './policy.mjs';

export async function build() {
  const result = await compile(machine, bindings);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return result.definition;
}

const bump = (counts, key) => counts[key] = (counts[key] ?? 0) + 1;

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

function checkReplay({ input, attempts }, current, advance) {
  const game = start(input);
  verify(game, current);
  for (const [index, { recorded, accepted }] of attempts.entries()) {
    const next = advance(current, recorded, index);
    checkAttempt(current, next, accepted);
    if (accepted) apply(game, command(recorded));
    verify(game, next);
    current = next;
  }
  return current;
}

export function replay(definition, record) {
  return checkReplay(record, initialize(definition, record.input),
    (current, recorded) => step(definition, current.snapshot, recorded));
}

export async function replayNative({ input, attempts }) {
  const { withLean } = await import('../../src/lean.ts');
  return withLean(async kernel => {
    const compiled = await kernel.compile(machine, bindings);
    assert.ok(compiled.ok, 'Invalid legacy definition');
    const [decisions] = await kernel.batch(compiled.definition, [{ input, recorded: attempts.map(a => a.recorded) }]);
    return checkReplay({ input, attempts }, decisions[0], (_, _recorded, index) => decisions[index + 1]);
  });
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
  const { withLean } = await import('../../src/lean.ts');
  return withLean(async native => {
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
    if (count === '--replay' && args.length === 2) {
      const record = await Bun.file(first).json();
      const result = native ? await replayNative(record) : replay(await build(), record);
      console.log(result.projection);
    } else {
      if (extra.length || ![count, first].every(x => /^\d+$/.test(x) && Number(x) <= 0xffffffff) || !Number(count)) {
        throw new Error('Usage: bun examples/toy-battle/monte-carlo.mjs [--lean] [games [firstSeed]] | --replay file.json');
      }
      const run = native ? compareKernels : simulate;
      const { edges: _edges, ...summary } = await run(await build(), Number(count), Number(first));
      console.log(JSON.stringify(summary, null, 2));
    }
  } catch (error) {
    if (error.record) console.error(JSON.stringify(error.record));
    console.error(error.stack);
    process.exitCode = 1;
  }
}
