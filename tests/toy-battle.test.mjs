import { expect, test } from 'bun:test';
import { initialize, step } from '../src/core.ts';
import { compile } from '../src/compiler.ts';
import machine from '../examples/toy-battle.machine.json';
import bindings from '../examples/toy-battle.bindings.json';
import { adjacent, bases, regions, slots } from '../examples/toy-battle/board.mjs';
import { build, simulate, replay } from '../examples/toy-battle/monte-carlo.mjs';

const definition = await build();
function deal(red = [], blue = [], castles = true, redStarts = true) {
  const input = { redStarts, castles };
  for (const [p, first] of [['red', red], ['blue', blue]]) {
    const rest = Array.from({ length: 24 }, (_, i) => i + (p === 'red' ? 0 : 24)).filter(id => !first.includes(id));
    [...first, ...rest].slice(0, 20).forEach((id, i) => input[p + i] = id);
  }
  return input;
}
function game(...args) {
  let current = initialize(definition, deal(...args));
  const taken = new Set();
  function send(recorded, expected = 'accepted') {
    const next = step(definition, current.snapshot, recorded);
    for (const t of next.trace) if (t.kind === 'take') taken.add(t.transition);
    expect(next.outcome).toBe(expected);
    if (expected !== 'accepted') expect(next.snapshot).toEqual(current.snapshot);
    current = next;
  }
  function act(type, data = {}, expected) {
    const event = { type, player: current.projection.view.turn, ...data };
    if ('slot' in data) event.slot = slots.indexOf(data.slot);
    send({ kind: 'event', event }, expected);
  }
  return { send, act, taken, place: (tile, slot, expected) => act('PLACE', { tile, slot }, expected),
    get state() { return current.projection.value[0] === 'turn' && current.projection.view.extra ? 'captain' : current.projection.value[0]; }, get ctx() { return current.snapshot.actors[0].context; },
    get pending() { return current.snapshot.actors[0].pending[0]; } };
}

test('Castle Field: 15 bases, 24 paths, 8 regions, no river path', () => {
  expect(bases.length).toBe(15);
  expect(Object.values(adjacent).flat().length).toBe(48);
  expect(adjacent.left.toSorted()).toEqual(['blueCastleL', 'blueInnerL', 'redCastleL', 'redInnerL']);
  expect(adjacent.centre.toSorted()).toEqual(['blueInnerL', 'blueInnerR', 'redInnerL', 'redInnerR']);
  expect(regions.map(r => r.medals)).toEqual([3, 1, 1, 3, 1, 1, 2, 2]);
});

test('setup rejects bad deals; turn, hidden reserve and 8-tile cap are guarded', () => {
  for (const red0 of [-1, 1, 24]) {
    const result = initialize(definition, { ...deal(), red0 });
    expect(result.projection.value).toEqual(['badDeal']);
    expect(result.trace.some(t => t.kind === 'take' && t.transition === 'deal:always:0')).toBe(true);
  }
  expect(initialize(definition, { ...deal(), blue0: '24' }).outcome).toBe('invalid');
  const g = game();
  expect(g.ctx.hand).toHaveLength(3);
  expect(g.ctx.other[3]).toBe(27);
  g.act('DRAW', { player: 'blue' }, 'denied');
  g.place(3, 'redGateL', 'denied');
  g.place(-1, 'redGateL', 'denied');
  for (let i = 0; i < 5; i++) g.act('DRAW');
  expect(g.ctx.other[7]).toBe(7);
  expect(g.ctx.reserve[0]).toBe(8);
  g.act('DRAW', {}, 'denied');
});

test('Skully draws at most two; Star draws one; a full rack cannot retreat', () => {
  const g = game([21, 22, 3, 18, 0, 1, 2, 4, 5, 6, 7]);
  g.place(21, 'redGateL'); g.act('DRAW');
  g.place(22, 'redInnerL'); g.act('DRAW');
  for (let i = 0; i < 3; i++) { g.act('DRAW'); g.place(24 + i, 'blueGateL'); }
  g.place(3, 'redCastleL');
  expect(g.state).toBe('skully');
  g.act('USE');
  expect(g.ctx.turn).toBe('blue');
  expect(g.ctx.other[7]).toBe(7);
  g.place(27, 'blueGateL'); g.act('SKIP');
  g.place(18, 'redCastleL');
  expect(g.state).toBe('star');
  g.act('USE');
  expect(g.ctx.turn).toBe('blue');
  expect(g.ctx.other[7]).toBe(8);
});

