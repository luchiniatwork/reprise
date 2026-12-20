import { expect, test } from 'bun:test';
import { compile, initialize, PROFILE, step, TREE_LIMIT } from '../src/extended.ts';
import { compile as oldCompile } from '../src/compiler.ts';
import * as old from '../src/core.ts';
import order from '../examples/order.machine.json';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import conflict from './cases/tree-conflict.case.json';
import family from './cases/tree-children.case.json';
import clock from './cases/tree-clock.case.json';
import workers from './cases/tree-workers.case.json';

const copy = value => JSON.parse(JSON.stringify(value));
const event = (type, fields) => ({ kind: 'event', event: { type, ...fields } });
const advance = to => ({ kind: 'advance', to });
const deliver = (actor, recorded) => ({ kind: 'deliver', actor, recorded });
const send = (to, event, payload = {}) => [{ to, event, payload }];
const base = { format: 'statechart/2', id: 'Tree', version: '1', initial: 'a', states: { a: {} } };
const slot = { child: 'kid', input: {} };
const takes = decision => decision.trace.filter(item => item.kind === 'take').map(item => item.transition);

async function valid(machine, manifest) {
  const result = await compile(machine, manifest);
  expect(result.diagnostics).toBeUndefined();
  expect(result.definition.profile).toBe(PROFILE);
  return result.definition;
}

async function invalid(machine, code, path, manifest) {
  const result = await compile(machine, manifest);
  expect(result.definition).toBeUndefined();
  expect(result.diagnostics.map(({ code, path }) => ({ code, path }))).toContainEqual({ code, path: `/machine${path}` });
}

// Every focused positive turn is repeated from serialized graph, snapshot and ingress.
function run(definition, snapshot, input) {
  const result = step(definition, snapshot, input);
  expect(step(copy(definition), copy(snapshot), copy(input))).toStrictEqual(result);
  if (result.outcome !== 'accepted') {
    expect(result.snapshot).toStrictEqual(snapshot);
    expect(result.intents).toEqual([]);
  }
  return result;
}

test('profile selection is explicit, authored child changes pin the tree and mismatches never project', async () => {
  for (const [machine, manifest, input, command] of [
    [order, undefined, { customerId: 'C' }, event('PAYMENT_RECEIVED')],
    [booking, bindings, { showId: 'S', customerId: 'C' }, event('RESERVE', { seatId: 'A1' })],
  ]) {
    await invalid(machine, 'unsupported', '/format', manifest);
    const extended = { ...machine, format: 'statechart/2', recovery: { policies: machine.recovery?.policies ?? {} } };
    expect((await oldCompile(extended, manifest)).ok).toBe(false);
    const legacy = (await oldCompile(machine, manifest)).definition;
    const tree = await valid(extended, manifest);
    const single = old.initialize(legacy, input);
    const start = initialize(tree, input);
    expect(tree.fingerprint).not.toBe(legacy.fingerprint);
    expect(old.initialize(tree, input).outcome).toBe('invalid');
    expect(initialize(legacy, input).outcome).toBe('invalid');
    expect(step(tree, single.snapshot, command)).toMatchObject({ outcome: 'invalid', projection: null });
    expect(old.step(legacy, start.snapshot, command)).toMatchObject({ outcome: 'invalid', projection: null });
    expect(run(tree, start.snapshot, command).projection.value).toEqual([old.step(legacy, single.snapshot, command).projection.value]);
  }
  const machine = copy(family.machine.inline);
  const d = await valid(machine);
  machine.children.task.version = '2';
  const changed = await valid(machine);
  expect(changed.fingerprint).not.toBe(d.fingerprint);
  expect(changed.children.task.fingerprint).not.toBe(d.children.task.fingerprint);
  const snapshot = copy(initialize(d, {}).snapshot);
  snapshot.actors[1].fingerprint = changed.children.task.fingerprint;
  expect(run(d, snapshot, event('END'))).toMatchObject({ outcome: 'invalid', projection: null });
});

