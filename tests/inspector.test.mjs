import { expect, test } from 'bun:test';
import { bookingHistory, orderHistory, proofHistory } from '../examples/histories.ts';
import { createInspector, describeError } from '../src/inspector/model.ts';
import { createActor, Divergence } from '../src/runtime.ts';
import order from '../examples/order.machine.json';

const reserve = { kind: 'done', result: { reservationId: 'fake-R' }, receipt: { reservationId: 'fake-R' } };
const render = { kind: 'done', result: {}, receipt: { proofId: 'fake-proof' } };

test('read-only cursor inspects pending work and verifies both suffixes against the original booking', async () => {
  const source = await bookingHistory();
  const before = await source.export();
  const app = createInspector([source]);
  const { entries, checkpoint } = app.verify('genesis');
  expect(entries).toEqual(before.entries);
  expect(entries[2].cause.recorded.receipt).toEqual({ reservationId: 'R7' });
  expect(entries[4].cause.recorded.receipt).toEqual({ messageId: 'M8' });
  expect(checkpoint.decision.projection).toMatchObject({ revision: 4, value: 'confirmed', view: { seatId: 'A1' } });
  expect(() => app.send('ADMIT', {})).toThrow('sandbox');
  for (const [revision, id] of [[1, 'reserve'], [3, 'notice']]) {
    app.seek(revision);
    const { head, point, writable, clock } = app.view();
    expect(head).toEqual(checkpoint.decision.projection);
    expect(head).not.toHaveProperty('context');
    expect(point.pending[0]).toMatchObject({ timeline: source.timeline, actor: 0, id });
    expect(writable).toBe(false);
    expect(clock).toBeNull();
    expect(() => app.resolve(point.pending[0], reserve)).toThrow('sandbox');
    expect(app.verify('checkpoint')).toEqual({ entries: entries.slice(revision + 1), checkpoint });
    expect(app.view().entry.position).toBe(revision);
  }
  expect(() => app.seek(99)).toThrow('Unavailable');
  expect(() => app.select('absent')).toThrow('Unavailable');
  expect(await source.export()).toEqual(before);
});

test('A2 uses its own pending refs and manual outcomes; attempts are not accepted revisions', async () => {
  const source = await bookingHistory();
  const before = await source.export();
  const app = createInspector([source]);
  app.seek(0);
  app.fork();
  expect(app.view()).toMatchObject({ sandbox: true, timeline: 'sandbox/1', writable: true, last: 0 });
  for (const bad of [{}, { seatId: '' }, { seatId: 4 }, { seatId: 'A2', type: 'CONFIRM' }]) {
    expect(() => app.send('RESERVE', bad)).toThrow('Invalid event');
  }
  expect(() => app.send('done', reserve)).toThrow('Invalid event');
  expect(() => app.advance(5)).toThrow('no virtual clock');
  expect(app.send('CONFIRM', {})).toMatchObject({ position: 1, revision: 0, decision: { outcome: 'unhandled' } });
  expect(() => app.fork()).toThrow('accepted');
  app.send('RESERVE', { seatId: 'A2' });
  const [work] = app.view().point.pending;
  expect(work.request.seatId).toBe('A2');
  const old = source.at(1).pending[0];
  for (const stale of [old, { ...old, timeline: work.timeline }, { ...work, generation: 9 }, { ...work, actor: 1 }]) {
    expect(() => app.resolve(stale, reserve)).toThrow('current pending');
  }
  expect(app.resolve(work, { ...reserve, receipt: {} }).decision.outcome).toBe('invalid');
  expect(app.resolve(work, { kind: 'unknown' })).toMatchObject({ position: 4, revision: 1, decision: { outcome: 'unknown' } });
  expect(app.view().point).toMatchObject({ position: 2, revision: 1, pending: [work] });
  expect(app.verify('checkpoint').entries.map(e => e.position)).toEqual([3, 4]);
  app.seek(2); // same revision as head, different position
  expect(() => app.resolve(work, reserve)).toThrow('latest');
  app.seek(4);
  app.resolve(work, reserve);
  expect(() => app.resolve(work, reserve)).toThrow('current pending');
  app.send('CONFIRM', {});
  app.resolve(app.view().point.pending[0], { kind: 'done', result: {}, receipt: { messageId: 'fake-M' } });
  expect(app.verify('genesis').checkpoint.decision.projection).toMatchObject({ value: 'confirmed', view: { seatId: 'A2' } });
  app.select(source.timeline);
  expect(app.view().head.view.seatId).toBe('A1');
  expect(await source.export()).toEqual(before);
});

test('nested Order and parallel Proof use their pinned graphs, not machine version or actor index', async () => {
  const source = await proofHistory();
  const before = await source.export();
  const app = createInspector([await orderHistory(), source]);
  app.seek(1);
  expect(app.view().point.decision.projection.paths).toEqual(['open', 'open.readyToShip']);
  app.fork();
  expect(() => app.advance(2)).toThrow('clock');
  expect(app.send('CANCEL', {}).decision.projection.value).toBe('cancelled');
  app.select(source.timeline);
  app.seek(2);
  expect(app.view().entry).toMatchObject({ revision: 1, decision: { outcome: 'denied' } });
  app.seek(3);
  const { charts, clock, point } = app.view();
  expect(charts[0].leaves).toEqual(['preparing.layout.rendering', 'preparing.editorial.approved']);
  expect(charts[1]).toMatchObject({ incarnation: 2, definition: before.definition.children.renderer });
  expect(clock).toMatchObject({ time: 5, timers: [{ occurrence: 2, deadline: 10 }] });
  app.fork();
  const [work] = app.view().point.pending;
  expect(work).toMatchObject({ actor: 2, timeline: 'sandbox/2' });
  expect(() => app.resolve(point.pending[0], render)).toThrow('current pending');
  expect(app.advance(4).decision.outcome).toBe('invalid');
  app.advance(10);
  expect(app.view().clock.timers[0]).toMatchObject({ occurrence: 3, deadline: 15 });
  expect(app.view().charts.map(c => c.incarnation)).toEqual([0, 2, 3]);
  expect(() => app.resolve(work, render)).toThrow('current pending');
  const [fresh] = app.view().point.pending;
  expect(fresh.actor).toBe(3);
  expect(app.resolve(fresh, render).cause.recorded).toMatchObject({ kind: 'deliver', actor: 3 });
  expect(app.send('REVIEW', { approved: true }).decision.projection.value).toEqual(['ready']);
  expect(app.view().clock.timers).toEqual([]);
  expect(app.verify('genesis').entries).toEqual(app.view().entries);
  expect(await source.export()).toEqual(before);
});

test('unavailable checkpoints and divergent evidence remain visible', async () => {
  const bad = await createActor({ timeline: 'bad', machine: order, input: {} });
  const app = createInspector([bad]);
  expect(app.view()).toMatchObject({ head: null, point: null, writable: false });
  expect(app.verify('genesis').checkpoint).toBeNull();
  expect(() => app.verify('checkpoint')).toThrow('No checkpoint');
  expect(() => app.fork()).toThrow('accepted');
  const actor = await bookingHistory();
  const from = actor.at(1);
  from.decision.snapshot.generation = 12;
  let error;
  try { actor.replay({ from }); } catch (caught) { error = caught; }
  expect(error).toBeInstanceOf(Divergence);
  const message = describeError(error);
  for (const evidence of ['position 1', '/snapshot/generation', 'RESERVE', 'recorded 12', 'computed 1']) {
    expect(message).toContain(evidence);
  }
});
