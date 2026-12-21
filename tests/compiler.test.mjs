import { expect, test } from 'bun:test';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import order from '../examples/order.machine.json';
import { compile } from '../src/compiler.ts';

const base = { format: 'statechart/1', id: 'Example', version: '1', initial: 'a', states: { a: {} } };
const roundTrip = value => JSON.parse(JSON.stringify(value));

async function valid(machine, manifest) {
  const result = await compile(machine, manifest);
  expect(result).toMatchObject({ ok: true });
  expect(roundTrip(result)).toEqual(result);
  return result.definition;
}

async function invalid(machine, code, path, manifest) {
  const result = await compile(machine, manifest);
  expect(result.ok).toBe(false);
  expect(result).not.toHaveProperty('definition');
  expect(result.diagnostics.map(({ code, path }) => ({ code, path }))).toContainEqual({ code, path });
  for (const diagnostic of result.diagnostics) expect(diagnostic.message.length).toBeGreaterThan(0);
}

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).reverse().map(key => [key, reverseKeys(value[key])]));
}

test('booking@1 publishes no private schemas or outcomes; preserves declarations and nullable inputs', async () => {
  const machine = roundTrip(booking);
  const manifest = roundTrip(bindings);
  const result = await valid(machine, manifest);
  expect(machine).toEqual(booking);
  expect(manifest).toEqual(bindings);
  expect(result.fingerprint).toBe('sha256:a9fd018f03ebae7eeb85dafbec5b8c3226a143d930af2664d8113f988c29bf46');
  expect(result.public).toEqual({
    machine: 'booking', version: '1', events: booking.events, view: { showId: 'id', seatId: 'id?' },
    indexes: ['showId'], tags: ['awaiting-entry', 'busy'],
    paths: ['admitted', 'admitting', 'confirmed', 'draft', 'notifying', 'reserved', 'reserving'],
  });
  expect(result.recovery).toEqual({ ...booking.recovery, order: ['reserve', 'notice'] });
  expect(result.graph.nodes.at(-1).invoke).toEqual({
    id: 'reserve', src: 'inventory.reserve@1', input: { seatId: '$context.seatId', showId: '$input.showId' },
  });
  expect(result.graph.transitions.at(-2)).toEqual({
    id: 'reserving:onDone:0', source: 'reserving', trigger: 'onDone', target: 'reserved',
    event: null, guard: null, deny: false, assign: [{ reservationId: '$result.reservationId' }], raise: [],
  });
  expect(result.sourceMap['reserving:onError:0']).toBe('/machine/states/reserving/invoke/onError');
  machine.recovery.policies.notice.after.pop();
  manifest.workers['inventory.reserve@1'].result.reservationId = 'string';
  expect(result.bindings).toEqual(bindings);
  expect(await valid(reverseKeys(booking), reverseKeys(bindings))).toEqual(result);
});

test('Order@2 resolves against the declaring parent and explicit aliases, including singleton pointers', async () => {
  const result = await valid(order);
  expect(result.fingerprint).toBe('sha256:19124b6bae445553947084a818944bb136f5f56d504a8740e93c61888617c3f5');
  expect(await valid(reverseKeys(order), { format: 'bindings/1', workers: {} })).toEqual(result);
  expect(result.context).toEqual({});
  expect(result.contextSchema).toEqual({});
  expect(result.recovery).toEqual({ policies: {}, landing: {}, order: [] });
  expect(result.initial).toBe('open');
  expect(result.graph.nodes[1]).toEqual({
    id: 'open', alias: null, parent: null, initial: 'open.awaitingPayment', final: false, tags: ['open'], invoke: null,
  });
  expect(result.graph.transitions.map(edge => [edge.id, edge.target])).toEqual([
    ['open:on:CANCEL:0', 'cancelled'],
    ['open.awaitingPayment:on:PAYMENT_RECEIVED:0', 'open.readyToShip'],
    ['open.readyToShip:on:DISPATCHED:0', 'shipped'],
  ]);
  expect(result.sourceMap).toEqual({
    cancelled: '/machine/states/cancelled', open: '/machine/states/open', shipped: '/machine/states/shipped',
    'open.awaitingPayment': '/machine/states/open/states/awaitingPayment',
    'open.readyToShip': '/machine/states/open/states/readyToShip',
    'open:on:CANCEL:0': '/machine/states/open/on/CANCEL',
    'open.awaitingPayment:on:PAYMENT_RECEIVED:0': '/machine/states/open/states/awaitingPayment/on/PAYMENT_RECEIVED',
    'open.readyToShip:on:DISPATCHED:0': '/machine/states/open/states/readyToShip/on/DISPATCHED',
  });
});

