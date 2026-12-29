// Authored expectations. Only the Lean kernel evaluates plans or advances actors.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withReprise } from '../client.mjs';
import { cedar } from '../cedar/author.mjs';
import quote from '../../../examples/quote.machine.json';
import { compile as legacyCompile } from '../../../src/compiler.ts';

const use = selector => ({ selector });
const ref = name => '$selectors.' + name;
const read = (from, ...path) => ({ op: 'read', from, path });
const op = (op, from, extra) => ({ op, from, ...extra });
const stage = (name, from, body, extra) => op(name, from, { maxItems: 8, body: cedar(body), ...extra });
const value = (body, bind = {}) => ({ op: 'value', body: cedar(body), bind });
const event = (type = 'RUN', fields = {}) => ({ kind: 'event', event: { type, ...fields } });
const context = d => d.snapshot.actors[0].context;
const vector = items => ({ type: 'vector', items, maxItems: 256 });
const set = items => ({ type: 'set', items, maxItems: 256 });
const map = (keys, values) => ({ type: 'map', keys, values, maxItems: 8 });
const reverse = j => Array.isArray(j) ? j.map(reverse) : !j || typeof j !== 'object' ? j :
  Object.fromEntries(Object.entries(j).reverse().map(([k, v]) => [k, reverse(v)]));

