import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verificationExample } from '../examples/counterexamples.mjs';
import { application } from '../scripts/verify-proof.mjs';
import { canonical } from '../src/compiler/data.ts';
import { searchProperties } from '../src/verification.ts';
import { prepareTargets, translated } from '../src/verification/target.ts';

test('proof inputs use the whole original artifact and validated companion, not a report or a business version', async () => {
  const { start, companion, search } = verificationExample('order');
  const report = await searchProperties(start, companion, search, 'test');
  const { identity, targets } = await prepareTargets(start, companion, report);
  expect(targets).toHaveLength(2);
  expect(JSON.parse(targets[0].data)).toMatchObject({ index: 0, machine: start.machine, companion,
    definition: { fingerprint: identity.fingerprint, input: { customerId: 'id' } } });
  const stale = structuredClone(report);
  stale.evidence.artifactDigest = stale.evidence.fingerprint;
  await expect(prepareTargets(start, companion, stale)).rejects.toThrow('identity');
  stale.evidence = report.evidence;
  stale.results.reverse();
  await expect(prepareTargets(start, companion, stale)).rejects.toThrow('rule');
  const other = structuredClone(start);
  other.machine.input.customerId = 'string';
  await expect(prepareTargets(other, companion, report)).rejects.toThrow('identity');
  companion.properties[0].assert.previouslyAccepted = 'CANCEL';
  await expect(prepareTargets(start, companion, report)).rejects.toThrow('identity');
  companion.properties[1].when = { and: [false, { eq: ['$context.customerId', 'unused'] }] };
  await expect(prepareTargets(start, companion, report)).rejects.toThrow('companion');
});

test('typed property syntax retains grouping, operand types and escaped dollars; no source interpolation', () => {
  const property = { id: 'syntax', when: { and: [true, { stateIn: 'a' }, { previouslyIn: 'b' }] },
    assert: { or: [{ eq: ['$$input.key', '$context.key'] }] } };
  expect(translated(property)).toEqual({ id: 'syntax', when: { and: [true, { and: [{ stateIn: 'a' }, { previouslyIn: 'b' }] }] },
    assert: { eq: [{ literal: '$input.key' }, { context: 'key' }] } });
  const data = canonical({ text: '";\n#eval IO.println "private-payload"\n-- $HOME \\ 🦉\u0000' });
  const source = application(data);
  const match = source.match(/^#prove_static "([0-9a-f]+)"$/m);
  expect(Buffer.from(match[1], 'hex').toString()).toBe(data);
  expect(source.replace(match[1], '')).toBe(application(''));
});

test('bounded CLI needs no tooling, proof gate fails closed without Lean or on malformed data', () => {
  const dir = mkdtempSync(join(tmpdir(), 'proof-gate-'));
  function run(...args) {
    const result = Bun.spawnSync([process.execPath, 'scripts/verify.mjs', ...args], {
      env: { PATH: dir, VERIFIER_BUILD: 'test' },
    });
    expect(result.stdout.toString() + result.stderr.toString()).not.toMatch(/Proved|private-/);
    return result.exitCode;
  }
  try {
    expect(run('--demo', 'order')).toBe(0);
    expect(run('--require-proof', '--demo', 'order')).toBe(2);
    const file = join(dir, 'private-request.json');
    const request = verificationExample('order');
    request.companion.properties[0].id = 'private-\nimport X';
    writeFileSync(file, JSON.stringify(request));
    expect(run('--require-proof', file)).toBe(2);
    request.companion.properties[0].id = 'p';
    request.start.machine.contextSchema = { text: 'string' };
    request.start.machine.context = { text: '\ud800' };
    writeFileSync(file, JSON.stringify(request));
    expect(run('--require-proof', file)).toBe(2);
    writeFileSync(file, new Uint8Array([0x22, 0xff, 0x22]));
    expect(run('--require-proof', file)).toBe(2);
  } finally {
    rmSync(dir, { recursive: true });
  }
});
