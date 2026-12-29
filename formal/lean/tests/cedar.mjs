// Lean-only charts. Cedar WASM parses test expressions; no JS evaluator or
// authoring code participates in native compilation, decisions or replay.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withReprise } from '../client.mjs';
import { cedar } from '../cedar/author.mjs';
import medals from '../../../examples/medals.machine.json';
import castle from '../../../examples/toy-battle.machine.json';
import bindings from '../../../examples/toy-battle.bindings.json';
import { slots } from '../../../examples/toy-battle/board.mjs';
import { apply, legal, start as begin, verify } from '../../../examples/toy-battle/oracle.mjs';
import { compile as legacyCompile } from '../../../src/compiler.ts';

const use = selector => ({ selector });
const stage = (op, src, fields = {}) => ({ op, from: '$context.xs', maxItems: 8, body: cedar(src), ...fields });
const value = (src, bind) => ({ op: 'value', body: cedar(src), bind });
const event = (type, data = {}) => ({ kind: 'event', event: { type, ...data } });
function chart(selectors, assign, xs = [1, 3, 2, 3]) {
  return {
    format: 'statechart/1', id: 'Cedar', version: '1', events: { RUN: {}, AGAIN: {} },
    contextSchema: { xs: 'integers', numbers: 'integers', answer: 'integer', flag: 'boolean', label: 'string', maybe: 'integer?' },
    context: { xs, numbers: [], answer: 0, flag: false, label: '', maybe: null },
    selectors, initial: 'ready', states: { ready: { on: { RUN: { assign } } } },
  };
}

assert.equal((await legacyCompile(medals)).diagnostics[0].path, '/machine/selectors');
assert.deepEqual(cedar('context.acc + context.item'), medals.selectors.sum.body);
assert.throws(() => cedar('context.item } unless { true'));