test('rejects incomplete regions, cross-region jumps, history on leaves and invalid timers/actions', async () => {
  const source = conflict.machine.inline;
  for (const [regions, code] of [[['a'], 'reference'], [['z', 'w'], 'reference'], [[], 'shape']]) {
    const machine = copy(source);
    machine.states.p.regions = regions;
    await invalid(machine, code, '/states/p/regions');
  }
  const crossed = copy(source);
  crossed.states.p.states.z.on.DEEP.target = 'a.x';
  await invalid(crossed, 'reference', '/states/p/states/z/on/DEEP/target');
  const leaf = copy(source);
  leaf.states.p.states.a = {};
  await invalid(leaf, 'shape', '/states/p/states/a');
  for (const [node, code, path] of [
    [{ always: { target: 'a', history: 'deep' } }, 'shape', 'always/history'],
    [{ after: [] }, 'shape', 'after'], [{ after: [{ delay: 1 }] }, 'shape', 'after/0'],
    [{ after: [{ delay: 0, target: 'a' }] }, 'type', 'after/0/delay'],
    [{ after: [{ delay: -1, target: 'a' }] }, 'type', 'after/0/delay'],
    [{ entry: { stop: 'missing' } }, 'reference', 'entry/stop'],
    [{ exit: {} }, 'shape', 'exit'], [{ entry: { run: 'code' } }, 'unsupported', 'entry/run'],
    [{ entry: { sendTo: send('$parent', 'E') } }, 'reference', 'entry/sendTo/0/to'],
  ]) await invalid({ ...base, states: { a: node } }, code, `/states/a/${path}`);
});

test('validate send payloads, child input, reserved slots, callbacks and child policies at compile time', async () => {
  const machine = { ...base, children: { kid: { ...base, input: { id: 'id' }, events: { E: { n: 'integer' } } } } };
  const invoke = { ...slot, input: { id: 'I' } };
  for (const [node, code, path] of [
    [{ invoke: slot }, 'type', 'invoke/input/id'],
    [{ invoke, entry: { stop: 'kid' } }, 'reference', 'entry/stop'],
    [{ invoke, exit: { spawn: invoke } }, 'reference', 'exit/spawn/child'],
    [{ invoke, entry: { sendTo: send('kid', 'E') } }, 'type', 'entry/sendTo/0/payload/n'],
    [{ entry: { sendTo: send('kid', 'E', { n: '$event.n' }) } }, 'reference', 'entry/sendTo/0/payload/n'],
    [{ entry: { sendTo: send('kid', 'NO') } }, 'reference', 'entry/sendTo/0/event'],
  ]) await invalid({ ...machine, states: { a: node } }, code, `/states/a/${path}`);
  const bad = copy(workers.machine.inline);
  delete bad.children.job.recovery;
  await invalid(bad, 'policy', '/children/job/recovery/policies/write', workers.bindings.inline);
  let calls = 0;
  const trap = () => { calls++; };
  await invalid({ ...base, children: { kid: { ...base, toJSON: trap } } }, 'shape', '/children/kid/toJSON');
  await invalid({ ...base, states: { a: { entry: { assign: { x: trap } } } } }, 'shape', '/states/a/entry/assign/x');
  const getter = Object.defineProperty({}, 'states', { get: trap, enumerable: true });
  await invalid({ ...base, children: { kid: getter } }, 'shape', '/children/kid/states');
  expect(calls).toBe(0);
});

const region = x => ({ initial: 'x', states: { x, y: {} } });
const parallel = (left, right, parent = {}) => ({
  ...base, events: { GO: {}, ALT: {} }, context: { n: 0 }, contextSchema: { n: 'integer' },
  states: { a: { type: 'parallel', regions: ['l', 'r'], states: { l: region(left), r: region(right) }, ...parent } },
});

