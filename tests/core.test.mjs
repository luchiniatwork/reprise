import { expect, test } from 'bun:test';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import order from '../examples/order.machine.json';
import { compile } from '../src/compiler.ts';
import { initialize, step } from '../src/core.ts';

const roundTrip = value => JSON.parse(JSON.stringify(value));
const event = (type, fields = {}) => ({ kind: 'event', event: { type, ...fields } });
const enter = node => ({ actor: 0, kind: 'enter', node });
const exit = node => ({ actor: 0, kind: 'exit', node });
const guard = (transition, pass) => ({ actor: 0, kind: 'guard', transition, pass });
const take = transition => ({ actor: 0, kind: 'take', transition });
const deny = transition => ({ actor: 0, kind: 'deny', transition });
const dequeue = event => ({ actor: 0, kind: 'dequeue', event });
const base = { format: 'statechart/1', id: 'Test', version: '1', initial: 'a' };

function freeze(value) {
  const stack = [value];
  while (stack.length) {
    const item = stack.pop();
    if (!item || typeof item !== 'object' || Object.isFrozen(item)) continue;
    Object.freeze(item);
    for (const field of Object.values(item)) stack.push(field);
  }
  return value;
}

async function compiled(source, manifest) {
  const result = await compile(source, manifest);
  if (!result.ok) throw new Error(JSON.stringify(result.diagnostics));
  return freeze(result.definition);
}

const customer = { showId: 'S9', customerId: 'C7' };
const reserve = event('RESERVE', { seatId: 'A1' });
const reservation = { reservationId: 'R7' };
const done = { kind: 'done', id: 'reserve', generation: 1, result: reservation, receipt: reservation };

test('booking requests work, waits for recorded success and replays from frozen JSON checkpoints', async () => {
  const def = await compiled(booking, bindings);
  const start = initialize(def, freeze({ ...customer }));
  expect(start.snapshot).toEqual({
    profile: 'reprise-core/1', fingerprint: def.fingerprint, revision: 0, time: 0,
    generation: 0, occurrence: 0, incarnation: 0, timers: [], mail: [],
    actors: [{
      incarnation: 0, parent: null, slot: null, owner: null, fingerprint: def.fingerprint,
      status: 'active', value: ['draft'], input: customer, history: {}, queue: [],
      context: { seatId: null, reservationId: null }, pending: [],
    }],
  });
  expect(initialize(roundTrip(def), roundTrip(customer))).toEqual(start);
  let previous = start;
  const turns = [
    [reserve, 'reserving', ['busy'], ['reserve', 'inventory.reserve@1', { showId: 'S9', seatId: 'A1' }]],
    [done, 'reserved', []],
    [event('CONFIRM'), 'notifying', ['busy'], ['notice', 'mail.confirm@1', { customerId: 'C7', ...reservation }]],
    [{ kind: 'done', id: 'notice', generation: 2, result: {}, receipt: { messageId: 'M8' } }, 'confirmed', ['awaiting-entry']],
    [event('ADMIT'), 'admitting', ['busy'], ['entry', 'gate.admit@1', reservation]],
    [{ kind: 'done', id: 'entry', generation: 3, result: {}, receipt: { admissionId: 'G9' } }, 'admitted', []],
  ];
  for (const [index, [recorded, value, tags, work]] of turns.entries()) {
    const revision = index + 1;
    const generation = Math.ceil(revision / 2);
    const before = freeze(previous.snapshot);
    const result = step(def, before, freeze(recorded));
    expect(result.outcome).toBe('accepted');
    expect(result).toEqual(roundTrip(result));
    expect(step(roundTrip(def), roundTrip(before), roundTrip(recorded))).toEqual(result);
    const pending = work ? { id: work[0], src: work[1], generation, request: work[2] } : null;
    expect(result.intents).toEqual(pending ? [{ actor: 0, kind: 'invoke', ...pending }] : []);
    expect(result.snapshot.actors[0].pending).toEqual(pending ? [pending] : []);
    expect(result.snapshot.generation).toBe(generation);
    expect(result.snapshot.actors[0].context).toEqual({ seatId: 'A1', reservationId: index ? 'R7' : null });
    expect(result.projection).toEqual({
      machine: 'booking', version: '1', revision, status: value === 'admitted' ? 'done' : 'active',
      value: [value], paths: [value], tags, view: { showId: 'S9', seatId: 'A1' },
    });
    previous = result;
  }
  expect(step(def, previous.snapshot, done).outcome).toBe('stale');
  expect(step(def, previous.snapshot, reserve).outcome).toBe('unhandled');
  expect(step(def, previous.snapshot, event('RESERVE')).outcome).toBe('invalid');
});