test('identity includes authored omissions, unused bindings, Unicode and all list order', async () => {
  const minimal = await valid(base);
  expect(minimal.public).toEqual({ machine: 'Example', version: '1', paths: ['a'], tags: [], indexes: [], events: {}, view: {} });
  expect(minimal.publicView).toEqual({});
  expect((await valid({ ...base, events: {} })).fingerprint).not.toBe(minimal.fingerprint);
  expect((await valid(base, bindings)).fingerprint).not.toBe(minimal.fingerprint);
  const machine = { ...base, context: { n: -0, s: '$x.🌤\n"' }, contextSchema: { s: 'id', n: 'integer' },
    states: { a: { tags: ['z', 'a'] } } };
  const result = await valid(machine);
  expect(result.context.n).toBe(0);
  expect(result.context.s).toBe('$x.🌤\n"');
  expect(result.graph.nodes[0].tags).toEqual(['z', 'a']);
  expect(result.public.tags).toEqual(['a', 'z']);
  expect(await valid(roundTrip(machine))).toEqual(result);
  machine.states.a.tags.reverse();
  expect((await valid(machine)).fingerprint).not.toBe(result.fingerprint);
});

const events = { cart: {}, 'cart.item.add': { n: 'integer?', id: 'id' }, 'cart.del': { n: 'integer?' }, 'cartoon.add': {} };
const chart = node => ({ ...base, events, contextSchema: { n: 'integer', s: 'string' }, context: { n: 0, s: '' }, states: { a: node } });

test('whole-segment wildcard scope, compound targets, guard and action syntax survive normalization', async () => {
  const guard = { and: [{ stateIn: 'b.inner' }, { or: [{ not: false }, { eq: [null, '$event.n'] }] }, { gte: ['$event.n', 0] }] };
  const assign = [{ n: '$event.n', s: '$event.type' }, { s: '$$event.n' }];
  const machine = chart({});
  machine.states = {
    a: {
      on: {
        'cart.item.add': { assign: { s: '$event.id' } },
        'cart.*': [{ guard, assign, raise: ['cart', 'cart'] }, { guard: true, target: '#other' }, { deny: true }],
        '*': { guard: false, target: 'b.inner' },
      },
      always: [{ guard: true, target: 'a' }],
    },
    b: { id: 'other', initial: 'inner', states: { inner: {} } },
  };
  const result = await valid(machine);
  const edges = result.graph.transitions;
  expect(edges.map(edge => edge.id)).toEqual([
    'a:on:*:0', 'a:on:cart.*:0', 'a:on:cart.*:1', 'a:on:cart.*:2', 'a:on:cart.item.add:0', 'a:always:0',
  ]);
  expect(edges[1]).toEqual({ id: 'a:on:cart.*:0', source: 'a', trigger: 'on', event: 'cart.*',
    target: null, guard, assign, raise: ['cart', 'cart'], deny: false });
  expect(edges[2].target).toBe('b');
  expect(edges[3].deny).toBe(true);
  expect(result.sourceMap['a:on:cart.*:1']).toBe('/machine/states/a/on/cart.*/1');
  expect(result.sourceMap['a:always:0']).toBe('/machine/states/a/always/0');
  expect(await valid(reverseKeys(machine))).toEqual(result);
  machine.states.a.on['cart.*'][0].assign.reverse();
  expect((await valid(machine)).fingerprint).not.toBe(result.fingerprint);
});