test('ambiguous lifecycle, eventless, ancestor and spawn writes fail; disjoint triggers and exclusive exits are valid', async () => {
  const write = { assign: { n: 2 } };
  for (const source of [
    parallel({ entry: write }, { entry: write }),
    parallel({ exit: write }, { on: { GO: write } }),
    parallel({ always: { ...write, guard: false } }, { always: { ...write, guard: true } }),
    parallel({ on: { GO: write } }, {}, { on: { GO: write } }),
    { ...parallel({ on: { GO: { spawn: slot } } }, { on: { GO: { stop: 'kid' } } }), children: { kid: base } },
  ]) {
    const result = await compile(source);
    expect(result.ok).toBe(false);
    expect(result.diagnostics[0].message).toContain('Ambiguous parallel write');
  }
  await valid(parallel({ on: { GO: write } }, { on: { ALT: write } }));
  await valid(parallel({ on: { GO: { ...write, target: 'y' } } }, {}, { on: { GO: { ...write, target: 'a' } } }));
});

test('a deeper local winner suppresses an exiting ancestor, not other independent winners; a miss is cached', async () => {
  const machine = parallel({ on: { GO: { target: 'y' } } }, { on: { GO: { target: 'y' } } }, {
    on: { GO: { target: 'a', guard: true }, ALT: { target: 'a', guard: false } },
  });
  machine.states.a.regions.unshift('z');
  machine.states.a.states.z = region({});
  const d = await valid(machine);
  const { snapshot } = initialize(d, {});
  const result = run(d, snapshot, event('GO'));
  expect(takes(result)).toEqual(['a.l.x:on:GO:0', 'a.r.x:on:GO:0']);
  expect(result.projection.value).toEqual(['a.z.x', 'a.l.y', 'a.r.y']);
  expect(run(d, snapshot, event('ALT')).trace).toEqual([{ actor: 0, kind: 'guard', transition: 'a:on:ALT:0', pass: false }]);
});

test('deep parallel re-entry resumes each region, shallow defaults, explicit deep routes fill missing regions', async () => {
  const next = { on: { GO: { target: 'y' } } };
  const machine = parallel(next, next, { on: { ALT: { target: 'a', history: 'deep' }, OUT: { target: 'out' } } });
  machine.events = { ...machine.events, OUT: {}, BACK: {}, SHALLOW: {}, EXACT: {} };
  machine.states.out = { on: {
    BACK: { target: 'a', history: 'deep' }, SHALLOW: { target: 'a', history: 'shallow' }, EXACT: { target: 'a.r.y' },
  } };
  const d = await valid(machine);
  const both = run(d, initialize(d, {}).snapshot, event('GO'));
  const reentered = run(d, both.snapshot, event('ALT'));
  expect(reentered.projection.value).toEqual(['a.l.y', 'a.r.y']);
  expect(reentered.trace.filter(item => item.kind === 'exit').map(item => item.node)).toEqual(['a.l.y', 'a.r.y', 'a.l', 'a.r', 'a']);
  const away = run(d, both.snapshot, event('OUT')).snapshot;
  expect(run(d, away, event('BACK')).projection.value).toEqual(['a.l.y', 'a.r.y']);
  expect(run(d, away, event('SHALLOW')).projection.value).toEqual(['a.l.x', 'a.r.x']);
  expect(run(d, away, event('EXACT')).projection.value).toEqual(['a.l.x', 'a.r.y']);
});

test('eventless beats raises and invalidates stale completion; actions run exit → branch → entry', async () => {
  const d = await valid({ ...base, events: { MARK: {}, GO: {} },
    context: { x: 0, y: 0, z: 0 }, contextSchema: { x: 'integer', y: 'integer', z: 'integer' },
    states: {
      a: { initial: 'x', onDone: { target: 'wrong' }, states: {
        x: { on: { GO: { target: 'f', assign: { y: '$context.x' } } }, exit: { assign: { x: 1 } } },
        f: { type: 'final', entry: { raise: ['MARK'], assign: { z: '$context.y' } } },
      }, always: { guard: { stateIn: 'a.f' }, target: 'ok' } },
      ok: { on: { MARK: { target: 'done' } } }, wrong: {}, done: {},
    },
  });
  const result = run(d, initialize(d, {}).snapshot, event('GO'));
  expect(result.snapshot.actors[0].context).toEqual({ x: 1, y: 1, z: 1 });
  expect(takes(result)).toEqual(['a.x:on:GO:0', 'a:always:0', 'ok:on:MARK:0']);
  expect(result.trace.some(item => item.kind === 'complete')).toBe(false);
});

