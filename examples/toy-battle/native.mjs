// Trusted local simulation only. The oracle and seeded policy select test inputs;
// only the native compiler and Core produce the decisions checked below.
import assert from 'node:assert/strict';
import { withLean } from '../../src/lean.ts';
import legacy from '../toy-battle.machine.json';
import source from '../toy-battle.cedar.json';
import bindings from '../toy-battle.bindings.json';
import { bases, players, regions } from './board.mjs';
import { apply, legal, start, strength, verify as checkLinks } from './oracle.mjs';
import { choose, command, deal, event, probe, random } from './policy.mjs';

export async function build(chart = source) {
  const { author } = await import('../../formal/lean/cedar/machine.mjs');
  const result = await withLean(k => author(k, chart, bindings));
  assert.ok(result.ok, JSON.stringify(result.diagnostics));
  return result;
}

// Explicitly compile the unchanged v2 source. No lowering, TS turns or v3 checkpoints.
export async function buildV2() {
  const result = await withLean(k => k.compile(legacy, bindings));
  assert.ok(result.ok, 'Invalid legacy definition');
  return result;
}

// Send only the original deal and recorded ingress. No expected outcomes,
// phases, legal lists or oracle checkpoints go to the native process.
export async function batch(definition, records) {
  const runs = records.map(({ input, attempts }) => ({ input, recorded: attempts.map(a => a.recorded) }));
  return withLean(k => k.batch(definition, runs));
}

const opponent = player => player === 'red' ? 'blue' : 'red';
const bump = (map, key) => map[key] = (map[key] ?? 0) + 1;

export function scenario(seed, limit = 500) {
  const rand = random(seed), input = deal(rand, seed % 10 !== 0);
  const game = start(input), attempts = [];
  let revision = 0, generation = 0;
  try {
    while (!game.winner) {
      assert.ok(revision < limit, 'decision budget exhausted');
      let recorded;
      if (game.phase === 'random') {
        const index = rand(game[opponent(game.turn)].rack.length);
        recorded = { kind: 'done', id: 'pick', generation: ++generation, result: { index }, receipt: {} };
        attempts.push({ recorded: { ...recorded, generation: generation + 1 }, accepted: false, outcome: 'stale' });
      } else {
        const options = legal(game);
        assert.ok(options.length, 'deadlock: ' + game.phase);
        if (rand(3) === 0) attempts.push({ recorded: probe(game, options, rand), accepted: false });
        recorded = event(choose(game, options, rand, seed % 3));
      }
      attempts.push({ recorded, accepted: true });
      apply(game, command(recorded));
      revision++;
    }
    attempts.push({ recorded: event({ type: 'DRAW', player: game.turn }), accepted: false, outcome: 'unhandled' });
    return { seed, input, attempts };
  } catch (error) {
    error.record = { seed, input, attempts };
    throw error;
  }
}

const tiles = Array.from({ length: 48 }, (_, i) => i);

function boundary(game, d, revision, generation, version) {
  const { turn, phase, winner, reason } = game;
  const enemy = opponent(turn);
  const actor = d.snapshot.actors[0], ctx = actor.context;
  const leaf = phase === 'captain' ? 'turn' : phase;
  const status = winner ? 'done' : 'active';
  const captured = game.stacks.redHQ.at(-1) ?? game.stacks.blueHQ.at(-1) ?? -1;
  assert.equal(d.snapshot.revision, revision);
  assert.equal(d.snapshot.generation, generation);
  assert.deepEqual(actor.value, [leaf]);
  assert.equal(actor.status, status);
  assert.equal(ctx.enemy, enemy);
  if (leaf === 'turn') assert.equal(ctx.extra, phase === 'captain');
  assert.deepEqual(d.projection, {
    machine: 'ToyBattleCastleField', version, revision, status, value: [leaf], paths: [leaf], tags: [],
    view: { turn, red: game.red.score, blue: game.blue.score, winner, reason, captured, extra: ctx.extra },
  });
  const pending = phase === 'random' ? [
    { id: 'pick', src: 'random.index@1', generation, request: { size: game[enemy].rack.length } },
  ] : [];
  assert.deepEqual(actor.pending, pending);
  assert.deepEqual(d.intents, pending.map(work => ({ ...work, actor: 0, kind: 'invoke' })));
  return captured;
}

