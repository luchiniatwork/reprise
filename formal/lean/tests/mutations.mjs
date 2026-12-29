// Authored expectations, not a second mutation engine. Only Lean advances the actor.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { withReprise } from '../client.mjs';
import stockroom from '../../../examples/stockroom.machine.json';
import { compile as legacyCompile } from '../../../src/compiler.ts';

const reverse = j => Array.isArray(j) ? j.map(reverse) : !j || typeof j !== 'object' ? j :
  Object.fromEntries(Object.entries(j).reverse().map(([k, v]) => [k, reverse(v)]));
const event = (type = 'RUN', data = {}) => ({ kind: 'event', event: { type, ...data } });
const transfer = (item, src = 'north', dst = 'south') => event('TRANSFER', { item, src, dst });
const context = d => d.snapshot.actors[0].context;
const move = (from, to) => ({ op: 'move', from, to });
const set = (at, value) => ({ op: 'set', at, value });
const insert = (at, value) => ({ op: 'insert', at, value });
const remove = at => ({ op: 'remove', at });
const pos = (root, index) => ({ root, index });
const member = (root, member) => ({ root, member });
const key = (root, key) => ({ root, key });
const at = (root, ...path) => ({ root, path });
const literal = literal => ({ literal });
const opPath = '/machine/states/ready/on/RUN/mutate/0';
function chart(...mutate) {
  return {
    format: 'statechart/1', id: 'Write', version: '1', initial: 'ready', events: { RUN: {} },
    schemas: {
      Row: { type: 'vector', items: 'integer', maxItems: 4 },
      Unique: { type: 'vector', items: 'integer', maxItems: 3, unique: true },
      Set: { type: 'set', items: 'integer', maxItems: 2 },
      Map: { type: 'map', keys: 'integer', values: 'integer?', maxItems: 2 },
    },
    contextSchema: { a: '@Row', b: '@Row', u: '@Unique', s: '@Set', t: '@Set', m: '@Map', p: '@Map', i: 'integer', n: 'integer' },
    context: { a: [1, 2, 1, 3], b: [7], u: [2], s: [2, 10], t: [1], m: { 2: null, 10: 7 }, p: {}, i: 0, n: 2 },
    publicView: { n: '$context.n' }, states: { ready: { on: { RUN: { mutate } } } },
  };
}
function rollback(prev, d) {
  assert.equal(d.outcome, 'failed');
  assert.equal(d.error, 'type');
  assert.deepEqual(d.snapshot, prev.snapshot);
  assert.deepEqual(d.projection, prev.projection);
  assert.deepEqual(d.intents, []);
  assert.ok(d.trace.some(t => t.kind === 'take'));
}