test('a region reopening during completion cancels the parallel completion; all must finish again', async () => {
  const machine = parallel({}, {}, { onDone: { target: 'done' } });
  machine.states.done = { type: 'final' };
  machine.states.a.states.l = { initial: 'f', states: {
    f: { type: 'final' }, open: { on: { GO: { target: 'f' } } },
  }, onDone: { target: '#again' } };
  machine.states.a.states.l.states.open.id = 'again';
  machine.states.a.states.r = { initial: 'f', states: { f: { type: 'final' } } };
  const d = await valid(machine);
  const result = initialize(d, {});
  expect(result.projection.value).toEqual(['a.l.open', 'a.r.f']);
  expect(result.trace.filter(item => item.kind === 'complete').map(item => item.node)).toEqual(['a.l', 'a.r']);
  expect(run(d, result.snapshot, event('GO')).projection.status).toBe('active');
});

test('tree capacity includes root and queued children; one extra allocation rolls the whole decision back', async () => {
  expect(TREE_LIMIT).toBe(32);
  const machine = { ...base, events: { FILL: {}, MORE: {} }, children: {}, states: {
    a: { on: { FILL: { target: 'p' } } }, p: { type: 'parallel', regions: [], states: {} },
  } };
  for (let i = 1; i < TREE_LIMIT; i++) {
    const child = `kid${i}`;
    machine.children[child] = base;
    machine.states.p.regions.push(child);
    machine.states.p.states[child] = region({ entry: { spawn: { child, input: {} } } });
  }
  machine.children.kid = base;
  machine.states.p.on = { MORE: { spawn: slot } };
  const d = await valid(machine);
  const full = run(d, initialize(d, {}).snapshot, event('FILL'));
  expect(full.snapshot.actors).toHaveLength(TREE_LIMIT);
  expect(run(d, full.snapshot, event('MORE'))).toMatchObject({ outcome: 'failed', error: 'limit' });
  machine.states.p.entry = { spawn: slot };
  const crowded = await valid(machine);
  expect(run(crowded, initialize(crowded, {}).snapshot, event('FILL'))).toMatchObject({ outcome: 'failed', error: 'limit' });
});

test('time and child ingress are exact; unsupported envelopes cannot sneak in an advance or timer cancellation', async () => {
  const d = await valid(clock.machine.inline);
  const start = initialize(d, {});
  for (const invalid of [advance(-1), advance(1.5), advance('1'), advance(2 ** 53), { ...advance(1), extra: true },
    { ...event('BUY'), time: 5 }, { kind: 'fire', occurrence: 1 }, { kind: 'cancel', occurrence: 1 },
    deliver(0, event('BUY')), deliver('1', event('BUY')), deliver(-1, event('BUY'))]) {
    expect(run(d, start.snapshot, invalid).outcome).toBe('invalid');
  }
  expect(run(d, start.snapshot, advance(0)).snapshot.revision).toBe(1);
  const familyDef = await valid(family.machine.inline);
  const active = initialize(familyDef, {}).snapshot;
  expect(run(familyDef, active, deliver(1, advance(1))).outcome).toBe('invalid');
  expect(run(familyDef, active, deliver(1, event('QUIT'))).projection.value).toEqual(['rest']);
});

