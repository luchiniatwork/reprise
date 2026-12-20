import { expect, test } from 'bun:test';
import { createActor, Divergence, importJournal } from '../src/runtime.ts';
import { bookingHistory, reserve } from '../examples/local.mjs';
import workers from './cases/tree-workers.case.json';
import family from './cases/tree-children.case.json';
import clock from './cases/tree-clock.case.json';
import budget from './cases/tree-budget.case.json';

const copy = value => JSON.parse(JSON.stringify(value));
const done = { kind: 'done', result: {}, receipt: { ref: 'manual' } };
const command = type => ({ recorded: { kind: 'event', event: { type } } });
const advance = to => ({ recorded: { kind: 'advance', to } });
const bounds = { maxDepth: 2, maxStates: 40, maxSteps: 100 };

function timedWorker() {
  const machine = copy(workers.machine.inline);
  machine.states.run.after = [{ delay: 5, target: 'run' }];
  return createActor({ timeline: 'original', input: {}, machine, bindings: workers.bindings.inline });
}

test('a pending checkpoint rebinds private lifetimes, without rescheduling or firing a cancelled timer', async () => {
  const original = await timedWorker();
  original.advance(1);
  original.send({ type: 'RESET' });
  const initial = original.at(2);
  expect(initial.decision.snapshot).toMatchObject({ time: 1, incarnation: 2, generation: 2, occurrence: 2,
    timers: [{ occurrence: 2, deadline: 6 }], mail: [] });
  expect(initial.pending[0]).toMatchObject({ actor: 2, generation: 2, id: 'write' });
  const before = await original.export();
  const loaded = await importJournal(copy(before));
  expect(loaded.replay({ from: initial })).toEqual({ entries: [], checkpoint: initial });
  const branch = loaded.fork(2, 'private');
  const point = branch.at(2);
  expect(point.decision).toStrictEqual(initial.decision);
  expect(point.pending).toEqual([{ ...initial.pending[0], timeline: 'private' }]);
  expect(branch.resolve(initial.pending[0], done).decision.outcome).toBe('stale');
  expect(branch.advance(5).decision.trace).toEqual([]);
  const fired = branch.advance(6);
  expect(fired.decision.trace.filter(t => t.kind === 'fire').map(t => t.occurrence)).toEqual([2]);
  expect(fired.decision.intents.map(i => [i.kind, i.actor, i.generation])).toEqual([['stop', 2, 2], ['invoke', 3, 3]]);
  expect(fired.decision.snapshot).toMatchObject({ time: 6, generation: 3, occurrence: 3, incarnation: 3,
    timers: [{ deadline: 11, occurrence: 3 }] });
  const pending = branch.at(4).pending[0];
  for (const stale of [point.pending[0], { ...pending, actor: 2 }, { ...pending, generation: 2 }, { ...pending, id: 'old' }]) {
    expect(branch.resolve(stale, done)).toMatchObject({ revision: 4, decision: { outcome: 'stale' } });
  }
  expect(branch.resolve(pending, { kind: 'unknown' })).toMatchObject({ revision: 4, decision: { outcome: 'unknown' } });
  const result = branch.resolve(pending, done);
  expect(result.cause).toEqual({ timeline: 'private', worker: { src: 'work@1', request: { key: 'K' } },
    recorded: { kind: 'deliver', actor: 3, recorded: { ...done, id: 'write', generation: 3 } } });
  expect(result.decision.projection.status).toBe('done');
  expect(result.decision.snapshot.actors).toHaveLength(1);
  expect(result.decision.snapshot.timers).toEqual([]);
  expect(branch.advance(20).decision.trace).toEqual([]);
  const restored = await importJournal(copy(await branch.export()));
  const { entries } = branch.inspect();
  expect(restored.sandbox).toBe(true);
  expect(restored.replay().entries).toStrictEqual(entries);
  expect(restored.replay({ from: point }).entries).toStrictEqual(entries.slice(3));
  expect(restored.replay({ from: restored.at(4) }).checkpoint).toEqual(branch.at(6));
  expect(await original.export()).toStrictEqual(before);
  expect(await loaded.export()).toStrictEqual(before);
});