test('Hook cannot jump onto HQ or equal strength; Kwak covers and can be covered', () => {
  const g = game([12, 13, 14], [36, 24, 45]);
  g.place(12, 'redHQ', 'denied');
  g.place(12, 'blueHQ', 'denied');
  g.place(12, 'blueGateL');
  g.place(36, 'blueGateL', 'denied');
  g.place(24, 'blueGateL');
  g.place(13, 'blueGateL');
  g.place(45, 'blueGateL');
  g.place(14, 'blueGateL', 'denied');
  expect([g.ctx.tops[slots.indexOf('blueGateL')], g.ctx.below[45], g.ctx.below[13], g.ctx.below[24]]).toEqual([45, 13, 24, 12]);
});

test('Jumbo discards only an adjacent enemy top and reveals the old occupant', () => {
  const g = game([21, 0, 9], [36, 37]);
  g.place(21, 'redGateL');
  g.place(36, 'redCastleL');
  g.place(0, 'redInnerL');
  g.place(37, 'redInnerL');
  g.place(9, 'redGateL');
  g.act('DISCARD', { slot: 'redCastleL' }, 'denied');
  g.act('DISCARD', { slot: 'redInnerL' });
  expect(g.ctx.tops[slots.indexOf('redInnerL')]).toBe(0);
  expect(g.ctx.below[37]).toBe(-2);
});

test('a disconnected route cannot extend; Jumbo cannot shoot across HQ', () => {
  const g = game([0, 9, 21], [36, 37]);
  g.place(0, 'redInnerL', 'denied');
  g.place(0, 'redGateL');
  g.place(36, 'redGateL');
  g.place(21, 'redInnerL', 'denied');
  g.place(21, 'redGateR');
  g.place(37, 'redInnerR');
  g.place(9, 'redGateR');
  g.act('DISCARD', { slot: 'redGateL' }, 'denied');
  g.act('DISCARD', { slot: 'redInnerR' });
  expect(g.ctx.below[37]).toBe(-2);
  expect(g.ctx.tops[slots.indexOf('redInnerR')]).toBe(-1);
});

test('three Cap’ns chain before any retreat; awards survive losing control', () => {
  for (const castles of [true, false]) {
    const g = game([6, 7, 8, 12, 13], [], castles);
    g.act('DRAW'); g.act('DRAW');
    g.place(6, 'redGateL'); g.place(7, 'redInnerL'); g.place(8, 'redCastleL');
    expect(g.state).toBe('captain');
    g.act('RETREAT', { source: 8, slot: 'redInnerL' }, 'unhandled');
    g.place(12, 'left');
    expect(g.ctx.red).toBe(1);
    if (castles) {
      expect(g.state).toBe('retreat');
      g.act('RETREAT', { source: 8, slot: 'redCastleL' }, 'denied');
      g.act('RETREAT', { source: 6, slot: 'redInnerL' }, 'denied');
      g.act('RETREAT', { source: 8, slot: 'redInnerL' });
      expect(g.ctx.other[1]).toBe(7);
      expect(g.ctx.tops[slots.indexOf('redInnerL')]).toBe(-1);
      g.act('DRAW'); g.place(7, 'redInnerL');
      expect(g.ctx.red).toBe(1);
    } else expect(g.ctx.turn).toBe('blue');
  }
});

test('covered castle triggers cannot be used; the visible source may return another trigger', () => {
  const g = game([21, 22, 6, 7, 12]);
  g.act('DRAW'); g.act('DRAW');
  g.place(21, 'redGateL'); g.act('DRAW');
  g.place(22, 'redInnerL'); g.place(24, 'blueGateR');
  g.place(6, 'redCastleL'); g.place(7, 'redCastleL'); g.place(12, 'blueCastleL');
  g.act('RETREAT', { source: 6, slot: 'redGateL' }, 'denied');
  g.act('RETREAT', { source: 12, slot: 'redCastleL' });
  expect(g.ctx.tops[slots.indexOf('redCastleL')]).toBe(6);
  g.act('RETREAT', { source: 6, slot: 'redGateL' });
  expect(g.ctx.turn).toBe('blue');
});

