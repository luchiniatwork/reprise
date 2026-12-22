// Explicit trusted job only, outside bun test, check.sh and CI. Tests use one
// fresh isolated library; each candidate is compiled and audited separately.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical } from '../../../src/compiler/data.ts';
import { fingerprint } from '../../../src/compiler/definition.ts';
import { demo, notice } from '../../../scripts/custom/notice.mjs';
import { snapshot, withLibrary } from '../../../scripts/custom/isolated.mjs';
import { replay, prepare, checkInJob } from '../../../scripts/verify-custom.mjs';
import approved from '../../../scripts/custom/notice.lock.json';

const root = resolve(import.meta.dir, '../../..');
const dir = mkdtempSync('/tmp/reprise-review-tests-');
const build = 'isolated-custom-test';
const prepareDemo = name => prepare(notice, demo(name), build, approved.pins.statementDigest);
const idPath = '/machine/states/notifying/invoke/input/reservationId';

// Compare the *entire* decision sequence on these local histories with the
// ordinary Lean kernel. Only escaped ASCII test data varies, never Lean syntax.
function kernel(job, { archive: { entries, machine, definition } }) {
  const inputs = entries.map(({ cause }) => cause.recorded ?? cause.input);
  const data = canonical({ machine, definition, inputs });
  assert.match(data, /^[ -~]+$/);
  const escaped = Array.from(data, c => `\\x${c.charCodeAt(0).toString(16)}`).join('');
  const decisions = job.check(`import Reprise.Proofs.Verification.Target
open Lean Reprise Reprise.Verification
#eval show IO Unit from do
  let data ← IO.ofExcept (Json.parse "${escaped}")
  let chart ← Target.definition data
  let input :: xs := (← IO.ofExcept (data.getObjValD "inputs").getArr?).toList | throw (IO.userError "empty")
  let some (h, _) := Verification.run chart input xs | throw (IO.userError "not reachable")
  IO.println (toJson (h.reverse.map (·.decision))).compress
`, 60_000);
  assert.deepEqual(decisions, entries.map(e => e.decision));
}

async function portable(name) {
  const { turns } = JSON.parse(readFileSync(join(root, `tests/cases/booking-${name}.case.json`), 'utf8'));
  const request = demo('booking');
  const workers = new Map();
  request.start.input = turns[0].input;
  request.attempts = turns.slice(1).map(({ input: recorded, expect }) => {
    for (const work of expect['/intents'] ?? []) workers.set(work.generation, { src: work.src, request: work.request });
    if (recorded.kind === 'event') return { recorded };
    return { recorded, worker: workers.get(recorded.generation) ?? workers.get(1) };
  });
  const run = await replay(notice, request);
  assert.deepEqual(run.archive.entries.map(e => e.decision.outcome), turns.map(t => t.expect['/outcome']));
  assert.equal(run.observed.triggers, name === 'retry' ? 2 : 0);
  assert.equal(run.observed.firstFailure, null);
  return run;
}

async function observations(job) {
  for (const name of ['retry', 'correlation']) kernel(job, await portable(name));
  // Publish at initialization with no prior success: not vacuously safe.
  const initial = demo('mismatch');
  initial.start.machine.initial = 'notifying';
  initial.attempts = [];
  const atStart = await replay(notice, initial);
  assert.equal(atStart.observed.firstFailure.position, 0);
  assert.equal(atStart.observed.firstFailure.result, null);
  kernel(job, atStart);
  // The first result matches C7. Only the second result matters on retry.
  const second = demo('mismatch');
  second.start.machine.states.notifying.invoke.onError.target = 'draft';
  const [reserve, success, confirm, failed] = second.attempts;
  const again = structuredClone(success);
  again.recorded.generation = 3;
  success.recorded.result.reservationId = 'C7';
  second.attempts = [reserve, success, confirm, failed, reserve, again, confirm];
  const later = await replay(notice, second);
  assert.equal(later.observed.firstFailure.position, 7);
  assert.equal(later.observed.firstFailure.result, '/entries/6/cause/recorded/result/reservationId');
  kernel(job, later);
  const wrapped = demo('booking');
  const reply = structuredClone(wrapped.attempts[1]);
  reply.recorded = { kind: 'deliver', actor: 0, recorded: reply.recorded };
  wrapped.attempts.splice(1, 0, reply);
  const delivered = await replay(notice, wrapped);
  assert.equal(delivered.archive.entries[2].decision.outcome, 'invalid');
  assert.equal(delivered.observed.firstFailure, null);
  assert.equal(delivered.observed.triggers, 2);
  kernel(job, delivered);
  const failedRead = demo('booking');
  failedRead.start.machine.states.reserved.on.CONFIRM.assign = { reservationId: null };
  failedRead.attempts.length = 3;
  const rolledBack = await replay(notice, failedRead);
  assert.equal(rolledBack.archive.entries.at(-1).decision.outcome, 'failed');
  assert.equal(rolledBack.observed.triggers, 0);
  kernel(job, rolledBack);
}

