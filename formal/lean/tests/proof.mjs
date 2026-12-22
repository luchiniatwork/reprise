// Run only in the pinned Lean shell. Do not mock a successful proof or load a package.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verificationExample } from '../../../examples/counterexamples.mjs';
import parallel from '../../../examples/proof.machine.json';
import bindings from '../../../examples/proof.bindings.json';
import { canonical } from '../../../src/compiler/data.ts';
import { fingerprint } from '../../../src/compiler/definition.ts';
import { createActor } from '../../../src/runtime.ts';
import { openCounterexample, searchProperties } from '../../../src/verification.ts';
import { prepareTargets } from '../../../src/verification/target.ts';
import { application, prove } from '../../../scripts/verify-proof.mjs';

const root = resolve(import.meta.dir, '../../..');
const dir = mkdtempSync(join(tmpdir(), 'reprise-proof-'));
const file = join(dir, 'private-request.json');
const witness = join(dir, 'private-witness.json');
const env = { ...process.env, VERIFIER_BUILD: 'proof-test' };
const read = path => JSON.parse(readFileSync(path, 'utf8'));

function cli(request, expected, ...args) {
  writeFileSync(file, canonical(request));
  const result = spawnSync(process.execPath, ['scripts/verify.mjs', '--require-proof', file, ...args], {
    cwd: root, env, encoding: 'utf8', timeout: 120_000,
  });
  assert.doesNotMatch(result.stdout + result.stderr, /private-|(#eval)|"samples"|"archive"|"snapshot"/);
  assert.equal(result.status, expected, result.stderr);
  if (expected === 2) return assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

async function order() {
  const request = verificationExample('order');
  const { start, companion, search } = request;
  const report = cli(request, 0);
  const { results, proofEvidence: evidence } = report;
  const bounded = await searchProperties(start, companion, search, 'proof-test');
  const { targets, identity } = await prepareTargets(start, companion, bounded);
  for (const [key, value] of Object.entries(identity)) assert.deepEqual(evidence[key], value);
  assert.equal(evidence.verifierBuild, 'proof-test');
  assert.match(evidence.sourceDigest, /^sha256:[0-9a-f]{64}$/);
  assert.match(evidence.toolchain.lean, /Lean \(version .*commit /);
  assert.equal(evidence.domain.kind, 'kernel-histories');
  assert.equal(evidence.checker, 'Reprise.Verification.Static.verify_sound');
  assert.deepEqual(results.map(r => r.triggers), [1, 0]);
  for (const [index, { status, searchStatus, proof }] of results.entries()) {
    assert.equal(status, 'Proved');
    assert.equal(searchStatus, 'Bounded');
    assert.equal(proof.theorem, 'Reprise.Local.checked');
    assert.equal(proof.statement, 'Reprise.Verification.Rule.Safe Reprise.Local.property Reprise.Local.chart');
    assert.deepEqual(proof.axioms.sort(), ['Classical.choice', 'Quot.sound', 'propext']);
    assert.equal(proof.targetDigest, targets[index].targetDigest);
    assert.equal(proof.ruleDigest, await fingerprint(canonical(companion.properties[index])));
    assert.equal(proof.applicationDigest, await fingerprint(application(targets[index].data)));
  }
  // Same fingerprint, wrong artifact. Even a direct invocation must recompile the source.
  const bad = JSON.parse(targets[0].data);
  bad.definition.input.customerId = 'string';
  const mismatch = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', '--stdin'], {
    input: application(canonical(bad)), cwd: join(root, 'formal/lean'), encoding: 'utf8',
  });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stdout + mismatch.stderr, /artifact mismatch/);
  const wrongStatement = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', '--stdin'], {
    input: `import Reprise.Proofs.Verification.Application
import Reprise.Proofs.Verification.Static.Order
open Reprise.Verification Lean
run_cmd do
  let _ ← Application.audit \`\`Static.Order.paid (← getConstInfo \`\`Static.Order.cancelled).type
`, cwd: join(root, 'formal/lean'), encoding: 'utf8',
  });
  assert.notEqual(wrongStatement.status, 0);
  assert.match(wrongStatement.stdout + wrongStatement.stderr, /unexpected theorem statement/);
  // Same rule ID, changed event. No samples to reproduce it, no universal claim either.
  companion.properties.length = 1;
  companion.properties[0].assert.previouslyAccepted = 'DISPATCHED';
  search.samples = [];
  const changed = cli(request, 3);
  assert.equal(changed.results[0].status, 'Unknown');
  assert.equal(changed.results[0].searchStatus, 'Bounded');
  assert.equal(changed.results[0].reason, 'open-obligations');
  assert.notEqual(changed.results[0].proof.ruleDigest, results[0].proof.ruleDigest);
  assert.notEqual(changed.proofEvidence.propertiesDigest, identity.propertiesDigest);
  cli({ ...request, proofEvidence: evidence }, 2);
  cli({ ...request, certificate: results[0].proof }, 2);
  companion.properties[0].assert.previouslyAccepted = 'private-missing';
  cli(request, 2);

  const broken = cli(verificationExample('broken-order'), 1, '--witness', results[0].id, witness);
  assert.deepEqual(broken.results.map(r => r.status), ['Violated', 'Proved']);
  assert.equal(broken.results[0].proof.reason, 'open-obligations');
  const { rule } = await openCounterexample(read(witness));
  assert.equal(rule.firstFailure.position, 1);
  assert.deepEqual(rule.firstFailure.transitions, ['/machine/states/open/on/DISPATCHED']);
  assert.notEqual(broken.proofEvidence.artifactDigest, evidence.artifactDigest);
}

