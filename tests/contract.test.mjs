import { expect, test } from 'bun:test';
import manifest from '../examples/booking.bindings.json';
import booking from '../examples/booking.machine.json';
import order from '../examples/order.machine.json';
import schema from '../specs/case.schema.json';
import { PROFILE, WORK_LIMIT } from '../src/contract.ts';
import sample from './cases/order-cancel.case.json';

// Fixture checks only. Do not derive expectations from a compiler or interpreter.
const keys = object => Object.keys(object).sort();

test('booking supplies exactly the forward and recovery worker schemas', () => {
  const { reserve, notice } = booking.recovery.policies;
  const { reserving, notifying, admitting } = booking.states;
  const uses = [reserving.invoke, notifying.invoke, admitting.invoke, reserve, notice];
  const workers = manifest.workers;
  expect(keys(manifest)).toEqual(['format', 'workers']);
  expect(manifest.format).toBe('bindings/1');
  expect(keys(workers)).toEqual(uses.map(use => use.src ?? use.with).sort());
  for (const use of uses) {
    const worker = workers[use.src ?? use.with];
    expect(keys(worker)).toEqual(['error', 'receipt', 'request', 'result']);
    expect(keys(worker.request)).toEqual(keys(use.input));
    expect(Object.values(worker.request).every(type => type === 'id')).toBe(true);
    expect(worker.error).toEqual({ code: 'id' });
    expect(worker.result).toEqual(use === reserving.invoke ? { reservationId: 'id' } : {});
  }
  const reservation = { reservationId: 'id' };
  const message = { messageId: 'id' };
  expect(workers[reserving.invoke.src].receipt).toEqual(reservation);
  expect(workers[notifying.invoke.src].receipt).toEqual(message);
  expect(workers[admitting.invoke.src].receipt).toEqual({ admissionId: 'id' });
  expect(workers[reserve.with].receipt).toEqual(reservation);
  expect(workers[notice.with].receipt).toEqual(message);
  expect(reserving.invoke.onDone.assign).toEqual({ reservationId: '$result.reservationId' });
  expect(reserve.input).toEqual({ reservationId: '$receipt.reservationId' });
  expect(notice.input).toEqual({ inReplyTo: '$receipt.messageId', customerId: '$request.customerId' });
});

test('worked case uses the case envelope and addresses the authored parent transition', () => {
  expect(PROFILE).toBe('reprise-core/1');
  expect(WORK_LIMIT).toBe(100);
  expect(keys(sample)).toEqual([...schema.required, 'turns'].sort());
  expect(sample.format).toBe(schema.properties.format.const);
  expect(sample.name.length).toBeGreaterThan(0);
  expect(sample.machine).toEqual({ file: 'examples/order.machine.json' });
  expect(sample.machine.file).toMatch(new RegExp(schema.$defs.source.properties.file.pattern));
  expect(sample.compile).toEqual({
    ok: true, checks: { '/sourceMap/open:on:CANCEL:0': '/machine/states/open/on/CANCEL' },
  });
  expect(sample.turns).toHaveLength(2);
  const pointer = new RegExp(schema.$defs.pointer.pattern);
  for (const checks of [sample.compile.checks, ...sample.turns.map(turn => turn.expect)]) {
    for (const path of keys(checks)) expect(path).toMatch(pointer);
  }
  const [init, cancel] = sample.turns;
  expect(init.input).toEqual({ customerId: 'C7' });
  expect(cancel.input).toEqual({ kind: 'event', event: { type: 'CANCEL' } });
  const customer = { machine: order.id, version: order.version, view: init.input };
  const open = order.states.open;
  const child = `open.${open.initial}`;
  const target = open.on.CANCEL.target;
  const accepted = (projection, trace) => ({
    '/outcome': 'accepted', '/intents': [], '/projection': { ...customer, ...projection }, '/trace': trace,
  });
  expect(init.expect).toEqual(accepted({
    revision: 0, status: 'active', value: [child], paths: ['open', child], tags: open.tags,
  }, [{ actor: 0, kind: 'enter', node: 'open' }, { actor: 0, kind: 'enter', node: child }]));
  expect(cancel.expect).toEqual(accepted({
    revision: 1, status: 'done', value: [target], paths: [target], tags: [],
  }, [
    { actor: 0, kind: 'take', transition: 'open:on:CANCEL:0' },
    { actor: 0, kind: 'exit', node: child },
    { actor: 0, kind: 'exit', node: 'open' },
    { actor: 0, kind: 'enter', node: target },
  ]));
});
