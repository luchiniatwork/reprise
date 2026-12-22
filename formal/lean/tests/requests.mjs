// Live CLI checks, deliberately outside the Bun-only test path.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { verificationExample } from '../../../examples/counterexamples.mjs';
import { canonical } from '../../../src/compiler/data.ts';
import { fingerprint } from '../../../src/compiler/definition.ts';
import { searchRequests } from '../../../src/verification/requests.ts';
import { prepareReadTargets } from '../../../src/verification/target.ts';
import { application, prove } from '../../../scripts/verify-proof.mjs';
import { printing } from '../../../tests/requests.fixture.mjs';

const root = resolve(import.meta.dir, '../../..');
const dir = mkdtempSync(join(tmpdir(), 'verify-reads-'));
const file = join(dir, 'private-request.json');
const id = '/machine/states/notifying/invoke/input/reservationId';
const notice = report => report.requests.results.find(r => r.id === id);

function cli(source, expected) {
  const args = typeof source === 'string' ? ['--demo', source] : [file];
  if (args[0] === file) writeFileSync(file, canonical(source), { mode: 0o600 });
  const result = spawnSync(process.execPath, ['scripts/verify.mjs', '--require-proof', '--requests', ...args], {
    cwd: root, env: { ...process.env, VERIFIER_BUILD: 'test' }, encoding: 'utf8', timeout: 240_000,
  });
  assert.doesNotMatch(result.stdout + result.stderr, /private-|"archive"|"snapshot"|"samples"|"R7"|"C7"/);
  assert.equal(result.status, expected, result.stderr);
  if (expected === 2) return assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  return JSON.parse(result.stdout);
}

async function booking() {
  const report = cli('booking', 0);
  assert.equal(report.results[0].status, 'Proved');
  assert.equal(report.results[0].proof.checker, 'Reprise.Verification.Invariants.verify_sound');
  assert.equal(report.results[0].derivation.state, '/machine/states/reserved');
  assert(report.results[0].derivation.incoming.includes('/machine/states/notifying/invoke/onError'));
  const { proofEvidence, results } = report.requests;
  assert.equal(proofEvidence.artifactDigest, report.proofEvidence.artifactDigest);
  assert.equal(proofEvidence.sourceDigest, report.proofEvidence.sourceDigest);
  assert.equal(proofEvidence.semantics, 'reprise-request-ids/1');
  assert.match(proofEvidence.domain.initialize, /including failures/);
  assert.equal(proofEvidence.passLimit, 32);
  assert.equal(proofEvidence.checker, 'Reprise.Verification.Requests.verify_sound');
  const { start, search } = verificationExample('booking', { requests: true });
  const { identity, targets } = await prepareReadTargets(start, await searchRequests(start, search, 'test'));
  for (const [key, value] of Object.entries(identity)) assert.deepEqual(proofEvidence[key], value);
  assert.equal(results.length, 5);
  for (const [i, result] of results.entries()) {
    const { status, searchStatus, proof } = result;
    assert.equal(status, 'Proved');
    assert.equal(searchStatus, 'Bounded');
    assert.equal(proof.statement, 'Reprise.Verification.Requests.Safe Reprise.Local.chart Reprise.Local.property');
    assert.equal(proof.checker, proofEvidence.checker);
    assert.deepEqual(proof.axioms.sort(), ['Classical.choice', 'Quot.sound', 'propext']);
    assert.equal(proof.targetDigest, targets[i].targetDigest);
    assert.equal(proof.ruleDigest, await fingerprint(canonical(result.site)));
    assert.equal(proof.applicationDigest, await fingerprint(application(targets[i].data)));
  }
  assert.equal(notice(report).triggers, 1);
  const [write] = notice(report).derivation.writes;
  assert.equal(write.assignment, '/machine/states/reserving/invoke/onDone/assign/reservationId');
  assert.deepEqual(write.from, { kind: 'result', type: 'id', worker: 'reserve',
    schema: '/bindings/workers/inventory.reserve@1/result/reservationId' });
  // Even a raw invocation of the Lean driver rejects a changed site list.
  const tampered = JSON.parse(targets[0].data);
  tampered.sites[0].src = 'inventory.reserve@1';
  const mismatch = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', '--stdin'], {
    input: application(canonical(tampered)), cwd: join(root, 'formal/lean'), encoding: 'utf8',
  });
  assert.notEqual(mismatch.status, 0);
  assert.match(mismatch.stdout + mismatch.stderr, /request sites mismatch/);

  for (const name of ['broken-booking', 'cleared-booking']) {
    const negative = cli(name, 1);
    const broken = name === 'broken-booking';
    assert.equal(negative.results[0].status, broken ? 'Violated' : 'Unknown');
    assert.equal(negative.results[0].firstFailure?.position, broken ? 2 : undefined);
    assert.notEqual(notice(negative).proof.targetDigest, notice(report).proof.targetDigest);
    const read = notice(negative);
    assert.equal(read.status, 'Violated');
    assert.equal(read.proof.reason, 'open-obligations');
    assert.equal(read.firstFailure.position, 3);
    assert.equal(read.firstFailure.revision, 2);
    assert.equal(read.firstFailure.assertion, id);
    assert.equal(negative.requests.results.find(r => r.site.worker === 'entry').status, 'Unknown');
  }
}