await withReprise(async api => {
  async function compile(machine, workers) {
    const result = await api.compile(machine, workers);
    assert.ok(result.ok, JSON.stringify(result.diagnostics));
    return result.definition;
  }
  async function reject(machine, code) {
    const result = await api.compile(machine);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, code, JSON.stringify(result.diagnostics));
    assert.ok(!Object.hasOwn(result, 'definition'));
  }
  async function run(machine, command = event('RUN'), expected = 'accepted') {
    const def = await compile(machine);
    const start = await api.initialize(def, {});
    assert.equal(start.outcome, 'accepted');
    const next = await api.step(def, start.snapshot, command);
    assert.equal(next.outcome, expected, JSON.stringify(next.trace));
    if (expected !== 'accepted') {
      assert.deepEqual(next.snapshot, start.snapshot);
      assert.deepEqual(next.projection, start.projection);
      assert.deepEqual(next.intents, []);
    }
    if (expected === 'failed') assert.equal(next.error, 'type');
    return next.snapshot.actors[0].context;
  }

  assert.equal((await run(medals, event('COUNT', { minimum: 2 }))).total, 16);
  await run(medals, event('COUNT', { minimum: 9 }), 'denied');
  const selectors = {
    greater: stage('filter', 'context.item > 1'),
    indexed: stage('map', 'context.item * 10 + context.index', { from: '$selectors.greater' }),
    fold: stage('reduce', 'context.acc * 10 + context.item', { initial: 0 }),
    all: stage('all', 'context.item > 0'),
    any: stage('any', 'context.item == 2'),
    text: stage('reduce', 'if context.item == 2 then "found" else context.acc', { initial: 'absent' }),
    bool: stage('reduce', 'context.acc || context.item == 3', { initial: false }),
  };
  const patch = { numbers: use('indexed'), answer: use('fold'), flag: use('all'), label: use('text') };
  const { bool, any, ...first } = selectors;
  const regular = await run(chart(first, patch));
  assert.deepEqual(regular.numbers, [30, 21, 32]);
  assert.equal(regular.answer, 1323);
  assert.equal(regular.label, 'found');
  const empty = await run(chart(first, patch, []));
  assert.equal(empty.flag, true);
  assert.equal(empty.answer, 0);
  assert.equal(empty.label, 'absent');
  assert.deepEqual(empty.numbers, []);
  for (const [k, s] of Object.entries({ bool, any })) {
    for (const xs of [[], [2, 3]]) assert.equal((await run(chart({ [k]: s }, { flag: use(k) }, xs))).flag, !!xs.length);
  }
  const scalar = chart({
    double: value('context.n * 2', { n: '$context.answer' }),
    missing: value('if context has x then context.x else 8', { x: '$context.maybe' }),
    contains: value('context.ids.containsAll([3, 1]) && ip("127.0.0.1").isLoopback()', { ids: { asSet: '$context.xs' } }),
    record: value('if {ok: true}.ok then "yes" else "no"', {}),
  }, [{ answer: use('missing') }, { answer: use('double'), flag: use('contains'), label: use('record') }]);
  const actual = await run(scalar);
  assert.deepEqual([actual.answer, actual.flag, actual.label], [16, true, 'yes']);
  const same = chart({ old: value('context.n', { n: '$context.answer' }) }, { answer: 9, maybe: use('old') });
  assert.equal((await run(same)).maybe, 0);

  const bad = (s, key = 'answer') => chart({ x: s }, { [key]: use('x') });
  await reject(bad(stage('map', 'context.item == 1'), 'numbers'), 'type');
  await reject(bad(stage('all', 'context.item'), 'flag'), 'type');
  await reject(bad(stage('reduce', 'context.acc', { initial: [] })), 'type');
  await reject(bad(stage('reduce', 'true', { initial: 1 })), 'type');
  await reject(bad(stage('reduce', 'context.acc', { initial: 'é'.repeat(513) }), 'label'), 'type');
  await reject(bad(value('context.missing', {})), 'type');
  await reject(bad(value('context.x', { x: '$event.unknown' })), 'reference');
  await reject(bad(value('context.x', { x: '$context.xs' })), 'type');
  await reject(bad({ op: 'value', body: 'context.x' }), 'shape');
  await reject(bad({ op: 'value', body: { eval: [{ Value: 42 }] } }), 'shape');
  await reject(bad(stage('map', 'context.item', { from: '$selectors.x' })), 'cycle');
  await reject(bad(stage('map', 'context.item', { maxItems: 257 })), 'shape');
  await reject(bad({ op: 'map', from: '$context.xs', body: cedar('context.item') }), 'shape');
  await reject(bad(stage('map', Array(13).fill('context.item').join(' + '), { maxItems: 256 }), 'numbers'), 'shape');
  const pipeline = {};
  for (let i = 0; i < 9; i++) pipeline['s' + i] = stage('map', 'context.item', i ? { from: '$selectors.s' + (i - 1) } : {});
  await reject(chart(pipeline, { numbers: use('s8') }), 'shape');
  await reject(chart({ x: stage('any', 'true') }, { flag: true }), 'reference');
  await run(bad(stage('filter', 'true', { maxItems: 3 }), 'numbers'), event('RUN'), 'failed');
  await run(bad(value('9007199254740991 + 1', {})), event('RUN'), 'failed');

  // Cedar arithmetic errors are faults, not false guards, including after an
  // earlier action has speculatively changed the draft or consumed a timer.
  const overflow = 'context.item == 1 || context.item * 9007199254740991 * 1024 > 0';
  const passes = stage('any', overflow);
  assert.equal((await run(bad(passes, 'flag'))).flag, true);
  const faults = stage('all', overflow);
  await run(chart({ x: faults }, [{ answer: 7 }, { flag: use('x') }]), event('RUN'), 'failed');
  for (const kind of ['on', 'always', 'raise', 'after']) {
    const m = chart({ x: faults }, { answer: 7 });
    const branches = [{ guard: use('x'), target: 'won' }, { target: 'won' }];
    m.states.won = { type: 'final' };
    const ready = m.states.ready;
    if (kind === 'on') ready.on.RUN = branches;
    if (kind === 'always') {
      ready.on.RUN.target = 'pending';
      m.states.pending = { always: branches };
    }
    if (kind === 'raise') {
      ready.on.RUN.raise = ['AGAIN'];
      ready.on.AGAIN = branches;
    }
    if (kind === 'after') ready.after = [{ ...branches[0], delay: 1 }];
    await run(m, kind === 'after' ? { kind: 'advance', to: 1 } : event('RUN'), 'failed');
  }

  // Use an isolated copy of the real chart. Replace its rack membership test
  // by a named selector and compare both legal and illegal placements.
  const copy = structuredClone(castle);
  copy.selectors = { absent: value('context.player != context.turn || !context.tiles.contains(context.tile)',
    { player: '$event.player', turn: '$context.turn', tiles: { asSet: '$context.hand' }, tile: '$event.tile' }) };
  copy.selectors.afterPlay = stage('filter', 'context.item != context.tile', {
    from: '$context.hand', bind: { tile: '$event.tile' },
  });
  copy.states.turn.on.PLACE[0].guard = use('absent');
  for (const branch of copy.states.turn.on.PLACE.slice(1, 3)) branch.assign.hand = use('afterPlay');
  for (const [index, side] of ['reds', 'blues'].entries()) {
    copy.selectors[side] = stage('all', 'context.owned.contains(context.item)', {
      from: '$context.boundary', bind: { owned: { asSet: '$context.' + side } },
    });
    copy.states.claim.always[index].guard = use(side);
  }
  const def = await compile(copy, bindings);
  const deal = { redStarts: true, castles: true };
  for (let i = 0; i < 20; i++) { deal['red' + i] = i; deal['blue' + i] = i + 24; }
  const start = await api.initialize(def, deal);
  for (const [tile, outcome] of [[3, 'denied'], [0, 'accepted']]) {
    const result = await api.step(def, start.snapshot, event('PLACE', { player: 'red', tile, slot: 7 }));
    assert.equal(result.outcome, outcome);
    assert.equal(result.snapshot.actors[0].context.tops[7], tile === 0 ? 0 : -1);
  }
  await playGames(api, def);
});