function chart(selectors, assign, guard) {
  return {
    format: 'statechart/1', id: 'Read', version: '1', events: { RUN: {} },
    schemas: {
      Counts: map('integer', 'integer'), Options: map('string', 'integer?'),
      Pair: { type: 'record', fields: { key: 'integer', value: 'integer' } }, Pairs: vector('@Pair'),
      Names: vector('string'), Ids: set('integer'), Flags: set('boolean'),
    },
    catalogs: { options: { schema: '@Options', value: { '\ue000': 7, '😀': null } } },
    contextSchema: {
      xs: 'integers', ys: 'integers', counts: '@Counts', pairs: '@Pairs', ids: '@Ids', flags: '@Flags',
      names: '@Names', n: 'integer', other: 'integer', maybe: 'integer?', ok: 'boolean', yes: 'boolean',
    },
    context: {
      xs: [3, 2, 3], ys: [], counts: { 2: 5, 10: 5, 3: 8 }, pairs: [], ids: [2, 10, 3], flags: [],
      names: [], n: 0, other: 0, maybe: 9, ok: false, yes: false,
    },
    selectors, initial: 'ready', states: { ready: { on: { RUN: { assign, ...(guard ? { guard } : {}) } } } },
  };
}
const single = (s, target = 'n') => chart({ x: s }, { [target]: use('x') });
function rollback(start, result) {
  assert.equal(result.outcome, 'failed');
  assert.equal(result.error, 'type');
  assert.deepEqual(result.snapshot, start.snapshot);
  assert.deepEqual(result.projection, start.projection);
  assert.deepEqual(result.intents, []);
}
const quoteEvent = customer => event('QUOTE', { customer });
assert.equal((await legacyCompile(quote)).ok, false);
await withReprise(async kernel => {
  async function compile(machine, bindings) {
    const r = await kernel.compile(machine, bindings);
    assert.ok(r.ok, JSON.stringify(r.diagnostics));
    return r.definition;
  }
  async function reject(machine, code, path, bindings) {
    const r = await kernel.compile(machine, bindings);
    assert.equal(r.ok, false);
    assert.equal('definition' in r, false);
    assert.ok(r.diagnostics.some(d => d.code === code && (!path || d.path === path)), JSON.stringify(r.diagnostics));
  }
  async function run(m, expected = 'accepted', command = event()) {
    const d = await compile(m);
    const start = await kernel.initialize(d, {});
    assert.equal(start.outcome, 'accepted');
    const next = await kernel.step(d, start.snapshot, command);
    assert.equal(next.outcome, expected, JSON.stringify(next.trace));
    if (expected === 'failed') rollback(start, next);
    return context(next);
  }

  // Nested map → record → vector fold → catalog reference, with two distinct $local.item scopes.
  const def = await compile(quote);
  assert.deepEqual(await compile(reverse(quote)), def);
  const start = await kernel.initialize(def, { fee: 2 });
  const ada = await kernel.step(def, start.snapshot, quoteEvent('Ada'));
  assert.deepEqual(context(ada).totals, { Ada: 13, Ben: 7 });
  assert.deepEqual(ada.projection.view, { due: 13 });
  assert.deepEqual(await kernel.step(reverse(def), reverse(start.snapshot), reverse(quoteEvent('Ada'))), ada);
  assert.equal((await kernel.step(def, start.snapshot, quoteEvent('unknown'))).outcome, 'denied');
  for (const part of [def.graph, def.public, start, ada]) assert.ok(!JSON.stringify(part).includes('"tea":3'));
  const excessive = structuredClone(quote);
  excessive.selectors.subtotal.maxItems = 256;
  excessive.selectors.quotes.maxItems = 8;
  await reject(excessive, 'shape'); // both individual loops fit, their product does not
  const tooLong = structuredClone(quote);
  tooLong.selectors.subtotal.maxItems = 2;
  const limited = await compile(tooLong);
  const before = await kernel.initialize(limited, { fee: 2 });
  rollback(before, await kernel.step(limited, before.snapshot, quoteEvent('Ada')));

  const counts = '$context.counts', ids = '$context.ids', xs = '$context.xs', opts = '$catalog.options';
  const ordered = await run(chart({
    keys: op('keys', counts), values: op('values', counts), entries: op('entries', counts),
    names: op('keys', opts), firstKey: read(ref('entries'), { index: 0 }, { field: 'key' }),
    last: op('last', ref('values')), lookup: read(counts, { key: ref('firstKey') }),
  }, { xs: use('keys'), ys: use('values'), pairs: use('entries'), names: use('names'),
    n: use('firstKey'), other: use('last'), maybe: use('lookup') }));
  assert.deepEqual(ordered.xs, [10, 2, 3]);
  assert.deepEqual(ordered.ys, [5, 5, 8]);
  assert.deepEqual(ordered.pairs, [{ key: 10, value: 5 }, { key: 2, value: 5 }, { key: 3, value: 8 }]);
  assert.deepEqual(ordered.names, ['😀', '\ue000']);
  assert.deepEqual([ordered.n, ordered.other, ordered.maybe], [10, 8, 5]);
  const mapped = await run(chart({
    transformed: stage('map', counts, 'context.item + context.index + context.key'),
    keep: stage('filter', ref('transformed'), 'context.key != 2'),
    some: stage('any', counts, 'context.key == 10 && context.index == 0'),
    every: stage('all', counts, 'context.item >= 5'),
    entry: op('entries', counts), sums: stage('map', ref('entry'), 'context.item.value + context.item.key'),
  }, { counts: use('keep'), ok: use('some'), yes: use('every'), ys: use('sums') }));
  assert.deepEqual(mapped.counts, { 10: 15, 3: 13 });
  assert.deepEqual(mapped.ys, [15, 7, 11]);
  assert.ok(mapped.ok && mapped.yes);
  const sets = await run(chart({
    flags: stage('map', ids, 'context.item > 2'),
    subset: stage('filter', ids, 'context.index != 1'),
    some: stage('any', ids, 'context.index == 0 && context.item == 10'),
    every: stage('all', ids, 'context.item >= 2'),
    members: op('asSet', xs), size: op('size', ref('members')),
    check: value('if context.s.contains(2) then 1 else 0', { s: ref('members') }),
  }, { flags: use('flags'), ids: use('subset'), ok: use('some'), yes: use('every'), n: use('size'), other: use('check') }));
  assert.deepEqual(sets.flags, [false, true]);
  assert.deepEqual(sets.ids, [10, 3]);
  assert.ok(sets.ok && sets.yes);
  assert.deepEqual([sets.n, sets.other], [2, 1]);
  const v = await run(chart({
    first: op('first', xs), index: op('indexOf', xs, { value: ref('first') }),
    missing: op('indexOf', xs, { value: 8 }), size: op('size', xs),
    slice: op('slice', xs, { start: 1, end: ref('size') }), distinct: op('asSet', xs),
  }, { n: use('index'), other: use('missing'), ys: use('slice'), ids: use('distinct') }));
  assert.deepEqual([v.n, v.other, v.ys, v.ids], [0, -1, [2, 3], [2, 3]]);
  for (const key of ['😀', 'absent']) {
    const r = await run(chart({
      entry: read(opts, { key }), found: op('exists', ref('entry')), known: op('hasKey', opts, { key }),
    }, { ok: use('found'), yes: use('known') }));
    assert.equal(r.ok, key === '😀');
    assert.equal(r.yes, r.ok);
  }
  assert.equal((await run(single(read(opts, { key: '😀' }), 'maybe'))).maybe, null);
  await run(single(read(opts, { key: 'absent' }), 'maybe'), 'failed');
  for (const source of [op('first', '$context.ys'), op('last', '$context.ys'), read(xs, { index: -1 }), read(xs, { index: 3 })]) {
    assert.equal((await run(chart({ source, has: op('exists', ref('source')) }, { ok: use('has') }))).ok, false);
  }
  for (const bad of [op('slice', xs, { start: 3, end: 2 }), op('slice', xs, { start: 0, end: 4 }),
    value('9007199254740991 + 1')]) {
    await run(chart({ bad, has: op('exists', ref('bad')) }, [{ n: 7 }, { ok: use('has') }]), 'failed');
  }
  const nullable = chart({ first: op('first', '$context.pairs'), has: op('exists', ref('first')) }, { ok: use('has') });
  nullable.contextSchema.pairs = '@Pairs?'; nullable.context.pairs = null;
  await run(nullable, 'failed'); // a null receiver is not an empty vector

  // Short circuit the second inner dependency. A reached error fails instead of falling through.
  const risky = value('if context.i == 0 then true else context.i * 9007199254740991 * 1024 > 0', { i: '$local.index' });
  const check = name => stage(name, xs, 'context.pass', { each: { pass: ref('risky') } });
  assert.ok((await run(chart({ risky, x: check('any') }, { ok: use('x') }))).ok);
  const failed = chart({ risky, x: check('all') }, { n: 7 });
  failed.states.ready.on.RUN = [{ guard: use('x'), assign: { n: 1 } }, { assign: { n: 2 } }];
  await run(failed, 'failed');
  failed.states.ready.on.RUN.unshift({ guard: true, assign: { n: 3 } });
  assert.equal((await run(failed)).n, 3);
  const massive = chart({ text: stage('map', xs, 'context.s', { maxItems: 64, bind: { s: '$context.s' } }),
    short: op('size', ref('text')) }, { n: use('short') });
  massive.context.xs = Array(64).fill(1);
  massive.contextSchema.s = 'string'; massive.context.s = 'é'.repeat(512);
  await run(massive, 'failed'); // discard oversized intermediate, even though the final scalar would fit
  massive.context.xs.pop();
  assert.equal((await run(massive)).n, 63);
  // 128 EST nodes plus traversal, 127 rows and setup: exactly 16,384 units.
  const full = stage('filter', xs, `[${Array.from({ length: 61 }, (_, i) => i)}].contains(1)`, { maxItems: 127 });
  const exact = single(full, 'ys');
  exact.context.xs = Array(127).fill(2);
  assert.deepEqual((await run(exact)).ys, exact.context.xs);
  exact.selectors.source = read(xs);
  exact.selectors.x.from = ref('source');
  await reject(exact, 'shape', '/machine/selectors/x'); // one more setup unit
  const seed = stage('reduce', xs, 'context.acc + context.item', { initial: Number.MAX_SAFE_INTEGER });
  const steps = single(seed); steps.context.xs = [1, -1];
  await run(steps, 'failed'); // an unsafe fold step cannot later be repaired

  for (const bad of [stage('reduce', counts, 'context.acc', { initial: 0 }),
    stage('reduce', ids, 'context.acc', { initial: 0 }), read(ids, { index: 0 }), read(counts, { key: '2' }),
    read(xs, { field: 'x' }), read(xs, { index: true }), op('indexOf', xs, { value: '3' }),
    op('first', ids), op('deref', '$context.n'), op('keys', xs), op('size', '$context.n'),
    value('context.x', { x: xs })]) await reject(single(bad), 'type');
  await reject(single(read('$catalog.foreign')), 'reference');
  await reject(single(read('$local.index')), 'reference');
  await reject(single(read('$context.pairs', { index: 0 }, { field: 'missing' })), 'reference');
  await reject(single(read(xs, ...Array(17).fill({ index: 0 }))), 'shape');
  await reject(single(op('asSet', xs), 'ys'), 'type');
  await reject(single(stage('map', ids, 'context.item'), 'ys'), 'type');
  await reject(single(stage('map', xs, 'context.item'), 'ids'), 'type');
  await reject(single(stage('map', xs, 'context.item', { each: { item: '$local.item' } }), 'ys'), 'shape');
  await reject(chart({ a: read(xs, { index: ref('b') }), b: value('context.a', { a: ref('a') }) }, { n: use('a') }), 'cycle');
  await reject(chart({ a: stage('any', ids, 'context.x', { each: { x: ref('a') } }) }, { ok: use('a') }), 'cycle');
  const locked = single(read(counts), 'counts');
  locked.contextSchema.counts = { type: '@Counts', mutations: ['move'] };
  await reject(locked, 'type');

  // Use-site intersections, later maps, and parallel guard versus reaction snapshots.
  const wild = chart({ ev: read('$event.n'), derived: value('context.x', { x: ref('ev') }) }, { n: use('derived') });
  wild.events = { A: { n: 'integer' }, B: { n: 'integer' } };
  wild.states.ready.on = { '*': wild.states.ready.on.RUN };
  assert.equal((await run(wild, 'accepted', event('B', { n: 11 }))).n, 11);
  wild.events.B.n = 'integer?';
  await reject(wild, 'reference', '/machine/selectors/ev/from');
  wild.events.B.n = 'integer'; wild.states.ready.entry = { assign: { n: use('derived') } };
  await reject(wild, 'reference', '/machine/selectors/ev/from');
  const par = chart({ old: read('$context.n'), zero: value('context.n == 0', { n: ref('old') }) }, {});
  const region = assign => ({ initial: 'wait', states: { wait: { on: { RUN: { guard: use('zero'), assign } } } } });
  par.states.ready = { type: 'parallel', regions: ['b', 'a'], states: {
    b: region({ n: 4, maybe: use('old') }), a: region({ other: use('old') }),
  } };
  const concurrent = await run(par);
  assert.deepEqual([concurrent.n, concurrent.maybe, concurrent.other], [4, 0, 4]);
  par.states.ready.states.a = region({ n: use('old') });
  await reject(par, 'shape');
  par.selectors.fault = read(xs, { index: 99 });
  par.states.ready.states.a = region({ other: use('fault') });
  await run(par, 'failed');

  // Same catalog name, different contents. Only the child has this key.
  const child = chart({ has: op('hasKey', opts, { key: 'private' }), num: read(opts, { key: 'private' }) },
    { n: use('num') }, use('has'));
  child.id = 'Child'; child.catalogs.options.value = { private: 19 };
  const parent = chart({}, { n: 7 });
  parent.children = { child };
  parent.states.ready.invoke = { child: 'child', input: {} };
  const pd = await compile(parent);
  const init = await kernel.initialize(pd, {});
  const delivered = await kernel.step(pd, init.snapshot, { kind: 'deliver', actor: 1, recorded: event() });
  assert.equal(delivered.outcome, 'accepted');
  assert.equal(delivered.snapshot.actors[1].context.n, 19);
  assert.equal(context(delivered).n, 0);
  delete child.catalogs.options;
  await reject(parent, 'reference', '/machine/children/child/selectors/num/from');

  const worker = chart({ cost: read(opts, { key: '$result.code' }), problem: read('$error.reason') }, {});
  const bindings = { format: 'bindings/1', workers: { 'lookup@1': {
    request: {}, result: { code: 'string' }, error: { reason: 'integer' }, receipt: {},
  } } };
  worker.recovery = { policies: { lookup: { mode: 'boundary', reason: 'test' } } };
  worker.states = { ready: { invoke: { id: 'lookup', src: 'lookup@1', input: {},
    onDone: { target: 'end', assign: { maybe: use('cost') } },
    onError: { target: 'end', assign: { n: use('problem') } } } }, end: { type: 'final' } };
  const w = await compile(worker, bindings);
  const pending = await kernel.initialize(w, {});
  const reply = (code, generation = 1) => kernel.step(w, pending.snapshot,
    { kind: 'done', id: 'lookup', generation, receipt: {}, result: { code } });
  assert.equal((await reply('none', 2)).outcome, 'stale');
  rollback(pending, await reply('none'));
  assert.equal(context(await reply('😀')).maybe, null);
  assert.equal(context(await kernel.step(w, pending.snapshot,
    { kind: 'error', id: 'lookup', generation: 1, error: { reason: 17 } })).n, 17);
  worker.states.ready.invoke.onError.assign.maybe = use('cost');
  await reject(worker, 'reference', '/machine/selectors/cost/path/0/key', bindings);
});