test('one placement claims three regions and wins immediately, before Skully', () => {
  const route = ['redGateR', 'redInnerR', 'centre', 'right', 'redCastleR', 'redGateL', 'redCastleL', 'left', 'blueInnerL', 'redInnerL'];
  const tiles = [21, 22, 23, 0, 1, 2, 12, 13, 14, 3];
  const g = game(tiles);
  for (const [i, slot] of route.entries()) {
    if (i % 3 === 0) {
      g.act('DRAW');
      g.act('DRAW');
    }
    if (slot === 'redInnerL') expect(g.ctx.red).toBe(1);
    g.place(tiles[i], slot);
    if (g.state === 'won') break;
    if (g.state === 'retreat') g.act('SKIP');
    g.place(24 + i, 'blueGateR');
    if (g.state !== 'turn') g.act('SKIP');
  }
  expect(g.ctx).toMatchObject({ winner: 'red', reason: 'medals', red: 7 });
  expect([g.ctx.claims[0], g.ctx.claims[1], g.ctx.claims[6]]).toEqual([0, 0, 0]);
  expect(g.state).toBe('won');
});

test('four consecutive placements on one castle can use the fourth trigger', () => {
  const g = game([21, 22, 6, 7, 8, 12]);
  g.act('DRAW'); g.act('DRAW');
  g.act('DRAW'); g.act('DRAW');
  g.place(21, 'redGateL'); g.place(24, 'blueGateR');
  g.place(22, 'redInnerL'); g.place(25, 'blueGateR');
  for (const id of [6, 7, 8, 12]) g.place(id, 'redCastleL');
  expect(g.ctx.bonuses[3]).toBe(12);
  g.act('RETREAT', { source: 12, slot: 'redGateL' });
  expect(g.ctx.turn).toBe('blue');
  expect(g.ctx.below[12]).toBe(8);
  expect(g.taken.has('remember:always:0')).toBe(true);
  expect(g.taken.has('retreat:on:RETREAT:0')).toBe(true);
});

// Keep the centre empty while claiming all four outside triangles. A single
// bridge then awards both home regions and both diamonds: 4 -> 14, not 4 -> 7.
for (const p of ['red', 'blue']) test(`${p} can claim all 14 medals in a legal game`, () => {
  const q = p === 'red' ? 'blue' : 'red';
  const offset = p === 'red' ? 0 : 24;
  const order = [21, 22, 23, 0, 1, 2, 3, 4, 5, 9, 10, 11, 12, 13, 14];
  const attack = order.map(x => x + offset);
  const defend = [21, 22, 23, 3, 4, 5, 6, 7, 8, 9, 10, 0].map(x => x + 24 - offset);
  const g = p === 'red' ? game(attack, defend) : game(defend, attack, true, false);
  const route = [p + 'GateL', p + 'InnerL', p + 'CastleL', 'left', q + 'InnerL', q + 'CastleL', q + 'GateL',
    p + 'GateR', p + 'InnerR', p + 'CastleR', 'right', q + 'InnerR', q + 'CastleR', q + 'GateR', 'centre'];
  let replies = 0, placed = 0;
  function finishEffects() {
    while (g.state !== 'turn' && g.state !== 'won') g.act('SKIP');
  }
  function reply() {
    if (replies % 3 === 0 || replies === 19) g.act('DRAW');
    else g.place(defend[placed++], q + 'GateR');
    finishEffects();
    replies++;
  }
  for (const [i, slot] of route.entries()) {
    if ([0, 3, 6, 9, 11, 12].includes(i)) { g.act('DRAW'); reply(); }
    if (slot === 'centre') expect(g.ctx[p]).toBe(4);
    g.place(attack[i], slot);
    finishEffects();
    if (g.state !== 'won') reply();
  }
  expect(g.ctx).toMatchObject({ winner: p, reason: 'medals', [p]: 14 });
  expect(g.ctx.claims).toEqual(Array(8).fill(p === 'red' ? 0 : 1));
});

