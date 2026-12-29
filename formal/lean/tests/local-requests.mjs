// Independent read expectations first; cross-kernel checks are additional evidence.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { withLean } from '../../../src/lean.ts';
import { connect } from '../../../src/lean/client.ts';
import { verification } from '../../../src/lean/verification.ts';
import { prepareReadTargets } from '../../../src/verification/target.ts';
import { searchRequests } from '../../../src/verification/requests.ts';
import { verificationExample } from '../../../examples/counterexamples.mjs';
import { diagnostics, printing } from '../../../tests/requests.fixture.mjs';
import proof from '../../../examples/proof.machine.json';
import bindings from '../../../examples/proof.bindings.json';
import { withReprise } from '../client.mjs';

const build = process.env.VERIFIER_BUILD ?? 'native-read-test';
const demo = name => verificationExample(name, { requests: true });
const go = { recorded: { kind: 'event', event: { type: 'GO' } } };
const read = (field = 'key', fault = null) => ({ worker: 'print', src: 'printer.job@1', field, fault });
const site = '/machine/states/printing/invoke/input/key';
const notice = '/machine/states/notifying/invoke/input/reservationId';
const broken = () => {
  const request = printing();
  request.start.machine.input.code = 'id?';
  request.start.input.code = null;
  return request;
};

// An initial read succeeds. A raised event re-enters the SAME worker with
// a speculative null, and the final decision publishes neither invocation.
function reentry() {
  const { start } = printing();
  const m = start.machine;
  m.events = { GO: {}, AGAIN: {} };
  m.initial = 'idle';
  m.context = { code: 'private-original' };
  m.contextSchema = { code: 'id?' };
  m.states.idle = { on: { GO: { target: 'printing', assign: { code: '$input.code' }, raise: ['AGAIN'] } } };
  m.states.printing.invoke.input.key = '$context.code';
  m.states.printing.on = { AGAIN: { target: 'printing', assign: { code: null } } };
  return { start, search: { samples: [go, go], maxSteps: 8, maxStates: 3, maxDepth: 1 } };
}

function cedar() {
  const request = reentry();
  const m = request.start.machine;
  m.selectors = { permit: { op: 'value', body: { Value: true } } };
  m.states.idle.on.GO.guard = { selector: 'permit' };
  delete m.states.idle.on.GO.raise;
  return request;
}