await withReprise(async k => {
  async function compile(m, bindings) {
    const result = await k.compile(m, bindings);
    assert.ok(result.ok, JSON.stringify(result.diagnostics));
    return result.definition;
  }
  async function reject(m, code, path, bindings) {
    const result = await k.compile(m, bindings);
    assert.equal(result.ok, false, JSON.stringify(m.states));
    assert.ok(!('definition' in result));
    assert.ok(result.diagnostics.some(d => d.code === code && (!path || d.path === path)),
      `expected ${code} at ${path}, got ${JSON.stringify(result.diagnostics)}`);
  }
  async function run(m, fails = false, cmd = event()) {
    const def = await compile(m);
    const start = await k.initialize(def, {});
    assert.equal(start.outcome, 'accepted');
    const next = await k.step(def, start.snapshot, cmd);
    if (fails) rollback(start, next);
    else assert.equal(next.outcome, 'accepted', JSON.stringify(m.states));
    return context(next);
  }

  // Closed endpoint plans survive graph, snapshot and input round trips. The two
  // bins share one root. Neither edit may be lost when the root is rebuilt.
  const d = await compile(stockroom);
  assert.deepEqual(await compile(reverse(stockroom)), d);
  const start = await k.initialize(d, {});
  const first = await k.step(d, start.snapshot, transfer('b'));
  assert.deepEqual(context(first), {
    bins: { north: { rack: ['a'], visits: 0 }, south: { rack: ['c', 'b'], visits: 1 } }, tags: [], lastSize: 2,
  });
  assert.deepEqual(first.projection.view, { lastSize: 2 });
  assert.deepEqual(await k.step(reverse(d), reverse(start.snapshot), reverse(transfer('b'))), first);
  const back = await k.step(d, first.snapshot, transfer('b', 'south', 'north'));
  for (const id of ['north', 'south']) assert.deepEqual(context(back).bins[id].rack, stockroom.context.bins[id].rack);
  assert.deepEqual(context(start), stockroom.context);
  for (const bad of [transfer('b'), transfer('a', 'north', 'missing')]) {
    rollback(first, await k.step(d, first.snapshot, bad));
  }
  const reorder = await k.step(d, start.snapshot, transfer('a', 'north', 'north'));
  assert.deepEqual(context(reorder).bins.north.rack, ['b', 'a']);
  const legacy = chart(set(at('n'), 0));
  delete legacy.schemas;
  legacy.context = { n: 3 }; legacy.contextSchema = { n: 'integer' };
  assert.equal((await legacyCompile(legacy)).ok, false); // only mutate is new
  assert.equal((await run(legacy)).n, 0);

  // Source and destination operands see one snapshot. The destination index
  // is 1, not 2, even though a[0] is removed. A later operation sees b[1].
  const seq = chart(move(pos('a', '$context.i'), pos('b', '$selectors.first')),
    set(at('n'), '$selectors.after'), set(at('i'), '$context.n'));
  seq.selectors = { first: { op: 'first', from: '$context.a' }, after: { op: 'read', from: '$context.b', path: [{ index: 1 }] } };
  seq.states.ready.on.RUN.assign = [{ i: '$context.n', n: '$context.i' }, { i: '$context.n' }];
  const written = await run(seq);
  assert.deepEqual(written.a, [2, 1, 3]);
  assert.deepEqual(written.b, [7, 1]);
  assert.equal(written.n, 1);
  assert.equal(written.i, 1);
  const swap = chart(set(at('n'), '$context.i'));
  swap.states.ready.on.RUN.assign = [{ i: '$context.n', n: '$context.i' }];
  assert.equal((await run(swap)).n, 2);

  // Exhaust every source/destination pair in a full vector with duplicates.
  // Reverse by position, not by value. Destination bounds are post-removal.
  for (let from = 0; from < 4; from++) for (let to = 0; to < 4; to++) {
    const m = chart(move(pos('a', from), pos('a', to)));
    const after = (await run(m)).a;
    assert.equal(after[to], m.context.a[from]);
    assert.deepEqual(after.toSorted(), m.context.a.toSorted());
    const undo = chart(move(pos('a', to), pos('a', from)));
    undo.context.a = after;
    assert.deepEqual((await run(undo)).a, m.context.a);
  }
  assert.deepEqual((await run(chart(move(pos('a', 0), at('a'))))).a, [2, 1, 3, 1]);
  assert.deepEqual((await run(chart(insert(pos('b', 0), 4), insert(pos('b', 2), 9), remove(pos('b', 1))))).b, [4, 9]);
  for (const op of [remove(pos('a', -1)), remove(pos('a', 4)), insert(pos('b', 2), 3), insert(at('a'), 9),
    move(pos('a', 0), pos('a', 4)), move(pos('b', 0), at('a')), move(pos('a', 1), at('u')),
    set(at('a', { index: 4 }), 2), move(pos('a', 1), at('s')), move(pos('a', 0), at('s')),
    move(pos('a', 0), at('t')), move(member('s', 2), at('s')), remove(member('s', 8)), insert(at('s'), 3),
    insert(key('m', 2), null), remove(key('m', 3)), move(key('m', 2), at('m')), move(key('m', 7), at('p'))]) {
    await run(chart(set(at('n'), 99), op), true);
  }
  const dup = chart(insert(at('s'), 2), insert(at('s'), 10));
  assert.deepEqual((await run(dup)).s, [10, 2]);
  const intoSet = await run(chart(move(member('s', 10), at('t')), move(member('t', 1), pos('b', 0))));
  assert.deepEqual([intoSet.s, intoSet.t, intoSet.b], [[2], [10], [1, 7]]);
  const repeated = chart(insert(at('u'), 8), set(at('u', { index: 1 }), 2));
  await run(repeated, true);
  const records = chart(insert(at('s'), literal({ vals: [2, 10], x: '$selectors.data' })));
  records.schemas.Item = { type: 'record', fields: { x: 'string', vals: '@Set' } };
  records.schemas.Items = { type: 'set', items: '@Item', maxItems: 1 };
  records.contextSchema.s = '@Items';
  records.context.s = [{ x: '$selectors.data', vals: [10, 2] }];
  assert.deepEqual((await run(records)).s, records.context.s);
  records.contextSchema.t = '@Items'; records.context.t = structuredClone(records.context.s);
  records.states.ready.on.RUN.mutate = [move(member('s', literal({ vals: [2, 10], x: '$selectors.data' })), at('t'))];
  await run(records, true);
  records.context.t = [];
  assert.deepEqual((await run(records)).t, records.context.s);

  // Map key and nullable value travel together. Absence is not present null.
  const mapMove = move(key('m', '$context.n'), at('p'));
  const shifted = await run(chart(mapMove, set(at('m', { key: 10 }), 9), insert(key('m', 3), 0)));
  assert.deepEqual([shifted.m, shifted.p], [{ 3: 0, 10: 9 }, { 2: null }]);
  const collision = chart(mapMove); collision.context.p = { 2: null };
  await run(collision, true);
  collision.context.p = { 7: 1, 9: 3 };
  await run(collision, true);
  await run(chart(set(at('p', { key: 2 }), 8)), true);
  await reject(chart(move(key('m', 2), key('p', 3))), 'unsupported', opPath + '/to/key');
  await reject(chart(move(key('m', 2), at('b'))), 'type', opPath + '/to');
  await reject(chart(insert(key('p', '2'), null)), 'type', opPath + '/at/key');
  const required = chart(mapMove);
  required.schemas.Required = { ...required.schemas.Map, values: 'integer' };
  required.contextSchema.p = '@Required';
  await run(required, true); // present null is not valid at this destination
  const alias = chart(move(key('m', 2), at('p')));
  alias.schemas.Other = { ...alias.schemas.Map, keys: 'id' }; alias.contextSchema.p = '@Other';
  await reject(alias, 'type', opPath + '/to');

  // Dynamic nested paths, literal keys that look like syntax, and validation
  // of the *enclosing* unique vector, not just the written leaves.
  const nested = chart(set(at('rows', { index: '$context.i' }, { key: '$event.key' }, { index: 0 }), 2));
  nested.schemas.Named = { type: 'map', keys: 'string', values: '@Row', maxItems: 3 };
  nested.schemas.Rows = { type: 'vector', items: '@Named', maxItems: 3, unique: true };
  nested.contextSchema.rows = '@Rows'; nested.events.RUN = { key: 'string' };
  const name = '$context.a/1'; nested.context.rows = [{ [name]: [1] }, { [name]: [2] }];
  await run(nested, true, event('RUN', { key: name }));
  nested.context.rows.pop();
  assert.deepEqual((await run(nested, false, event('RUN', { key: name }))).rows, [{ [name]: [2] }]);
  for (const k of ['__proto__', 'constructor', 'missing']) await run(nested, true, event('RUN', { key: k }));
  // Removing first would temporarily duplicate a sibling. Validate the joined result only.
  nested.context.rows.push({ [name]: [] });
  nested.states.ready.on.RUN.mutate = [move({ ...at('rows', { index: 0 }, { key: '$$context.a/1' }), index: 0 },
    at('rows', { index: 1 }, { key: '$event.key' }))];
  assert.deepEqual((await run(nested, false, event('RUN', { key: name }))).rows, [{ [name]: [] }, { [name]: [1] }]);

  // Only slots and path steps consume these selectors. Catalog membership
  // must hold after writes; Missing cannot be used even at a nullable leaf.
  const scoped = chart(remove(member('s', '$selectors.member')), insert(key('p', '$selectors.key'), 7),
    set(at('p', { key: '$selectors.key' }), null));
  scoped.selectors = {
    member: { op: 'read', from: '$context.n', path: [] },
    key: { op: 'read', from: '$event.k', path: [] },
  };
  scoped.events.RUN = { k: 'integer' };
  scoped.schemas.Ref = { type: 'integer', catalog: 'names' };
  scoped.catalogs = { names: { schema: '@Map', value: { 3: null } } };
  scoped.schemas.Entries = { ...scoped.schemas.Map, keys: '@Ref', values: '@Ref?' };
  scoped.contextSchema.p = '@Entries';
  scoped.states.ready.on.RUN.mutate[1].value = '$event.v';
  scoped.events.RUN.v = 'integer';
  const selected = await run(scoped, false, event('RUN', { k: 3, v: 3 }));
  assert.deepEqual([selected.s, selected.p], [[10], { 3: null }]);
  for (const data of [{ k: 4, v: 3 }, { k: 3, v: 4 }]) await run(scoped, true, event('RUN', data));
  scoped.selectors.missing = { op: 'read', from: '$context.m', path: [{ key: 3 }] };
  scoped.states.ready.on.RUN.mutate[2].value = '$selectors.missing';
  await run(scoped, true, event('RUN', { k: 3, v: 3 }));
  scoped.events.OTHER = { v: 'integer' };
  scoped.states.ready.on = { '*': scoped.states.ready.on.RUN };
  await reject(scoped, 'reference', '/machine/selectors/key/from');
  const phantom = chart(insert(at('b'), 4));
  phantom.selectors = { unused: { op: 'first', from: '$context.a' } };
  await reject(phantom, 'reference', '/machine/selectors/unused');

  // Direct and indirect replacements of protected inventories fail statically,
  // including no-op aliases, unreachable branches and lifecycle actions.
  const rack = at('bins', { key: 'north' }, { field: 'rack' });
  for (const op of [set(at('bins'), '$context.bins'), set(at('bins', { key: 'north' }), literal(stockroom.context.bins.north)),
    set(rack, literal([])), set(at('bins', ...rack.path, { index: 0 }), 'a'), insert(rack, 'z'), remove({ ...rack, index: 0 }),
    remove(key('bins', 'north')), insert(key('bins', 'extra'), literal(stockroom.context.bins.north)),
    move({ ...rack, index: 0 }, at('tags')), move(member('tags', 'x'), rack)]) {
    const m = structuredClone(stockroom);
    m.states.unreachable = { entry: { mutate: [op] } };
    await reject(m, 'type');
  }
  const bypass = structuredClone(stockroom);
  bypass.states.ready.exit = { assign: { bins: '$context.bins' } };
  await reject(bypass, 'type', '/machine/states/ready/exit/assign/bins');
  const frozen = structuredClone(stockroom);
  frozen.contextSchema.bins = { type: '@Bins', mutations: [] };
  await reject(frozen, 'type');
  for (const [field, ops] of [['a', ['insert', 'remove']], ['b', ['insert']], ['a', ['move']]]) {
    const m = chart(move(pos('a', 0), at('b')));
    m.contextSchema[field] = { type: '@Row', mutations: ops };
    await reject(m, 'type');
  }
  const sealed = chart(move(pos('a', 0), at('b')));
  sealed.contextSchema.a = sealed.contextSchema.b = { type: '@Row', mutations: ['move'] };
  const protectedMove = await run(sealed);
  assert.deepEqual([protectedMove.a, protectedMove.b], [[2, 1, 3], [7, 1]]);
  sealed.states.ready.on.RUN.mutate.push(set(at('b', { index: '$context.i' }), 1));
  await reject(sealed, 'type');
  const forged = structuredClone(d);
  forged.graph.transitions.find(t => t.event === 'TAG').mutate[0].target = { root: 'bins', path: [], slot: { key: { literal: 'x' }, keyType: 'id' } };
  rollback(start, await k.step(forged, start.snapshot, event('TAG', { name: 'x' })));
  await reject(chart(), 'shape', opPath.slice(0, -2));
  await reject(chart({ op: 'increment', at: at('n') }), 'unsupported', opPath + '/op');
  await reject(chart(set(at('n'), { add: [1, 2] })), 'type', opPath + '/value');
  await reject(chart(set(at('s', { index: 0 }), 1)), 'type', opPath + '/at/path/0/index');
  await reject(chart(set(at('n'), '$error.n')), 'reference', opPath + '/value');
  await reject(chart(set(at('n'), '$selectors.unknown')), 'reference', opPath + '/value');
  await reject(chart(set(at('x.y'), 1)), 'shape', opPath + '/at/root');
  await reject(chart(set(at('n'), '$context.a')), 'type', opPath + '/value');
  const excess = chart(...Array(32).fill(move(pos('a', 0), at('b'))));
  excess.schemas.Row.maxItems = 256;
  await reject(excess, 'shape'); // each individual operation fits

  // Parallel conflicts include both ends, ordinary assignments, overlapping
  // descriptors, ancestor fallback and entry/exit. Guards prove no exclusivity.
  const left = { mutate: [move(pos('a', 1), at('b'))] };
  function parallel(right) {
    const m = chart();
    const region = on => ({ initial: 'r', states: { r: { on } } });
    m.states.ready = { type: 'parallel', regions: ['one', 'two'], states: {
      one: region({ RUN: left }), two: region({ '*': right }),
    } };
    return m;
  }
  for (const root of ['a', 'b']) {
    await reject(parallel({ guard: false, assign: { [root]: '$context.' + root } }), 'shape');
    const write = { mutate: [set(at(root, { index: '$context.i' }), 7)] };
    await reject(parallel(write), 'shape');
    const life = parallel({ deny: true });
    life.states.ready.states.two.exit = write;
    await reject(life, 'shape');
    const fallback = parallel({ deny: true });
    delete fallback.states.ready.states.two.states.r.on;
    fallback.states.ready.on = { RUN: write };
    await reject(fallback, 'shape');
    const always = parallel(write);
    for (const r of Object.values(always.states.ready.states)) {
      const node = r.states.r;
      node.always = { guard: false, ...Object.values(node.on)[0] };
      delete node.on;
    }
    await reject(always, 'shape');
  }
  // All guards see i=0; the second winning action sees the first one's i=5.
  const disjoint = parallel({ guard: { eq: ['$context.i', 0] }, mutate: [set(at('n'), '$context.i')] });
  disjoint.states.ready.states.one.states.r.on.RUN = { mutate: [...left.mutate, set(at('i'), 5)] };
  const combined = await run(disjoint);
  assert.equal(combined.n, 5);
  assert.deepEqual(combined.b, [7, 2]);

  // Real Cedar error after a successful move: no partial revision or inventory.
  const fault = chart(move(pos('a', 0), at('b')), set(at('n'), '$selectors.unsafe'));
  fault.selectors = { unsafe: { op: 'value', body: { '+': { left: { Value: Number.MAX_SAFE_INTEGER }, right: { Value: 1 } } } } };
  await run(fault, true);
  const onInit = chart(set(at('n'), 1));
  onInit.states.ready.entry = { mutate: [insert(at('s'), 8)] };
  const initError = await k.initialize(await compile(onInit), {});
  assert.equal(initError.error, 'type'); assert.equal(initError.snapshot, null);
  assert.equal(initError.projection, null); assert.deepEqual(initError.intents, []);

  // Worker requests capture the entry result. A later failure discards both
  // stop/invoke intents, the generation and all prior tentative writes.
  const bindings = { format: 'bindings/1', workers: { 'capture@1': {
    request: { n: 'integer' }, result: { n: 'integer' }, error: { n: 'integer' }, receipt: {},
  } } };
  const invoke = id => ({ id, src: 'capture@1', input: { n: '$context.n' },
    onDone: { target: 'end', mutate: [set(at('n'), '$result.n')] },
    onError: { target: 'end', mutate: [set(at('n'), '$error.n')] } });
  const lifecycle = chart(set(at('i'), '$context.n'));
  const boundary = { mode: 'boundary', reason: 'test' };
  lifecycle.recovery = { policies: { old: boundary, next: boundary } };
  lifecycle.states.ready.invoke = invoke('old');
  lifecycle.states.ready.exit = { mutate: [set(at('n'), 4)] };
  lifecycle.states.ready.on.RUN.target = 'busy';
  lifecycle.states.busy = { entry: { mutate: [set(at('n'), '$context.i')] }, invoke: invoke('next'), always: { target: 'end' } };
  lifecycle.states.end = { type: 'final', entry: { mutate: [set(at('n'), 8)] } };
  const worker = await compile(lifecycle, bindings);
  const init = await k.initialize(worker, {});
  const ended = await k.step(worker, init.snapshot, event());
  assert.deepEqual(ended.intents, [
    { kind: 'stop', actor: 0, id: 'old', generation: 1 },
    { kind: 'invoke', actor: 0, id: 'next', generation: 2, src: 'capture@1', request: { n: 4 } },
    { kind: 'stop', actor: 0, id: 'next', generation: 2 },
  ]);
  assert.equal(context(ended).n, 8);
  lifecycle.states.end.entry.mutate = [insert(at('s'), 7)];
  const broken = await compile(lifecycle, bindings);
  const pending = await k.initialize(broken, {});
  rollback(pending, await k.step(broken, pending.snapshot, event()));
  delete lifecycle.states.end.entry;
  const complete = await compile(lifecycle, bindings);
  const prior = await k.initialize(complete, {});
  for (const answer of [{ kind: 'done', result: { n: 3 }, receipt: {} }, { kind: 'error', error: { n: 3 } }]) {
    assert.equal(context(await k.step(complete, prior.snapshot, { ...answer, id: 'old', generation: 1 })).n, 3);
  }
  lifecycle.states.ready.invoke.onError.mutate[0].value = '$result.n';
  await reject(lifecycle, 'reference', '/machine/states/ready/invoke/onError/mutate/0/value', bindings);
});

