import { expect, test } from 'bun:test';
import { createActor, Divergence, importJournal } from '../src/runtime.ts';
import { initialize, step } from '../src/core.ts';
import { readCases, readSource } from './case-files.mjs';
import { bookingHistory, orderHistory, reserve } from '../examples/local.mjs';
import machine from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import booking from './cases/booking-admission.case.json';

const copy = value => JSON.parse(JSON.stringify(value));
const options = { timeline: 'booking/b42', machine, bindings, input: booking.turns[0].input };
const a1 = booking.turns[1].input.event;
const success = { kind: 'done', result: { reservationId: 'R7' }, receipt: { reservationId: 'R7' } };
const refused = { kind: 'error', error: { code: 'REFUSED' } };
const search = { maxDepth: 4, maxStates: 12, maxSteps: 36 };
const command = (type, fields) => ({ recorded: { kind: 'event', event: { type, ...fields } } });

test('every portable turn survives recording, JSON import and full replay', async () => {
  for (const { path, fixture } of readCases()) {
    if (!fixture.turns) continue;
    const machine = readSource(fixture.machine);
    const sources = fixture.bindings ? { bindings: readSource(fixture.bindings) } : {};
    const actor = await createActor({ timeline: path, machine, ...sources, input: fixture.turns[0].input });
    const { definition, entries: [start] } = actor.inspect();
    const requests = new Map();
    let state;
    for (const [position, { input }] of fixture.turns.entries()) {
      const expected = position ? step(definition, state, input) : initialize(definition, input);
      const reply = input.kind === 'deliver' ? input.recorded : input;
      const address = input.kind === 'deliver' ? input.actor : 0;
      const cause = { timeline: path, recorded: input };
      if (['done', 'error', 'unknown'].includes(reply.kind)) {
        // Some negative cases name a nonexistent generation. Never borrow another request for it.
        cause.worker = requests.get(`${address}:${reply.id}:${reply.generation}`) ?? { src: 'missing@1', request: {} };
      }
      const entry = position ? actor.record(cause) : start;
      expect(entry.decision, `${path} turn ${position}`).toStrictEqual(expected);
      for (const intent of entry.decision.intents) {
        if (intent.kind === 'invoke') requests.set(`${intent.actor}:${intent.id}:${intent.generation}`,
          { src: intent.src, request: intent.request });
      }
      state = expected.snapshot;
    }
    const restored = await importJournal(copy(await actor.export()));
    expect(restored.replay().entries, path).toStrictEqual(actor.inspect().entries);
  }
});

test('the original A1 recording matches every core output, receipt and genesis/checkpoint fold', async () => {
  const actor = await bookingHistory();
  const { definition, entries } = actor.inspect();
  expect(definition.fingerprint).toBe(booking.compile.checks['/fingerprint']);
  expect(entries).toHaveLength(5);
  let state;
  for (const [i, { input }] of booking.turns.slice(0, 5).entries()) {
    const expected = i ? step(definition, state, input) : initialize(definition, input);
    state = expected.snapshot;
    expect(entries[i]).toMatchObject({ position: i, revision: i, timeline: 'booking/b42' });
    expect(i ? entries[i].cause.recorded : entries[i].cause.input).toStrictEqual(input);
    expect(entries[i].decision).toStrictEqual(expected);
  }
  expect(actor.at(1).pending[0]).toMatchObject({ timeline: actor.timeline, actor: 0, id: 'reserve', generation: 1,
    request: { seatId: 'A1', showId: 'S9' } });
  expect(actor.at(3).pending[0]).toMatchObject({ id: 'notice', generation: 2, request: { reservationId: 'R7' } });
  expect(actor.getSnapshot()).toMatchObject({ revision: 4, value: ['confirmed'], view: { seatId: 'A1' } });
  const saved = copy(await actor.export());
  const fresh = await importJournal(saved);
  expect(await fresh.export()).toStrictEqual(saved);
  expect(fresh.replay()).toStrictEqual({ entries, checkpoint: actor.at(4) });
  for (const from of [0, 1, 2, 3, 4]) {
    for (let to = from; to <= 4; to++) {
      expect(fresh.replay({ from: copy(actor.at(from)), to })).toStrictEqual({
        entries: entries.slice(from + 1, to + 1), checkpoint: actor.at(to),
      });
    }
  }
});

