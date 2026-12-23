// Compare the complete private result and canonical identity, not only steps.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import machine from '../../../examples/booking.machine.json';
import bindings from '../../../examples/booking.bindings.json';
import { compile } from '../../../src/compiler.ts';
import { planRewind } from '../../../src/recovery.ts';
import { cuts } from '../../../tests/recovery.fixture.mjs';

const { definition } = await compile(machine, bindings);
const cases = Object.entries(cuts(definition));
const run = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', '--run', 'tests/Recovery.lean'], {
  input: JSON.stringify(cases.map(([, c]) => c.cut)), cwd: `${import.meta.dir}/..`,
  stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});
if (run.error) throw run.error;
assert.equal(run.status, 0, run.signal ?? 'Recovery.lean failed');
const plans = run.stdout.trimEnd().split('\n').map(line => JSON.parse(line));
assert.equal(plans.length, cases.length);
for (const [i, [name, { cut, expected }]] of cases.entries()) {
  const { identity, result } = planRewind(definition, cut);
  assert.deepStrictEqual(plans[i].result, result, name);
  assert(plans[i].identity === identity, `${name}: canonical plan identity differs`);
  if (typeof expected === 'string') assert.equal(result.block?.code ?? result.status, expected, name);
  else assert.deepStrictEqual(result, expected, name);
  if (result.status === 'blocked') assert.deepStrictEqual(result.steps, [], name);
}
console.log('Booking recovery:', plans.length, 'private plans and identities agree');
