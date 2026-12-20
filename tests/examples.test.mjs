import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'bun:test';

const files = readdirSync('examples').filter(file => file.endsWith('.machine.json'));
const charts = files.map(file => JSON.parse(readFileSync(`examples/${file}`, 'utf8')));

test('example definitions have unique identities and only index public fields', () => {
  const ids = new Set();
  for (const chart of charts) {
    assert.equal(chart.format, 'statechart/1');
    assert.ok(chart.id && chart.version && chart.states[chart.initial]);
    const key = `${chart.id}@${chart.version}`;
    assert.ok(!ids.has(key), `Duplicate ${key}`);
    ids.add(key);
    for (const field of chart.indexes ?? []) {
      assert.ok(Object.hasOwn(chart.publicView, field), `${key}: private index ${field}`);
    }
  }
});

// Fixture checks, not a replacement for the future compiler or interpreter.
test('booking invocations have recovery policies and valid outcomes', () => {
  const { states, recovery } = charts.find(chart => chart.id === 'booking');
  const invocations = Object.values(states).map(state => state.invoke).filter(Boolean);
  assert.deepEqual(invocations.map(i => i.id).sort(), Object.keys(recovery.policies).sort());
  for (const { onDone, onError } of invocations) {
    assert.ok(states[onDone.target] && states[onError.target]);
  }
  assert.equal(recovery.policies.reserve.mode, 'compensate');
  assert.equal(recovery.policies.notice.mode, 'remedy');
  assert.deepEqual(recovery.policies.notice.after, ['reserve']);
  assert.equal(recovery.policies.entry.mode, 'boundary');
  assert.ok(!recovery.landing.draft.from.includes('admitted'));
});

test('Order v2 groups unpaid and ready-to-ship orders under open', () => {
  const order = charts.find(chart => chart.id === 'Order' && chart.version === '2');
  const { open, shipped, cancelled } = order.states;
  assert.ok(order.indexes.includes('customerId'));
  assert.equal(order.initial, 'open');
  assert.ok(open.tags.includes('open'));
  assert.equal(open.initial, 'awaitingPayment');
  assert.equal(open.states.awaitingPayment.on.PAYMENT_RECEIVED.target, 'readyToShip');
  assert.equal(open.states.readyToShip.on.DISPATCHED.target, `#${shipped.id}`);
  assert.equal(open.on.CANCEL.target, 'cancelled');
  for (const terminal of [shipped, cancelled]) {
    assert.equal(terminal.type, 'final');
    assert.ok(!terminal.tags?.includes('open'));
  }
});
