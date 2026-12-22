import { expect, test } from 'bun:test';
import { createActor, Divergence, importJournal } from '../src/runtime.ts';
import { compileProperties, verifyJournal } from '../src/verification.ts';
import { advanceMonitor, monitorEntries, monitorKey, startMonitor } from '../src/verification/monitor.ts';
import order from '../examples/order.machine.json';
import orderRules from '../examples/order.properties.json';
import booking from '../examples/booking.machine.json';
import bookingRules from '../examples/booking.properties.json';
import bindings from '../examples/booking.bindings.json';
import proof from '../examples/proof.machine.json';
import proofBindings from '../examples/proof.bindings.json';
import shipping from './cases/order-ship.case.json';
import cancellation from './cases/order-cancel.case.json';
import family from './cases/tree-children.case.json';

const build = 'test-only';
const payment = { type: 'PAYMENT_RECEIVED' };
const dispatch = { type: 'DISPATCHED' };
const input = { customerId: 'C7' };
const createOrder = (machine = order) => createActor({ machine, input, timeline: 'order' });
const createBooking = (machine = booking) => createActor({ machine, bindings, timeline: 'booking',
  input: { ...input, showId: 'S9' } });
const reserve = { type: 'RESERVE', seatId: 'A1' };
const done = { kind: 'done', result: { reservationId: 'private-id' }, receipt: { reservationId: 'private-receipt' } };
const error = { kind: 'error', error: { code: 'REFUSED' } };
const rules = ({ id, version }, ...properties) => ({ machine: { id, version }, properties });

async function check(actor, companion = orderRules) {
  const report = await verifyJournal(await actor.export(), companion, build);
  expect(report.ok).toBe(true);
  return report;
}

async function recordOrder({ turns }) {
  const actor = await createActor({ machine: order, input: turns[0].input, timeline: 'order' });
  for (const { input, expect: expected } of turns.slice(1)) {
    expect(actor.send(input.event).decision.outcome).toBe(expected['/outcome']);
  }
  return actor;
}

function inheritedDispatch() {
  const machine = structuredClone(order);
  const { open } = machine.states;
  open.on.DISPATCHED = open.states.readyToShip.on.DISPATCHED;
  delete open.states.readyToShip.on;
  return machine;
}

test('Order cases distinguish observed shipping from zero triggers; replay and prefix forks agree', async () => {
  const actor = await recordOrder(shipping);
  const report = await check(actor);
  expect(report.results).toStrictEqual([
    { id: 'paid-before-shipping', path: '/properties/0', observations: 3, triggers: 1, firstFailure: null, status: 'Bounded' },
    { id: 'no-shipping-after-cancellation', path: '/properties/1', observations: 3, triggers: 0, firstFailure: null, status: 'Bounded' },
  ]);
  expect(report.evidence.domain.entries).toBe(6);
  const restored = await importJournal(JSON.parse(JSON.stringify(await actor.export())));
  expect(await check(restored)).toStrictEqual(report);
  const paid = restored.fork(1, 'paid'); // p2, including the refused dispatch at p1
  expect(paid.send(dispatch).position).toBe(3);
  const branch = await check(paid);
  expect(branch.results).toEqual(report.results);
  expect(branch.evidence.domain.digest).not.toBe(report.evidence.domain.digest);
  const cancelled = await recordOrder(cancellation);
  expect((await check(cancelled)).results).toMatchObject([
    { observations: 2, triggers: 0, status: 'Bounded' }, { observations: 2, triggers: 0, status: 'Bounded' },
  ]);
  cancelled.advance(0); // a quiet accepted step, now strictly after cancellation
  expect((await check(cancelled)).results[1]).toMatchObject({ triggers: 1, status: 'Bounded' });
});