test('only externally delivered events enter history; child messages and finishes stay inside a decision', async () => {
  const actor = await createActor({ machine: family.machine.inline, timeline: 'parent', input: {} });
  actor.send({ type: 'AGAIN' });
  const branch = actor.fork(1, 'sandbox');
  const deliver = (timeline, actor) => branch.record({ timeline, recorded: { kind: 'deliver', actor,
    recorded: { kind: 'event', event: { type: 'QUIT' } } } });
  expect(deliver('parent', 3).decision.outcome).toBe('stale');
  expect(deliver('sandbox', 1).decision.outcome).toBe('stale');
  const quit = deliver('sandbox', 3);
  expect(quit.decision.snapshot.actors.map(a => [a.incarnation, a.owner])).toEqual([[0, null], [2, null]]);
  expect(quit.decision.snapshot.actors[0].context).toEqual({ seen: true });
  expect(quit.decision.trace.map(t => t.kind)).toContain('message');
  expect(quit.decision.trace.map(t => t.kind)).toContain('finish');
  expect(branch.send({ type: 'STOP' }).decision.snapshot.actors).toHaveLength(1);
  const after = await importJournal(await branch.export());
  expect(after.replay().entries).toHaveLength(6);
  expect(after.replay({ from: branch.at(1) }).checkpoint).toStrictEqual(branch.at(3));
  expect(actor.at(1).decision.snapshot.actors.map(a => a.incarnation)).toEqual([0, 2, 3]);
});

test('checkpoint and artifact validation goes beyond identity and never resumes a partial turn', async () => {
  const actor = await timedWorker();
  actor.send({ type: 'RESET' });
  const saved = await actor.export();
  for (const change of [
    s => { s.mail.push({ kind: 'finish', actor: 1 }); }, s => { s.actors[0].queue.push({ kind: 'raise', event: 'RESET' }); },
    s => { s.actors[1].incarnation = 0; }, s => { s.actors[1].slot = 'other'; }, s => { s.actors[1].parent = 1; },
    s => { s.actors[1].fingerprint = s.fingerprint; }, s => { s.actors[1].pending[0].request.key = 'Z'; },
    s => { s.actors[1].value = ['unknown']; }, s => { s.actors[1].history.busy = ['done']; },
    s => { s.timers[0].deadline = 0; }, s => { s.timers[0].occurrence = 9; }, s => { s.timers = []; },
    s => { s.occurrence = 0; }, s => { s.generation = 100; }, s => { s.incarnation = 3; }, s => { s.time = -1; },
  ]) {
    const from = actor.at(0);
    change(from.decision.snapshot);
    expect(() => actor.replay({ from })).toThrow(Divergence);
    const archive = copy(saved);
    change(archive.entries[0].decision.snapshot);
    await expect(importJournal(archive)).rejects.toThrow(Divergence);
  }
  const swapped = copy(saved);
  swapped.entries[1].decision.intents.reverse();
  await expect(importJournal(swapped)).rejects.toThrow('/decision/intents/');
  for (const change of [
    a => { a.definition.children.job.graph.nodes.length = 0; }, a => { a.machine.children.job.version = '10'; },
    a => { a.definition.children.job.fingerprint = a.definition.fingerprint; },
    a => { a.definition.children.job.bindings.workers['work@1'].result.z = 'string'; },
  ]) {
    const archive = copy(saved);
    change(archive);
    await expect(importJournal(archive)).rejects.toThrow('artifact');
  }
  expect(await actor.export()).toStrictEqual(saved);
});

test('separate advances settle before commands, including rejected and failed turns, under replay', async () => {
  const actor = await createActor({ timeline: 'clock', machine: clock.machine.inline, input: {} });
  actor.advance(0);
  actor.advance(5);
  expect(actor.send({ type: 'BUY' }).decision.outcome).toBe('denied');
  expect(actor.advance(4).decision.outcome).toBe('invalid');
  expect(actor.advance(-1).decision.outcome).toBe('invalid');
  const replay = (await importJournal(await actor.export())).replay();
  expect(replay.entries.map(e => e.revision)).toEqual([0, 1, 2, 2, 2, 2]);
  expect(replay.checkpoint.decision.snapshot.time).toBe(5);
  expect(replay.entries[2].decision.trace.filter(t => t.kind === 'fire').map(t => t.occurrence)).toEqual([1, 2]);
  const pulse = await createActor({ timeline: 'pulse', machine: budget.machine.inline, input: {} });
  pulse.advance(50);
  const failed = pulse.advance(101);
  expect(failed.decision).toMatchObject({ outcome: 'failed', error: 'limit', snapshot: pulse.at(1).decision.snapshot });
  expect((await importJournal(await pulse.export())).replay({ from: pulse.at(1) }).entries).toStrictEqual([failed]);
});

