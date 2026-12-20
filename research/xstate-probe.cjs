// From the repository root: bun run probe:xstate. No real service calls.
const assert = require('node:assert/strict');
const v5 = require('xstate5');
const v6 = require('xstate6');

// Test the actual durable boundary: structuredClone would preserve non-JSON values.
const roundTrip = value => JSON.parse(JSON.stringify(value));
let calls = 0;

const chart = v5.setup({ actions: { notify: () => { calls++; } } }).createMachine({
  id: 'test',
  initial: 'a',
  states: {
    a: { on: { GO: { target: 'b', actions: 'notify' } } },
    b: { always: 'c' },
    c: {}
  }
});
const [a] = v5.initialTransition(chart);
const [c, actions] = v5.transition(chart, a, { type: 'GO' });
assert.equal(c.value, 'c');
assert.deepEqual(actions.map(x => x.type), ['notify']);
const steps = v5.getMicrosteps(chart, a, { type: 'GO' });
assert.deepEqual(steps.map(([s]) => s.value), ['b', 'c']);
assert.equal(calls, 0);

const hold = v6.createAsyncLogic({
  id: 'hold',
  run: async () => { calls++; return 'not a recorded result'; }
});
const root = v6.setup({ actors: { hold } }).createMachine({
  id: 'booking',
  initial: 'draft',
  states: {
    draft: { on: { RESERVE: { target: 'reserving' } } },
    reserving: {
      invoke: {
        id: 'h', src: 'hold', input: { seat: 'A1' },
        onDone: { target: 'held' }, onError: { target: 'failed' }
      },
      after: { 5000: { target: 'timedOut' } }
    },
    held: {}, failed: {}, timedOut: {}
  }
});
const sys = { root };
const [draft] = v6.initialSystemTransition(sys, { executionId: 'booking-42', time: 0 });
const reserve = () => v6.systemTransition(sys, roundTrip(draft), draft.root, { type: 'RESERVE' });
const [pending, effects] = reserve();
assert.deepEqual(roundTrip(reserve()), roundTrip([pending, effects]));
assert.equal(effects.length, 1);
const [effect] = effects;
const owner = effect.source['@actor'];
assert.equal(effect.type, '@xstate.effect');
assert.equal(pending.actors[owner].input.seat, 'A1');
const resolve = snapshot => v6.systemTransition(sys, snapshot, owner, {
  type: 'xstate.system.effect.result', effectId: effect.id,
  event: { type: 'xstate.async.resolve', data: 'hold-7' }
});
const [held] = resolve(roundTrip(pending));
const [timeout, cleanup] = v6.advanceSystemTime(sys, roundTrip(pending), { time: 5000 });
const state = s => s.actors[s.root].snapshot.value;
assert.deepEqual([draft, pending, held, timeout].map(state), ['draft', 'reserving', 'held', 'timedOut']);
assert.deepEqual(roundTrip(resolve(pending)[0]), roundTrip(held));
assert.equal(held.timers.length, 0);
assert.ok(cleanup.some(x => x.type === '@xstate.cancelEffect'));
assert.throws(() => resolve(timeout));
assert.throws(() => resolve(held));
assert.equal(calls, 0);
process.stdout.write('PASS: v5 microsteps; v6 JSON replay, two branches, stale/duplicate results; zero external calls.\n');