test('rejects invalid names, syntax, unsafe data, records, private indexes and bad initial children', async () => {
  for (const [changes, code, path] of [
    [{ format: 'other' }, 'unsupported', 'format'], [{ id: 'prototype' }, 'shape', 'id'],
    [{ version: '01' }, 'shape', 'version'], [{ input: { x: 'float' } }, 'unsupported', 'input/x'],
    [{ states: {} }, 'shape', 'states'], [{ states: { a: { initial: 'x' } } }, 'shape', 'states/a/states'],
    [{ initial: 'toString' }, 'reference', 'initial'], [{ states: { a: { tags: ['x', 'x'] } } }, 'shape', 'states/a/tags/1'],
    [{ events: { 'a..b': {} } }, 'shape', 'events/a..b'], [{ events: { e: { type: 'string' } } }, 'shape', 'events/e/type'],
    [{ events: null }, 'shape', 'events'], [{ context: {} }, 'shape', 'contextSchema'],
    [{ contextSchema: { n: 'id?' }, context: {} }, 'type', 'context/n'],
    [{ contextSchema: {}, context: { 'x/y~': true } }, 'type', 'context/x~1y~0'],
    [{ input: { x: 'id' }, indexes: ['x'] }, 'reference', 'indexes/0'],
    [{ publicView: { x: '$$input.x' } }, 'reference', 'publicView/x'],
    [{ publicView: { x: '$context.toString' } }, 'reference', 'publicView/x'],
    [{ states: { a: { type: 'final', on: {} } } }, 'unsupported', 'states/a/on'],
    [{ states: { a: { initial: 'b', states: { b: { type: 'final', after: [] } } } } }, 'unsupported', 'states/a/states/b/after'],
  ]) await invalid({ ...base, ...changes }, code, `/machine/${path}`);
  for (const n of [null, true, '1', 0.1, NaN, Infinity, 2 ** 53, '\uD800']) {
    await invalid({ ...base, context: { n }, contextSchema: { n: 'integer' } }, 'type', '/machine/context/n');
  }
});

test('own keys only; never calls user getters or toJSON and rejects non-JSON values', async () => {
  await valid({ ...base, initial: 'toString', states: { toString: {} }, input: { hasOwnProperty: 'id' },
    publicView: { valueOf: '$input.hasOwnProperty' }, indexes: ['valueOf'] });
  await invalid({ ...base, input: JSON.parse('{"__proto__":"string"}') }, 'shape', '/machine/input/__proto__');
  await invalid(Object.create(base), 'shape', '/machine');
  const cyclic = { ...base };
  cyclic.states = cyclic;
  await invalid(cyclic, 'shape', '/machine/states');
  await invalid({ ...base, get states() { throw new Error('getter'); } }, 'shape', '/machine/states');
  await invalid({ ...base, toJSON() { throw new Error('toJSON'); } }, 'shape', '/machine/toJSON');
  await invalid({ ...base, indexes: Array(2) }, 'shape', '/machine/indexes');
  for (const value of [undefined, null, false, 1, [], 'x']) await invalid(value, 'shape', '/machine');
});