test('mail captures incarnations, not slots; stopped senders, recipients and finishes cannot reach replacements', async () => {
  const source = copy(family.machine.inline);
  source.events.SWAP = {};
  source.states.active.on.SWAP = { sendTo: send('task', 'QUIT'), raise: ['AGAIN'] };
  const d = await valid(source);
  const replaced = run(d, initialize(d, {}).snapshot, event('SWAP'));
  expect(replaced.trace).toContainEqual({ kind: 'drop', actor: 1 });
  expect(replaced.snapshot.actors[2].value).toEqual(['a']);
  expect(replaced.snapshot.actors[0].context.seen).toBe(false);
  // A child sends twice before finish; its first message re-enters the owner.
  source.children.task.states.b.entry.sendTo = [...send('$parent', 'AGAIN'), ...send('$parent', 'REPORT')];
  const swap = await valid(source);
  const result = run(swap, initialize(swap, {}).snapshot, event('END'));
  expect(result.trace.filter(item => item.kind === 'drop').map(item => item.actor)).toEqual([0, 1]);
  expect(result.snapshot.actors[0].context.seen).toBe(false);
  expect(result.projection.value).toEqual(['active']);
});

test('message ping-pong, tentative worker intents and time all roll back at the shared budget', async () => {
  const source = copy(workers.machine.inline);
  const job = source.children.job;
  source.events.LOOP = {};
  source.states.run.on.LOOP = { target: 'run', raise: ['PING'] };
  source.events.PING = {};
  source.states.run.on.PING = { sendTo: send('job', 'PONG') };
  job.events = { PONG: {} };
  job.states.busy.on = { PONG: { sendTo: send('$parent', 'PING') } };
  source.states.run.after = [{ delay: 2, raise: ['LOOP'] }];
  const d = await valid(source, workers.bindings.inline);
  const start = initialize(d, {});
  for (const cause of [event('LOOP'), advance(2)]) {
    const result = run(d, start.snapshot, cause);
    expect(result).toMatchObject({ outcome: 'failed', error: 'limit', projection: start.projection });
    expect(result.trace.filter(item => ['take', 'dequeue', 'start', 'message', 'fire'].includes(item.kind))).toHaveLength(100);
    expect(result.trace.some(item => item.kind === 'message' && item.actor === 2)).toBe(true);
    expect(result.snapshot.actors[1].pending[0].generation).toBe(1);
  }
});

test('time leaps visit intermediate deadlines, settling child messages before the next equal deadline', async () => {
  const d = await valid({ ...base, children: { kid: {
    ...base, events: { RESTART: {} }, states: { a: {
      on: { RESTART: { target: 'a' } }, after: [{ delay: 2, target: 'f' }],
    }, f: { type: 'final' } },
  } }, states: { a: { invoke: { ...slot, onDone: { target: 'finished' } },
    after: [{ delay: 2, sendTo: send('kid', 'RESTART') }, { delay: 5, target: 'wrong' }] }, finished: {}, wrong: {} } });
  const start = initialize(d, {});
  const result = run(d, start.snapshot, advance(10));
  expect(result.projection.value).toEqual(['finished']);
  expect(result.snapshot).toMatchObject({ time: 10, revision: 1, occurrence: 4, timers: [], mail: [] });
  expect(result.trace.filter(t => t.kind === 'fire').map(t => [t.occurrence, t.deadline])).toEqual([[1, 2], [4, 4]]);
  expect(result.trace.filter(t => t.kind === 'cancel').map(t => t.occurrence)).toEqual([3, 2]);
  const middle = run(d, start.snapshot, advance(3));
  expect(middle.snapshot.timers.map(t => t.deadline)).toEqual([4, 5]);
  expect(run(d, middle.snapshot, advance(10)).projection.value).toEqual(result.projection.value);
});

