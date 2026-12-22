import { expect, test } from 'bun:test';
import { verificationExample } from '../examples/counterexamples.mjs';
import { createActor, Divergence } from '../src/runtime.ts';
import { openCounterexample, searchProperties, verifyJournal } from '../src/verification.ts';
import retry from './cases/booking-retry.case.json';
import child from './cases/tree-workers.case.json';

const build = 'test-only';
const run = ({ start, companion, search }) => searchProperties(start, companion, search, build);
const prefix = (archive, revision) => ({ archive, revision, timeline: 'search' });
const event = type => ({ recorded: { kind: 'event', event: { type } } });
const dispatch = event('DISPATCHED');
const payment = event('PAYMENT_RECEIVED');
const cancel = event('CANCEL');
const sample = (input, effect) => ({ recorded: input, worker: { src: effect.src, request: effect.request } });
const roundTrip = data => JSON.parse(JSON.stringify(data));

test('inherited dispatch: replay one command, locate the handler and rerun on the fixed chart', async () => {
  const broken = verificationExample('broken-order');
  const before = structuredClone(broken);
  const report = await run(broken);
  expect(report.ok).toBe(true);
  expect(report.evidence).toMatchObject({
    machine: broken.companion.machine, verifierBuild: build, executionModel: 'typescript/reprise-local/1',
    profile: 'reprise-core/1', semantics: 'reprise-properties/1',
    domain: { ...broken.search, kind: 'search', start: { kind: 'initialize', position: 0, revision: 0 },
      depth: 2, steps: 12, states: 6, outcomes: { accepted: 5, unhandled: 7 }, limits: ['maxDepth'] },
  });
  const [result, cancellation] = report.results;
  expect(result).toMatchObject({ id: 'paid-before-shipping', status: 'Violated', sampleIndexes: [0],
    observations: 6, triggers: 2, firstFailure: { position: 1, revision: 1, cause: '/entries/1/cause',
      assertion: '/properties/0/assert', states: ['/machine/states/shipped'],
      transitions: ['/machine/states/open/on/DISPATCHED'] } });
  expect(cancellation).toMatchObject({ status: 'Bounded', triggers: 0, firstFailure: null });
  const { counterexample } = result;
  const opened = await openCounterexample(roundTrip(counterexample));
  expect(opened.previous).toEqual({ position: 0, revision: 0 });
  expect(opened.rule).toMatchObject({ observations: 2, triggers: 1, firstFailure: result.firstFailure });
  const replay = opened.actor.replay();
  expect(replay.entries).toEqual(counterexample.archive.entries);
  expect(replay.entries[1].decision.trace[0].transition).toBe('open:on:DISPATCHED:0');
  expect(opened.draft.turns).toEqual([{ input: broken.start.input }, { input: dispatch.recorded }]);
  const runReport = await verifyJournal(counterexample.archive, broken.companion, build);
  expect(runReport.evidence.domain.digest).toBe(opened.journalDigest);
  expect(runReport.results[0]).toEqual(opened.rule);
  const branch = opened.actor.fork(0, 'pay-first');
  branch.send(payment.recorded.event);
  branch.send(dispatch.recorded.event);
  expect((await verifyJournal(await branch.export(), broken.companion, build)).results[0].status).toBe('Bounded');
  expect(broken).toStrictEqual(before);

  const fixed = verificationExample('order');
  const actor = await createActor(fixed.start);
  expect(actor.send(opened.draft.turns[1].input.event).decision.outcome).toBe('unhandled');
  actor.send(payment.recorded.event);
  expect(actor.send(dispatch.recorded.event).decision.projection.value).toEqual(['shipped']);
  const safe = await run(fixed);
  expect(safe.results[0]).toMatchObject({ status: 'Bounded', triggers: 1, observations: 5 });
  expect(safe.evidence.propertiesDigest).toBe(report.evidence.propertiesDigest);
  expect(safe.evidence.artifactDigest).not.toBe(report.evidence.artifactDigest);
  expect(safe.evidence.fingerprint).not.toBe(report.evidence.fingerprint);
  fixed.search.maxDepth = 10;
  const exhausted = await run(fixed);
  expect(exhausted.evidence.domain.limits).toEqual([]);
  expect(exhausted.results).toStrictEqual(safe.results);
});