await withLean(async k => {
  assert(k.capabilities.features.includes('requests'));
  const check = ({ start, search }) => k.searchRequests(start, search, build);
  const multiple = broken();
  const { machine, bindings: manifest } = multiple.start;
  machine.states.printing.invoke.input = { z: 'last', key: '$input.code', b: '$input.code', a: 'first' };
  manifest.workers['printer.job@1'].request = { z: 'id', key: 'id', b: 'id?', a: 'id' };
  const initial = await k.createActor(multiple.start);
  assert.deepEqual(await initial.reads(), [[read('a'), read('key', 'null')]]);
  const first = await check(multiple);
  assert.deepEqual(first.results.map(r => [r.site.field, r.triggers, r.status]),
    [['a', 1, 'Unknown'], ['key', 1, 'Violated'], ['z', 0, 'Unknown']]);
  assert.equal(first.evidence.domain.states, 0);
  const failed = first.results[1];
  assert.deepEqual([failed.firstFailure.position, failed.firstFailure.revision, failed.sampleIndexes], [0, null, []]);
  assert.deepEqual(failed.archive, await initial.export());
  assert.deepEqual(failed.archive.entries[0].decision, { outcome: 'failed', error: 'type', snapshot: null,
    projection: null, trace: [{ kind: 'enter', actor: 0, node: 'printing' }], intents: [] });
  // Same trace and type fault, different evaluated prefix: non-ID b faults first.
  manifest.workers['printer.job@1'].request.b = 'string';
  const earlier = await k.createActor(multiple.start);
  assert.deepEqual((await earlier.inspect()).entries[0].decision, failed.archive.entries[0].decision);
  assert.deepEqual(await earlier.reads(), [[read('a')]]);
  assert.deepEqual((await check(multiple)).results.map(r => r.triggers), [1, 0, 0]);
  await assert.rejects(check({ ...multiple, search: { ...multiple.search, maxStates: 0 } }));
  await assert.rejects(k.searchRequests(multiple.start, multiple.search, build, 2), /budget/);

  const child = { machine: proof, bindings, timeline: 'child', input: { issue: 'private-issue' } };
  const parent = await k.createActor(child);
  assert.equal((await parent.at(0)).pending.length, 1);
  assert.deepEqual(await parent.reads(), [[]]);
  assert.deepEqual((await check({ start: child, search: printing().search })).results, []);

  const request = reentry();
  const actor = await k.createActor(request.start);
  const checkpoint = await actor.at(0);
  const refused = await actor.record({ ...go, worker: {}, timeline: actor.timeline });
  const foreign = await actor.record({ ...go, timeline: 'elsewhere' });
  const attempt = await actor.send({ type: 'GO' });
  assert.deepEqual([refused, foreign, attempt].map(e => e.decision.outcome), ['invalid', 'stale', 'failed']);
  assert.deepEqual(attempt.decision.snapshot, checkpoint.decision.snapshot);
  assert.deepEqual(attempt.decision.intents, []);
  assert.deepEqual(await actor.reads(), [[], [], [], [read(), read('key', 'null')]]);
  const [r] = (await check(request)).results;
  assert.deepEqual([r.status, r.observations, r.triggers, r.sampleIndexes], ['Violated', 3, 4, [0]]);
  assert.deepEqual(r.archive.entries[1].decision, attempt.decision);
  assert.equal(r.archive.entries[1].timeline, `${actor.timeline}/read/0`);
  assert.deepEqual(r.firstFailure.transitions, ['/machine/states/idle/on/GO', '/machine/states/printing/on/AGAIN']);
  await actor.advance(1);
  await actor.send({ type: 'GO' }); // discarded future must still verify
  const prefix = { archive: await actor.export(), timeline: 'retained', revision: 1 };
  const [retained] = (await k.searchRequests(prefix, printing().search, build)).results;
  assert.deepEqual([retained.firstFailure.position, retained.sampleIndexes, retained.observations, retained.triggers],
    [3, [], 5, 2]);
  assert.deepEqual(retained.archive.entries, prefix.archive.entries.slice(0, 5));
  prefix.archive.entries[5].decision.trace = [];
  await assert.rejects(k.searchRequests(prefix, request.search, build), /diverged/i);

  // A stale worker wrapper must not re-enter printing, even when its bare outcome would.
  const retry = printing();
  retry.start.machine.states.printing.invoke.onDone.target = 'printing';
  const before = await k.createActor(retry.start);
  const [effect] = (await before.at(0)).pending;
  const done = { kind: 'done', result: {}, receipt: {} };
  const fork = await before.fork(0, 'retry');
  const [fresh] = (await fork.at(0)).pending;
  assert.equal((await fork.resolve(effect, done)).decision.outcome, 'stale');
  assert.equal((await fork.resolve({ ...fresh, request: {} }, done)).decision.outcome, 'stale');
  assert.equal((await fork.resolve(fresh, { kind: 'unknown' })).decision.outcome, 'unknown');
  assert.equal((await fork.resolve(fresh, done)).decision.outcome, 'accepted');
  assert.deepEqual(await fork.reads(), [[read()], [], [], [], [read()]]);
  assert.deepEqual(await before.reads(), [[read()]]);
  const retryStart = { archive: await fork.export(), revision: 1, timeline: 'again' };
  const retryReport = await k.searchRequests(retryStart, retry.search, build);
  assert.deepEqual(retryReport.results.map(r => [r.triggers, r.observations]), [[2, 5]]);
  assert.equal((await prepareReadTargets(retryStart, retryReport)).targets.length, 1);

  const entryAction = reentry();
  entryAction.start.machine.states.printing.entry = { assign: { code: null } };
  const [entryFault] = (await check(entryAction)).results;
  assert.deepEqual([entryFault.triggers, entryFault.firstFailure.transitions], [2, ['/machine/states/idle/on/GO']]);
  const nativeOnly = cedar();
  const accepted = await check(nativeOnly);
  assert.deepEqual([accepted.results[0].triggers, accepted.evidence.domain.states], [2, 2]); // duplicate edge
  assert.equal((await prepareReadTargets(nativeOnly.start, accepted)).targets.length, 1);
  await assert.rejects(searchRequests(nativeOnly.start, nativeOnly.search, build));
  for (const [limit, max, triggers] of [['maxSteps', 1, 1], ['maxStates', 1, 1], ['maxDepth', 0, 0]]) {
    const limited = await check({ ...nativeOnly, search: { ...nativeOnly.search, [limit]: max } });
    assert.deepEqual(limited.evidence.domain.limits, [limit]);
    assert.equal(limited.results[0].triggers, triggers);
  }
  // Every iteration charges a dequeue and a take. 50 reentries plus initialization.
  const cycle = printing();
  cycle.start.machine.events = { AGAIN: {} };
  cycle.start.machine.states.printing.entry = { raise: ['AGAIN'] };
  cycle.start.machine.states.printing.on = { AGAIN: { target: 'printing' } };
  const [exhausted] = (await check(cycle)).results;
  assert.deepEqual([exhausted.status, exhausted.triggers], ['Unknown', 51]);

  for (const name of ['booking', 'broken-booking', 'cleared-booking']) {
    const data = demo(name);
    const result = await check(data);
    const ts = await searchRequests(data.start, data.search, build);
    assert.deepEqual(result.results, ts.results);
    assert.deepEqual(result.evidence.domain, ts.evidence.domain);
    assert.equal(result.evidence.executionModel, 'lean/reprise-local/1');
    const target = await prepareReadTargets(data.start, result);
    assert.deepEqual(target, await prepareReadTargets(data.start, ts));
    result.results.reverse();
    await assert.rejects(prepareReadTargets(data.start, result), /site/);
  }
});