test('validates unreachable alternatives, unsupported features, escaped pointers and sorted diagnostics', async () => {
  const unreachable = { on: { cart: [
    { guard: true, deny: true }, { 'spawn~/': {} }, { guard: { or: [true, { 'a/b~': 1 }] }, deny: true },
  ] } };
  const result = await compile({ ...base, events, states: { a: {}, z: unreachable } });
  expect(result.diagnostics.map(({ code, path }) => [code, path])).toEqual([
    ['unsupported', '/machine/states/z/on/cart/1/spawn~0~1'],
    ['unsupported', '/machine/states/z/on/cart/2/guard/or/1/a~1b~0'],
  ]);
  for (const [node, code, part] of [
    [{ type: 'parallel' }, 'shape', 'states'], [{ type: 'history' }, 'unsupported', 'type'],
    [{ entry: [] }, 'shape', 'entry'], [{ exit: [] }, 'shape', 'exit'], [{ after: {} }, 'shape', 'after'],
    [{ invoke: { spawn: 'x' } }, 'unsupported', 'invoke/spawn'],
  ]) {
    await invalid({ ...base, states: { a: {}, z: node } }, code, `/machine/states/z/${part}`);
  }
  let guard = { unsupported: [] };
  for (let i = 0; i < 3000; i++) guard = { not: guard };
  await invalid(chart({ always: { guard, target: 'a' } }), 'unsupported', `/machine/states/a/always/guard${'/not'.repeat(3000)}/unsupported`);
});

test('descriptor, branch, scope, payload and guard diagnostics point at the bad operand', async () => {
  const prefix = '/machine/states/a/on/cart.*';
  for (const [branch, code, path] of [
    [[], 'shape', ''], ['a', 'shape', ''], [{}, 'shape', ''], [[{ deny: true }, { deny: true }], 'shape', '/0'],
    [{ deny: false }, 'shape', '/deny'], [{ deny: true, target: 'a' }, 'shape', '/target'],
    [{ target: '#a' }, 'reference', '/target'], [{ raise: ['cart.item.add'] }, 'type', '/raise/0'],
    [{ raise: ['done'] }, 'reference', '/raise/0'], [{ assign: [] }, 'shape', '/assign'], [{ assign: {} }, 'shape', '/assign'],
    [{ assign: { 'n/~': 1 } }, 'reference', '/assign/n~1~0'], [{ assign: [{ n: 0 }, { n: null }] }, 'type', '/assign/1/n'],
    [{ assign: { s: '$event.id' } }, 'reference', '/assign/s'], [{ assign: { n: '$event.type' } }, 'type', '/assign/n'],
    [{ deny: true, guard: { gte: [1, null] } }, 'type', '/guard/gte/1'],
    [{ deny: true, guard: { eq: [1] } }, 'shape', '/guard/eq'], [{ deny: true, guard: { and: [] } }, 'shape', '/guard/and'],
    [{ deny: true, guard: { stateIn: '#a' } }, 'reference', '/guard/stateIn'],
  ]) await invalid(chart({ on: { 'cart.*': branch } }), code, prefix + path);
  for (const s of ['$a', '$', '$result.x', '$context.s.extra', '$event..n', '$toString.a']) {
    await invalid(chart({ on: { 'cart.*': { assign: { s } } } }), 'reference', `${prefix}/assign/s`);
  }
  const bad = chart({ on: { 'cart.*': { assign: { n: '$event.n' } } } });
  bad.events = { ...events, 'cart.other': { n: 'integer' } };
  await invalid(bad, 'reference', `${prefix}/assign/n`);
  await invalid(chart({ on: { 'cartoon.add.*': { deny: true } } }), 'reference', '/machine/states/a/on/cartoon.add.*');
  await invalid(chart({ always: { assign: { s: '$event.type' } } }), 'reference', '/machine/states/a/always/assign/s');
});

test('uses graph order for duplicates and identifies actual forced cycles, not incoming tails or guarded edges', async () => {
  const nested = { initial: 'c', states: { c: { id: 'two' } } };
  await invalid({ ...base, states: { a: nested, 'a-b': { id: 'two' } } }, 'duplicate', '/machine/states/a/states/c/id');
  await invalid(chart({ always: { raise: ['cart'] } }), 'cycle', '/machine/states/a/always');
  const states = {
    a: { always: { target: 'z' } }, z: { always: { target: 'b' } },
    b: { ...nested, always: [{ target: 'z' }] },
  };
  await invalid({ ...base, states }, 'cycle', '/machine/states/b/always/0');
  nested.states.c.always = [{ guard: false, target: 'c' }, { target: 'c' }];
  await valid({ ...base, states });
});

