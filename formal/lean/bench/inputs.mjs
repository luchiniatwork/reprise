// Generate the paired inputs once, outside every timing region. Only Bun loads
// histories.ts (its JSON imports don't specify Node import attributes).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { bookingHistory, orderHistory, proofHistory } from '../../../examples/histories.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { createActor } from '../../../src/runtime.ts';

function read(path) {
  return JSON.parse(readFileSync(new URL('../../../' + path, import.meta.url), 'utf8'));
}

async function retryHistory() {
  const { machine, bindings, turns } = read('tests/cases/booking-retry.case.json');
  const actor = await createActor({ machine: read(machine.file), bindings: read(bindings.file),
    timeline: 'booking/retry', input: turns[0].input });
  const effects = new Map();
  for (const { input } of turns.slice(1)) {
    if (input.kind === 'event') {
      const entry = actor.send(input.event);
      for (const effect of actor.at(entry.revision).pending) effects.set(effect.generation, effect);
    } else {
      // Keep earlier captures: the stale generation 1 reply follows generation 2.
      const { generation, id, ...outcome } = input;
      const effect = effects.get(generation);
      assert.equal(effect.id, id);
      actor.resolve(effect, outcome);
    }
  }
  const { entries } = actor.inspect();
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

function paired(name, actor, revision, final, refusals) {
  const journal = actor.inspect();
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
  const from = actor.at(revision);
  const genesis = actor.replay();
  const suffix = actor.replay({ from });
  assert.deepStrictEqual(genesis.entries, entries);
  assert.deepStrictEqual(suffix.entries, entries.slice(from.position + 1));
  assert.deepStrictEqual(suffix.checkpoint, genesis.checkpoint);
  assert.ok(suffix.entries.length && suffix.entries.length < entries.length);
  const flow = { machine, bindings, timeline: actor.timeline, input, causes, revision, sources, requests };
  return { name, flow, expected: { journal, decisions, hashes, genesis, suffix } };
}

export async function inputs() {
  const proof = await proofHistory();
  const { entries } = proof.inspect();
  assert.deepStrictEqual(entries.slice(0, 2).map(e => e.decision.snapshot.actors[1].incarnation), [1, 2]);
  return [
    paired('booking', await bookingHistory(), 2, ['confirmed'], []),
    paired('order', await orderHistory(), 1, ['shipped'], []),
    paired('proof', proof, 1, ['preparing.layout.rendering', 'preparing.editorial.approved'], [[2, 'denied']]),
    paired('retry', await retryHistory(), 3, ['admitted'], [[4, 'stale']]),
  ];
}