// Corrupt the private transport *after* native search or on fresh replay.
// Even the right failing field with a different ordered prefix must be rejected.
await withReprise(async raw => {
  for (const fault of ['decision', 'order', 'fault', 'site', 'count']) {
    const session = await connect({ ...raw, async local(method, args) {
      const answer = await raw.local(method, args);
      if (method === 'requests' && fault === 'count') answer.value.results[0].triggers = 0;
      if (method === 'requests' && fault === 'decision') answer.value.results[0].failure.suffix[0].trace = [];
      if (method === 'requests' && fault === 'site') answer.value.sites[0].field = 'different';
      if (method === 'reads' && fault === 'order') answer.value[1].reverse();
      if (method === 'reads' && fault === 'fault') answer.value[1][1].fault = 'invalid-id';
      return answer;
    } });
    const { start, search } = reentry();
    await assert.rejects(verification(session).searchRequests(start, search, build),
      fault === 'count' ? /without a trigger/ : /divergence|mismatch/);
  }
});

const dir = mkdtempSync(join(tmpdir(), 'read-check-'));
const file = join(dir, 'private-input.json'), witness = join(dir, 'private-output.json');
function cli(request, exit, required = false, ...args) {
  const source = typeof request === 'string' ? ['--demo', request] : [file];
  if (source[0] === file) writeFileSync(file, JSON.stringify(request), { mode: 0o600 });
  const run = spawnSync(process.execPath, ['scripts/verify.mjs', '--lean', ...(required ? ['--require-proof'] : []),
    '--requests', ...source, ...args], { cwd: resolve(import.meta.dir, '../../..'), timeout: 240_000, encoding: 'utf8',
    env: { PATH: process.env.PATH, VERIFIER_BUILD: build } });
  assert.ifError(run.error);
  assert.doesNotMatch(run.stdout + run.stderr, /private-|"(?:archive|snapshot|receipt|samples|reads|suffix|R7|C7|S9|A1)"|"context"\s*:/);
  assert.equal(run.status, exit, 'native verification exit');
  if (exit === 2) return assert.equal(run.stdout, '');
  assert.equal(run.stderr, '');
  const report = JSON.parse(run.stdout);
  assert.equal(report.requests.evidence.executionModel, 'lean/reprise-local/1');
  assert.equal(report.requests.evidence.verifierBuild, build);
  return report;
}
try {
  assert.equal(cli(printing(), 0).requests.results[0].status, 'Bounded');
  const invalid = printing();
  invalid.start.input = {};
  assert.equal(cli(invalid, 3).requests.results[0].reason, 'no-accepted-initialization');
  const optional = printing();
  optional.start.bindings.workers['printer.job@1'].request.key = 'id?';
  assert.equal(cli(optional, 3).requests.reason, 'no-required-id-reads');
  for (const [request, position, assignment, kind] of diagnostics(true)) {
    const report = cli(request, 1);
    assert.doesNotMatch(JSON.stringify(report), /readId|\$selectors|\$context|"plan"|"payload"/);
    const failed = report.requests.results.find(r => r.status === 'Violated');
    assert.equal(failed.firstFailure.position, position);
    assert.deepEqual(failed.derivation.writes.find(w => w.assignment === assignment).from, { kind });
    assert(failed.firstFailure.route.some(row => row.position === position && row.assignments.includes(assignment)));
  }
  const summary = cli('broken-booking', 1);
  assert.deepEqual([summary.results[0], summary.requests.results.find(r => r.id === notice)]
    .map(r => [r.status, r.firstFailure.position, r.firstFailure.revision]), [['Violated', 2, 2], ['Violated', 3, 2]]);
  cli(broken(), 2, false, '--witness', site, witness, '--draft', join(dir, 'draft'));
  assert.deepEqual(readdirSync(dir), ['private-input.json']);
  cli(broken(), 1, false, '--witness', site, witness);
  assert.equal(statSync(witness).mode & 0o077, 0);
  const archive = JSON.parse(readFileSync(witness, 'utf8'));
  assert.equal(archive.format, 'reprise-local/1');
  await withLean(async k => assert.deepEqual(await (await k.importJournal(archive)).reads(), [[read('key', 'null')]]));
  cli(broken(), 2, false, '--witness', site, witness);
  if (!process.argv.includes('--bounded')) {
    const pass = cli('booking', 0, true);
    assert.equal(pass.results[0].status, 'Proved');
    assert.equal(pass.requests.proofEvidence.sourceDigest, pass.proofEvidence.sourceDigest);
    assert.equal(pass.requests.results.length, 5);
    for (const r of pass.requests.results) {
      assert.deepEqual([r.status, r.searchStatus], ['Proved', 'Bounded']);
      assert.equal(r.proof.checker, 'Reprise.Verification.Requests.verify_sound');
      assert.deepEqual(r.proof.axioms.sort(), ['Classical.choice', 'Quot.sound', 'propext']);
    }
    const fail = cli(broken(), 1, true).requests.results[0];
    assert.deepEqual([fail.status, fail.firstFailure.position, fail.proof.status], ['Violated', 0, 'Unknown']);
    const unknown = cli(cedar(), 3, true).requests.results[0];
    assert.deepEqual([unknown.searchStatus, unknown.reason], ['Bounded', 'unsupported-chart']);
    cli(optional, 3, true);
    const tooMany = printing();
    for (let i = 0; i < 15; i++) {
      tooMany.start.bindings.workers['printer.job@1'].request[`key${i}`] = 'id';
      tooMany.start.machine.states.printing.invoke.input[`key${i}`] = '$input.code';
    }
    tooMany.companion = { machine: { id: 'Printer', version: '3' },
      properties: [{ id: 'safe', when: true, assert: true }] };
    cli(tooMany, 2, true); // shared budget: 16 required fields plus one companion
  }
  console.log('Native reads: ordered speculation, rollback, replay, search limits, CLI exits and privacy passed');
} finally { rmSync(dir, { recursive: true }); }