test('fork 0, pending inventory and nested branches never borrow receipts or mutate source evidence', async () => {
  const actor = await bookingHistory();
  const before = await actor.export();
  let calls = 0;
  actor.subscribe(() => calls++);
  const sandbox = actor.fork(0, 'test-A2');
  expect(sandbox.sandbox).toBe(true);
  expect(sandbox.inspect().entries).toHaveLength(1);
  expect(() => actor.fork(0, 'test-A2')).toThrow('already used');
  expect(() => sandbox.fork(0, actor.timeline)).toThrow('already used');
  sandbox.send({ type: 'RESERVE', seatId: 'A2' });
  const old = actor.at(1).pending[0], fresh = sandbox.at(1).pending[0];
  expect(fresh).toMatchObject({ timeline: 'test-A2', generation: 1, id: old.id, request: { seatId: 'A2' } });
  for (const reference of [old, { ...old, timeline: 'test-A2' }, { ...fresh, src: 'another@1' }]) {
    expect(sandbox.resolve(reference, success)).toMatchObject({ revision: 1, decision: { outcome: 'stale', intents: [] } });
  }
  expect(sandbox.record({ timeline: sandbox.timeline, recorded: booking.turns[2].input }).decision.outcome).toBe('invalid');
  expect(sandbox.at(1).pending).toStrictEqual([fresh]);
  const fake = { reservationId: 'fake-R' };
  sandbox.resolve(fresh, { kind: 'done', result: fake, receipt: fake });
  sandbox.send({ type: 'CONFIRM' });
  sandbox.resolve(sandbox.at(3).pending[0], { kind: 'done', result: {}, receipt: { messageId: 'fake-M' } });
  expect(sandbox.getSnapshot()).toMatchObject({ value: ['confirmed'], view: { seatId: 'A2' } });
  expect((await importJournal(await sandbox.export())).replay().entries).toStrictEqual(sandbox.inspect().entries);

  const pending = actor.fork(1, 'before-confirmation');
  expect(pending.resolve(old, success).decision.outcome).toBe('stale');
  pending.resolve(pending.at(1).pending[0], refused);
  reserve(pending, 'A2', 'test-R', 'test-M');
  expect(pending.at(3).pending[0].generation).toBe(2);
  expect(pending.getSnapshot()).toMatchObject({ revision: 6, view: { seatId: 'A2' } });
  const nested = pending.fork(3, 'nested');
  expect(nested.inspect().lineage).toEqual([
    { timeline: actor.timeline, after: -1 }, { timeline: pending.timeline, after: 1 }, { timeline: 'nested', after: 4 },
  ]);
  nested.resolve(nested.at(3).pending[0], refused);
  expect((await importJournal(await nested.export())).replay().entries).toEqual(nested.inspect().entries);
  expect(nested.fork(0, 'earlier').inspect().lineage).toHaveLength(2);
  expect(calls).toBe(0);
  expect(await actor.export()).toStrictEqual(before);
});