test('equal snapshots need separate histories; check even a successor whose new facts converge', async () => {
  const request = verificationExample('order');
  const { awaitingPayment, readyToShip } = request.start.machine.states.open.states;
  awaitingPayment.on.CANCEL = { target: 'readyToShip' };
  readyToShip.on.PAYMENT_RECEIVED = { target: '#shipped' };
  request.search.samples = [payment, cancel];
  // A paid and an unpaid path reach ready with identical private data. The next
  // payment ships in both cases, leaving the same payment bit but too late in one.
  const actor = await createActor(request.start);
  const ordinary = actor.explore(request.search);
  expect(ordinary.edges[0].decision.snapshot).toEqual(ordinary.edges[1].decision.snapshot);
  expect(ordinary.edges[0].to).toBe(ordinary.edges[1].to);
  expect(ordinary.nodes.find(n => n.decision.projection.value[0] === 'shipped').path).toEqual([0, 0]);
  const report = await run(request);
  expect(report.results[0]).toMatchObject({ status: 'Violated', triggers: 2, sampleIndexes: [1, 0],
    firstFailure: { position: 2, revision: 2 } });
  expect(actor.explore(request.search)).toStrictEqual(ordinary);
});

test('the starting observation, sample-order ties and distinct shortest witnesses per rule', async () => {
  const request = verificationExample('broken-order');
  request.companion.properties.push(
    { id: 'initial', when: true, assert: false },
    { id: 'later', when: { previouslyIn: 'open' }, assert: false },
    { id: 'after-payment', when: { previouslyAccepted: 'PAYMENT_RECEIVED' }, assert: false },
  );
  request.search.samples = [cancel, payment, dispatch];
  const report = await run(request);
  expect(await run(request)).toStrictEqual(report);
  const [unpaid, , initial, later, paid] = report.results;
  expect([unpaid, initial, later, paid].map(r => r.sampleIndexes)).toEqual([[2], [], [0], [1, 0]]);
  expect(new Set([unpaid, initial, later, paid].map(r => r.counterexample.archive.lineage.at(-1).timeline)).size).toBe(4);
  expect(initial.firstFailure).toMatchObject({ position: 0, revision: 0, transitions: [] });
  const opened = await openCounterexample(initial.counterexample);
  expect(opened.previous).toBeNull();
  expect(opened.draft.turns).toEqual([{ input: request.start.input }]);
  expect(later.counterexample.archive.entries[1].cause.recorded).toEqual(cancel.recorded);
  request.search.samples = [payment, cancel, dispatch];
  expect((await run(request)).results[3].counterexample.archive.entries[1].cause.recorded).toEqual(payment.recorded);
  request.search.maxSteps = 0;
  expect((await run(request)).results[2]).toMatchObject({ observations: 1, triggers: 1, status: 'Violated' });
});

test('limits count refusals, accepted depth and admitted states separately, including the state-limit edge', async () => {
  const request = verificationExample('broken-order');
  request.search.samples = [event('INVALID'), dispatch];
  for (const [option, expected] of [
    [{ maxDepth: 0 }, { limits: ['maxDepth'], states: 1, steps: 0, depth: 0 }],
    [{ maxSteps: 1 }, { limits: ['maxSteps'], states: 1, steps: 1, depth: 0, outcomes: { invalid: 1 } }],
    [{ maxStates: 1 }, { limits: ['maxStates'], states: 1, steps: 2, depth: 1, outcomes: { invalid: 1, accepted: 1 } }],
    [{ samples: [] }, { limits: [], states: 1, steps: 0, depth: 0 }],
  ]) {
    const report = await run({ ...request, search: { ...request.search, ...option } });
    expect(report.evidence.domain).toMatchObject(expected);
    expect(report.results[0]).toMatchObject(expected.depth
      ? { status: 'Violated', observations: 2, triggers: 1, sampleIndexes: [1], firstFailure: { position: 1, revision: 1 } }
      : { status: 'Bounded', observations: 1, triggers: 0 });
  }
});

test('unknown on invalid or failed initialization; reject invalid calls and return companion diagnostics', async () => {
  const request = verificationExample('order');
  const { start, search, companion } = request;
  const loop = structuredClone(start);
  loop.machine.states.open.always = { guard: true, target: 'open' };
  for (const bad of [loop, { ...start, input: {} }]) {
    const report = await run({ ...request, start: bad });
    expect(report.evidence.domain).toMatchObject({ start: { revision: null }, steps: 0, states: 0, depth: 0, limits: [] });
    for (const result of report.results) expect(result).toMatchObject({ status: 'Unknown',
      reason: 'no-accepted-initialization', observations: 0, triggers: 0, firstFailure: null });
  }
  const actor = await createActor(start);
  const archive = await actor.export();
  for (const bad of [actor.at(0), { ...start, machine: {} }, prefix(actor.inspect(), 0), prefix(archive, 1),
    { ...prefix(archive, 0), timeline: actor.timeline }, { ...prefix(archive, 0), input: {} }]) {
    await expect(run({ ...request, start: bad })).rejects.toThrow();
  }
  for (const bounds of [{ maxSteps: -1 }, { maxStates: 0 }, { maxDepth: 2 ** 53 }, { maxDepth: 1.5 },
    { samples: [{ ...payment, timeline: 'stale' }] }, { extra: true }]) {
    await expect(run({ ...request, search: { ...search, ...bounds } })).rejects.toThrow();
  }
  await expect(searchProperties(start, companion, search, '  ')).rejects.toThrow('build');
  companion.properties[0].when = { stateIn: 'absent' };
  expect(await run(request)).toMatchObject({ ok: false, diagnostics: [{ code: 'reference', path: '/properties/0/when/stateIn' }] });
});

