import { expect, test } from 'bun:test';
import machine from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import { compile } from '../src/compiler.ts';
import { canonical } from '../src/compiler/data.ts';
import { planRewind } from '../src/recovery.ts';
import { cuts } from './recovery.fixture.mjs';

const { definition } = await compile(machine, bindings);
const cases = cuts(definition);
const plan = key => planRewind(definition, cases[key].cut);

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).reverse().map(k => [k, reverseKeys(value[k])]));
  }
  return value;
}

test('Booking: compare independent outcomes, no partial steps, deterministic and read-only', () => {
  for (const [name, { cut, expected }] of Object.entries(cases)) {
    const before = canonical({ definition, cut });
    const { identity, result } = planRewind(definition, cut);
    if (typeof expected !== 'string') expect(result, name).toEqual(expected);
    else if (expected === 'ready') expect(result.status, name).toBe('ready');
    else {
      expect(result.status, name).toBe('blocked');
      expect(result.block.code, name).toBe(expected);
      expect(result.steps, name).toEqual([]);
    }
    expect(identity, name).toBe(canonical({ planner: 'booking-rewind/1', definition, cut, result }));
    expect(planRewind(reverseKeys(definition), reverseKeys(cut)), name).toEqual({ identity, result });
    expect(canonical({ definition, cut }), name).toBe(before);
  }
});

test('Booking: successful generations only, in prerequisite order after refusals and retries', () => {
  const { result } = plan('retry');
  const [release, correction] = result.steps;
  expect(result.steps).toHaveLength(2);
  expect(JSON.parse(release.effect)).toEqual(['t', 'test', 'booking/b42', 1, 3, 0, 0]);
  expect(JSON.parse(correction.effect)).toEqual(['t', 'test', 'booking/b42', 1, 7, 0, 0]);
  expect(correction.after).toEqual([release.effect]);
  expect(release.request).toEqual({ reservationId: 'R7' });
  expect(correction.request).toEqual({ inReplyTo: 'M8', customerId: 'C7' });
  expect(plan('differentCustomer').result.steps[1].request.customerId).toBe('$receipt.messageId');
});

test('Booking: equal decisions do not imply equal evidence or correction', () => {
  const decisions = name => cases[name].cut.entries.map(e => e.decision);
  expect(decisions('confirmed')).toEqual(decisions('m9'));
  expect(decisions('confirmed')).toEqual(decisions('mismatchedInventory'));
  expect(plan('m9').result.steps[1].request.inReplyTo).toBe('M9');
  expect(plan('mismatchedInventory').result.steps).toEqual([]);
  const { identity, result } = plan('confirmed');
  for (const name of ['m9', 'otherTenant', 'newFact', 'openClaim', 'newConflict', 'claimEvidence', 'prior', 'target']) {
    expect(cases[name].cut.head, name).toEqual(cases.confirmed.cut.head);
    expect(plan(name).identity === identity, name).toBe(false);
  }
  expect(plan('claimEvidence').result).toEqual(result);
  expect(plan('refusedTurn').result).toEqual(result);
  for (const name of ['lateInventory', 'refusedTurn']) {
    expect(cases[name].cut.head.stamp).toEqual({ ...cases.confirmed.cut.head.stamp, position: 5 });
    expect(plan(name).identity === identity).toBe(false);
  }
  expect(plan('delayed').identity === plan('unknown').identity).toBe(false);
  expect(() => planRewind({ ...definition, fingerprint: 'foreign' }, cases.confirmed.cut)).toThrow();
});