async function proofs(job) {
  const good = await prepareDemo('booking');
  const bad = await prepareDemo('mismatch');
  for (const item of [good, bad]) {
    kernel(job, item.run);
    const { entries } = item.run.archive;
    assert.equal(entries[2].cause.recorded.result.reservationId, 'R7');
    assert.equal(entries[2].cause.recorded.receipt.reservationId, 'RECEIPT');
    assert.equal(entries[5].decision.outcome, 'stale');
    assert.equal(entries[7].decision.outcome, 'stale');
    const broken = item === bad;
    for (const i of [3, 6]) assert.equal(entries[i].decision.intents[0].request.reservationId, broken ? 'C7' : 'R7');
    const { code, report } = await checkInJob(item, approved, job);
    assert.equal(code, broken ? 1 : 0);
    assert.equal(report.results[0].status, 'Proved');
    assert.equal(report.requests.results.find(r => r.id === idPath).status, 'Proved');
    assert.doesNotMatch(JSON.stringify(report), /"C7"|"R7"|"RECEIPT"|"snapshot"|"archive"|"samples"/);
    const { results: [result], evidence, proofEvidence } = report.custom;
    assert.equal(evidence.artifactDigest, report.requests.proofEvidence.artifactDigest);
    assert.equal(evidence.artifactDigest, proofEvidence.artifactDigest);
    assert.equal(proofEvidence.verifierBuild, build);
    for (const [key, digest] of Object.entries(approved.pins)) assert.equal(proofEvidence[key], digest);
    assert.equal(result.triggers, 2);
    assert.equal(result.proof.targetDigest, await fingerprint(item.target.data));
    if (broken) {
      assert.equal(result.status, 'Violated');
      assert.equal(result.proof.status, 'Unknown');
      assert.equal(result.proof.reason, 'different-reviewed-target');
      assert.equal(result.firstFailure.position, 3);
      assert.equal(result.firstFailure.assertion, idPath);
    } else {
      assert.equal(result.status, 'Proved');
      assert.equal(result.replayStatus, 'Bounded');
      assert.equal(result.proof.statement, 'Reviewed.Property Reviewed.chart');
      assert.equal(result.proof.theorem, 'Proof.checked');
      assert.deepEqual(result.proof.axioms.sort(), ['Classical.choice', 'Quot.sound', 'propext']);
      assert.equal(result.proof.targetDigest, approved.targetDigest);
    }
  }
  // A stale target is insufficient, even when no sample reaches the trigger.
  const noTrigger = demo('mismatch');
  noTrigger.attempts = [];
  const incomplete = await checkInJob(await prepare(notice, noTrigger, build, approved.pins.statementDigest), approved, job);
  assert.equal(incomplete.code, 3);
  assert.equal(incomplete.report.custom.results[0].status, 'Unknown');
  await assert.rejects(job.consumer(bad.target, notice, approved), /Unreviewed target/);
  // Even changing the trusted digest cannot bypass the independent Lean comparison.
  await assert.rejects(job.consumer(bad.target, notice, { ...approved, targetDigest: bad.target.targetDigest }),
    /wrong reviewed chart/);
  const changed = JSON.parse(good.target.data);
  changed.definition.sourceMap.draft = '/bad';
  const data = canonical(changed);
  const targetDigest = await fingerprint(data);
  await assert.rejects(job.consumer({ ...good.target, data, targetDigest }, notice, { ...approved, targetDigest }),
    /artifact mismatch/);
  return good;
}