// Check actual physical locations, not just a score or a cache of visible tops.
function inventoryV3(game, d, boxed, captured) {
  const ctx = d.snapshot.actors[0].context;
  assert.deepEqual(ctx.claims, game.claims);
  assert.deepEqual(ctx.triggers, game.pending);
  assert.deepEqual(ctx.box, boxed);
  assert.deepEqual(ctx.discards, game.discards);
  assert.deepEqual(ctx.trophy, captured < 0 ? [] : [captured]);
  const inventory = [...ctx.box, ...ctx.discards, ...ctx.trophy];
  for (const p of players) {
    const { rack, deck } = ctx.players[p];
    assert.ok(rack.length <= 8);
    assert.deepEqual(rack, game[p].rack);
    assert.deepEqual(deck, game[p].deck);
    inventory.push(...rack, ...deck);
  }
  const tops = {}, control = { red: [], blue: [] };
  for (const [i, name] of bases.entries()) {
    const { stack } = ctx.board[i];
    assert.deepEqual(stack, game.stacks[name], name);
    inventory.push(...stack);
    if (stack.length) {
      tops[i] = stack.at(-1);
      control[tops[i] < 24 ? 'red' : 'blue'].push(i);
    }
  }
  assert.deepEqual(inventory.sort((a, b) => a - b), tiles, 'physical tile lost or duplicated');
  assert.deepEqual(ctx.tops, tops);
  for (const p of players) assert.deepEqual(ctx.control[p], control[p].sort());
}

export function counters() {
  return { games: 0, replays: 0, maxDecisions: 0, outcomes: {}, ends: {}, actions: {}, placements: {},
    claims: regions.map(() => 0), edges: {} };
}

// Recompute from genesis even for a saved failing prefix. A retry advances the
// invocation generation but not the oracle game. Errors are never legal moves.
export function verify(record, decisions, stats = counters()) {
  return inspectGame(record, decisions, stats, '3', inventoryV3);
}

export function verifyV2(record, decisions, stats = counters()) {
  return inspectGame(record, decisions, stats, '2', checkLinks);
}

function inspectGame(record, decisions, stats, version, inventory) {
  const { input, attempts } = record;
  const game = start(input);
  const boxed = tiles.filter(t => !players.some(p => game[p].rack.includes(t) || game[p].deck.includes(t)));
  let position = 0, revision = 0, generation = 0;
  try {
    assert.equal(decisions.length, attempts.length + 1);
    for (const d of decisions) {
      for (const t of d.trace) if (t.kind === 'take' || t.kind === 'deny') bump(stats.edges, t.transition);
      if (position === 0) {
        assert.equal(d.outcome, 'accepted', 'initialization failed');
      } else {
        const { recorded, accepted, outcome } = attempts[position - 1];
        if (outcome) assert.equal(d.outcome, outcome);
        bump(stats.outcomes, d.outcome);
        if (recorded.kind === 'event') {
          const possible = legal(game).some(m => Bun.deepEquals(event(m), recorded));
          assert.equal(possible, accepted, 'recorded classification disagrees with legal list');
        }
        if (!accepted) {
          assert.ok(['invalid', 'unhandled', 'denied', 'stale'].includes(d.outcome) ||
            (outcome === 'unknown' && d.outcome === 'unknown'), 'unexpected refusal: ' + d.outcome);
          const previous = decisions[position - 1];
          assert.ok(Bun.deepEquals(previous.snapshot, d.snapshot), 'refusal changed checkpoint');
          assert.ok(Bun.deepEquals(previous.projection, d.projection), 'refusal changed projection');
          assert.deepEqual(d.intents, []);
          position++;
          continue;
        }
        assert.equal(d.outcome, 'accepted', d.error ?? 'legal move refused');
        bump(stats.actions, game.phase + ':' + (recorded.event?.type ?? recorded.kind));
        if (recorded.event?.type === 'PLACE') bump(stats.placements, strength(recorded.event.tile));
        if (game.phase === 'random') {
          assert.equal(recorded.id, 'pick');
          assert.equal(recorded.generation, generation);
          const index = recorded.result?.index;
          if (recorded.kind === 'done' && index >= 0 && index < game[opponent(game.turn)].rack.length) apply(game, recorded);
          else assert.ok(recorded.kind === 'error' || recorded.kind === 'done');
        } else apply(game, command(recorded));
        if (game.phase === 'random') generation++;
        revision++;
      }
      const captured = boundary(game, d, revision, generation, version);
      inventory(game, d, boxed, captured);
      position++;
    }
    stats.maxDecisions = Math.max(stats.maxDecisions, revision);
    if (game.winner) {
      bump(stats.ends, game.reason);
      game.claims.forEach((p, i) => { if (p) stats.claims[i]++; });
      stats.games++;
    }
    return decisions.at(-1).projection;
  } catch (error) {
    error.record = { seed: record.seed, input, attempts: attempts.slice(0, position) };
    throw error;
  }
}