test('invalid, stale and denied payments occupy positions but establish no fact; keep the first failure', async () => {
  const machine = inheritedDispatch();
  machine.states.open.states.awaitingPayment.on.PAYMENT_RECEIVED = { deny: true };
  const actor = await createOrder(machine);
  expect(actor.send({ ...payment, extra: 1 }).decision.outcome).toBe('invalid');
  expect(actor.record({ timeline: 'other', recorded: { kind: 'event', event: payment } }).decision.outcome).toBe('stale');
  expect(actor.send(payment).decision.outcome).toBe('denied');
  actor.send(dispatch);
  actor.advance(1);
  const report = await check(actor);
  expect(report.results[0]).toStrictEqual({
    id: 'paid-before-shipping', path: '/properties/0', status: 'Violated', observations: 3, triggers: 2,
    firstFailure: { position: 4, revision: 1, cause: '/entries/4/cause', assertion: '/properties/0/assert',
      states: ['/machine/states/shipped'], transitions: ['/machine/states/open/on/DISPATCHED'] },
  });
  expect(report.results[1].status).toBe('Bounded');
  expect((await check(actor.fork(2, 'retained'))).results).toStrictEqual(report.results);
  expect(await check(await importJournal(await actor.export()))).toStrictEqual(report);
});

test('an external payment that ships on the very same turn is too late', async () => {
  const machine = structuredClone(order);
  machine.states.open.states.awaitingPayment.on.PAYMENT_RECEIVED.target = '#shipped';
  const actor = await createOrder(machine);
  actor.send(payment);
  const { results } = await check(actor);
  expect(results[0]).toMatchObject({ status: 'Violated', observations: 2, triggers: 1,
    firstFailure: { position: 1, revision: 1, transitions: ['/machine/states/open/states/awaitingPayment/on/PAYMENT_RECEIVED'] } });
});

test('history keys distinguish equal private snapshots and discard the future, counters and irrelevant events', async () => {
  const machine = inheritedDispatch();
  const wait = machine.states.open.states.awaitingPayment;
  wait.on.PAYMENT_RECEIVED = wait.on.CANCEL = { target: 'awaitingPayment' };
  const actor = await createOrder(machine);
  actor.send(payment);
  actor.send(dispatch);
  const unpaid = actor.fork(0, 'unpaid');
  unpaid.send({ type: 'CANCEL' });
  unpaid.send(dispatch);
  expect(unpaid.at(1).decision.snapshot).toEqual(actor.at(1).decision.snapshot);
  const { program } = await compileProperties(actor.inspect().definition, orderRules);
  const [init, pay, ship] = actor.replay().entries;
  const initial = advanceMonitor(program, startMonitor(program), init);
  const before = structuredClone(initial);
  const paid = advanceMonitor(program, initial, pay);
  const other = monitorEntries(program, unpaid.replay({ to: 1 }).entries);
  expect(monitorKey(paid)).not.toBe(monitorKey(other));
  expect(monitorKey(initial)).toBe(monitorKey(other));
  expect(advanceMonitor(program, paid, ship)).toEqual(monitorEntries(program, actor.replay().entries));
  expect(initial).toEqual(before);
  expect((await check(actor)).results[0].status).toBe('Bounded');
  expect((await check(unpaid)).results[0]).toMatchObject({ status: 'Violated', firstFailure: { position: 2, revision: 2 } });
});

test('initial observation uses empty history, private guard fields and all settled ancestors', async () => {
  const machine = { ...order, input: { ...order.input, limit: 'integer' }, context: { count: null }, contextSchema: { count: 'integer?' } };
  const actor = await createActor({ timeline: 'initial', machine, input: { customerId: '$event.id', limit: 42 } });
  actor.send(payment);
  const companion = rules(machine,
    { id: 'initial', when: { and: [{ stateIn: 'open' }, { not: { previouslyIn: 'open' } }] },
      assert: { previouslyIn: 'open.awaitingPayment' } },
    { id: 'later', when: { or: [false, { previouslyIn: 'open' }] },
      assert: { and: [{ stateIn: 'open.readyToShip' }, { previouslyIn: 'open.awaitingPayment' },
        { eq: ['$input.customerId', '$$event.id'] }, { gte: ['$input.limit', 42] }, { not: { gte: ['$context.count', 0] } },
        { not: { previouslyAccepted: 'PAYMENT_RECEIVED' } }] } });
  const report = await check(actor, companion);
  expect(report.results).toMatchObject([
    { status: 'Violated', observations: 2, triggers: 1, firstFailure: { position: 0, revision: 0,
      states: ['/machine/states/open/states/awaitingPayment'], transitions: [] } },
    { status: 'Bounded', observations: 2, triggers: 1 },
  ]);
});