test('envelope shape precedes correlation; worker schemas follow it; unknown leaves work pending', async () => {
  const def = await compiled(booking, bindings);
  const invoking = step(def, initialize(def, customer).snapshot, reserve);
  const { snapshot, projection } = freeze(invoking);
  const unknown = { kind: 'unknown', id: 'reserve', generation: 1 };
  const refused = { ...unknown, kind: 'error', error: { code: 'REFUSED' } };
  const unchanged = (recorded, outcome) => expect(step(def, snapshot, recorded)).toEqual({
    outcome, snapshot, projection, intents: [], trace: [],
  });
  for (const bad of [
    null, undefined, 'done', [], {}, { ...unknown, extra: true }, { ...unknown, kind: 'done', result: reservation },
    { ...done, result: {} }, { ...done, receipt: { reservationId: '' } }, { ...done, receipt: { ...reservation, extra: true } },
    { ...done, generation: 2, receipt: null }, { ...done, id: 'other', result: [] }, { ...done, kind: 'error' },
    { ...refused, error: { code: 1 } }, { ...refused, error: undefined }, { ...refused, receipt: {} },
    ...[0, -1, 2 ** 53, 1.1, '1', true].map(generation => ({ ...done, generation })),
    ...['', 'a.b', '__proto__', 'constructor', 5].map(id => ({ ...unknown, id })),
  ]) unchanged(bad, 'invalid');
  unchanged({ ...done, generation: 2, result: {}, receipt: {} }, 'stale');
  unchanged({ ...refused, id: 'other', error: { wrong: true } }, 'stale');
  unchanged({ ...unknown, id: 'notice' }, 'stale');
  unchanged(unknown, 'unknown');
  expect(step(def, snapshot, done).trace).toEqual([take('reserving:onDone:0'), exit('reserving'), enter('reserved')]);
  const failure = step(def, snapshot, refused);
  expect(failure.trace).toEqual([take('reserving:onError:0'), exit('reserving'), enter('draft')]);
  expect(failure.snapshot.actors[0].context.seatId).toBeNull();
  expect(failure.intents).toEqual([]);
  expect(step(def, failure.snapshot, refused).outcome).toBe('stale');
  const retry = step(def, failure.snapshot, reserve);
  expect(retry.snapshot.actors[0].pending[0].generation).toBe(2);
  expect(step(def, retry.snapshot, done).outcome).toBe('stale');
});

test('Order descends initially, keeps the shared parent, and leaves it for either final', async () => {
  const def = await compiled(order);
  const start = initialize(def, { customerId: 'C7' });
  expect(start.trace).toEqual([enter('open'), enter('open.awaitingPayment')]);
  expect(step(def, start.snapshot, event('DISPATCHED')).outcome).toBe('unhandled');
  const paid = step(def, start.snapshot, event('PAYMENT_RECEIVED'));
  expect(paid.trace).toEqual([
    take('open.awaitingPayment:on:PAYMENT_RECEIVED:0'), exit('open.awaitingPayment'), enter('open.readyToShip'),
  ]);
  expect(paid.projection.paths).toEqual(['open', 'open.readyToShip']);
  expect(paid.projection.tags).toEqual(['open']);
  for (const [name, source, value] of [['CANCEL', 'open', 'cancelled'], ['DISPATCHED', 'open.readyToShip', 'shipped']]) {
    const end = step(def, paid.snapshot, event(name));
    expect(end.trace).toEqual([take(`${source}:on:${name}:0`), exit('open.readyToShip'), exit('open'), enter(value)]);
    expect(end.projection).toEqual({
      machine: 'Order', version: '2', revision: 2, status: 'done', value: [value], paths: [value], tags: [], view: { customerId: 'C7' },
    });
  }
  const other = await compiled({ ...base, states: { a: { type: 'final', tags: ['closed'] } } });
  expect(initialize(other, {}).projection).toMatchObject({ status: 'done', revision: 0, tags: ['closed'] });
  expect(step(other, paid.snapshot, event('CANCEL'))).toEqual({
    outcome: 'invalid', snapshot: paid.snapshot, projection: null, intents: [], trace: [],
  });
});