export async function simulate(definition, games, first = 1, jobs = 1) {
  return runGames(definition, games, first, jobs, verify);
}

async function runGames(definition, games, first, jobs, check) {
  const stats = counters();
  const width = 6;
  for (let base = 0; base < games; base += jobs * width) {
    const work = [];
    for (let i = base; i < Math.min(games, base + jobs * width); i += width) {
      const records = Array.from({ length: Math.min(width, games - i) }, (_, j) => scenario((first + i + j) >>> 0));
      work.push({ i, records });
    }
    const groups = await Promise.all(work.map(({ records }) => batch(definition, records)));
    for (const [k, { i, records }] of work.entries()) {
      for (const [j, record] of records.entries()) {
        const ds = groups[k][j];
        const projection = check(record, ds, stats);
        assert.equal(projection.status, 'done');
        if ((i + j) % 100 === 0) {
          const [replayed] = await batch(definition, [JSON.parse(JSON.stringify(record))]);
          if (!Bun.deepEquals(ds, replayed)) throw Object.assign(new Error('replay divergence'), { record });
          stats.replays++;
        }
      }
    }
  }
  const ids = definition.graph.transitions.map(t => t.id);
  const missed = ids.filter(id => !stats.edges[id]);
  return { ...stats, coverage: { hit: ids.length - missed.length, total: ids.length, missed } };
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const v2 = args[0] === '--v2';
  if (v2) args.shift();
  const [count = '30', seed = '1', jobs = '1', ...extra] = args;
  try {
    const { definition } = await (v2 ? buildV2() : build());
    const check = v2 ? verifyV2 : verify;
    if (count === '--replay' && args.length === 2) {
      const record = await Bun.file(seed).json();
      const [decisions] = await batch(definition, [record]);
      console.log(check(record, decisions));
    } else {
      if (extra.length || ![count, seed, jobs].every(s => /^\d+$/.test(s) && Number(s) <= 0xffffffff) ||
          !Number(count) || !Number(jobs) || Number(jobs) > 8) {
        throw new Error('Usage: bun examples/toy-battle/native.mjs [--v2] [games [firstSeed [jobs=1..8]]] | --replay file.json');
      }
      const { edges: _edges, ...summary } = await runGames(definition, Number(count), Number(seed), Number(jobs), check);
      console.log(JSON.stringify({ firstSeed: Number(seed), fingerprint: definition.fingerprint, ...summary }, null, 2));
    }
  } catch (error) {
    if (error.record) console.error(JSON.stringify(error.record));
    console.error(error.stack);
    process.exitCode = 1;
  }
}