test('unknown, stale, error, malformed, unhandled and trailing attempts have positions but no spurious revisions', async () => {
  const actor = await createActor(options);
  actor.send({ type: 'CONFIRM' });
  actor.send(a1);
  const work = actor.at(1).pending[0];
  actor.send(booking.turns[2].input); // public send cannot choose a trusted envelope
  actor.advance(-1); // invalid absolute tick
  actor.resolve(work, { kind: 'unknown' });
  actor.resolve(work, { ...success, receipt: {} });
  expect(actor.at(1).pending).toStrictEqual([work]);
  actor.resolve(work, refused);
  actor.resolve(work, success);
  const expected = ['accepted', 'unhandled', 'accepted', 'invalid', 'invalid', 'unknown', 'invalid', 'accepted', 'stale'];
  const { entries } = actor.inspect();
  expect(entries.map(e => e.decision.outcome)).toEqual(expected);
  expect(entries.map(e => e.position)).toEqual(expected.map((_, i) => i));
  expect(entries.map(e => e.revision)).toEqual([0, 0, 1, 1, 1, 1, 1, 2, 2]);
  expect(entries[7].cause.recorded).toEqual({ ...refused, id: 'reserve', generation: 1 });
  expect(actor.at(2).position).toBe(7);
  expect(actor.replay({ to: 2 }).entries).toEqual(entries.slice(0, 8));
  expect(actor.replay({ from: actor.at(1) }).entries).toEqual(entries.slice(3));
  expect((await importJournal(await actor.export())).replay()).toStrictEqual({ entries, checkpoint: actor.at(2) });
  const bad = await createActor({ ...options, input: {} });
  expect(bad.getSnapshot()).toBeNull();
  expect((await importJournal(await bad.export())).replay()).toMatchObject({
    checkpoint: null, entries: [{ position: 0, revision: null, decision: { outcome: 'invalid' } }],
  });
  expect(() => bad.send(a1)).toThrow('Initialization');
  expect(() => bad.at(0)).toThrow('Unavailable');
  expect(() => bad.fork(0, 'never')).toThrow('Unavailable');
});

test('snapshots, arguments, observers, exports, errors and returned decisions cannot alter a settled boundary', async () => {
  const source = copy(options);
  const creating = createActor(source);
  source.machine.id = 'changed';
  source.input.showId = 'changed';
  source.bindings.workers = {};
  const actor = await creating;
  const seen = [], reentry = [];
  const off = actor.subscribe(snapshot => {
    snapshot.view.seatId = 'Z';
    snapshot.tags.length = 0;
    try { actor.send({ type: 'CONFIRM' }); } catch (error) { reentry.push(error.message); }
    throw new Error('observer failure');
  });
  const off2 = actor.subscribe(snapshot => seen.push([snapshot, actor.inspect().entries.length]));
  const event = copy(a1);
  const entry = actor.send(event);
  event.seatId = 'changed';
  entry.decision.snapshot.actors[0].context.seatId = 'changed';
  entry.cause.recorded.event.seatId = 'changed';
  entry.decision.intents[0].request.seatId = 'changed';
  actor.send({ type: 'CONFIRM' });
  actor.inspect().definition.graph.nodes.length = 0;
  actor.inspect().entries.length = 0;
  actor.getSnapshot().view.seatId = 'changed';
  actor.replay().entries[1].decision.snapshot.actors[0].pending[0].request.seatId = 'changed';
  const from = actor.at(1);
  from.decision.snapshot.actors[0].pending[0].request.seatId = 'changed';
  let mismatch;
  try { actor.replay({ from }); } catch (error) { mismatch = error; }
  expect(mismatch).toBeInstanceOf(Divergence);
  mismatch.cause.recorded.event.seatId = 'changed';
  off(); off2();
  const exporting = actor.export();
  actor.resolve(actor.at(1).pending[0], success);
  const old = await exporting;
  const importing = importJournal(old);
  old.entries[0].decision.snapshot.actors[0].input.showId = 'changed';
  const restored = await importing;
  expect(restored.getSnapshot()).toEqual(seen[0][0]);
  expect(seen).toHaveLength(1);
  expect(seen[0][1]).toBe(2);
  expect(seen[0][0]).toMatchObject({ machine: 'booking', tags: ['busy'], view: { seatId: 'A1', showId: 'S9' } });
  expect(reentry).toEqual(['Reentrant writes are not allowed']);
  expect(restored.at(1).pending[0].request.seatId).toBe('A1');
  expect(actor.inspect().entries[1].cause.recorded.event).toEqual(a1);
  expect(actor.getSnapshot().value).toEqual(['reserved']);
});

