// Lean-only. The old portable fixture is also a frozen test of archive compatibility.
import assert from 'node:assert/strict';
import { CryptoHasher, deepEquals } from 'bun';
import { spawnSync } from 'node:child_process';
import { withReprise } from '../client.mjs';
import { canonical } from '../../../src/compiler/data.ts';
import { compile as portable } from '../../../src/compiler.ts';
import legacy from '../../../examples/toy-battle.machine.json';
import source from '../../../examples/toy-battle.cedar.json';
import bindings from '../../../examples/toy-battle.bindings.json';
import fixture from '../../../tests/cases/toy-battle.case.json';
import { adjacent, castles, regions, slots } from '../../../examples/toy-battle/board.mjs';
import { apply, legal, start, strength } from '../../../examples/toy-battle/oracle.mjs';
import { event as eventFromMove } from '../../../examples/toy-battle/policy.mjs';
import { batch, build, counters, scenario, simulate, verify } from '../../../examples/toy-battle/native.mjs';

const { definition, machine } = await build();
assert.equal(definition.version, '3');
assert.equal(definition.profile, 'reprise-core/1');
assert.equal((await portable(machine, bindings)).ok, false);
for (const k of ['id', 'input', 'events', 'publicView', 'indexes', 'recovery']) assert.deepEqual(machine[k], legacy[k]);
const { roads, faces, strength: ranks, regions: rewards, castles: special } = machine.catalogs;
for (const [i, slot] of slots.entries()) {
  assert.deepEqual(roads.value[i].map(k => slots[k]).sort(), adjacent[slot].toSorted());
  assert.equal(Object.hasOwn(special.value, i), castles.includes(slot));
}
for (const [i, r] of regions.entries()) {
  assert.deepEqual(rewards.value[i].bases.map(k => slots[k]).sort(), r.bases.toSorted());
  assert.equal(rewards.value[i].points, r.medals);
}
assert.deepEqual(machine.context.box, Array.from({ length: 48 }, (_, i) => i));
for (const id of machine.context.box) assert.equal(ranks.value[faces.value[id]], strength(id));
assert.deepEqual(machine.schemas.Rack, { type: 'vector', items: '@Tile', maxItems: 8, unique: true });
for (const field of [machine.contextSchema.box, machine.contextSchema.discards, machine.contextSchema.trophy,
  machine.schemas.Player.fields.deck, machine.schemas.Player.fields.rack, machine.schemas.Base.fields.stack]) {
  assert.deepEqual(field.mutations, ['move']);
}

const stats = counters();
const input = fixture.turns[0].input;
const event = (type, player, fields = {}) => ({ kind: 'event', event: { type, player, ...fields } });
const place = (player, tile, slot) => event('PLACE', player, { tile, slot: slots.indexOf(slot) });
const done = (generation, index) => ({ kind: 'done', id: 'pick', generation, result: { index }, receipt: {} });
const attempt = (recorded, outcome = 'accepted') => ({ recorded, accepted: outcome === 'accepted', outcome });
const sample = fixture.turns.slice(1).map(t => attempt(t.input, t.expect['/outcome']));
const pending = sample.slice(0, 3);
const chance = { input, attempts: [...pending,
  attempt(event('USE', 'red', { index: 1 }), 'invalid'), attempt(event('DRAW', 'red'), 'unhandled'),
  attempt({ kind: 'unknown', id: 'pick', generation: 1 }, 'unknown'),
  attempt({ ...done(1, 0), receipt: { extra: true } }, 'invalid'), attempt(done(2, 0), 'stale'),
  attempt(done(1, 4)), attempt(done(2, -1)), attempt({ kind: 'error', id: 'pick', generation: 3, error: {} }),
  attempt(done(3, 1), 'stale'), attempt(done(4, 2)), attempt(done(4, 2), 'stale'),
] };
const [chain] = await batch(definition, [chance]);
// Keep exercising the original standalone driver as a wire regression, not as an independent oracle.
const standalone = spawnSync(import.meta.dir + '/../.lake/build/bin/repriseBatch', [], {
  input: JSON.stringify({ definition, runs: [{ input, recorded: chance.attempts.map(a => a.recorded) }] }),
  encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
});
assert.equal(standalone.status, 0);
assert.ok(deepEquals(JSON.parse(standalone.stdout), chain), 'standalone batch mismatch');
verify(chance, chain, stats);
assert.deepEqual(chain.at(-1).snapshot.actors[0].context.discards, [26]);

