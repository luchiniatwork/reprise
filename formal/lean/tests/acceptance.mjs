// Run explicitly from a reviewed checkout in the pinned shell. Never part of bun test.
// Reconstruct the expected targets from authored data, not the CLI's demo or proof adapters.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import booking from '../../../examples/booking.machine.json';
import bindings from '../../../examples/booking.bindings.json';
import reserved from '../../../examples/booking.properties.json';
import order from '../../../examples/order.machine.json';
import shipping from '../../../examples/order.properties.json';
import { compile } from '../../../src/compiler.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { importJournal } from '../../../src/runtime.ts';

const build = process.env.VERIFIER_BUILD;
const mode = process.argv.slice(2);
const specialist = mode.length === 2 && mode[0] === '--trusted' && mode[1] === 'notice';
assert(build?.trim() && (specialist || (mode.length === 1 && mode[0] === '--builtins')),
  'Set VERIFIER_BUILD and select --builtins or --trusted notice (see formal/lean/Custom.md first)');
const dir = mkdtempSync(join(tmpdir(), 'reprise-acceptance-'));
const sha = text => `sha256:${createHash('sha256').update(text).digest('hex')}`;
const digest = value => sha(canonical(value));
const sites = [
  { state: 'admitting', worker: 'entry', src: 'gate.admit@1', field: 'reservationId' },
  { state: 'notifying', worker: 'notice', src: 'mail.confirm@1', field: 'customerId' },
  { state: 'notifying', worker: 'notice', src: 'mail.confirm@1', field: 'reservationId' },
  { state: 'reserving', worker: 'reserve', src: 'inventory.reserve@1', field: 'seatId' },
  { state: 'reserving', worker: 'reserve', src: 'inventory.reserve@1', field: 'showId' },
];

function gate(expected, ...args) {
  const command = specialist ? ['scripts/verify-custom.mjs', '--require-proof', '--trusted', 'notice']
    : ['scripts/verify.mjs', '--require-proof'];
  const result = spawnSync(process.execPath, [...command, ...args], {
    env: { PATH: process.env.PATH, VERIFIER_BUILD: build }, encoding: 'utf8', timeout: 600_000,
  });
  assert.ifError(result.error);
  assert.doesNotMatch(result.stdout + result.stderr, /private-|"(C7|R7|RECEIPT|STALE|snapshot|archive|samples)"/);
  assert.equal(result.status, expected, result.stderr);
  assert.equal(result.stderr, '');
  const report = JSON.parse(result.stdout);
  assert.equal(!!report.custom, specialist);
  return report;
}

function checkSet({ evidence, proofEvidence, results }, { machine, definition, semantics, ...rules }) {
  for (const e of [evidence, proofEvidence]) {
    assert.equal(e.verifierBuild, build);
    assert.equal(e.fingerprint, definition.fingerprint);
    assert.equal(e.artifactDigest, digest(definition));
    assert.equal(e.semantics, semantics);
    assert.equal(e.propertiesDigest, digest({ semantics, ...rules }));
  }
  assert.equal(evidence.domain.kind, rules.id ? 'journal' : 'search');
  assert.equal(proofEvidence.domain.kind, 'kernel-histories');
  assert.match(proofEvidence.domain.initialize, rules.companion ? /accepted/ : /including failures/);
  assert.match(proofEvidence.domain.steps, /All finite sequences/);
  const ids = rules.companion?.properties.map(p => p.id) ?? (rules.sites
    ? sites.map(s => `/machine/states/${s.state}/invoke/input/${s.field}`) : [rules.id]);
  assert.deepEqual(results.map(r => r.id), ids);
  for (const [index, { status, proof }] of results.entries()) {
    const target = { machine, definition, semantics, ...rules, ...(!rules.id && { index }) };
    assert.equal(proof.targetDigest, digest(target));
    assert.equal(proof.status, status === 'Proved' ? 'Proved' : 'Unknown');
  }
}

