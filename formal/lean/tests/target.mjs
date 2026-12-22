// Test only: ordinary Bun core + validated property monitor versus Lean on the same inputs.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { verificationExample } from '../../../examples/counterexamples.mjs';
import { canonical } from '../../../src/compiler/data.ts';
import { initialize, step } from '../../../src/core.ts';
import { compileSource } from '../../../src/runtime/decision.ts';
import { compileProperties, SEMANTICS } from '../../../src/verification.ts';
import { advanceMonitor, startMonitor } from '../../../src/verification/monitor.ts';
import { translated } from '../../../src/verification/target.ts';
import { requestProgram } from '../../../src/verification/requests.ts';

const cases = [];
async function compare({ start: { machine, bindings }, companion }, inputs) {
  const definition = await compileSource(machine, bindings);
  const compiled = await compileProperties(definition, companion);
  assert.equal(compiled.ok, true);
  const { program } = compiled;
  let monitor = startMonitor(program);
  let snapshot;
  const entries = inputs.map((input, position) => {
    const decision = position ? step(definition, snapshot, input) : initialize(definition, input);
    snapshot = decision.snapshot;
    const cause = position ? { recorded: input } : { kind: 'initialize', input };
    monitor = advanceMonitor(program, monitor, { cause, decision, position });
    const results = monitor.results.map(({ observations, triggers, firstFailure }) => ({ observations, triggers,
      firstFailure: firstFailure && [firstFailure.position, firstFailure.revision] }));
    return { decision, results };
  });
  cases.push({ target: { machine, definition, companion, semantics: SEMANTICS, index: 0 },
    inputs, entries, translated: companion.properties.map(translated), sites: (await requestProgram(definition)).sites });
  return entries;
}

for (const name of ['order-ship', 'order-cancel', 'booking-admission', 'booking-retry', 'booking-correlation']) {
  const { turns } = JSON.parse(readFileSync(`${import.meta.dir}/../../../tests/cases/${name}.case.json`, 'utf8'));
  const data = verificationExample(name.split('-')[0]);
  const entries = await compare(data, turns.map(t => t.input));
  if (name === 'order-ship') {
    assert.equal(entries[1].decision.outcome, 'unhandled');
    assert.deepEqual(entries[3].decision.projection.value, ['shipped']);
    assert.deepEqual(entries.at(-1).results[0], { observations: 3, triggers: 1, firstFailure: null });
  }
}

const broken = verificationExample('broken-order');
const tick = { kind: 'advance', to: 0 };
const [dispatch, pay] = broken.search.samples.map(s => s.recorded);
await compare(broken, [broken.start.input, dispatch, tick]);
const same = verificationExample('order');
same.start.machine.states.open.states.awaitingPayment.on.PAYMENT_RECEIVED.target = '#shipped';
same.start.machine.context = { amount: null };
same.start.machine.contextSchema = { amount: 'integer?' };
same.companion.properties.push({ id: 'mixed', when: { or: [false, { stateIn: 'open' }, { previouslyIn: 'open' }] },
  assert: { and: [{ eq: ['$input.customerId', '$$context.amount'] }, { not: { gte: ['$context.amount', 1] } },
    { and: [{ previouslyAccepted: 'PAYMENT_RECEIVED' }] }] } });
const entries = await compare(same, [{ customerId: '$context.amount' },
  { kind: 'event', event: { type: 'PAYMENT_RECEIVED', extra: true } }, pay, tick]);
assert.deepEqual(entries.at(-1).results[0].firstFailure, [2, 1]);
for (const [name, reply, expected] of [['broken-booking', 1, [2, 2]], ['cleared-booking', 2, null]]) {
  const rollback = verificationExample(name, { requests: true });
  const attempts = await compare(rollback, [rollback.start.input, ...[0, reply, 3].map(i => rollback.search.samples[i].recorded)]);
  assert.deepEqual(attempts[2].results[0].firstFailure, expected);
  assert.equal(attempts[3].decision.error, 'type');
  assert.deepEqual(attempts[3].decision.snapshot, attempts[2].decision.snapshot);
  assert.deepEqual(attempts[3].decision.intents, []);
}

const { status, error } = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', '--run', 'tests/Target.lean'], {
  input: canonical(cases), cwd: import.meta.dir + '/..', stdio: ['pipe', 'inherit', 'inherit'],
});
if (error) throw error;
assert.equal(status, 0);