test('XB-42 requests private chance, retries invalid indexes, rejects stale results', () => {
  const g = game([15]);
  g.place(15, 'redGateL'); g.act('USE');
  expect(g.pending.request).toEqual({ size: 4 });
  g.act('USE', { index: 1 }, 'invalid');
  g.act('DRAW', {}, 'unhandled');
  const result = (generation, index) => ({ kind: 'done', id: 'pick', generation, result: { index }, receipt: {} });
  g.send(result(1, 4));
  expect(g.pending.generation).toBe(2);
  g.send({ kind: 'error', id: 'pick', generation: 2, error: {} });
  g.send(result(2, 1), 'stale');
  g.send(result(3, 1));
  expect(g.ctx.hand).toEqual([24, 26, 27]);
  expect(g.ctx.below[25]).toBe(-2);
  g.send(result(3, 1), 'stale');
  expect(g.taken.has('hit:always:0')).toBe(true);
  expect(g.taken.has('random:onError:0')).toBe(true);
});

test('a connected HQ capture ends the game even for Hook; further events do nothing', () => {
  const g = game([21, 22, 23, 0, 1, 12]);
  g.act('DRAW'); g.act('DRAW'); g.act('DRAW'); g.act('DRAW');
  for (const [i, slot] of ['redGateL', 'redInnerL', 'centre', 'blueInnerL', 'blueGateL'].entries()) {
    g.place([21, 22, 23, 0, 1][i], slot);
    g.place(24 + i, 'blueGateR');
    if (g.state === 'skully') g.act('SKIP');
  }
  g.place(12, 'blueHQ');
  expect(g.ctx).toMatchObject({ winner: 'red', reason: 'hq', captured: 12 });
  g.act('DRAW', {}, 'unhandled');
});

test('blocked gates: a full weak rack loses a tie, but Hook still has an action', () => {
  for (const last of [34, 36]) {
    const g = game([12, 13], [27, 28, 29, 30, 31, 32, 33, last]);
    g.place(12, 'blueGateL'); g.act('DRAW');
    g.place(13, 'blueGateR'); g.act('DRAW');
    g.act('DRAW');
    if (last === 34) expect(g.ctx).toMatchObject({ reason: 'tie', winner: 'red' });
    else g.place(36, 'centre');
  }
});

test('seeded differential runs exercise every troop, end reason, random replies and refusals', () => {
  const stats = simulate(definition, 30);
  expect(Object.keys(stats.placements)).toHaveLength(8);
  expect(Object.keys(stats.ends).sort()).toEqual(['blocked', 'hq', 'medals', 'tie']);
  expect(stats.actions['random:done']).toBeGreaterThan(0);
  expect(stats.outcomes.denied).toBeGreaterThan(0);
  expect(stats.replays).toBe(1);
}, 20000);

test('the client detects and reproduces a deliberately broken draw rule', async () => {
  const broken = structuredClone(machine);
  broken.states.turn.on.DRAW[0].assign.twice = false;
  const mutant = await compile(broken, bindings);
  expect(mutant.ok).toBe(true);
  let failure;
  try { simulate(mutant.definition, 1, 1); } catch (error) { failure = error; }
  const record = JSON.parse(JSON.stringify(failure.record));
  expect(record.attempts.at(-1).recorded.event.type).toBe('DRAW');
  expect(() => replay(mutant.definition, record)).toThrow(failure.message);
  expect(() => replay(definition, record)).not.toThrow();
});

test('a decision bound fails with a replayable prefix, never a manufactured winner', () => {
  let failure;
  try { simulate(definition, 1, 123, 2); } catch (error) { failure = error; }
  expect(failure.message).toContain('budget');
  const last = replay(definition, JSON.parse(JSON.stringify(failure.record)));
  expect(last.snapshot.revision).toBe(2);
  expect(last.projection.status).toBe('active');
});
