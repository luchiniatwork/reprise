// Public author path: no proof adapter, specialist code, services or Lean tools.
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';
import companion from '../examples/booking.properties.json';
import { createInspector } from '../src/inspector/model.ts';
import { createActor, importJournal } from '../src/runtime.ts';
import { verifyJournal } from '../src/verification.ts';

const build = 'acceptance-test';
const input = { customerId: 'private-customer', showId: 'private-show' };
const search = { samples: [{ recorded: { kind: 'event', event: { type: 'CONFIRM' } } }],
  maxDepth: 1, maxSteps: 1, maxStates: 2 };
const read = '/machine/states/notifying/invoke/input/reservationId';

function cli(dir, request, expected, ...args) {
  const file = join(dir, 'private-request.json');
  writeFileSync(file, Buffer.isBuffer(request) ? request : JSON.stringify(request));
  const result = Bun.spawnSync([process.execPath, 'scripts/verify.mjs', '--requests', file, ...args], {
    env: { VERIFIER_BUILD: build, PATH: '' },
  });
  expect(result.exitCode).toBe(expected);
  const out = result.stdout.toString();
  expect(out + result.stderr).not.toMatch(/private-|"samples"|"archive"|"snapshot"|Proved/);
  if (expected === 2) return expect(out).toBe('');
  expect(result.stderr.length).toBe(0);
  return JSON.parse(out);
}

test('a retained worker unknown is not a verdict; open only the settled witness and fork before the refusal', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reprise-handoff-'));
  try {
    const machine = structuredClone(booking);
    machine.states.reserving.invoke.onError.target = 'reserved';
    const actor = await createActor({ timeline: 'private-original', machine, bindings, input });
    actor.send({ type: 'RESERVE', seatId: 'private-seat' });
    const [pending] = actor.at(1).pending;
    actor.resolve(pending, { kind: 'unknown' });
    actor.resolve(pending, { kind: 'error', error: { code: 'private-refusal' } });
    const archive = await actor.export();
    const start = { archive, revision: 2, timeline: 'private-search' };
    const request = { start, companion, search };
    const settled = join(dir, 'private-rule.json');
    const failed = join(dir, 'private-read.json');
    const report = cli(dir, request, 1, '--witness', 'reserved-has-id', settled);
    expect(cli(dir, request, 1, '--witness', read, failed)).toEqual(report);
    expect(report.results[0]).toMatchObject({ status: 'Violated', observations: 3, sampleIndexes: [],
      firstFailure: { position: 3, revision: 2 } });
    const result = report.requests.results.find(r => r.id === read);
    expect(result).toMatchObject({ status: 'Violated', observations: 5, sampleIndexes: [0],
      firstFailure: { position: 4, revision: 2, assertion: read, fault: 'null' } });

    const restored = await importJournal(await Bun.file(failed).json());
    const run = await verifyJournal(await restored.export(), companion, build);
    expect(run.evidence.domain.digest).toBe(result.journalDigest);
    expect(run.results[0].firstFailure).toEqual(report.results[0].firstFailure);
    expect(restored.inspect().entries[4].decision).toMatchObject({ outcome: 'failed', error: 'type', intents: [],
      snapshot: actor.at(2).decision.snapshot });

    const inspector = createInspector([actor]);
    await inspector.open(Bun.file(settled));
    const evidence = inspector.view();
    expect(evidence).toMatchObject({ writable: false, entry: { position: 3 },
      evidence: { previous: { position: 1, revision: 1 } } });
    await expect(inspector.open(Bun.file(failed))).rejects.toThrow('Could not verify');
    expect(inspector.view().timeline).toBe(evidence.timeline);
    inspector.forkPrevious();
    const [work] = inspector.view().point.pending;
    expect(work.timeline).not.toBe(pending.timeline);
    inspector.resolve(work, { kind: 'done', result: { reservationId: 'private-result' },
      receipt: { reservationId: 'private-receipt' } });
    const confirmation = inspector.send('CONFIRM', {});
    expect(confirmation.decision.intents[0].request.reservationId).toBe('private-result');
    inspector.select(evidence.timeline);
    expect(inspector.verify('genesis').entries).toEqual(archive.entries);
    expect(await actor.export()).toEqual(archive);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('no accepted start is Unknown; undecodable or executable request metadata is an error, not evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'reprise-input-'));
  try {
    const start = { timeline: 'private-start', machine: booking, bindings, input };
    const request = { start, search, companion };
    const unknown = cli(dir, { ...request, start: { ...start, input: {} } }, 3);
    for (const rule of [...unknown.results, ...unknown.requests.results]) {
      expect(rule).toMatchObject({ status: 'Unknown', reason: 'no-accepted-initialization', triggers: 0 });
    }
    cli(dir, { ...request, package: 'private-package' }, 2);
    const bytes = Buffer.from(JSON.stringify(request));
    bytes[bytes.indexOf(input.customerId)] = 0xff; // still valid JSON if silently replaced
    cli(dir, bytes, 2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