// Reprise control flow and decisions are entirely native. The JS reference
// game enumerates moves and verifies the complete inventory after each step.
async function playGames(api, def) {
  let decisions = 0, claims = 0;
  for (let seed = 1; seed <= 12; seed++) {
    let state = seed;
    const rand = n => {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      return Math.floor(state * n / 2 ** 32);
    };
    const input = { redStarts: !!(seed % 2), castles: seed % 3 !== 0 };
    for (const p of ['red', 'blue']) {
      const tiles = Array.from({ length: 24 }, (_, i) => i + (p === 'red' ? 0 : 24));
      for (let i = 0; i < 20; i++) input[p + i] = tiles.splice(rand(tiles.length), 1)[0];
    }
    const game = begin(input);
    let decision = await api.initialize(def, input);
    verify(game, decision);
    while (!game.winner) {
      assert.ok(decision.snapshot.revision < 500, 'Castle Field decision limit');
      let command, recorded;
      if (game.phase === 'random') {
        const { id, generation, request } = decision.snapshot.actors[0].pending[0];
        recorded = { kind: 'done', id, generation, result: { index: rand(request.size) }, receipt: {} };
        command = recorded;
      } else {
        const choices = legal(game);
        assert.ok(choices.length);
        command = choices[rand(choices.length)];
        recorded = { kind: 'event', event: { ...command } };
        if (command.slot) recorded.event.slot = slots.indexOf(command.slot);
      }
      decision = await api.step(def, decision.snapshot, recorded);
      assert.equal(decision.outcome, 'accepted', 'seed ' + seed + ', command ' + JSON.stringify(command));
      apply(game, command);
      verify(game, decision);
      decisions++;
    }
    claims += game.claims.filter(Boolean).length;
  }
  assert.ok(claims > 0);
  console.log('Native Castle Field: 12 games, ' + decisions + ' decisions, ' + claims + ' claims checked');
}

function journal(commands) {
  const r = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
    cwd: import.meta.dir + '/..', input: JSON.stringify([commands]), encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  const results = JSON.parse(r.stdout);
  for (const result of results) assert.ok('ok' in result, JSON.stringify(result));
  return results.map(result => result.ok);
}
const [, , archive] = journal([
  { op: 'create', arg: { machine: medals, timeline: 'selectors', input: {} } },
  { op: 'send', arg: { type: 'COUNT', minimum: 2 } }, { op: 'export' },
]);
const [, , , alternate, original] = journal([
  { op: 'import', arg: archive }, { op: 'replay' }, { op: 'fork', arg: 0, extra: 'alternative' },
  { op: 'send', id: 'alternative', arg: { type: 'COUNT', minimum: 3 } }, { op: 'getSnapshot' },
]);
assert.equal(alternate.decision.projection.view.total, 12);
assert.equal(original.view.total, 16);
console.log('Cedar: Lean type checking, ordered selectors, limits, rollback, Castle Field, replay and fork passed');