test('prefix history includes refusals and forks, excludes the future, checks even discarded positions for divergence', async () => {
  const request = verificationExample('broken-order');
  const original = await createActor(request.start);
  original.record({ timeline: 'foreign', ...payment }); // wrapper-only refusal
  const branch = original.fork(0, 'earlier');
  branch.record({ timeline: 'foreign', ...payment });
  branch.advance(1);
  branch.send(payment.recorded.event);
  branch.send(dispatch.recorded.event);
  const before = await branch.export();
  const archive = structuredClone(before);
  const pending = run({ ...request, start: prefix(archive, 1) });
  archive.entries.length = 0;
  const report = await pending;
  expect(report.evidence.domain.start).toMatchObject({ kind: 'prefix', position: 2, revision: 1 });
  const [result] = report.results;
  expect(result).toMatchObject({ sampleIndexes: [0], firstFailure: { position: 3, revision: 2 } });
  const opened = await openCounterexample(result.counterexample);
  expect(opened.actor.inspect().lineage).toEqual([...before.lineage, { timeline: 'search', after: 2 },
    { timeline: 'search/witness/0', after: 2 }]);
  expect(opened.actor.inspect().entries.slice(0, 3)).toEqual(before.entries.slice(0, 3));
  expect(opened.omittedPositions).toEqual([1]);
  expect(opened.draft.turns).toEqual([{ input: request.start.input }, { input: { kind: 'advance', to: 1 } },
    { input: dispatch.recorded }]);
  expect((await run({ ...request, start: prefix(before, 2) })).results[0]).toMatchObject({ status: 'Bounded', triggers: 1 });
  expect(await branch.export()).toEqual(before);
  before.entries[4].decision.trace = [];
  await expect(run({ ...request, start: prefix(before, 1) })).rejects.toThrow(Divergence);
});

test('Booking error reaches reserved without an ID; fork p1 to simulate success, never dispatch', async () => {
  const request = verificationExample('broken-booking');
  const saved = structuredClone(request);
  const calls = [];
  const originals = new Map();
  const trap = name => {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, get() {
      calls.push(name);
      throw new Error('Unexpected external service');
    } });
  };
  let result, opened;
  try {
    for (const name of ['fetch', 'WebSocket', 'Worker', 'inventory.reserve@1', 'mail.confirm@1']) trap(name);
    const pending = run(request);
    request.start.input.customerId = 'changed';
    request.search.samples[1].recorded.generation = 99;
    request.companion.properties[0].assert = true;
    [result] = (await pending).results;
    opened = await openCounterexample(result.counterexample);
  } finally {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
  expect(calls).toEqual([]);
  expect(result).toMatchObject({ sampleIndexes: [0, 1], triggers: 2, firstFailure: { position: 2, revision: 2,
    transitions: ['/machine/states/reserving/invoke/onError'] } });
  const { actor, previous, draft } = opened;
  expect(actor.at(2).decision.snapshot.actors[0].context.reservationId).toBeNull();
  expect(actor.inspect().entries[2].cause).toEqual({ timeline: actor.timeline, ...saved.search.samples[1] });
  expect(draft.bindings.inline).toEqual(saved.start.bindings);
  expect(draft.turns.map(turn => turn.input)).toEqual([saved.start.input, ...saved.search.samples.slice(0, 2).map(s => s.recorded)]);
  expect(previous).toEqual({ position: 1, revision: 1 });
  const fork = actor.fork(previous.revision, 'success');
  fork.record({ timeline: fork.timeline, ...saved.search.samples[2] });
  expect((await verifyJournal(await fork.export(), saved.companion, build)).results[0]).toMatchObject({ status: 'Bounded', triggers: 1 });
  expect(actor.fork(2, 'confirm').send({ type: 'CONFIRM' }).decision).toMatchObject({ outcome: 'failed', error: 'type', intents: [] });
  const failed = await searchProperties(prefix(result.counterexample.archive, 2), saved.companion,
    { ...saved.search, samples: [event('CONFIRM')] }, build);
  expect(failed.evidence.domain).toMatchObject({ steps: 1, states: 1, depth: 0, outcomes: { failed: 1 } });
  expect(failed.results[0]).toMatchObject({ observations: 3, triggers: 1, firstFailure: result.firstFailure, sampleIndexes: [] });
  expect(await actor.export()).toStrictEqual(result.counterexample.archive);
  expect((await run(verificationExample('booking'))).results[0]).toMatchObject({ status: 'Bounded', triggers: 1 });
});