test('checks unused workers, scope separation, exact requests and both completion branches', async () => {
  const worker = { request: {}, result: {}, error: {}, receipt: {} };
  for (const [key, schema, code, path] of [
    ['bad@0', worker, 'shape', ''], ['a.prototype@1', worker, 'shape', ''],
    ['unused@1', { ...worker, extra: 0 }, 'unsupported', '/extra'],
    ['unused@1', { ...worker, error: { a: 'id??' } }, 'unsupported', '/error/a'],
    ['unused@1', { request: {}, result: {}, error: {} }, 'shape', '/receipt'],
  ]) await invalid(base, code, `/bindings/workers/${key}${path}`, { format: 'bindings/1', workers: { [key]: schema } });
  await invalid(base, 'shape', '/bindings', null);
  await invalid(booking, 'binding', '/machine/states/admitting/invoke/src');
  const prefix = '/machine/states/reserving/invoke';
  const { input, onDone, onError } = booking.states.reserving.invoke;
  for (const [change, code, path] of [
    [{ id: 'entry' }, 'duplicate', '/id'], [{ src: 'missing@1' }, 'binding', '/src'],
    [{ input: { seatId: 'A' } }, 'type', '/input/showId'], [{ input: { ...input, extra: 0 } }, 'type', '/input/extra'],
    [{ input: { ...input, seatId: '$event.seatId' } }, 'reference', '/input/seatId'],
    [{ input: { ...input, seatId: '' } }, 'type', '/input/seatId'],
    [{ onDone: [onDone] }, 'shape', '/onDone'], [{ onDone: { guard: true, ...onDone } }, 'shape', '/onDone/guard'],
    [{ onDone: { assign: onDone.assign } }, 'shape', '/onDone/target'],
    [{ onDone: { ...onDone, assign: { seatId: '$error.code' } } }, 'reference', '/onDone/assign/seatId'],
    [{ onError: { ...onError, assign: { seatId: '$result.reservationId' } } }, 'reference', '/onError/assign/seatId'],
  ]) {
    const machine = roundTrip(booking);
    Object.assign(machine.states.reserving.invoke, change);
    await invalid(machine, code, prefix + path, bindings);
  }
  const machine = roundTrip(booking);
  machine.states.reserving.invoke.onError.assign = { seatId: '$error.code' };
  machine.states.reserving.on = { ADMIT: { deny: true } };
  machine.states.reserving.always = { guard: false, target: 'draft' };
  const result = await valid(machine, bindings);
  expect(result.graph.transitions.slice(-4).map(t => t.trigger)).toEqual(['on', 'always', 'onDone', 'onError']);
  machine.input.customerId = 'string';
  await invalid(machine, 'type', '/machine/states/notifying/invoke/input/customerId', bindings);
});

test('policy coverage, mode-specific fields, remedy scope and prerequisites are enforced', async () => {
  const { reserve, entry, notice } = booking.recovery.policies;
  const path = '/machine/recovery/policies';
  for (const [changes, code, suffix] of [
    [{ extra: entry }, 'policy', '/extra'], [{ notice: { mode: 'manual' } }, 'policy', '/notice/mode'],
    [{ entry: { mode: 'boundary' } }, 'policy', '/entry/reason'],
    [{ reserve: { ...reserve, mode: 'remedy' } }, 'policy', '/reserve/residual'],
    [{ reserve: { ...reserve, with: 'absent@1' } }, 'binding', '/reserve/with'],
    [{ reserve: { ...reserve, input: {} } }, 'type', '/reserve/input/reservationId'],
    [{ reserve: { ...reserve, input: { reservationId: '$context.reservationId' } } }, 'reference', '/reserve/input/reservationId'],
    [{ notice: { ...notice, after: ['reserve', 'reserve'] } }, 'shape', '/notice/after/1'],
    [{ notice: { ...notice, after: ['entry'] } }, 'dependency', '/notice/after/0'],
    [{ notice: { ...notice, after: ['notice'] } }, 'dependency', '/notice/after/0'],
    [{ notice: { ...notice, after: ['missing'] } }, 'dependency', '/notice/after/0'],
    [{ reserve: { ...reserve, after: ['notice'] } }, 'dependency', '/notice/after'],
  ]) {
    const policies = { reserve, entry, notice, ...changes };
    await invalid({ ...booking, recovery: { policies } }, code, path + suffix, bindings);
  }
  await invalid({ ...booking, recovery: { policies: { reserve, entry } } }, 'policy', `${path}/notice`, bindings);
});