test('first divergence reports differing private state, ordered intent, trace, input and receipt-only edits', async () => {
  const saved = await (await bookingHistory()).export();
  const corrupt = async (position, update) => {
    const data = copy(saved);
    update(data.entries[position]);
    data.entries[4].decision.snapshot.actors[0].status = 'bad'; // must not mask the first defect
    let error;
    try { await importJournal(data); } catch (caught) { error = caught; }
    expect(error).toBeInstanceOf(Divergence);
    expect(error.position).toBe(position);
    expect(error.cause).toStrictEqual(data.entries[position].cause);
    expect(error.recorded).not.toEqual(error.computed);
    return error;
  };
  expect(await corrupt(1, e => { e.decision.snapshot.generation = 8; })).toMatchObject({
    path: '/decision/snapshot/generation', recorded: 8, computed: 1,
  });
  expect(await corrupt(1, e => { e.decision.intents[0].request.seatId = 'Z'; })).toMatchObject({
    path: '/decision/intents/0/request/seatId', recorded: 'Z', computed: 'A1',
  });
  expect((await corrupt(3, e => e.decision.trace.reverse())).path).toContain('/decision/trace/');
  expect((await corrupt(1, e => { e.cause.recorded.event.seatId = 'A2'; })).computed).toBe('A2');
  expect((await corrupt(2, e => { e.cause.recorded.receipt.reservationId = 'edited'; })).path).toBe('/causeDigest');
  expect((await corrupt(0, e => { e.cause.input.customerId = 'X'; })).position).toBe(0);
});

test('unsupported, redacted, incomplete, substituted and incompatible histories fail closed', async () => {
  const actor = await bookingHistory();
  const saved = await actor.export();
  for (const edit of [
    a => { a.format = 'reprise-local/2'; }, a => { a.machine.format = 'statechart/2'; },
    a => { a.machine.version = '2'; }, a => { a.definition.profile = 'reprise-core/2'; },
    a => { a.bindings.workers['inventory.reserve@1'].receipt = {}; },
    a => { a.definition.graph.transitions[0].target = 'draft'; }, a => { a.definition.recovery.order.reverse(); },
    a => { a.entries.splice(2, 1); }, a => { a.entries.pop(); }, a => { a.entries.pop(); a.causes.pop(); },
    a => { a.entries[1].cause = null; }, a => { a.entries[2].cause = { redacted: true }; },
    a => { a.entries[2].cause.recorded = { kind: 'migrate' }; }, a => { a.entries[0].decision.snapshot = null; },
    a => { a.entries[0].timeline = 'changed'; }, a => { a.lineage.push({ timeline: 'new', after: 4 }); },
    a => { a.entries[0].extra = 'unsupported'; }, a => { delete a.causes; }, a => { a.seal = 'edited'; },
  ]) {
    const data = copy(saved);
    edit(data);
    await expect(importJournal(data)).rejects.toThrow();
  }
  for (const r of [-1, 1.5, 5, '1', null, undefined]) expect(() => actor.at(r)).toThrow('Unavailable');
  expect(() => actor.replay({ to: 9 })).toThrow('Unavailable');
  expect(() => actor.replay({ from: actor.at(2), to: 1 })).toThrow('Reversed');
  expect(() => actor.replay({ from: actor.fork(1, 'other').at(1) })).toThrow(Divergence);
  expect(() => actor.replay({ skip: 2 })).toThrow('Unsupported');
  expect(() => actor.replay(null)).toThrow('Invalid replay interval');
  expect(await actor.export()).toStrictEqual(saved);
});

test('no serialization hooks, accessor reads or arbitrary callbacks at data boundaries', async () => {
  const actor = await createActor(options);
  let calls = 0;
  const trap = () => { calls++; };
  const accessor = Object.defineProperty({}, 'type', { enumerable: true, get: trap });
  for (const value of [accessor, { toJSON: trap }, { helper: trap }, [undefined], NaN, 2 ** 53, 1.1]) {
    expect(() => actor.send(value)).toThrow();
    await expect(importJournal(value)).rejects.toThrow();
  }
  await expect(createActor({ ...options, adapters: { inventory: trap } })).rejects.toThrow();
  await expect(createActor({ ...options, machine: { ...machine, states: { draft: { entry: trap } } } })).rejects.toThrow();
  expect(() => actor.explore({ ...search, samples: [trap] })).toThrow();
  expect(actor.inspect().entries).toHaveLength(1);
  expect(calls).toBe(0);
});

