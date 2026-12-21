// Supply only compiled graphs. All checks and expected values are independent of the TS interpreter.
import { spawnSync } from 'node:child_process';
import { compile } from '../../../src/compiler.ts';
import { readCases, readSource } from '../../../tests/case-files.mjs';

const graphs = {};
for (const { path, fixture } of readCases()) {
  const name = path.split('/').at(-1).split('.')[0];
  if (!['booking-correlation', 'order-ship', 'selection', 'tree-conflict', 'tree-history',
    'tree-parallel', 'guarded-cycle'].includes(name)) continue;
  const result = await compile(readSource(fixture.machine), fixture.bindings && readSource(fixture.bindings));
  if (!result.ok) throw new Error(`Could not compile ${path}`);
  graphs[name] = result.definition;
}
const { status, error } = spawnSync('lake', ['env', 'lean', '--run', 'tests/Selection.lean'], {
  input: JSON.stringify(graphs), cwd: import.meta.dir + '/..', stdio: ['pipe', 'inherit', 'inherit'],
});
if (error) throw error;
if (status !== 0) process.exit(1);