test('parallel pending workers correlate independently even with reordered replies and an old receipt', async () => {
  const source = parallel({}, {});
  const worker = workers.machine.inline.children.job.states.busy.invoke;
  const policies = {};
  for (const id of ['l', 'r']) {
    source.states.a.states[id].states.x.invoke = {
      ...worker, id, input: { key: id }, onDone: { target: 'y' }, onError: { target: 'x' },
    };
    policies[id] = { mode: 'boundary', reason: 'test' };
  }
  source.recovery = { policies };
  const d = await valid(source, workers.bindings.inline);
  const start = initialize(d, {});
  expect(start.intents.map(intent => [intent.actor, intent.id, intent.generation])).toEqual([[0, 'l', 1], [0, 'r', 2]]);
  const done = (id, generation) => ({ kind: 'done', id, generation, result: {}, receipt: { ref: 'R' } });
  const left = done('l', 1), right = done('r', 2);
  expect(run(d, start.snapshot, done('l', 2)).outcome).toBe('stale');
  for (const [first, second] of [[left, right], [right, left]]) {
    const mid = run(d, start.snapshot, first);
    expect(mid.intents).toEqual([]);
    expect(mid.snapshot.actors[0].pending.map(p => p.id)).toEqual([second.id]);
    expect(run(d, mid.snapshot, first).outcome).toBe('stale');
    expect(run(d, mid.snapshot, second).projection.value).toEqual(['a.l.y', 'a.r.y']);
  }
});

test('immutable decisions are detached; nested actor stop cancels timers and requests stops, never reversals', async () => {
  const inner = copy(workers.machine.inline);
  inner.children.job.states.busy.after = [{ delay: 5, target: 'done' }];
  const d = await valid({ ...base, children: { kid: inner }, events: { END: {} }, states: {
    a: { entry: { spawn: slot }, on: { END: { target: 'end' } } }, end: { type: 'final' },
  } }, workers.bindings.inline);
  const start = initialize(d, {});
  expect(start.snapshot.actors.map(a => [a.parent, a.incarnation])).toEqual([[null, 0], [0, 1], [1, 2]]);
  expect(start.snapshot.timers[0].actor).toBe(2);
  expect(start.projection).toEqual({ machine: 'Tree', version: '1', status: 'active', value: ['a'], revision: 0, paths: ['a'], tags: [], view: {} });
  const checkpoint = copy(start.snapshot);
  const end = run(d, checkpoint, event('END'));
  expect(end.snapshot.timers).toEqual([]);
  expect(end.snapshot.actors).toHaveLength(1);
  expect(end.intents).toEqual([{ kind: 'stop', actor: 2, id: 'write', generation: 1 }]);
  expect(run(d, end.snapshot, advance(5)).trace).toEqual([]);
  const stale = run(d, checkpoint, deliver(42, event('END')));
  const frozen = value => {
    if (!value || typeof value !== 'object') return;
    expect(Object.isFrozen(value)).toBe(true);
    Object.values(value).forEach(frozen);
  };
  for (const decision of [start, end, stale]) frozen(decision);
  expect(Object.isFrozen(checkpoint.actors[0])).toBe(false);
  expect(Object.isFrozen(d.context)).toBe(false);
  checkpoint.actors[0].value[0] = 'edited';
  expect(stale.snapshot.actors[0].value).toEqual(['a']);
});

test('type failure inside child and overflow of any counter or deadline restore the checkpoint', async () => {
  const source = copy(workers.machine.inline);
  source.states.run.after = [{ delay: 1, target: 'run' }];
  const job = source.children.job;
  job.context = { required: 1, nullable: null };
  job.contextSchema = { required: 'integer', nullable: 'integer?' };
  job.states.done.entry = { assign: { required: '$context.nullable' } };
  const d = await valid(source, workers.bindings.inline);
  const start = initialize(d, {});
  const cause = deliver(1, { kind: 'done', id: 'write', generation: 1, result: {}, receipt: { ref: 'R' } });
  expect(run(d, start.snapshot, cause)).toMatchObject({ outcome: 'failed', error: 'type' });
  const max = Number.MAX_SAFE_INTEGER;
  for (const key of ['revision', 'incarnation', 'generation', 'occurrence']) {
    const seed = { ...start.snapshot, [key]: max };
    expect(run(d, seed, event('RESET'))).toMatchObject({ outcome: 'failed', error: 'overflow' });
  }
  const late = { ...start.snapshot, time: max - 1, timers: [{ ...start.snapshot.timers[0], deadline: max }] };
  expect(run(d, late, advance(max))).toMatchObject({ outcome: 'failed', error: 'overflow' });
});