test('internal raises and transient paths do not count, even on successful initialization', async () => {
  const machine = structuredClone(order);
  machine.states.open.entry = { raise: ['PAYMENT_RECEIVED'] };
  const actor = await createOrder(machine);
  expect(actor.getSnapshot().value).toEqual(['open.readyToShip']);
  actor.send(dispatch);
  const checkTransient = { id: 'transient', when: { previouslyIn: 'open.awaitingPayment' }, assert: false };
  expect((await check(actor, rules(order, ...orderRules.properties, checkTransient))).results).toMatchObject([
    { status: 'Violated', observations: 2, firstFailure: { position: 1, revision: 1 } },
    { status: 'Bounded' }, { status: 'Bounded', triggers: 0 },
  ]);
});

test('accepted child delivery and messages can change the root but are not external root events', async () => {
  const machine = structuredClone(family.machine.inline);
  machine.events.QUIT = {};
  const actor = await createActor({ timeline: 'parent', machine, input: {} });
  const entry = actor.record({ timeline: actor.timeline, recorded: { kind: 'deliver', actor: 1,
    recorded: { kind: 'event', event: { type: 'QUIT' } } } });
  expect(entry.decision.outcome).toBe('accepted');
  actor.advance(1);
  const companion = rules(machine, { id: 'child', when: { stateIn: 'rest' }, assert: { and: [
    { eq: ['$context.seen', true] }, { not: { previouslyAccepted: 'QUIT' } }, { not: { previouslyAccepted: 'REPORT' } },
  ] } });
  expect((await check(actor, companion)).results[0]).toMatchObject({ observations: 3, triggers: 2, status: 'Bounded' });
});

test('parallel ancestors are active; child paths and root tags are not state references', async () => {
  const actor = await createActor({ timeline: 'proof', machine: proof, bindings: proofBindings, input: { issue: 'i' } });
  actor.advance(5);
  const companion = rules(proof, { id: 'both', when: { previouslyIn: 'preparing.layout' }, assert: { and: [
    { stateIn: 'preparing.editorial.waiting' }, { stateIn: 'preparing' }, { stateIn: 'preparing.layout.rendering' },
  ] } });
  expect((await check(actor, companion)).results[0]).toMatchObject({ observations: 2, triggers: 1, status: 'Bounded' });
  for (const [run, machine, stateIn] of [[actor, proof, 'busy'], [await createBooking(), booking, 'busy']]) {
    const bad = rules(machine, { id: 'not-a-path', when: { stateIn }, assert: true });
    expect(await verifyJournal(await run.export(), bad, build)).toMatchObject({ ok: false,
      diagnostics: [{ code: 'reference', path: '/properties/0/when/stateIn' }] });
  }
});

test('Booking checks private context on accepted worker turns, not unknowns, stale deliveries or rollback', async () => {
  const actor = await createBooking();
  actor.send(reserve);
  const work = actor.at(1).pending[0];
  expect(actor.resolve(work, { kind: 'unknown' }).decision.outcome).toBe('unknown');
  actor.resolve(work, done);
  expect(actor.resolve(work, done).decision.outcome).toBe('stale');
  actor.send({ type: 'CONFIRM' });
  actor.resolve(actor.at(3).pending[0], error);
  const report = await check(actor, bookingRules);
  expect(report.results[0]).toMatchObject({ observations: 5, triggers: 2, status: 'Bounded' });
  expect(JSON.stringify(report)).not.toContain('private-');
  expect(actor.getSnapshot().view).not.toHaveProperty('reservationId');

  const changed = structuredClone(booking);
  changed.states.reserving.invoke.onError.target = 'reserved';
  const faulty = await createBooking(changed);
  faulty.send(reserve);
  faulty.resolve(faulty.at(1).pending[0], error);
  expect(faulty.send({ type: 'CONFIRM' }).decision).toMatchObject({ outcome: 'failed', error: 'type', intents: [] });
  const broken = await check(faulty, bookingRules);
  expect(broken.results[0]).toMatchObject({ observations: 3, triggers: 1, status: 'Violated',
    firstFailure: { position: 2, revision: 2, transitions: ['/machine/states/reserving/invoke/onError'] } });
  faulty.advance(1);
  const failed = rules(booking, { id: 'not-accepted', when: { previouslyAccepted: 'CONFIRM' }, assert: false });
  expect((await check(faulty, failed)).results[0]).toMatchObject({ observations: 4, triggers: 0 });
  const alternative = faulty.fork(1, 'success');
  alternative.resolve(alternative.at(1).pending[0], done);
  expect((await check(alternative, bookingRules)).results[0]).toMatchObject({ status: 'Bounded', triggers: 1 });
});