test('order chooses the smallest currently ready policy; cycle diagnostics skip blocked dependents', async () => {
  const workers = { 'noop@1': { request: {}, result: {}, error: {}, receipt: {} } };
  const manifest = { format: 'bindings/1', workers };
  const machine = { ...base, states: {}, recovery: { policies: {} } };
  const policies = machine.recovery.policies;
  for (const [id, after] of [['z', []], ['b', ['c']], ['c', []], ['a', ['z', 'b']]]) {
    const invoke = { id, src: 'noop@1', input: {}, onDone: { target: 'a' }, onError: { target: 'a' } };
    machine.states[id] = { invoke };
    policies[id] = { mode: 'compensate', with: 'noop@1', input: {}, after };
  }
  expect((await valid(machine, manifest)).recovery).toEqual({ landing: {}, policies, order: ['c', 'b', 'z', 'a'] });
  policies.c.after = ['b'];
  await invalid(machine, 'dependency', '/machine/recovery/policies/b/after', manifest);
});

test('landing rules require nonfinal idle leaves and no always on any ancestor', async () => {
  const root = '/machine/recovery/landing';
  const rule = { from: ['reserved'], restore: 'checkpoint' };
  for (const [key, value, code, path] of [
    ['missing/~', rule, 'landing', 'missing~1~0'], ['reserving', rule, 'landing', 'reserving'],
    ['draft', { ...rule, restore: 'manual' }, 'landing', 'draft/restore'],
    ['draft', { ...rule, from: [] }, 'shape', 'draft/from'],
    ['draft', { ...rule, from: ['reserved', 'reserved'] }, 'shape', 'draft/from/1'],
    ['draft', { ...rule, from: ['admitted'] }, 'landing', 'draft/from/0'],
  ]) {
    const recovery = { ...booking.recovery, landing: { [key]: value } };
    await invalid({ ...booking, recovery }, code, `${root}/${path}`, bindings);
  }
  const parent = { initial: 'b', states: { b: {} }, always: { guard: false, target: 'a' } };
  const recovery = { landing: { a: { ...rule, from: ['parent.b'] } } };
  await invalid({ ...base, states: { a: {}, parent }, recovery }, 'landing', `${root}/a/from/0`);
});

test('landings require an unambiguous idle root even with children, regions and timers', async () => {
  const rule = { from: ['a'], restore: 'checkpoint' };
  const child = { child: 'task', input: {} };
  const children = { task: base };
  const idle = { initial: 'b', states: { b: {} } };
  const landing = { 'p.b': rule };
  const root = { ...base, children, states: { a: {}, p: idle }, recovery: { landing } };
  expect((await valid(root)).recovery.landing).toEqual(landing);
  for (const extra of [{ invoke: child }, { after: [{ delay: 1, target: 'a' }] }, { entry: { spawn: child } }]) {
    await invalid({ ...root, states: { a: {}, p: { ...idle, ...extra } } }, 'landing', '/machine/recovery/landing/p.b');
  }
  const parallel = { type: 'parallel', regions: ['x', 'y'], states: { x: idle, y: idle } };
  await invalid({ ...base, states: { a: {}, p: parallel }, recovery: { landing: { 'p.x.b': rule } } },
    'landing', '/machine/recovery/landing/p.x.b');
  await invalid({ ...base, children: { task: root } }, 'landing', '/machine/children/task/recovery/landing/p.b');
});
