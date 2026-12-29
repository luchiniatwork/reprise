// Local deployment probe only. No private history data in the output.
import assert from 'node:assert/strict';
import { build as bundle, file, version } from 'bun';
import { withLean } from '../../../src/lean.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { bookingHistory, orderHistory, proofHistory } from '../../../examples/histories.ts';
import { sharedExamples } from '../../../examples/lean-histories.ts';
import * as legacy from '../../../examples/toy-battle/monte-carlo.mjs';
import * as native from '../../../examples/toy-battle/native.mjs';

async function measure(run) {
  const start = performance.now();
  const value = await run();
  return { ms: Math.round(performance.now() - start), value };
}

const localMs = [], nativeMs = [];
for (let i = 0; i < 5; i++) {
  const local = await measure(async () => {
    const results = [];
    for (const create of [bookingHistory, orderHistory, proofHistory]) results.push((await create()).inspect());
    return results;
  });
  const child = await measure(() => withLean(async session => {
    const results = [];
    for (const actor of Object.values(await sharedExamples(session))) results.push(await actor.inspect());
    return results;
  }));
  assert.ok(canonical(local.value) === canonical(child.value), 'example histories differ');
  localMs.push(local.ms);
  nativeMs.push(child.ms);
}
const bytes = async (name, format) => {
  const { outputs } = await bundle({ entrypoints: [`examples/${name}.ts`], target: 'browser', format });
  assert.equal(outputs.length, 1);
  return outputs[0].size;
};
const v2 = await legacy.build(), v3 = await native.build();
const oldGames = await measure(() => legacy.simulate(v2, 30, 1));
const newGames = await measure(() => native.simulate(v3.definition, 30, 1, 1));
for (const key of ['games', 'replays', 'maxDecisions', 'outcomes', 'ends', 'actions', 'placements', 'claims']) {
  assert.equal(canonical(oldGames.value[key]), canonical(newGames.value[key]), key);
}
console.log(JSON.stringify({ bun: version, localMs, nativeMs, games: 30, firstSeed: 1, jobs: 1,
  tsV2Ms: oldGames.ms, leanV3Ms: newGames.ms,
  bytes: { offlineIife: await bytes('inspector', 'iife'), uiOnlyEsm: await bytes('inspector-lean', 'esm'),
    nativeExecutable: file('formal/lean/.lake/build/bin/reprise').size } }, null, 2));