test('unknown records require own enumerable data properties and exact scalar schemas, even with *', async () => {
  const input = { toString: 'id', n: 'integer', ok: 'boolean?', text: 'string' };
  const def = await compiled({
    ...base, input, events: { toString: input }, publicView: { hasOwnProperty: '$input.toString', n: '$input.n' },
    states: { a: { on: { '*': { deny: true } } } },
  });
  const valid = { toString: 'C7', n: -0, ok: null, text: '🌤' };
  let reads = 0;
  const trap = () => { reads++; throw new Error('called application code'); };
  const hidden = Object.defineProperty({ ...valid }, 'secret', { value: true });
  const accessor = Object.defineProperty({ ...valid }, 'n', { get: trap, enumerable: true });
  for (const raw of [
    null, undefined, [], new Date(0), Object.create(valid), hidden, accessor, { ...valid, [Symbol()]: 1 },
    { ...valid, toJSON: trap }, { ...valid, toString: '' }, { ...valid, ok: 'false' }, { ...valid, text: '\udc00' },
    { toString: 'C7', n: 0, text: '' }, ...[false, NaN, Infinity, 1.5, 2 ** 53, 1n, '1', {}].map(n => ({ ...valid, n })),
  ]) expect(initialize(def, raw)).toEqual({ outcome: 'invalid', snapshot: null, projection: null, intents: [], trace: [] });
  const raw = Object.assign(Object.create(null), valid);
  const { snapshot, projection } = initialize(def, raw);
  raw.toString = 'changed';
  expect(snapshot.actors[0].input.toString).toBe('C7');
  expect(snapshot.actors[0].input.n).toBe(0);
  expect(projection.view).toEqual({ hasOwnProperty: 'C7', n: 0 });
  const command = event('toString', { ...valid, n: -Number.MAX_SAFE_INTEGER, ok: false, text: '' });
  expect(step(def, snapshot, command).outcome).toBe('denied');
  for (const bad of [
    Object.create(command), { ...command, extra: true }, { ...command, event: Object.create(command.event) },
    Object.defineProperty({ ...command }, 'kind', { get: trap }), { kind: 'event', event: { get type() { return trap(); } } },
    { ...done, result: { get id() { return trap(); } } }, event('hasOwnProperty'), event('done', done),
    event('toString', { ...valid, n: 1.2 }), event('toString', { ...valid, kind: 'done' }), command.event,
  ]) expect(step(def, snapshot, bad)).toEqual({ outcome: 'invalid', snapshot, projection, intents: [], trace: [] });
  expect(reads).toBe(0);
});

test('searches leaf groups in specificity order before ancestors; explicit denial stops fallback', async () => {
  const def = await compiled({
    ...base, events: { 'cart.item.add': {}, 'cart.item.remove': {}, cart: {}, 'cartoon.add': {} },
    states: {
      a: { initial: 'b', on: { '*': { target: 'end' } }, states: { b: { on: {
        'cart.item.add': [{ guard: false, deny: true }, { guard: { stateIn: 'end' }, deny: true }],
        'cart.item.*': { guard: { eq: ['$event.type', 'cart.item.remove'] }, target: '#end' },
        'cart.*': { guard: true, deny: true }, '*': { guard: false, deny: true },
      }, always: { guard: false, target: '#end' } } } },
      end: { id: 'end', type: 'final' },
    },
  });
  const { snapshot, projection } = initialize(def, {});
  expect(step(def, snapshot, event('cart.item.add'))).toEqual({
    outcome: 'denied', snapshot, projection, intents: [], trace: [
      guard('a.b:on:cart.item.add:0', false), guard('a.b:on:cart.item.add:1', false),
      guard('a.b:on:cart.item.*:0', false), guard('a.b:on:cart.*:0', true), deny('a.b:on:cart.*:0'),
    ],
  });
  expect(step(def, snapshot, event('cart.item.remove')).trace).toEqual([
    guard('a.b:on:cart.item.*:0', true), take('a.b:on:cart.item.*:0'), exit('a.b'), exit('a'), enter('end'),
  ]);
  for (const type of ['cart', 'cartoon.add']) expect(step(def, snapshot, event(type)).trace).toEqual([
    guard('a.b:on:*:0', false), take('a:on:*:0'), exit('a.b'), exit('a'), enter('end'),
  ]);
});