test('no accepted initialization means Unknown, never a passing empty run', async () => {
  const loop = structuredClone(order);
  loop.states.open.always = { guard: true, target: 'open' };
  const invalid = await createActor({ timeline: 'invalid', machine: order, input: {} });
  const failed = await createOrder(loop);
  expect(failed.inspect().entries[0].decision.outcome).toBe('failed');
  for (const actor of [invalid, failed]) {
    for (const result of (await check(actor)).results) expect(result).toMatchObject({
      status: 'Unknown', reason: 'no-accepted-initialization', observations: 0, triggers: 0, firstFailure: null,
    });
  }
});

test('rule changes affect only property evidence, not fingerprints, decisions, projections or journal bytes', async () => {
  const actor = await recordOrder(shipping);
  const archive = await actor.export();
  const bytes = JSON.stringify(archive);
  const companion = structuredClone(orderRules);
  const verifying = verifyJournal(archive, companion, build);
  archive.entries.length = 0;
  companion.properties[0].assert = false;
  const original = await verifying;
  expect(original.results[0].status).toBe('Bounded');
  expect(original.evidence).toMatchObject({ machine: orderRules.machine, verifierBuild: build,
    profile: 'reprise-core/1', executionModel: 'typescript/reprise-local/1', semantics: 'reprise-properties/1',
    fingerprint: shipping.compile.checks['/fingerprint'],
    artifactDigest: 'sha256:7d1e1e513d6582d56f4ee6876b578c128da42f73036379ac35bcc559eebf2c27',
    propertiesDigest: 'sha256:077226ce34f1b387e122148e9890af348cd27079c7ace6e72c493def7b5ebe4f',
    domain: { kind: 'journal', entries: 6 },
  });
  const reordered = { properties: orderRules.properties, machine: { version: '2', id: 'Order' } };
  expect(await check(actor, reordered)).toStrictEqual(original);
  const changed = await check(actor, companion);
  expect(changed.results[0]).toMatchObject({ status: 'Violated', firstFailure: { position: 3, revision: 2 } });
  expect(changed.evidence.propertiesDigest).not.toBe(original.evidence.propertiesDigest);
  expect(changed.evidence).toStrictEqual({ ...original.evidence, propertiesDigest: changed.evidence.propertiesDigest });
  changed.results[0].firstFailure.transitions.length = 0;
  expect(JSON.stringify(await actor.export())).toBe(bytes);
  expect(JSON.stringify(await (await recordOrder(shipping)).export())).toBe(bytes);
});

test('verify the full archive from genesis, including trailing refusals and receipt-only edits, before reporting', async () => {
  const actor = await createBooking();
  actor.send(reserve);
  actor.resolve(actor.at(1).pending[0], done);
  actor.send(reserve); // unhandled
  const archive = await actor.export();
  const failing = rules(booking, { id: 'fail-on-init', when: true, assert: false });
  await expect(verifyJournal(archive, failing, ' ')).rejects.toThrow('build');
  for (const invalid of [actor.inspect(), actor.at(2), actor.getSnapshot(), { ...archive, seal: '' }]) {
    await expect(verifyJournal(invalid, failing, build)).rejects.toThrow();
  }
  const changed = structuredClone(archive);
  changed.definition.sourceMap.reserved = '/elsewhere';
  await expect(verifyJournal(changed, failing, build)).rejects.toThrow('artifact');
  for (const mutate of [
    a => { a.entries[0].decision.snapshot.actors[0].context.reservationId = 'fabricated'; },
    a => { a.entries[2].cause.recorded.receipt.reservationId = 'edited'; },
    a => { a.entries[3].decision.outcome = 'accepted'; },
  ]) {
    const copy = structuredClone(archive);
    mutate(copy);
    await expect(verifyJournal(copy, failing, build)).rejects.toThrow(Divergence);
  }
  expect(await actor.export()).toStrictEqual(archive);
});