test('Order paths use exact public fields, shortest evidence and the same interpreter', async () => {
  const actor = await orderHistory();
  expect(actor.at(1).decision.projection).toMatchObject({ machine: 'Order', version: '2', paths: ['open', 'open.readyToShip'],
    tags: ['open'], view: { customerId: 'C7' } });
  expect((await importJournal(await actor.export())).replay().checkpoint.decision.projection.value).toEqual(['shipped']);
  const start = actor.fork(0, 'order-branches');
  const samples = ['PAYMENT_RECEIVED', 'DISPATCHED', 'CANCEL'].map(type => command(type));
  const result = start.explore({ ...search, samples });
  expect(result.nodes.map(n => [n.decision.projection.value[0], n.path])).toEqual([
    ['open.awaitingPayment', []], ['open.readyToShip', [0]], ['cancelled', [2]], ['shipped', [0, 1]], ['cancelled', [0, 2]],
  ]);
  // Both cancellations project the same leaf but remember different children of open.
  expect(result.edges.find(e => e.from === 1 && e.sample === 2).to).toBe(4);
  expect(result.nodes[2].decision.snapshot.actors[0].history.open).toEqual(['open.awaitingPayment']);
  expect(result.nodes[4].decision.snapshot.actors[0].history.open).toEqual(['open.readyToShip']);
  expect(result.edges[1].decision.outcome).toBe('unhandled');
  expect(result.limits).toEqual([]);
  for (const [i, node] of result.nodes.entries()) {
    const fork = start.fork(0, `path-${i}`);
    for (const index of node.path) fork.send(samples[index].recorded.event);
    expect(fork.at(node.path.length).decision).toStrictEqual(node.decision);
  }
  result.nodes[0].decision.snapshot.actors[0].context.extra = true;
  expect(start.at(0).decision.snapshot.actors[0].context).toEqual({});
  expect(start.getSnapshot().revision).toBe(0);
  expect(actor.getSnapshot().value).toEqual(['shipped']);
});

test('exploration varies payloads and request-bound outcomes, caps demand and rejects unbounded options', async () => {
  const actor = await createActor(options);
  const samples = [command('RESERVE', { seatId: 'A1' }), command('RESERVE', { seatId: 'A2' }), {
    recorded: booking.turns[2].input, worker: { src: 'inventory.reserve@1', request: { showId: 'S9', seatId: 'A1' } },
  }];
  const result = actor.explore({ ...search, samples });
  expect(result.nodes.map(n => n.path)).toEqual([[], [0], [1], [0, 2]]);
  expect(result.edges.find(e => e.from === 2 && e.sample === 2).decision.outcome).toBe('stale');
  for (const [field, n] of [['maxStates', 1], ['maxSteps', 0], ['maxDepth', 1]]) {
    const bounded = actor.explore({ ...search, samples, [field]: n });
    expect(bounded.limits).toEqual([field]);
    if (field === 'maxSteps') expect(bounded.edges).toHaveLength(0);
    if (field === 'maxStates') expect(bounded.nodes).toHaveLength(1);
    if (field === 'maxDepth') expect(bounded.nodes.map(node => node.path)).toEqual([[], [0], [1]]);
  }
  for (const bounds of [{ maxSteps: -1 }, { maxDepth: 1.5 }, { maxStates: 0 }, { maxSteps: 2 ** 53 },
    { maxSteps: '4' }, { samples: [{ ...samples[0], timeline: 'old' }] }]) {
    expect(() => actor.explore({ ...search, samples, ...bounds })).toThrow();
  }
  expect(() => actor.explore({ samples })).toThrow();
});