async function negatives(job, good) {
  const registration = { ...notice, directory: dir };
  const { files } = await snapshot(notice);
  for (const [path, data] of Object.entries(files)) writeFileSync(join(dir, path), data);
  const proofFile = join(dir, 'Proof.lean');
  const source = files['Proof.lean'];
  // These are fixed, reviewed *test* sources. Re-pin each deliberately to
  // actually exercise elaboration and replay, not just digest rejection.
  async function candidate(body) {
    writeFileSync(proofFile, body);
    const pins = { ...approved.pins, packageDigest: await fingerprint(canonical({ ...files, 'Proof.lean': body })) };
    return job.consumer(good.target, registration, { ...approved, pins });
  }
  const header = 'import Statement\n';
  const theorem = 'theorem Proof.checked : Reviewed.Property Reviewed.chart';
  const extra = header + `${theorem} → Reviewed.Property Reviewed.chart := fun h => h\n`;
  await assert.rejects(candidate(extra), /wrong closed type/);
  await assert.rejects(candidate(header + 'theorem Proof.checked : True := True.intro\n'), /wrong closed type/);
  await assert.rejects(candidate(source.replace('theorem checked : Reviewed.Property Reviewed.chart',
    'def other := Reviewed.chart\ntheorem checked : Reviewed.Property other')), /wrong closed type/);
  const axiom = header + 'axiom invented : False\ntheorem hidden : False := invented\n' + `${theorem} := False.elim hidden\n`;
  await assert.rejects(candidate(axiom), /unexpected consumer declaration/);
  const hole = header + 'set_option warningAsError false\n' + `${theorem} := by sorry\n`;
  await assert.rejects(candidate(hole), /unexpected dependency: sorryAx/);
  await assert.rejects(candidate(source.replace(header, header + 'import Reprise.Proofs.Verification.Target\n')),
    /unexpected consumer imports/);
  // No theorem, no verdict. Printing a fake attestation cannot pass.
  await assert.rejects(candidate(header + '#eval IO.println "Proved"\n'), /missing theorem/);
  assert.equal((await candidate(header + `${theorem} := by fail\n`)).status, 'Unknown');
  // Probe the actual elaboration namespace, not a test of the argument list.
  process.env.REPRISE_TEST_CREDENTIAL = 'must-not-leak';
  const probe = `#eval show IO Unit from do
  for key in ["HOME", "SSH_AUTH_SOCK", "REPRISE_TEST_CREDENTIAL"] do
    if (← IO.getEnv key).isSome then throw (IO.userError "inherited environment")
  for path in ["/home", "/root", "/run", "/work/.lake", "/target.json", "/bin/sh"] do
    if ← System.FilePath.pathExists path then throw (IO.userError "unexpected mount")
  let links ← IO.FS.readFile "/proc/net/dev"
  unless (links.splitOn ":").length == 2 && links.contains "lo:" do throw (IO.userError "network visible")
`;
  assert.equal((await candidate(source.replace(header, header + probe))).status, 'Proved');
  // Changing the source without review cannot reuse that successful object.
  await assert.rejects(job.consumer(good.target, registration, approved), /Unreviewed consumer/);
  writeFileSync(proofFile, source);
  writeFileSync(join(dir, 'Statement.lean'), files['Statement.lean'] + '\n');
  await assert.rejects(job.consumer(good.target, registration, approved), /Unreviewed consumer/);
  writeFileSync(join(dir, 'Statement.lean'), files['Statement.lean']);
  writeFileSync(join(dir, 'lean-toolchain'), 'leanprover/lean4:v4.0.0\n');
  await assert.rejects(job.consumer(good.target, registration, approved), /Incompatible toolchain/);
  writeFileSync(join(dir, 'lean-toolchain'), files['lean-toolchain']);
  unlinkSync(proofFile);
  writeFileSync(join(dir, 'Proof.olean'), 'fake');
  await assert.rejects(job.consumer(good.target, registration, approved), /ENOENT/);
}

async function inputs() {
  await assert.rejects(withLibrary({ ...notice, supportModule: 'Reprise.Custom.V1' }, approved.pins,
    () => assert.fail()), /Unreviewed inputs/);
  for (const field of ['supportDigest', 'statementDigest', 'toolchainDigest', 'packageDigest', 'driverDigest']) {
    await assert.rejects(withLibrary(notice, { ...approved.pins, [field]: 'stale' }, () => assert.fail()), /Unreviewed/);
  }
  const path = join(dir, 'request.json');
  const args = ['scripts/verify-custom.mjs', '--require-proof', '--trusted', 'notice', path];
  for (const request of [{ ...demo('booking'), custom: { status: 'Proved' } },
    { ...demo('booking'), package: dir }, { ...demo('booking'), attempts: [{ recorded: {}, command: 'bad' }] }]) {
    await assert.rejects(prepare(notice, request, build, approved.pins.statementDigest), /Invalid custom|Unsupported recorded/);
    writeFileSync(path, canonical(request));
    for (const command of [args, ['scripts/verify.mjs', path]]) {
      const r = spawnSync(process.execPath, command, { cwd: root, encoding: 'utf8', timeout: 15_000,
        env: { PATH: '', VERIFIER_BUILD: build } });
      assert.equal(r.status, 2);
      assert.equal(r.stdout, '');
      assert.doesNotMatch(r.stderr, /"C7"|"R7"/);
    }
  }
  // The ordinary demo requires neither a toolchain nor specialist code.
  const r = spawnSync(process.execPath, ['scripts/verify.mjs', '--demo', 'booking'], {
    cwd: root, encoding: 'utf8', env: { PATH: '', VERIFIER_BUILD: build },
  });
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).custom, undefined);
}

try {
  await inputs();
  await withLibrary(notice, approved.pins, async job => {
    await observations(job);
    const good = await proofs(job);
    await negatives(job, good);
  });
  console.log('Isolated notice proofs, full kernel decisions, C7/R7 replay, pins and negative packages passed');
} finally {
  rmSync(dir, { recursive: true, force: true });
}