test('guards compare typed values, assignments read a pre-map context, dollars escape only once', async () => {
  const def = await compiled({
    ...base, events: { SET: { n: 'integer?' } }, input: { text: 'string' },
    contextSchema: { x: 'integer', y: 'integer', copy: 'integer', text: 'string', literal: 'string' },
    context: { x: 1, y: 2, copy: 0, text: '$event.type', literal: '' },
    states: { a: { initial: 'b', states: { b: { on: { SET: [
      { guard: { or: [{ eq: [1, '1'] }, { gte: ['$event.n', 2] }] }, deny: true },
      { guard: { and: [
        { stateIn: 'a' }, { stateIn: 'a.b' }, { not: { eq: [0, false] } }, { eq: ['$context.text', '$$event.type'] },
        { or: [{ eq: ['$event.n', null] }, { gte: ['$event.n', 1] }] },
      ] }, assign: [
        { y: '$context.x', x: '$context.y', text: '$input.text' }, { copy: '$context.x', literal: '$$$event.n' },
      ] },
    ] } } } } },
  });
  const { snapshot } = initialize(def, { text: '$context.x' });
  for (const n of [null, 1]) {
    const result = step(def, snapshot, event('SET', { n }));
    expect(result.trace).toEqual([guard('a.b:on:SET:0', false), guard('a.b:on:SET:1', true), take('a.b:on:SET:1')]);
    expect(result.snapshot.actors[0].context).toEqual({ x: 2, y: 1, copy: 2, text: '$context.x', literal: '$$event.n' });
  }
  expect(step(def, snapshot, event('SET', { n: 2 })).outcome).toBe('denied');
  expect(step(def, snapshot, event('SET', { n: 0 })).outcome).toBe('unhandled');
});

test('deep guard trees produce one trace entry per tested branch without recursive evaluation', async () => {
  let condition = true;
  for (let i = 0; i < 12000; i++) condition = { not: condition };
  const def = await compiled({ ...base, events: { GO: {} }, states: { a: { on: { GO: { guard: condition, deny: true } } } } });
  expect(step(def, initialize(def, {}).snapshot, event('GO')).trace).toEqual([guard('a:on:GO:0', true), deny('a:on:GO:0')]);
});

const manifest = { format: 'bindings/1', workers: { 'work@1': {
  request: { item: 'id' }, result: { next: 'id?' }, error: { code: 'id' }, receipt: {},
} } };
const recovery = { policies: { job: { mode: 'boundary', reason: 'test' } } };
const invoke = {
  id: 'job', src: 'work@1', input: { item: '$context.item' },
  onDone: { target: 'busy', assign: { item: '$result.next' } },
  onError: { target: 'busy', assign: { item: '$error.code' } },
};
const job = {
  ...base, recovery, contextSchema: { item: 'id' }, context: { item: 'first' },
  events: { EDIT: {}, SELF: {}, UP: {}, DOWN: {} },
  states: { a: { initial: 'inner', tags: ['z', 'A'], states: {
    inner: { id: 'inner', initial: 'busy', tags: ['A', 'b'], states: {
      busy: { invoke, tags: ['b', 'Z'], on: { SELF: { target: 'busy' }, UP: { target: '#inner' } } },
    }, on: { EDIT: { assign: { item: 'second' } }, DOWN: { target: 'inner.busy' } } },
  } } },
};
const work = (generation, item) => ({ actor: 0, kind: 'invoke', id: 'job', src: 'work@1', generation, request: { item } });
const stop = generation => ({ actor: 0, kind: 'stop', id: 'job', generation });