test('bounded time samples distinguish clocks and preserve timer-before-command evidence', async () => {
  const actor = await createActor({ timeline: 'clock', machine: clock.machine.inline, input: {} });
  const samples = [advance(4), advance(5), advance(0), command('BUY')];
  const { nodes, edges } = actor.explore({ ...bounds, samples });
  expect(nodes.slice(0, 4).map(n => [n.path, n.decision.snapshot.time, n.decision.projection.value])).toEqual([
    [[], 0, ['idle']], [[0], 4, ['idle']], [[1], 5, ['late']], [[3], 0, ['paid']],
  ]);
  expect(edges.find(e => e.from === 0 && e.sample === 2).to).toBe(0);
  expect(edges.find(e => e.from === 1 && e.sample === 3).decision.outcome).toBe('accepted');
  expect(edges.find(e => e.from === 2 && e.sample === 3).decision.outcome).toBe('denied');
  expect(actor.at(0).decision.snapshot.time).toBe(0);
});

test('parallel worker delivery orders converge: keep the shortest witness and both incoming edges', async () => {
  const states = {}, policies = {};
  for (const id of ['left', 'right']) {
    states[id] = { initial: 'busy', states: { busy: { invoke: {
      id, src: 'work@1', input: { key: id }, onDone: { target: 'end' }, onError: { target: 'busy' },
    } }, end: {} } };
    policies[id] = { mode: 'boundary', reason: 'manual' };
  }
  const machine = { format: 'statechart/2', id: 'Both', version: '1', initial: 'p', recovery: { policies },
    states: { p: { type: 'parallel', regions: ['left', 'right'], states } } };
  const actor = await createActor({ timeline: 'parallel', machine, bindings: workers.bindings.inline, input: {} });
  const samples = actor.at(0).pending.map(({ id, src, request, generation }) => ({
    recorded: { ...done, id, generation, receipt: { ref: id } }, worker: { src, request },
  }));
  for (const order of [samples, [...samples].reverse()]) {
    const { nodes, edges } = actor.explore({ ...bounds, samples: order });
    expect(nodes.map(n => n.path)).toEqual([[], [0], [1], [0, 1]]);
    expect(nodes[3].decision.projection.value).toEqual(['p.left.end', 'p.right.end']);
    expect(edges.filter(e => e.to === 3).map(e => [e.from, e.sample])).toEqual([[1, 1], [2, 0]]);
    expect(edges.find(e => e.from === 1 && e.sample === 0).decision.outcome).toBe('stale');
    expect(nodes[3].decision.trace[0].transition).toContain(order[1].recorded.id);
  }
  expect(actor.inspect().entries).toHaveLength(1);
});

test('real history, pending forks, replay and exploration never consult services, time, randomness, process, file or network', async () => {
  const booking = await bookingHistory();
  const tree = await timedWorker();
  tree.send({ type: 'RESET' });
  const calls = [], undo = [];
  const dispatch = () => { calls.push('dispatch'); throw new Error('Unexpected dispatch'); };
  booking.subscribe(dispatch);
  tree.subscribe(dispatch);
  const trap = (object, key) => {
    const saved = Object.getOwnPropertyDescriptor(object, key);
    const blocked = function () { calls.push(key); throw new Error(`Unexpected access: ${key}`); };
    Object.defineProperty(object, key, !saved || saved.configurable
      ? { configurable: true, get: blocked } : { ...saved, value: blocked });
    undo.push(() => saved ? Object.defineProperty(object, key, saved) : Reflect.deleteProperty(object, key));
  };
  // Trap only this synchronous interval; no promise yield, test runner hooks or assertions inside.
  let replay, advanced, completed, explored;
  try {
    for (const key of ['Date', 'performance', 'crypto', 'fetch', 'WebSocket', 'Worker', 'process', 'setInterval',
      'setTimeout', 'inventory.reserve@1', 'mail.confirm@1', 'work@1']) trap(globalThis, key);
    for (const key of ['file', 'write', 'connect', 'spawn', 'spawnSync']) trap(Bun, key);
    trap(Math, 'random');
    booking.replay();
    booking.replay({ from: booking.at(1) });
    const branch = booking.fork(0, 'alternate');
    reserve(branch, 'A2', 'fake-R', 'fake-M');
    replay = branch.replay();
    const child = tree.fork(1, 'copy');
    advanced = child.advance(5);
    const from = child.at(2);
    child.resolve(from.pending[0], done);
    completed = child.replay({ from });
    explored = tree.explore({ ...bounds, samples: [advance(5), command('RESET')] });
  } finally {
    for (const restore of undo.reverse()) restore();
  }
  expect(calls).toEqual([]);
  expect(replay.checkpoint.decision.projection.view.seatId).toBe('A2');
  expect(advanced.decision.intents.map(i => i.kind)).toEqual(['stop', 'invoke']);
  expect(completed.checkpoint.decision.projection.status).toBe('done');
  expect(explored.nodes.length).toBeGreaterThan(2);
});
