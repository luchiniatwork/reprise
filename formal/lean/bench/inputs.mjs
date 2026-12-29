// Generate the paired inputs once, outside every timing region. Only Bun loads
// histories.ts (its JSON imports don't specify Node import attributes).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { canonical } from '../../../src/compiler/data.ts';
import { sharedExamples } from '../../../examples/lean-histories.ts';
import { withLean } from '../../../src/lean.ts';

function read(path) {
  return JSON.parse(readFileSync(new URL('../../../' + path, import.meta.url), 'utf8'));
}

async function retryHistory(createActor) {
  const { machine, bindings, turns } = read('tests/cases/booking-retry.case.json');
  const actor = await createActor({ machine: read(machine.file), bindings: read(bindings.file),
    timeline: 'booking/retry', input: turns[0].input });
  const effects = new Map();
  for (const { input } of turns.slice(1)) {
    if (input.kind === 'event') {
      const entry = await actor.send(input.event);
      for (const effect of (await actor.at(entry.revision)).pending) effects.set(effect.generation, effect);
    } else {
      // Keep earlier captures: the stale generation 1 reply follows generation 2.
      const { generation, id, ...outcome } = input;
      const effect = effects.get(generation);
      assert.equal(effect.id, id);
      await actor.resolve(effect, outcome);
    }
  }
  const { entries } = await actor.inspect();
  for (const [i, { input, expect }] of turns.entries()) {
    const { cause, decision } = entries[i];
    assert.deepStrictEqual(i ? cause.recorded : cause.input, input);
    for (const [pointer, value] of Object.entries(expect)) {
      const actual = pointer.slice(1).split('/').reduce((node, key) => node[key], decision);
      assert.deepStrictEqual(actual, value, `retry ${i}: ${pointer}`);
    }
  }
  return actor;
}

async function paired(name, actor, revision, final, refusals) {
  const journal = await actor.inspect();
  const { entries, machine, definition, bindings } = journal;
  const decisions = entries.map(e => e.decision);
  assert.deepStrictEqual(decisions.at(-1).projection.value, final);
  assert.deepStrictEqual(entries.filter(e => e.decision.outcome !== 'accepted')
    .map(e => [e.position, e.decision.outcome]), refusals);
  const input = entries[0].cause.input;
  const causes = entries.slice(1).map(e => e.cause);
  const sources = [], hashes = [];
  function collect(source, compiled) {
    for (const key of Object.keys(compiled.children).sort()) collect(source.children[key], compiled.children[key]);
    sources.push(canonical({ profile: compiled.profile, machine: source, bindings }));
    hashes.push(compiled.fingerprint);
  }
  collect(machine, definition);
  const requests = [JSON.stringify({ v: 1, op: 'initialize', definition, input })];
  let head = decisions[0];
  for (const [i, { recorded }] of causes.entries()) {
    requests.push(JSON.stringify({ v: 1, op: 'step', definition, snapshot: head.snapshot, recorded }));
    if (decisions[i + 1].outcome === 'accepted') head = decisions[i + 1];
  }
  const from = await actor.at(revision);
  const genesis = await actor.replay();
  const suffix = await actor.replay({ from });
  assert.deepStrictEqual(genesis.entries, entries);
  assert.deepStrictEqual(suffix.entries, entries.slice(from.position + 1));
  assert.deepStrictEqual(suffix.checkpoint, genesis.checkpoint);
  assert.ok(suffix.entries.length && suffix.entries.length < entries.length);
  const flow = { machine, bindings, timeline: actor.timeline, input, causes, revision, sources, requests };
  return { name, flow, observed: { journal, decisions, hashes, genesis, suffix } };
}

async function capture({ booking, order, proof }, createActor) {
  const { entries } = await proof.inspect();
  assert.deepStrictEqual(entries.slice(0, 2).map(e => e.decision.snapshot.actors[1].incarnation), [1, 2]);
  return [
    await paired('booking', booking, 2, ['confirmed'], []),
    await paired('order', order, 1, ['shipped'], []),
    await paired('proof', proof, 1, ['preparing.layout.rendering', 'preparing.editorial.approved'], [[2, 'denied']]),
    await paired('retry', await retryHistory(createActor), 3, ['admitted'], [[4, 'stale']]),
  ];
}

// Frozen TS benchmark results at 13f8af6: includes the complete private journal,
// decisions, child fingerprints, genesis and suffix. Never refresh from Lean.
const baseline = {
  booking: '7c45197511dfbd29b13eb9f4bc9336ba5bd0e8b5f82593388886397723e8f782',
  order: 'bdfba160158628813ee966fc23367154ba328e35f16e9085d2c4b33d58f56250',
  proof: '0e5a1b60e6cdc29fc6b0c221bac1e08e4b3cd043695f54f89e96728be808cb7b',
  retry: '3ed2f4f206ed41ec4947fa049734d4a449f34e752ba9a87adcae854ff7f87416',
};

export async function leanInputs() {
  return withLean(async session => {
    const cases = await capture(await sharedExamples(session), session.createActor);
    for (const { name, observed } of cases) {
      assert.equal(createHash('sha256').update(canonical(observed)).digest('hex'), baseline[name], name);
    }
    return cases;
  });
}

// All differential and host benchmark expectations still come from TypeScript.
export async function inputs(useLean = false) {
  const { bookingHistory, orderHistory, proofHistory } = await import('../../../examples/histories.ts');
  const { createActor } = await import('../../../src/runtime.ts');
  const reference = await capture({ booking: await bookingHistory(), order: await orderHistory(),
    proof: await proofHistory() }, createActor);
  const cases = useLean ? await leanInputs() : reference;
  return cases.map(({ name, flow, observed }, i) => {
    const expected = reference[i].observed;
    if (useLean) assert.deepEqual(observed, expected, name);
    return { name, flow, expected };
  });
}
