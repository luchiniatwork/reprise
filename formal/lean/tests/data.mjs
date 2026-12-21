// Stream existing TypeScript artifacts into the Lean codec tests. No generated files.
import { spawnSync } from 'node:child_process';
import { bookingHistory, proofHistory } from '../../../examples/histories.ts';
import { compile } from '../../../src/compiler.ts';
import { initialize, step } from '../../../src/core.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { readCases, readSource } from '../../../tests/case-files.mjs';

const results = [], decisions = [];
for (const { fixture } of readCases()) {
  const result = await compile(readSource(fixture.machine),
    fixture.bindings && readSource(fixture.bindings));
  results.push(result);
  if (!result.ok) continue;
  let snapshot = null;
  for (const { input } of fixture.turns ?? []) {
    const decision = snapshot === null
      ? initialize(result.definition, input)
      : step(result.definition, snapshot, input);
    decisions.push(decision);
    snapshot = decision.snapshot;
  }
}
const examples = [];
for (const history of [bookingHistory, proofHistory]) {
  const { definition, entries } = (await history()).inspect();
  examples.push({ definition, decisions: entries.map(e => e.decision) });
}
const input = canonical({ results, decisions, examples });
const { status, error } = spawnSync('lake', ['env', 'lean', '--run', 'tests/Data.lean'], {
  input, cwd: import.meta.dir + '/..', stdio: ['pipe', 'inherit', 'inherit'],
});
if (error) throw error;
if (status !== 0) process.exit(1);
