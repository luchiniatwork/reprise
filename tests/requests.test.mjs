import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verificationExample } from '../examples/counterexamples.mjs';
import { step } from '../src/core.ts';
import { createActor, importJournal } from '../src/runtime.ts';
import { searchProperties } from '../src/verification.ts';
import { inspectReads, searchRequests } from '../src/verification/requests.ts';
import { prepareReadTargets } from '../src/verification/target.ts';
import { derivation, route } from '../src/evidence/sources.ts';
import { diagnostics, printing } from './requests.fixture.mjs';

const demo = name => verificationExample(name, { requests: true });
const reads = ({ start, search }) => searchRequests(start, search, 'test');
const id = '/machine/states/notifying/invoke/input/reservationId';
const notice = report => report.results.find(x => x.id === id);
const confirm = '/machine/states/reserved/on/CONFIRM';
const reserve = '/machine/states/reserving/invoke';

test('p2 is a settled violation, p3 is a failed read with no capture; replay the actual attempts', async () => {
  const data = demo('broken-booking');
  const { start, companion, search } = data;
  const state = await searchProperties(start, companion, search, 'test');
  expect(state.results[0]).toMatchObject({ status: 'Violated', firstFailure: { position: 2, revision: 2 } });
  const result = notice(await reads(data));
  expect(result).toMatchObject({ status: 'Violated', triggers: 2, sampleIndexes: [0, 1, 3],
    site: { state: 'notifying', worker: 'notice', src: 'mail.confirm@1', field: 'reservationId' },
    binding: '/bindings/workers/mail.confirm@1/request/reservationId',
    firstFailure: { position: 3, revision: 2, assertion: id, fault: 'null', error: 'type', transitions: [confirm] } });
  expect(result.firstFailure.route[1]).toEqual({ position: 2, transition: `${reserve}/onError`, assignments: [] });
  const actor = await importJournal(result.archive);
  const { entries } = actor.inspect();
  expect(entries[3].decision).toMatchObject({ outcome: 'failed', intents: [], snapshot: entries[2].decision.snapshot });
  expect(entries[3].cause.recorded).toEqual(search.samples[3].recorded);
  // Preserve the failed turn in a retained prefix. Do not roll it into a revision.
  actor.advance(1);
  const prefix = { archive: await actor.export(), timeline: 'prefix', revision: 3 };
  expect(notice(await searchRequests(prefix, { ...search, samples: [] }, 'test')))
    .toMatchObject({ status: 'Violated', sampleIndexes: [], firstFailure: result.firstFailure });
  prefix.archive.entries[3].decision.trace = [];
  await expect(searchRequests(prefix, search, 'test')).rejects.toThrow('diverged');
});

test('clearing, missing assignment and an earlier unrelated type error have different explanations', async () => {
  const cleared = demo('cleared-booking');
  const { start, companion, search } = cleared;
  const state = await searchProperties(start, companion, search, 'test');
  expect(state.results[0]).toMatchObject({ status: 'Bounded', triggers: 1, firstFailure: null });
  const result = notice(await reads(cleared));
  expect(result).toMatchObject({ status: 'Violated', sampleIndexes: [0, 2, 3] });
  expect(result.firstFailure.route.at(-1).assignments).toEqual([`${confirm}/assign/reservationId`]);
  expect(result.archive.entries[3].decision.snapshot.actors[0].context.reservationId).toBe('R7');
  const missing = demo('booking');
  delete missing.start.machine.states.reserving.invoke.onDone.assign;
  const failure = notice(await reads(missing));
  expect(failure.derivation.writes).toEqual([]);
  expect(failure.firstFailure.route[1]).toMatchObject({ transition: `${reserve}/onDone`, assignments: [] });
  // customerId sorts first and faults; reservationId is not evaluated on that attempt.
  missing.start.machine.states.notifying.invoke.input.customerId = '$context.reservationId';
  const other = await reads(missing);
  expect(other.evidence.domain.outcomes.failed).toBe(1);
  expect(notice(other)).toMatchObject({ status: 'Bounded', triggers: 0, firstFailure: null });
  expect(other.results.filter(r => r.status === 'Violated').map(r => r.site.field)).toEqual(['customerId']);
  missing.start.bindings.workers['mail.confirm@1'].request.before = 'string';
  missing.start.machine.states.notifying.invoke.input.before = '$context.reservationId';
  const unrelated = await reads(missing);
  expect(unrelated.evidence.domain.outcomes.failed).toBe(1);
  expect(unrelated.results.some(r => r.status === 'Violated')).toBe(false);
});