test('targetless actions keep a captured request; explicit targets re-enter both endpoints', async () => {
  const def = await compiled(job, manifest);
  const start = freeze(initialize(def, {}));
  expect(start.projection.tags).toEqual(['A', 'Z', 'b', 'z']);
  expect(start.intents).toEqual([work(1, 'first')]);
  const edit = step(def, roundTrip(start.snapshot), event('EDIT'));
  expect(edit.trace).toEqual([take('a.inner:on:EDIT:0')]);
  expect(edit.intents).toEqual([]);
  expect(edit.snapshot).toEqual({
    ...start.snapshot, actors: [{ ...start.snapshot.actors[0], context: { item: 'second' } }], revision: 1,
  });
  for (const type of ['UP', 'DOWN', 'SELF']) {
    const result = step(def, freeze(edit.snapshot), event(type));
    const leaf = 'a.inner.busy';
    const source = type === 'DOWN' ? 'a.inner' : leaf;
    expect(result.trace).toEqual([
      take(`${source}:on:${type}:0`), exit(leaf), ...(type === 'SELF' ? [] : [exit('a.inner'), enter('a.inner')]), enter(leaf),
    ]);
    expect(result.intents).toEqual([stop(1), work(2, 'second')]);
    expect(step(def, result.snapshot, { kind: 'unknown', id: 'job', generation: 1 }).outcome).toBe('stale');
  }
  const error = { kind: 'error', id: 'job', generation: 1, error: { code: '$context.item' } };
  expect(step(def, edit.snapshot, error).intents).toEqual([work(2, '$context.item')]);
});

test('always precedes every FIFO dequeue; denied and missed internal events are consumed; final drops the tail', async () => {
  const def = await compiled({
    ...job, events: { GO: {}, MISS: {}, NO: {}, NEXT: {}, END: {} },
    states: {
      a: { on: { GO: { target: 'busy', raise: ['MISS', 'NO', 'NEXT'] } } },
      busy: { invoke, always: { target: 'ready', raise: ['END', 'NEXT'] } },
      ready: { always: { guard: false, target: 'a' }, on: {
        NO: { deny: true }, NEXT: { assign: { item: '$event.type' }, raise: ['NO'] }, END: { target: 'end' },
      } },
      end: { type: 'final' },
    },
  }, manifest);
  const result = step(def, initialize(def, {}).snapshot, event('GO'));
  const check = guard('ready:always:0', false);
  expect(result.trace).toEqual([
    take('a:on:GO:0'), exit('a'), enter('busy'), take('busy:always:0'), exit('busy'), enter('ready'),
    check, dequeue('MISS'), check, dequeue('NO'), deny('ready:on:NO:0'), check, dequeue('NEXT'), take('ready:on:NEXT:0'),
    check, dequeue('END'), take('ready:on:END:0'), exit('ready'), enter('end'),
  ]);
  expect(result.intents).toEqual([work(1, 'first'), stop(1)]);
  expect(result.snapshot).toMatchObject({ revision: 1, generation: 1, actors: [{ pending: [], status: 'done', context: { item: 'NEXT' } }] });
});

test('rechecks ancestor always after an internal action and checks revision only after settling', async () => {
  const busy = { invoke, always: { guard: false, target: 'busy' }, on: { EDIT: { assign: { item: 'second' } } } };
  const ready = { on: { FINISH: { target: '#end' } } };
  const def = await compiled({
    ...job, events: { GO: {}, EDIT: {}, FINISH: {} },
    states: {
      a: { always: { target: 'idle' } },
      idle: { on: { GO: { target: 'parent', raise: ['EDIT', 'FINISH'] } } },
      parent: {
        initial: 'busy', states: { busy, ready },
        always: {
          guard: { and: [{ stateIn: 'parent.busy' }, { eq: ['$context.item', 'second'] }] }, target: 'parent.ready',
        },
      },
      end: { type: 'final', id: 'end' },
    },
  }, manifest);
  const start = initialize(def, {});
  expect(start.trace).toEqual([enter('a'), take('a:always:0'), exit('a'), enter('idle')]);
  const checkChild = guard('parent.busy:always:0', false);
  const trace = [
    take('idle:on:GO:0'), exit('idle'), enter('parent'), enter('parent.busy'),
    checkChild, guard('parent:always:0', false), dequeue('EDIT'), take('parent.busy:on:EDIT:0'),
    checkChild, guard('parent:always:0', true), take('parent:always:0'), exit('parent.busy'), exit('parent'),
    enter('parent'), enter('parent.ready'), guard('parent:always:0', false), dequeue('FINISH'),
    take('parent.ready:on:FINISH:0'), exit('parent.ready'), exit('parent'), enter('end'),
  ];
  const result = step(def, start.snapshot, event('GO'));
  expect(result.trace).toEqual(trace);
  expect(result.intents).toEqual([work(1, 'first'), stop(1)]);
  const revision = Number.MAX_SAFE_INTEGER;
  const snapshot = freeze({ ...start.snapshot, revision });
  expect(step(def, snapshot, event('GO'))).toEqual({
    outcome: 'failed', error: 'overflow', snapshot, projection: { ...start.projection, revision }, intents: [], trace,
  });
});