function journal(...commands) {
  const r = spawnSync('lake', ['env', 'lean', '--run', 'tests/Runtime.lean'], {
    cwd: import.meta.dir + '/..', input: JSON.stringify([commands]), encoding: 'utf8', maxBuffer: 8 << 20,
  });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return JSON.parse(r.stdout);
}
function ok(results) {
  for (const r of results) assert.ok('ok' in r, JSON.stringify(r));
  return results.map(r => r.ok);
}
const [, moved, point, failed, next, archive] = ok(journal(
  { op: 'create', arg: { machine: stockroom, timeline: 'main', input: {} } },
  { op: 'send', arg: transfer('b').event }, { op: 'at', arg: 1 },
  { op: 'send', arg: transfer('b').event }, { op: 'send', arg: transfer('a').event }, { op: 'export' },
));
rollback(moved.decision, failed.decision);
const [, replay, suffix, , branch, original, fork] = ok(journal(
  { op: 'import', arg: reverse(archive) }, { op: 'replay' }, { op: 'replay', arg: { from: point } },
  { op: 'fork', arg: 1, extra: 'fork' }, { op: 'send', id: 'fork', arg: transfer('b', 'south', 'north').event },
  { op: 'replay' }, { op: 'replay', id: 'fork' },
));
assert.deepEqual(replay.entries, archive.entries);
assert.deepEqual(suffix.entries, [failed, next]);
assert.deepEqual(original, replay);
assert.deepEqual(fork.entries.at(-1), branch);
assert.deepEqual(context(branch.decision).bins.north.rack, ['a', 'b']);
assert.deepEqual(context(next.decision).bins.north.rack, []);
const corrupt = structuredClone(archive);
context(corrupt.entries[1].decision).bins.south.rack.reverse();
const changed = structuredClone(archive);
changed.machine.states.ready.on.TRANSFER.mutate[0].to.index = 0;
const [badEntry, badPin] = journal({ op: 'import', arg: corrupt }, { op: 'import', arg: changed });
assert.ok(badEntry.divergence);
assert.match(badPin.error, /artifact/);
console.log('Mutations: identity, collisions, permissions, ordering, rollback, replay and fork passed');