await withReprise(async api => {
  const invalid = { ...input };
  delete invalid.red19;
  for (const raw of [invalid, { ...input, red0: '0' }, { ...input, turn: 'red' }]) {
    const d = await api.initialize(definition, raw);
    assert.deepEqual([d.outcome, d.snapshot, d.projection, d.intents], ['invalid', null, null, []]);
  }
  for (const changes of [{ red0: -1 }, { blue0: 48 }, { red0: input.red1 }, { blue0: input.blue1 }, { red0: 24 }, { blue0: 23 }]) {
    const d = await api.initialize(definition, { ...input, ...changes });
    assert.equal(d.outcome, 'accepted');
    assert.deepEqual(d.projection.value, ['badDeal']);
    assert.deepEqual(d.snapshot.actors[0].context.box, machine.context.box);
    for (const t of d.trace) if (t.kind === 'take') stats.edges[t.transition] = 1;
  }
  // Cross-check the generic batch transport against the ordinary native CLI.
  for (const [i, d] of chain.entries()) {
    const actual = i === 0 ? await api.initialize(definition, input) :
      await api.step(definition, chain[i - 1].snapshot, chance.attempts[i - 1].recorded);
    assert.deepEqual(d, actual);
  }
  const forged = structuredClone(machine);
  forged.states.turn.on.PLACE[3].mutate = [{ op: 'insert', at: { root: 'discards' }, value: '$event.tile' }];
  assert.equal((await api.compile(forged, bindings)).diagnostics[0].code, 'type');
});

// Check *all* rack/slot combinations from this opening, not only sampled moves.
const choices = legal(start(input));
const openings = [input.red0, input.red1, input.red2, input.red3, input.blue0, -1].flatMap(tile => slots.map(slot => {
  const ok = choices.some(m => m.tile === tile && m.slot === slot);
  return { input, attempts: [attempt(place('red', tile, slot), ok ? 'accepted' : 'denied')] };
}));
const opened = await batch(definition, openings);
openings.forEach((record, i) => { verify(record, opened[i], stats); });

// A buried trigger becomes eligible after returning the tile that covered it.
const buried = { input: { ...input, red0: 21, red1: 22, red2: 6, red3: 7, red4: 12,
  red6: 2, red7: 3, red12: 4 }, attempts: [
  attempt(event('DRAW', 'red')), attempt(event('DRAW', 'blue')),
  attempt(place('red', 21, 'redGateL')), attempt(event('DRAW', 'blue')),
  attempt(place('red', 22, 'redInnerL')), attempt(place('blue', 24, 'blueGateR')),
  attempt(place('red', 6, 'redCastleL')), attempt(place('red', 7, 'redCastleL')),
  attempt(event('RETREAT', 'red', { source: 7, slot: 7 }), 'unhandled'),
  attempt(place('red', 12, 'blueCastleL')),
  attempt(event('RETREAT', 'red', { source: 6, slot: 7 }), 'denied'),
  attempt(event('RETREAT', 'red', { source: 12, slot: 3 })),
  attempt(event('RETREAT', 'red', { source: 6, slot: 7 })),
] };
const [resolved] = await batch(definition, [buried]);
verify(buried, resolved, stats);
assert.deepEqual(resolved.at(-1).snapshot.actors[0].context.players.red.rack, [7, 21]);
const intro = { input: { ...buried.input, castles: false }, attempts: buried.attempts.slice(0, -3) };
const [simple] = await batch(definition, [intro]);
assert.equal(verify(intro, simple, stats).view.turn, 'blue');

// Stable witness prefixes: no fabricated checkpoints, chance or player hands.
for (const [seed, position, reason, offTurn] of [[4, 106, 'blocked', false], [10, 95, 'tie', false],
  [52, 59, 'hq', false], [79, 59, 'medals', false], [538, 103, 'medals', true]]) {
  const record = scenario(seed);
  record.attempts.length = position;
  const [ds] = await batch(definition, [record]);
  const { view } = verify(record, ds, stats);
  assert.equal(view.reason, reason);
  if (seed === 4) assert.equal(view.winner, view.turn);
  if (seed === 10) assert.notEqual(view.winner, view.turn);
  if (seed === 52) assert.equal(strength(view.captured), 4);
  if (offTurn) assert.notEqual(view.winner, view.turn);
}