async function builtins() {
  for (const broken of [false, true]) {
    const machine = structuredClone(order);
    if (broken) {
      delete machine.states.open.states.readyToShip.on;
      machine.states.open.on.DISPATCHED = { target: '#shipped' };
    }
    const report = gate(broken ? 1 : 0, '--demo', broken ? 'broken-order' : 'order');
    checkSet(report, { machine, definition: (await compile(machine)).definition,
      semantics: 'reprise-properties/1', companion: shipping });
    assert.deepEqual(report.results.map(r => r.status), [broken ? 'Violated' : 'Proved', 'Proved']);
    if (broken) assert.equal(report.results[0].firstFailure.position, 1);
  }
  // Same chart and rule IDs. Even unused worker bindings must change the target.
  // The other rule is true on the sample but outside the static fragment.
  const companion = structuredClone(shipping);
  companion.properties[1].when = true;
  companion.properties[1].assert = { eq: ['$input.customerId', 'private-sample'] };
  const file = join(dir, 'private-order.json');
  writeFileSync(file, JSON.stringify({ start: { machine: order, bindings, input: { customerId: 'private-sample' },
    timeline: 'private-check' }, companion, search: { samples: [], maxDepth: 0, maxSteps: 0, maxStates: 1 } }));
  const mixed = gate(3, file);
  checkSet(mixed, { machine: order, definition: (await compile(order, bindings)).definition,
    semantics: 'reprise-properties/1', companion });
  assert.deepEqual(mixed.results.map(r => [r.status, r.searchStatus]), [['Proved', 'Bounded'], ['Unknown', 'Bounded']]);
  assert.equal(mixed.results[1].triggers, 1);
  assert.equal(mixed.results[1].reason, 'unsupported-rule');
  console.log('PASS Order and broken Order; mixed proof gate rejects bounded-only evidence');
}

async function checkBooking(name) {
  const machine = structuredClone(booking);
  if (name === 'mismatch') machine.states.notifying.invoke.input.reservationId = '$input.customerId';
  if (name === 'broken-booking') machine.states.reserving.invoke.onError.target = 'reserved';
  const file = join(dir, 'private-notice.json');
  const args = specialist ? [] : ['--requests'];
  args.push('--demo', name);
  if (name === 'mismatch') args.push('--witness', file);
  const { definition } = await compile(machine, bindings);
  const report = gate(name === 'booking' ? 0 : 1, ...args);
  checkSet(report, { machine, definition, semantics: 'reprise-properties/1', companion: reserved });
  checkSet(report.requests, { machine, definition, semantics: 'reprise-request-ids/1', sites });
  const [state] = report.results;
  const read = report.requests.results[2];
  if (name === 'broken-booking') {
    assert.deepEqual([state, read].map(r => [r.status, r.firstFailure.position, r.firstFailure.revision]),
      [['Violated', 2, 2], ['Violated', 3, 2]]);
    assert.equal(read.firstFailure.fault, 'null');
    return;
  }
  assert.equal(state.status, 'Proved');
  assert(report.requests.results.every(r => r.status === 'Proved'));
  if (specialist) await checkNotice(report.custom, machine, definition, read, name === 'mismatch' ? file : null);
}

async function checkNotice(custom, machine, definition, read, file) {
  const statementDigest = sha(readFileSync('examples/proofs/notice/Statement.lean'));
  const approved = JSON.parse(readFileSync('scripts/custom/notice.lock.json', 'utf8'));
  checkSet(custom, { machine, definition, semantics: 'reprise-custom/1', id: 'notice-reservation-origin', statementDigest });
  const [rule] = custom.results;
  assert.equal(rule.triggers, 2);
  if (!file) {
    assert.equal(rule.proof.targetDigest, approved.targetDigest);
    assert.equal(rule.proof.statement, 'Reviewed.Property Reviewed.chart');
    assert.equal(rule.replayStatus, 'Bounded');
    assert.equal(rule.status, 'Proved');
    return;
  }
  assert.notEqual(rule.proof.targetDigest, approved.targetDigest);
  assert.equal(rule.proof.reason, 'different-reviewed-target');
  assert.equal(rule.status, 'Violated');
  assert.equal(rule.firstFailure.assertion, read.id);
  assert.equal(statSync(file).mode & 0o077, 0);
  const journal = (await importJournal(await Bun.file(file).json())).inspect();
  assert.equal(custom.evidence.domain.journalDigest, digest(journal));
  assert.equal(journal.entries[2].cause.recorded.result.reservationId, 'R7');
  for (const i of [3, 6]) assert.equal(journal.entries[i].decision.intents[0].request.reservationId, 'C7');
}

try {
  if (!specialist) await builtins();
  await checkBooking('booking');
  await checkBooking(specialist ? 'mismatch' : 'broken-booking');
  console.log(specialist ? 'PASS isolated notice proof and wrong but valid ID on both requests'
    : 'PASS Booking state and five reads; broken Booking settled violation and rolled-back read');
} finally {
  rmSync(dir, { recursive: true });
}
