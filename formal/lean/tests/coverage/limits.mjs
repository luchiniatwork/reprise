import assert from 'node:assert/strict';
import worker from '../../../../tests/cases/tree-workers.case.json';
import order from '../../../../examples/order.machine.json';
import companion from '../../../../examples/order.properties.json';

const max = Number.MAX_SAFE_INTEGER;
const event = type => ({ kind: 'event', event: { type } });

async function childLimits(k) {
  const machine = structuredClone(worker.machine.inline);
  machine.states.run.after = [{ delay: 1, target: 'run' }];
  const child = machine.children.job;
  child.contextSchema = { required: 'integer', nullable: 'integer?' };
  child.context = { required: 1, nullable: null };
  child.states.done.entry = { assign: { required: '$context.nullable' } };
  const { definition } = await k.compile(machine, worker.bindings.inline);
  const { snapshot } = await k.initialize(definition, {});
  const fail = async (seed, input, error) => {
    const d = await k.step(definition, seed, input);
    assert.deepEqual([d.outcome, d.error, d.intents], ['failed', error, []]);
    assert.deepEqual(d.snapshot, seed);
    assert.ok(d.trace.length, 'missing attempted trace');
  };
  await fail(snapshot, { kind: 'deliver', actor: 1, recorded: {
    kind: 'done', id: 'write', generation: 1, result: {}, receipt: { ref: 'R' },
  } }, 'type');
  for (const key of ['revision', 'incarnation', 'generation', 'occurrence']) {
    await fail({ ...snapshot, [key]: max }, event('RESET'), 'overflow');
  }
  const late = { ...snapshot, time: max - 1, timers: [{ ...snapshot.timers[0], deadline: max }] };
  await fail(late, { kind: 'advance', to: max }, 'overflow');
}

async function values(k) {
  const base = { format: 'statechart/1', id: 'Limits', version: '1', initial: 'x', events: { GO: {} },
    contextSchema: { xs: 'integers', n: 'integer?' }, context: { xs: [1, 2, 3], n: 10 } };
  const machine = assign => ({ ...base, states: { x: { on: { GO: { assign } } } } });
  const run = async assign => {
    const { definition } = await k.compile(machine(assign));
    const { snapshot } = await k.initialize(definition, {});
    return k.step(definition, snapshot, event('GO'));
  };
  let n = 0;
  for (let i = 0; i < 32; i++) n = { add: [1, n] };
  const vector = Array(256).fill(0);
  const ok = await run({ n, xs: { pack: vector } });
  assert.deepEqual(ok.snapshot.actors[0].context, { xs: vector, n: 32 });
  for (const operand of [{ at: ['$context.xs', -1] }, { div: [1, 0] }, { mod: [-1, 3] }, { add: [max, 1] }]) {
    const next = await run({ n: operand });
    assert.deepEqual([next.outcome, next.snapshot.actors[0].context.n], ['accepted', null]);
  }
  const fault = await run([{ n: 1 }, { xs: { put: ['$context.xs', 3, 7] } }]);
  assert.deepEqual([fault.outcome, fault.error, fault.snapshot.actors[0].context], ['failed', 'type', base.context]);
  const good = machine({ n: 0 });
  for (const [chart, code] of [
    [machine({ n: { add: [1, n] } }), 'shape'], [machine({ xs: { pack: [...vector, 1] } }), 'shape'],
    [machine({ n: { length: ['$context.missing'] } }), 'reference'], [machine({ xs: { add: [1, 2] } }), 'type'],
    [{ ...good, indexes: ['n'] }, 'reference'], [{ ...good, format: 'statechart/2' }, 'unsupported'],
    [{ ...good, publicView: { secret: '$context.xs' } }, 'type'],
    [{ ...good, get states() { throw new Error('getter called'); } }, 'shape'],
    [{ ...good, toJSON() { throw new Error('hook called'); } }, 'shape'],
  ]) {
    const result = await k.compile(chart);
    assert.equal(result.ok, false);
    assert.equal(result.diagnostics[0].code, code);
  }
}

async function settled(k) {
  const machine = structuredClone(order);
  machine.states.open.entry = { raise: ['PAYMENT_RECEIVED'] };
  const actor = await k.createActor({ machine, input: { customerId: 'C7' }, timeline: 'raised' });
  assert.deepEqual((await actor.getSnapshot()).value, ['open.readyToShip']);
  await actor.send({ type: 'DISPATCHED' });
  const transient = { id: 'transient', when: { previouslyIn: 'open.awaitingPayment' }, assert: false };
  const rules = { ...companion, properties: [...companion.properties, transient] };
  const report = await k.verifyJournal(await actor.export(), rules, 'test-only');
  assert.deepEqual(report.results.map(r => [r.status, r.triggers, r.observations]), [
    ['Violated', 1, 2], ['Bounded', 0, 2], ['Bounded', 0, 2],
  ]);
}

export async function limits(k) {
  await childLimits(k);
  await values(k);
  await settled(k);
  console.log('Limits: child rollback, four counters, deadline, vector and arithmetic bounds, settled history');
}