test('read diagnostics preserve root entry, exit and array pointers, including initialization', async () => {
  for (const [request, position, assignment, kind] of diagnostics()) {
    const failed = (await reads(request)).results.find(r => r.status === 'Violated');
    expect(failed.firstFailure.position).toBe(position);
    const write = failed.derivation.writes.find(w => w.assignment === assignment);
    expect(write.from).toEqual({ kind });
    const row = failed.firstFailure.route.find(r => r.assignments.includes(assignment));
    expect(row.position).toBe(position);
    if (assignment.includes('/CONFIRM/')) {
      expect(row.transition).toBe(confirm + '/0');
      expect(row.assignments).toEqual([confirm + '/0/assign/0/reservationId', assignment]);
    } else {
      expect(row.transition).toBeNull();
      expect(row.action).toBe(assignment.split('/assign/')[0]);
    }
    expect(JSON.stringify([failed.derivation, failed.firstFailure])).not.toMatch(/private-/);
  }
});

test('selection before a failing exit is not evidence of an assignment or read', async () => {
  const { start, search } = printing();
  const m = start.machine;
  m.input.code = 'id?';
  start.input.code = null;
  m.contextSchema = { job: 'id?', required: 'id', sequence: 'integer' };
  m.context = { job: 'before', required: 'existing', sequence: 0 };
  m.initial = 'ready';
  m.events = { GO: {} };
  m.states.ready = { entry: { assign: { sequence: { add: [2, 3] } } },
    exit: { assign: { required: '$input.code' } },
    on: { GO: { target: 'printing', assign: { job: null } } } };
  m.states.printing.invoke.input.key = '$context.job';
  const actor = await createActor(start);
  const attempt = actor.send({ type: 'GO' });
  expect(attempt.decision.outcome).toBe('failed');
  const { definition, entries } = actor.inspect();
  const info = derivation(m, definition, 'printing', '$context.job');
  expect(info.writes).toHaveLength(1);
  expect(route(definition, entries, info)).toEqual([
    { position: 1, transition: '/machine/states/ready/on/GO', assignments: [] },
  ]);
  expect(derivation(m, definition, 'printing', '$context.sequence').writes[0].from).toEqual({ kind: 'computed' });
  const sample = { recorded: { kind: 'event', event: { type: 'GO' } } };
  const report = await reads({ start, search: { ...search, maxDepth: 1, maxSteps: 1, samples: [sample] } });
  expect(report.results[0]).toMatchObject({ triggers: 0, firstFailure: null, status: 'Bounded' });
});

test('no sample is not a counterexample; binding, exact source and complete site order are pinned', async () => {
  const data = demo('broken-booking');
  data.search.samples = [];
  const report = await reads(data);
  expect(notice(report)).toMatchObject({ status: 'Bounded', triggers: 0, firstFailure: null });
  const { identity, targets } = await prepareReadTargets(data.start, report);
  expect(targets).toHaveLength(5);
  expect(new Set(targets.map(t => t.ruleDigest)).size).toBe(5);
  const changed = structuredClone(data);
  changed.start.machine.states.notifying.invoke.input.reservationId = '$input.customerId';
  await expect(prepareReadTargets(changed.start, report)).rejects.toThrow('identity');
  const changedReport = await reads(changed);
  expect(changedReport.evidence.propertiesDigest).toBe(identity.propertiesDigest);
  expect(changedReport.evidence.artifactDigest).not.toBe(identity.artifactDigest);
  data.start.bindings.workers['mail.confirm@1'].request.reservationId = 'id?';
  await expect(prepareReadTargets(data.start, report)).rejects.toThrow('identity');
  expect(notice(await reads(data))).toBeUndefined();
  changedReport.results.reverse();
  await expect(prepareReadTargets(changed.start, changedReport)).rejects.toThrow('site');
  changedReport.results.pop();
  await expect(prepareReadTargets(changed.start, changedReport)).rejects.toThrow('Missing');
});