async function initial() {
  const request = printing();
  const report = cli(request, 0);
  assert.equal(report.results, undefined);
  const [first] = report.requests.results;
  assert.equal(first.status, 'Proved');
  assert.equal(first.triggers, 1);
  assert.equal(first.binding, '/bindings/workers/printer.job@1/request/key');
  cli({ ...request, proofEvidence: report.requests.proofEvidence }, 2);
  const reads = await searchRequests(request.start, request.search, 'test');
  reads.results[0].status = 'Violated';
  await assert.rejects(prove(request, null, reads), /contradicts proof/);
  request.start.machine.input.code = 'id?';
  const weak = cli(request, 3).requests.results[0];
  assert.equal(weak.reason, 'open-obligations');
  assert.equal(weak.searchStatus, 'Bounded');
  assert.notEqual(weak.proof.targetDigest, first.proof.targetDigest);
  request.start.input.code = null;
  const failed = cli(request, 1).requests.results[0];
  assert.equal(failed.firstFailure.position, 0);
  assert.equal(failed.firstFailure.revision, null);
  assert.equal(failed.status, 'Violated');
  // Match the translated term after Lean folds singleton Boolean groups.
  const other = printing();
  other.start.machine.context = { job: null };
  other.start.machine.contextSchema = { job: 'id?' };
  for (const edge of ['onDone', 'onError']) {
    other.start.machine.states.printing.invoke[edge].assign = [{ job: '$input.code' }];
  }
  other.companion = { machine: { id: 'Printer', version: '3' }, properties: [{ id: 'done-has-job',
    when: { or: [{ stateIn: 'done' }] }, assert: { not: { and: [{ eq: ['$context.job', null] }] } } }] };
  const [state] = cli(other, 0).results;
  assert.equal(state.status, 'Proved');
  assert.equal(state.proof.checker, 'Reprise.Verification.Invariants.verify_sound');
  assert(state.derivation.writes.some(w => w.assignment.endsWith('/onDone/assign/0/job')));
  const unsupported = printing();
  unsupported.start.machine.states.printing.entry = { raise: ['NEXT'] };
  unsupported.start.machine.events = { NEXT: {} };
  assert.equal(cli(unsupported, 3).requests.results[0].reason, 'unsupported-chart');
}

try {
  await booking();
  await initial();
  assert.deepEqual(readdirSync(dir), ['private-request.json']);
  console.log('Live state and request proofs: Booking, p2/p3, rollback, initial reads and rejection checks passed');
} finally {
  rmSync(dir, { recursive: true });
}
