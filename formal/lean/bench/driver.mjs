// Executed unchanged by the pinned Bun and Node (with --experimental-transform-types).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compile } from '../../../src/compiler.ts';
import { fingerprint } from '../../../src/compiler/definition.ts';
import * as core from '../../../src/core.ts';
import { createActor, Divergence } from '../../../src/runtime.ts';
import { checkpoint, replay } from '../../../src/runtime/journal.ts';
import { withReprise } from '../client.mjs';

const { flow, settings } = JSON.parse(readFileSync(0, 'utf8'));
const { machine, bindings, timeline, input, causes, revision, sources } = flow;
const recorded = causes.map(c => c.recorded);
const actor = await createActor({ machine, bindings, timeline, input });
for (const cause of causes) actor.record(cause);
const journal = actor.inspect();
const interval = { from: checkpoint(journal, revision) };
const compiled = await compile(machine, bindings);
assert.ok(compiled.ok);
const { definition } = compiled;

function history() {
  let head = core.initialize(definition, input);
  const results = [head];
  for (const message of recorded) {
    const next = core.step(definition, head.snapshot, message);
    results.push(next);
    if (next.outcome === 'accepted') head = next;
  }
  return results;
}

async function remote(client, artifact) {
  let head = await client.initialize(artifact, input);
  const results = [head];
  for (const message of recorded) {
    const next = await client.step(artifact, head.snapshot, message);
    results.push(next);
    if (next.outcome === 'accepted') head = next;
  }
  return results;
}

async function preflight(client) {
  assert.throws(() => replay(journal, { from: { ...interval.from, position: -1 } }), Divergence);
  const native = await client.compile(machine, bindings);
  assert.deepStrictEqual(native, compiled);
  assert.deepStrictEqual(compiled.definition, journal.definition);
  const decisions = history();
  assert.deepStrictEqual(await remote(client, native.definition), decisions);
  const hashes = [];
  for (const source of sources) hashes.push(await fingerprint(source));
  return { journal, decisions, genesis: replay(journal, {}), suffix: replay(journal, interval), hashes };
}

function score(d) {
  return 1 + d.snapshot.revision + d.trace.length + d.intents.length;
}

function sum(decisions) {
  return decisions.reduce((n, d) => n + score(d), 0);
}

function replayScore(result) {
  return result.entries.length + score(result.checkpoint.decision);
}

async function measure(operation, async = false) {
  const { warmup, samples, repeats } = settings;
  const rows = [];
  for (let i = 0; i < warmup + samples; i++) {
    let total = 0;
    const start = process.hrtime.bigint();
    if (async) {
      for (let j = 0; j < repeats; j++) total += await operation();
    } else {
      for (let j = 0; j < repeats; j++) total += operation();
    }
    const elapsed = Number(process.hrtime.bigint() - start);
    if (i >= warmup) rows.push([elapsed, total]);
  }
  return rows;
}

async function timings(client) {
  const artifact = (await client.compile(machine, bindings)).definition;
  const hash = await measure(async () => {
    let count = 0;
    for (const source of sources) count += (await fingerprint(source)).length;
    return count;
  }, true);
  const compilation = await measure(async () => {
    const d = (await compile(machine, bindings)).definition;
    return d.fingerprint.length + d.graph.nodes.length;
  }, true);
  const kernel = await measure(() => sum(history()));
  const genesis = await measure(() => replayScore(replay(journal, {})));
  const suffix = await measure(() => replayScore(replay(journal, interval)));
  const bridge = await measure(async () => sum(await remote(client, artifact)), true);
  const warmInit = await measure(async () => score(await client.initialize(artifact, input)), true);
  return { hash, compile: compilation, kernel, genesis, suffix, bridge, warmInit };
}

async function startup() {
  const rows = [];
  for (let i = 0; i < settings.warmup + settings.samples; i++) {
    const start = process.hrtime.bigint();
    await withReprise(async client => {
      const first = await client.initialize(definition, input);
      const elapsed = Number(process.hrtime.bigint() - start);
      if (i >= settings.warmup) rows.push([elapsed, score(first)]);
    });
  }
  return rows;
}

const result = await withReprise(settings ? timings : preflight);
if (settings) result.coldInit = await startup();
console.log(JSON.stringify({ runtime: process.versions.bun ?? process.version, result }));