test('Booking retry: preserve stale p4/r3 but fork at accepted p3/r3, even if a retained violation precedes the start', async () => {
  const { start, companion, search } = verificationExample('booking');
  const actor = await createActor(start);
  const { turns } = retry;
  const receipts = new Map();
  for (const { input, expect: expected } of turns.slice(1, 7)) {
    const entry = input.kind === 'event' ? actor.send(input.event)
      : actor.record({ timeline: actor.timeline, ...sample(input, receipts.get(input.generation)) });
    expect(entry.decision.outcome).toBe(expected['/outcome']);
    for (const effect of actor.at(entry.revision).pending) receipts.set(effect.generation, effect);
  }
  const archive = await actor.export();
  companion.properties = [{ id: 'forbid-reserved', when: { stateIn: 'reserved' }, assert: false }];
  const good = sample(turns[5].input, receipts.get(2));
  const samples = [sample(turns[4].input, receipts.get(1)), sample(turns[5].input, receipts.get(1)),
    { recorded: turns[5].input }, { ...good, recorded: { kind: 'unknown', id: 'reserve', generation: 2 } }, good];
  const attempted = await searchProperties(prefix(archive, 3), companion, { ...search, samples, maxDepth: 1 }, build);
  expect(attempted.evidence.domain).toMatchObject({ steps: 5, depth: 1, outcomes: { stale: 2, invalid: 1, unknown: 1, accepted: 1 } });
  expect(attempted.results[0]).toMatchObject({ observations: 5, triggers: 1, sampleIndexes: [4],
    firstFailure: { position: 4, revision: 4 } });
  const retained = await searchProperties(prefix(archive, 5), companion, { ...search, maxDepth: 0 }, build);
  expect(retained.results[0]).toMatchObject({ observations: 6, triggers: 1, sampleIndexes: [],
    firstFailure: { position: 5, revision: 4 } });
  const opened = await openCounterexample(retained.results[0].counterexample);
  expect(opened.actor.inspect().entries).toEqual(archive.entries);
  expect(archive.entries[4]).toMatchObject({ revision: 3, decision: { outcome: 'stale' } });
  expect(opened.previous).toEqual({ position: 3, revision: 3 });
  expect(opened.draft.turns).toEqual(turns.slice(0, 6).map(({ input }) => ({ input })));
  expect(opened.omittedPositions).toEqual([]);
  expect(await actor.export()).toEqual(archive);
});

test('child worker delivery keeps actor, generation, capture and exact receipt; reject corrupted replay or metadata', async () => {
  const actor = await createActor({ machine: child.machine.inline, bindings: child.bindings.inline, timeline: 'tree', input: {} });
  actor.send({ type: 'RESET' });
  const pending = actor.at(1).pending[0];
  const samples = child.turns.slice(2).map(({ input }) => sample(input, pending));
  const companion = { machine: { id: 'Root', version: '1' }, properties: [{ id: 'stay', when: { stateIn: 'done' }, assert: false }] };
  const report = await searchProperties(prefix(await actor.export(), 1), companion,
    { samples, maxDepth: 1, maxSteps: 4, maxStates: 2 }, build);
  expect(report.evidence.domain.outcomes).toEqual({ stale: 2, unknown: 1, accepted: 1 });
  const { counterexample, sampleIndexes } = report.results[0];
  expect(sampleIndexes).toEqual([3]);
  expect(counterexample.archive.entries[2].cause).toEqual({ timeline: 'search/witness/0', ...samples[3] });
  const imported = roundTrip(counterexample);
  const opening = openCounterexample(imported);
  imported.archive.entries[2].decision.trace = [];
  expect((await opening).actor.replay().entries).toEqual(counterexample.archive.entries);
  await expect(openCounterexample(imported)).rejects.toThrow(Divergence);
  const edited = structuredClone(counterexample);
  edited.archive.entries[2].cause.recorded.recorded.receipt.ref = 'different';
  await expect(openCounterexample(edited)).rejects.toThrow(Divergence);
  for (const mutate of [
    a => { a.format = 'future'; }, a => { a.rule.id = 'other'; }, a => { a.journalDigest = ''; },
    a => { a.archive.definition.sourceMap.done = '/fabricated'; }, a => { a.rule.firstFailure.position = 0; },
    a => { a.rule.firstFailure.transitions = ['/fabricated']; }, a => { a.rule.status = 'Proved'; },
    a => { a.companion.properties[0].assert = true; }, a => { a.companion.properties[0].when = true; },
    a => { a.identity.propertiesDigest = ''; }, a => { a.identity.fingerprint = ''; }, a => { a.previous = 1; },
  ]) {
    const data = structuredClone(counterexample);
    mutate(data);
    await expect(openCounterexample(data)).rejects.toThrow();
  }
});