function journal(...commands) {
  const r = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
    cwd: import.meta.dir + '/..', input: JSON.stringify([commands]), encoding: 'utf8', maxBuffer: 8 << 20,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout).map(result => { assert.ok('ok' in result, JSON.stringify(result)); return result.ok; });
}
const [, ada, point, denied, archive] = journal(
  { op: 'create', arg: { machine: quote, timeline: 'direct', input: { fee: 2 } } },
  { op: 'send', arg: quoteEvent('Ada').event }, { op: 'at', arg: 1 },
  { op: 'send', arg: quoteEvent('missing').event }, { op: 'export' });
const [, replay, suffix, , branch, original] = journal(
  { op: 'import', arg: reverse(archive) }, { op: 'replay' }, { op: 'replay', arg: { from: point } },
  { op: 'fork', arg: 1, extra: 'fork' }, { op: 'send', id: 'fork', arg: quoteEvent('Ben').event }, { op: 'replay' });
assert.deepEqual(replay.entries, archive.entries);
assert.deepEqual(suffix.entries, [denied]);
assert.equal(ada.decision.projection.view.due, 13);
assert.equal(branch.decision.projection.view.due, 7);
assert.deepEqual(original, replay);
console.log('Selectors: paths, order, nested Cedar, presence, limits, worker and parallel scopes, replay and fork passed');