// Close both home regions and both diamonds at once. Use the independent
// oracle for optional skips rather than looking at any native decision.
for (const player of ['red', 'blue']) {
  const other = player === 'red' ? 'blue' : 'red';
  const offset = player === 'red' ? 0 : 24;
  const attack = [21, 22, 23, 0, 1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 14].map(i => i + offset);
  const defend = [21, 22, 23, 3, 4, 5, 6, 7, 8, 9, 10, 0].map(i => i + 24 - offset);
  const deal = { redStarts: player === 'red', castles: true };
  for (const [p, first, base] of [[player, attack, offset], [other, defend, 24 - offset]]) {
    const ids = new Set([...first, ...Array.from({ length: 24 }, (_, i) => base + i)]);
    [...ids].slice(0, 20).forEach((id, i) => { deal[p + i] = id; });
  }
  const game = start(deal), attempts = [];
  function act(command) {
    attempts.push(attempt(eventFromMove(command)));
    apply(game, command);
    if (legal(game).some(m => m.type === 'SKIP')) act({ type: 'SKIP', player: game.turn });
  }
  let replies = 0, used = 0;
  function reply() {
    if (replies % 3 === 0 || replies === 19) act({ type: 'DRAW', player: other });
    else act({ type: 'PLACE', player: other, tile: defend[used++], slot: other + 'GateR' });
    replies++;
  }
  const route = ['L', 'R'].flatMap((side, i) => [player + 'Gate' + side, player + 'Inner' + side,
    player + 'Castle' + side, i ? 'right' : 'left', other + 'Inner' + side, other + 'Castle' + side, other + 'Gate' + side]);
  for (const [i, slot] of [...route, 'centre'].entries()) {
    if ([0, 3, 6, 9, 11, 12].includes(i)) { act({ type: 'DRAW', player }); reply(); }
    act({ type: 'PLACE', player, tile: attack[i], slot });
    if (!game.winner) reply();
  }
  const record = { input: deal, attempts };
  const [ds] = await batch(definition, [record]);
  assert.equal(ds.at(-2).projection.view[player], 4);
  assert.equal(verify(record, ds, stats).view[player], 14);
}

// Recreate the unchanged portable v2 recording and compare to its original
// whole-archive digest. Replay both versions; fork while chance is outstanding.
function journal(commands) {
  const p = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
    cwd: import.meta.dir + '/..', input: JSON.stringify([commands]), encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
  });
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout).map(r => { assert.ok('ok' in r, JSON.stringify(r.error ?? r.divergence)); return r.ok; });
}
for (const chart of [legacy, machine]) {
  const archive = journal([{ op: 'create', arg: { machine: chart, bindings, input, timeline: 'castle-2' } },
    ...[...sample, sample.at(-1)].map(a => ({ op: 'portable', arg: a.recorded })), { op: 'export' }]).at(-1);
  if (chart === legacy) assert.equal(new CryptoHasher('sha256').update(canonical(archive)).digest('hex'),
    '73e4ed158e760d2caeaf1bee2ea6bc6d5e3602b9b3dec53357c35457c1c99000');
  const id = 'sandbox';
  const effect = { timeline: 'castle-2', actor: 0, ...archive.entries[3].decision.snapshot.actors[0].pending[0] };
  const extra = { kind: 'done', result: { index: 0 }, receipt: {} };
  const [, replay, branch, wrong, alt, forked, original] = journal([
    { op: 'import', arg: archive }, { op: 'replay' }, { op: 'fork', arg: 2, extra: id },
    { op: 'resolve', id, arg: effect, extra }, { op: 'pending', id, arg: 2, extra },
    { op: 'replay', id }, { op: 'export' },
  ]);
  assert.deepEqual(replay.entries, archive.entries);
  assert.equal(branch.sandbox, true);
  assert.equal(wrong.decision.outcome, 'stale');
  assert.equal(alt.decision.outcome, 'accepted');
  assert.deepEqual(forked.entries.at(-1), alt);
  assert.deepEqual(original, archive);
  if (chart === machine) {
    assert.deepEqual(alt.decision.snapshot.actors[0].context.discards, [24]);
    assert.deepEqual(original.entries.at(-1).decision.snapshot.actors[0].context.discards, [26]);
  }
}

// Negative control: detect a broken draw and reproduce the same failure from
// the saved prefix. Neither replay nor a decision budget can invent a winner.
const broken = structuredClone(source);
broken.states.turn.on.DRAW[1].assign.twice = false;
const mutant = (await build(broken)).definition;
async function run(def, record) {
  const [ds] = await batch(def, [record]);
  return verify(record, ds);
}
let failure;
try { await run(mutant, scenario(1)); } catch (error) { failure = error; }
assert.equal(failure.record.attempts.at(-1).recorded.event.type, 'DRAW');
const prefix = JSON.parse(JSON.stringify(failure.record));
await assert.rejects(run(mutant, prefix), e => e.message === failure.message);
assert.equal((await run(definition, prefix)).status, 'active');
assert.throws(() => scenario(1, 2), e => e.message.includes('budget') && !!e.record);

const seeded = await simulate(definition, 30, 1, 2);
assert.equal(seeded.games, 30);
assert.equal(seeded.replays, 1);
assert.deepEqual(seeded.outcomes, { denied: 332, accepted: 2453, unhandled: 303, invalid: 175, stale: 113 });
assert.deepEqual(seeded.ends, { blocked: 19, medals: 3, tie: 4, hq: 4 });
assert.equal(Object.keys(seeded.placements).length, 8);
assert.deepEqual(seeded.coverage.missed.filter(id => !stats.edges[id]), []);
console.log(`Native Castle Field: 30 games, focused cases, replay and fork; all ${seeded.coverage.total} edges checked`);
