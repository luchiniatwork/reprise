import { expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verificationExample } from '../examples/counterexamples.mjs';
import { openCounterexample } from '../src/verification.ts';

function cli(...args) {
  const result = Bun.spawnSync([process.execPath, 'scripts/verify.mjs', ...args], {
    env: { ...process.env, VERIFIER_BUILD: 'cli-test' },
  });
  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  expect(`${stdout}${stderr}`).not.toContain('private-');
  return { code: result.exitCode, stdout, stderr };
}

test('local CLI reports bounded scope and exits nonzero on a reproduced violation', () => {
  const fixed = cli('--demo', 'order');
  expect(fixed.code).toBe(0);
  const report = JSON.parse(fixed.stdout);
  expect(report.evidence).toMatchObject({ verifierBuild: 'cli-test', domain: { kind: 'search', sampleCount: 3,
    maxDepth: 2, maxSteps: 48, maxStates: 16, steps: 9, states: 5, limits: ['maxDepth'] } });
  expect(report.evidence.domain.samplesDigest).toMatch(/^sha256:/);
  expect(report.results[0]).toMatchObject({ status: 'Bounded', triggers: 1 });
  const broken = cli('--demo', 'broken-order');
  expect(broken.code).toBe(1);
  expect(JSON.parse(broken.stdout).results[0]).toMatchObject({ status: 'Violated', sampleIndexes: [0],
    firstFailure: { position: 1, transitions: ['/machine/states/open/on/DISPATCHED'] } });
});

test('no raw input, secret receipt, archive or private diagnostic on stdout/stderr; exclusive local files only', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'reprise-verify-'));
  try {
    const request = join(dir, 'private-request.json');
    const output = join(dir, 'private-witness.json');
    const draft = join(dir, 'private-draft.json');
    const config = verificationExample('booking');
    config.start.input.customerId = 'private-customer';
    config.start.timeline = 'private-timeline';
    config.companion.properties[0].assert = false;
    config.search.samples[2].recorded.receipt.reservationId = 'private-receipt';
    writeFileSync(request, JSON.stringify(config));
    const plain = cli(request);
    expect(plain.code).toBe(1);
    expect(plain.stdout).not.toContain('"samples"');
    expect(plain.stdout).not.toContain('"snapshot"');
    expect(plain.stdout).not.toContain('"archive"');
    expect(readdirSync(dir)).toEqual(['private-request.json']);
    const args = [request, '--witness', 'reserved-has-id', output, '--draft', draft];
    expect(cli(...args)).toEqual(plain);
    for (const file of [draft, output]) expect(statSync(file).mode & 0o077).toBe(0);
    const bytes = readFileSync(output, 'utf8');
    const opened = await openCounterexample(JSON.parse(bytes));
    expect(opened.actor.inspect().entries[2].cause.recorded.receipt.reservationId).toBe('private-receipt');
    expect(JSON.parse(readFileSync(draft, 'utf8'))).toEqual(opened.draft);
    expect(cli(...args).code).toBe(2);
    expect(readFileSync(output, 'utf8')).toBe(bytes);
    config.start.input = {};
    writeFileSync(request, JSON.stringify(config));
    const unknown = cli(request);
    expect(unknown.code).toBe(3);
    expect(JSON.parse(unknown.stdout).results[0].status).toBe('Unknown');
    config.companion.properties[0].when = { 'private-bad-op': false };
    writeFileSync(request, JSON.stringify(config));
    const invalid = cli(request);
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain('unsupported');
    writeFileSync(request, 'private-invalid-json');
    expect(cli(request).code).toBe(2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test('the typed handoff bundles for the browser without Bun or Node APIs', async () => {
  const bundle = await Bun.build({ entrypoints: ['src/verification.ts'], target: 'browser' });
  expect(bundle.success).toBe(true);
  expect(bundle.outputs).toHaveLength(1);
});
