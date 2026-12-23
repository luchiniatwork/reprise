import { readFileSync, realpathSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { Transpiler } from 'bun';
import { expect, test } from 'bun:test';
import { compile } from '../src/compiler.ts';
import { initialize, step } from '../src/core.ts';
import { planRewind } from '../src/recovery.ts';
import { confirmedCut } from './recovery.fixture.mjs';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import workers from './cases/tree-workers.case.json';

test('compiler, interpreter and planner depend only on local code, not adapters, I/O, clocks or randomness', () => {
  // Mark references to ambient capabilities without matching comments, strings or local names.
  // This is a regression check, not a sandbox. SHA-256 is used for definition identity.
  const blocked = [
    'globalThis', 'global', 'window', 'process', 'Bun', 'require', 'console', 'fetch', 'WebSocket',
    'Worker', 'Date', 'performance', 'setTimeout', 'setInterval', 'Math.random', 'crypto',
  ];
  const define = Object.fromEntries(blocked.map(name => [name, `FORBIDDEN_${name.replace('.', '_')}`]));
  define['crypto.subtle.digest'] = 'digest';
  const ts = new Transpiler({ loader: 'ts', define });
  const root = realpathSync(join(import.meta.dir, '../src'));
  const modules = new Set([join(root, 'compiler.ts'), join(root, 'core.ts'), join(root, 'recovery.ts')]);
  for (const path of modules) {
    const js = ts.transformSync(readFileSync(path, 'utf8'));
    expect(js.match(/\bFORBIDDEN_\w+|\bimport\s*\(/g), path).toBeNull();
    for (const dependency of ts.scan(js).imports) {
      expect(dependency.path, path).toMatch(/^\.\.?\/.*\.ts$/);
      const target = realpathSync(join(dirname(path), dependency.path));
      expect(target.startsWith(root + sep), `${path} imports ${target}`).toBe(true);
      modules.add(target);
    }
  }
});

test('real booking, child workers and virtual deadlines run with ambient capabilities trapped', async () => {
  const { definition: single } = await compile(booking, bindings);
  const source = JSON.parse(JSON.stringify(workers.machine.inline));
  source.states.run.after = [{ delay: 5, target: 'run' }];
  const { definition } = await compile(source, workers.bindings.inline);
  const calls = [];
  const restore = [];
  function trap(object, key) {
    const property = Object.getOwnPropertyDescriptor(object, key);
    const blocked = function () { calls.push(key); throw new Error(`Unexpected capability ${key}`); };
    const replacement = property.configurable
      ? { configurable: true, get: blocked }
      : { ...property, value: blocked };
    Object.defineProperty(object, key, replacement);
    restore.push(() => Object.defineProperty(object, key, property));
  }
  // Synchronous span only. Restore before assertions or yielding to other tests.
  const cut = confirmedCut(single);
  let reserved, advanced, finished, preview;
  try {
    for (const key of ['Date', 'performance', 'crypto', 'fetch', 'WebSocket', 'Worker', 'setTimeout', 'setInterval']) {
      trap(globalThis, key);
    }
    trap(Math, 'random');
    for (const key of ['file', 'write', 'spawn', 'connect']) trap(globalThis.Bun, key);
    preview = planRewind(single, cut);
    const start = initialize(single, { customerId: 'C', showId: 'S' });
    reserved = step(single, start.snapshot, { kind: 'event', event: { type: 'RESERVE', seatId: 'A1' } });
    const root = initialize(definition, {});
    advanced = step(definition, root.snapshot, { kind: 'advance', to: 5 });
    finished = step(definition, advanced.snapshot, workers.turns.at(-1).input);
  } finally {
    for (const undo of restore.reverse()) undo();
  }
  expect(calls).toEqual([]);
  expect(preview.result.steps.map(step => step.src)).toEqual(['inventory.release@1', 'mail.correct@1']);
  expect(reserved.intents[0].src).toBe('inventory.reserve@1');
  expect(advanced.intents.map(intent => intent.kind)).toEqual(['stop', 'invoke']);
  expect(finished.projection.status).toBe('done');
});