test('admission, retries, stale and unknown generations, invalid results and overflow use actual evaluator order', async () => {
  for (const [name, expectedReads] of [['admission', 1], ['retry', 2], ['correlation', 0]]) {
    const { turns } = await Bun.file(`${import.meta.dir}/cases/booking-${name}.case.json`).json();
    const { start, search } = demo('booking');
    const actor = await createActor(start);
    const captured = new Map();
    let count = 0;
    for (const { input, expect: expected } of turns.slice(1)) {
      const pending = captured.get(input.generation) ?? captured.get(1);
      const entry = input.kind === 'event' ? actor.send(input.event) : actor.record({ timeline: actor.timeline,
        recorded: input, worker: { src: pending.src, request: pending.request } });
      expect(entry.decision.outcome).toBe(expected['/outcome']);
      for (const work of entry.decision.intents) {
        captured.set(work.generation, work);
        if (work.id === 'notice') {
          count++;
          expect(work.request.reservationId).toBe('R7');
        }
      }
    }
    expect(count).toBe(expectedReads);
    const archive = await actor.export();
    const report = await searchRequests({ archive, revision: archive.entries.at(-1).revision, timeline: 'check' },
      { ...search, samples: [] }, 'test');
    expect(notice(report)).toMatchObject({ status: 'Bounded', triggers: expectedReads });
    if (name !== 'admission') continue;
    const { definition, entries } = archive;
    for (const counter of ['revision', 'generation']) {
      // Synthetic probe, not a reachable history premise.
      const previous = structuredClone(entries[2].decision);
      previous.snapshot[counter] = Number.MAX_SAFE_INTEGER;
      const cause = entries[3].cause;
      const decision = step(definition, previous.snapshot, cause.recorded);
      expect(decision).toMatchObject({ outcome: 'failed', error: 'overflow', intents: [], snapshot: previous.snapshot });
      expect(inspectReads(definition, previous, { cause, decision }).map(r => [r.field, r.fault]))
        .toEqual([['customerId', null], ['reservationId', null]]);
    }
  }
});

test('CLI without Lean or companion: initialization reads, fail-closed gate and private archive only on request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'request-ids-'));
  const input = join(dir, 'private-input');
  const witness = join(dir, 'private-read');
  function cli(request, expected, args = [], required = false) {
    writeFileSync(input, JSON.stringify(request));
    const run = Bun.spawnSync([process.execPath, 'scripts/verify.mjs', ...(required ? ['--require-proof'] : []),
      '--requests', input, ...args], { env: { VERIFIER_BUILD: 'test', PATH: dir } });
    expect(run.exitCode).toBe(expected);
    expect(run.stdout.toString() + run.stderr.toString()).not.toMatch(/private-|Proved|"archive"|"samples"|"snapshot"/);
    return run.stdout.length ? JSON.parse(run.stdout.toString()).requests : null;
  }
  try {
    const request = printing();
    const [ok] = cli(request, 0).results;
    expect(ok).toMatchObject({ triggers: 1, status: 'Bounded' });
    cli(request, 2, [], true);
    request.start.machine.input.code = 'id?';
    request.start.input.code = null;
    expect(cli(request, 1).results[0]).toMatchObject({ status: 'Violated', firstFailure: { position: 0, revision: null } });
    expect(readdirSync(dir)).toEqual(['private-input']);
    cli(request, 1, ['--witness', ok.id, witness]);
    expect(statSync(witness).mode & 0o077).toBe(0);
    const actor = await importJournal(JSON.parse(readFileSync(witness, 'utf8')));
    expect(actor.inspect().entries[0].decision).toMatchObject({ outcome: 'failed', snapshot: null, intents: [] });
    cli(request, 2, ['--witness', ok.id, witness]);
    request.start.input = {};
    expect(cli(request, 3).results[0].reason).toBe('no-accepted-initialization');
    request.start.bindings.workers['printer.job@1'].request.key = 'id?';
    expect(cli(request, 3).reason).toBe('no-required-id-reads');
    cli({ ...request, companion: null }, 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