test('nullable references fail at use, restoring consumed work or discarding a tentative stop', async () => {
  const def = await compiled(job, manifest);
  const { snapshot, projection } = freeze(initialize(def, {}));
  const result = step(def, snapshot, { kind: 'done', id: 'job', generation: 1, result: { next: null }, receipt: {} });
  expect(result).toEqual({
    outcome: 'failed', error: 'type', snapshot, projection, intents: [],
    trace: [take('a.inner.busy:onDone:0'), exit('a.inner.busy')],
  });
  const nullable = await compiled({
    ...job, contextSchema: { item: 'id?' }, states: { busy: { invoke, on: {
      SELF: { target: 'busy', assign: [{ item: 'updated' }, { item: null }] },
    } } }, initial: 'busy',
  }, manifest);
  const start = freeze(initialize(nullable, {}));
  expect(step(nullable, start.snapshot, event('SELF'))).toEqual({
    outcome: 'failed', error: 'type', snapshot: start.snapshot, projection: start.projection, intents: [],
    trace: [take('busy:on:SELF:0'), exit('busy'), enter('busy')],
  });
  const bad = await compiled({ ...job, contextSchema: { item: 'id?' }, context: { item: null } }, manifest);
  expect(initialize(bad, {})).toEqual({
    outcome: 'failed', error: 'type', snapshot: null, projection: null, intents: [],
    trace: [enter('a'), enter('a.inner'), enter('a.inner.busy')],
  });
});

test('safe counter boundaries: allocate on entry, increment revision only after settlement, roll back both', async () => {
  const def = await compiled(job, manifest);
  const { snapshot, projection } = initialize(def, {});
  const max = Number.MAX_SAFE_INTEGER;
  const before = roundTrip(snapshot);
  before.revision = max - 1;
  before.generation = max - 1;
  before.actors[0].pending[0].generation = max - 1;
  const last = step(def, freeze(before), event('SELF'));
  expect(last.snapshot.revision).toBe(max);
  expect(last.intents).toEqual([stop(max - 1), work(max, 'first')]);
  for (const atLimit of [last.snapshot, { ...snapshot, revision: max }]) {
    expect(step(def, freeze(atLimit), event('SELF'))).toEqual({
      outcome: 'failed', error: 'overflow', snapshot: atLimit, projection: { ...projection, revision: max }, intents: [],
      trace: last.trace,
    });
  }
});

test('100 takes plus dequeues are allowed; the 101st is not traced, but its guards are', async () => {
  const misses = Array(99).fill('MISS');
  const def = await compiled({
    ...base, events: { OK: {}, LONG: {}, LOOP: {}, MISS: {}, LAST: {} }, states: { a: { on: {
      OK: { raise: misses }, LONG: { raise: [...misses, 'MISS'] }, LOOP: { raise: [...misses.slice(1), 'LAST'] },
      LAST: { guard: true, target: 'a' },
    } } },
  });
  const { snapshot, projection } = initialize(def, {});
  const ok = step(def, snapshot, event('OK'));
  expect(ok.outcome).toBe('accepted');
  expect(ok.trace).toEqual([take('a:on:OK:0'), ...misses.map(dequeue)]);
  for (const type of ['LONG', 'LOOP']) {
    const tail = type === 'LONG' ? [dequeue('MISS')] : [dequeue('LAST'), guard('a:on:LAST:0', true)];
    expect(step(def, snapshot, event(type))).toEqual({
      outcome: 'failed', error: 'limit', snapshot, projection, intents: [],
      trace: [take(`a:on:${type}:0`), ...misses.slice(1).map(dequeue), ...tail],
    });
  }
});

test('a guarded initialization cycle publishes neither tentative invocations nor checkpoint', async () => {
  const def = await compiled({
    ...job, initial: 'busy', states: { busy: { invoke, always: { guard: true, target: 'busy' } } },
  }, manifest);
  const check = guard('busy:always:0', true);
  const cycle = [check, take('busy:always:0'), exit('busy'), enter('busy')];
  expect(initialize(def, {})).toEqual({
    outcome: 'failed', error: 'limit', snapshot: null, projection: null, intents: [],
    trace: [enter('busy'), ...Array(100).fill(cycle).flat(), check],
  });
});