async function other() {
  const hostile = 'private-"\\\n#eval IO.println "attacker"\n--\u0000\t${HOME} 💳';
  const machine = { format: 'statechart/1', id: 'Door', version: '7', initial: 'inside',
    input: { user: 'id' }, publicView: { user: '$input.user' }, events: { 'Door.Exit': { n: 'integer' } },
    contextSchema: { note: 'string' }, context: { note: hostile },
    states: { inside: { initial: 'room', states: { room: {} }, on: { 'Door.Exit': { target: '#street' } } },
      outside: { id: 'street', type: 'final' } } };
  const property = { id: 'left', when: { or: [false, { stateIn: 'outside' }, false] },
    assert: { and: [{ previouslyIn: 'inside' }, { not: { stateIn: 'inside.room' } }, { and: [true] }] } };
  const start = { machine, bindings, timeline: 'private-timeline', input: { user: 'private-name' } };
  const search = { samples: [{ recorded: { kind: 'event', event: { type: 'Door.Exit', n: 1 } } }],
    maxDepth: 2, maxStates: 4, maxSteps: 10 };
  const companion = { machine: { id: machine.id, version: machine.version }, properties: [property] };
  const actor = await createActor(start);
  const prefix = { archive: await actor.export(), revision: 0, timeline: 'private-fork' };
  const { results, proofEvidence } = cli({ start: prefix, companion, search }, 0);
  assert.equal(results[0].status, 'Proved');
  assert.equal(results[0].triggers, 1);
  assert.equal(proofEvidence.artifactDigest, await fingerprint(canonical(actor.inspect().definition)));
  // Even an internal replay/proof contradiction must not produce a report.
  const bounded = await searchProperties(start, companion, search, 'proof-test');
  bounded.results[0].status = 'Violated';
  await assert.rejects(prove({ start, companion }, bounded), /contradicts proof/);

  const request = { start, companion, search };
  property.assert = { eq: ['$context.note', hostile] };
  assert.equal(cli(request, 3).results[0].reason, 'unsupported-rule');
  property.assert = { and: [false, { eq: ['$context.missing', 'private-missing'] }] };
  cli(request, 2);
  property.assert = true;
  machine.states.inside.on['Door.Exit'].guard = true;
  assert.equal(cli(request, 3).results[0].reason, 'unsupported-chart');
  delete machine.states.inside.on['Door.Exit'].guard;
  machine.context.note = 'x'.repeat(128 * 1024);
  assert.equal(cli(request, 3).results[0].reason, 'resource-limit');
  // Safe but more than 32 points: the gate cannot silently truncate the invariant.
  const chain = { format: 'statechart/1', id: 'Chain', version: '1', initial: 's0', events: { NEXT: {} },
    states: Object.fromEntries(Array.from({ length: 33 }, (_, i) => [
      `s${i}`, i === 32 ? {} : { on: { NEXT: { target: `s${i + 1}` } } },
    ])) };
  const limited = cli({ start: { machine: chain, input: {}, timeline: 'test' },
    companion: { machine: { id: 'Chain', version: '1' }, properties: [{ ...property, when: true }] },
    search: { ...search, samples: [] } }, 3);
  assert.equal(limited.results[0].reason, 'no-proposal-within-limit');
  const unsupported = cli({ start: { machine: parallel, bindings, input: { issue: 'I1' }, timeline: 'test' },
    companion: { machine: { id: parallel.id, version: parallel.version }, properties: [{ ...property, when: true }] },
    search: { ...search, samples: [] } }, 3);
  assert.equal(unsupported.results[0].reason, 'unsupported-chart');
}

try {
  await order();
  await other();
  assert.deepEqual(readdirSync(dir).sort(), ['private-request.json', 'private-witness.json']);
  console.log('Kernel proof CLI: live Order, replay, other chart, private quotation and rejection checks passed');
} finally {
  rmSync(dir, { recursive: true });
}
