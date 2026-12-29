// Deployment comparison under Bun, NOT browser timings or a kernel microbenchmark.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { out, root } from './prepare.mjs';
import { withLean } from '../../../src/lean.ts';
import { createWasmClient } from '../../../src/lean/wasm.ts';
import { bookingHistory, orderHistory, proofHistory } from '../../../examples/histories.ts';
import { sharedExamples } from '../../../examples/lean-histories.ts';
import * as ts from '../../../examples/toy-battle/monte-carlo.mjs';
import * as castle from '../../../examples/toy-battle/native.mjs';
import bindings from '../../../examples/toy-battle.bindings.json';

async function measure(run) {
  const start = performance.now();
  const value = await run();
  return { value, ms: Math.round(performance.now() - start) };
}
async function histories(k) {
  const values = [];
  for (const actor of Object.values(await sharedExamples(k))) values.push(await actor.inspect());
  return values;
}
const bytes = await Bun.file(join(out, 'reprise.wasm')).arrayBuffer();
const setupMs = { ts: [], native: [], wasm: [], wasmInstantiateAndHandshake: [] };
for (let i = 0; i < 5; ++i) {
  const reference = await measure(async () => {
    const values = [];
    for (const build of [bookingHistory, orderHistory, proofHistory]) values.push((await build()).inspect());
    return values;
  });
  const native = await measure(() => withLean(histories));
  const wasm = await measure(async () => {
    const client = await measure(() => createWasmClient(bytes));
    setupMs.wasmInstantiateAndHandshake.push(client.ms);
    return histories(client.value);
  });
  for (const actual of [native, wasm]) assert.ok(Bun.deepEquals(actual.value, reference.value), 'journal mismatch');
  setupMs.ts.push(reference.ms);
  setupMs.native.push(native.ms);
  setupMs.wasm.push(wasm.ms);
}

// Identical v3 batches, one session per engine. Retain the independent inventory oracle.
const games = 30;
async function simulate(client, definition) {
  const stats = castle.counters();
  for (let seed = 1; seed <= games; ++seed) {
    const record = castle.scenario(seed);
    const run = { input: record.input, recorded: record.attempts.map(a => a.recorded) };
    const [decisions] = await client.batch(definition, [run]);
    assert.equal(castle.verify(record, decisions, stats).status, 'done');
    if (seed === 1) {
      const [again] = await client.batch(definition, [structuredClone(run)]);
      assert.ok(Bun.deepEquals(again, decisions), 'replay mismatch');
      stats.replays++;
    }
  }
  return stats;
}
const legacy = await ts.build();
const { machine, definition } = await castle.build();
const client = await createWasmClient(bytes);
const compiled = await client.compile(machine, bindings);
assert.deepEqual(compiled, { ok: true, definition });
const reference = await measure(() => ts.simulate(legacy, games, 1));
const native = await withLean(k => measure(() => simulate(k, definition)));
const wasm = await measure(() => simulate(client, compiled.definition));
assert.deepEqual(wasm.value, native.value);
for (const key of ['games', 'replays', 'maxDecisions', 'outcomes', 'ends', 'actions', 'placements', 'claims']) {
  assert.deepEqual(wasm.value[key], reference.value[key]);
}
const attempts = Object.values(wasm.value.outcomes).reduce((a, b) => a + b, 0);
const size = name => Bun.file(join(root, 'build/examples', name)).size;
console.log(JSON.stringify({ environment: `Bun ${Bun.version}, not Chromium`, setupMs, games, firstSeed: 1, attempts,
  replay: 1, simulationMs: { tsV2: reference.ms, nativeV3: native.ms, wasmV3: wasm.ms },
  bytes: { ts: size('inspector.js'), wasm: bytes.byteLength, bundled: size('inspector-lean.js') } }, null, 2));
