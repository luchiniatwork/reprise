// Exercise the browser-target UI with a real local Lean process and a DOM recorder.
// This is NOT the sandboxed file: browser gate or a portable Lean runtime.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { withLean } from '../../../src/lean.ts';
import { recorder } from '../../../tests/inspector-dom.mjs';
import medals from '../../../examples/medals.machine.json';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const { outputs } = await Bun.build({ entrypoints: [join(root, 'examples/inspector-lean.ts')],
  target: 'browser', format: 'esm' });
assert.equal(outputs.length, 1);
const ui = await outputs[0].text();
assert.doesNotMatch(ui, /src\/(?:core|compiler\.ts|runtime\.ts|verification\.ts)|\b(?:fetch|WebSocket|Bun)\b|node:/);
const { mountLean } = await import('data:text/javascript;base64,' + Buffer.from(ui).toString('base64'));
const { Element, focused } = recorder();
const main = new Element('main'), status = new Element('p');
const click = title => main.all('button').find(b => b.textContent.startsWith(title)).listeners.click();
async function select(name) {
  const picker = main.all('select')[0];
  picker.value = name;
  await picker.listeners.change();
  assert.equal(focused().name, 'timeline');
}
async function submit(title, value) {
  const form = main.all('form').find(f => f.all('button')[0].textContent === title);
  for (const input of form.all('input')) {
    assert.ok(form.all('label').some(label => label.children.includes(input)));
    input.value = value;
  }
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(main.inert, false);
}
async function open(file) {
  const input = main.all('input').find(item => item.type === 'file');
  input.files = [file];
  await input.listeners.change();
  assert.equal(main.inert, false);
  assert.equal(input.value, '');
}

function verify(code, ...args) {
  const cli = spawnSync(process.execPath, ['scripts/verify.mjs', '--lean', ...args], { cwd: root,
    env: { PATH: process.env.PATH, VERIFIER_BUILD: 'private-session-test' }, encoding: 'utf8', timeout: 240_000 });
  assert.equal(cli.status, code, 'unexpected verification exit');
  assert.doesNotMatch(cli.stdout + cli.stderr, /"(?:samples|archive|snapshot|receipt|context|C7|R7)"/);
  if (code === 2) return;
  const report = JSON.parse(cli.stdout);
  assert.equal(report.evidence.executionModel, 'lean/reprise-local/1');
  return report.results;
}

const dir = mkdtempSync(join(tmpdir(), 'reprise-ui-'));
try {
  const file = join(dir, 'witness.json'), draft = join(dir, 'draft.json');
  const proof = verify(0, '--require-proof', '--demo', 'order');
  assert.deepEqual(proof.map(r => [r.status, r.searchStatus]), [['Proved', 'Bounded'], ['Proved', 'Bounded']]);
  verify(2, '--requests', '--demo', 'booking', '--witness', 'not-a-failure', file);
  verify(1, '--demo', 'broken-booking', '--witness', 'reserved-has-id', file, '--draft', draft);
  verify(2, '--demo', 'broken-booking', '--witness', 'reserved-has-id', file);
  for (const path of [file, draft]) assert.equal(statSync(path).mode & 0o077, 0);
  assert.equal((await Bun.file(draft).json()).turns.length, 3);
  const request = join(dir, 'request.json');
  const sample = { recorded: { kind: 'event', event: { type: 'COUNT', minimum: 2 } } };
  const companion = { machine: { id: medals.id, version: medals.version },
    properties: [{ id: 'count', when: true, assert: { gte: ['$context.total', 0] } }] };
  writeFileSync(request, JSON.stringify({ start: { machine: medals, timeline: 'medals', input: {} }, companion,
    search: { samples: [sample], maxSteps: 1, maxStates: 2, maxDepth: 1 } }), { mode: 0o600 });
  assert.equal(verify(0, request)[0].observations, 2);
  assert.equal(verify(3, '--require-proof', request)[0].status, 'Unknown');
  globalThis.HTMLElement = Element;
  globalThis.document = { createElement: tag => new Element(tag), get activeElement() { return focused(); } };
  await withLean(async kernel => {
    const app = await mountLean(kernel, main, status);
    assert.equal(app.view().entry.revision, 4);
    await click('Verify from genesis');
    assert.match(status.textContent, /5 entries recomputed/);
    await select('proof/p1');
    await click('p2 ');
    assert.equal(app.view().entry.decision.outcome, 'denied');
    assert.ok(app.view().charts.length > 1);
    await select('medals/m1');
    assert.equal(app.view().head.view.total, 16);
    await click('p0 ');
    await click('Fork r0');
    assert.equal(focused().attributes['aria-labelledby'], 'sandbox-controls-title');
    await submit('Send COUNT', '3');
    assert.equal(app.view().head.view.total, 12);
    await click('Verify from r1');
    assert.match(status.textContent, /0 entries recomputed/);
    await select('medals/m1');
    assert.equal(app.view().head.view.total, 16);
    const invalid = await Bun.file(file).json();
    invalid.rule.id = 'unverified-secret';
    await open(new Blob([JSON.stringify(invalid)]));
    assert.match(status.textContent, /Could not verify/);
    assert.doesNotMatch(main.textContent + status.textContent, /unverified-secret/);
    assert.equal(app.view().timeline, 'medals/m1');
    await open(Bun.file(file));
    assert.equal(focused().attributes['aria-labelledby'], 'failure-title');
    assert.equal(app.view().entry.position, 2);
    assert.equal(main.all('form').length, 0);
    await click('Fork before failure');
    await click('Record unknown');
    assert.equal(app.view().entry.decision.outcome, 'unknown');
    await submit('Simulate success', 'fake-R');
    assert.equal(app.view().entry.decision.snapshot.actors[0].context.reservationId, 'fake-R');
    await select(invalid.archive.lineage.at(-1).timeline);
    assert.equal(app.view().entry.decision.snapshot.actors[0].context.reservationId, null);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}
console.log('Lean CLI, proof targets, counterexamples and browser-target renderer passed with local process + DOM recorder');
