// Real Wasm and the shipped IIFE, under Bun. The DOM recorder is not Chromium.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bundle } from './build.mjs';
import { out, read, root } from './prepare.mjs';
import { reads } from '../tests/coverage/reads.mjs';
import { runCases } from '../harness/parity.mjs';
import { createWasmClient } from '../../../src/lean/wasm.ts';
import { withLean, Divergence } from '../../../src/lean.ts';
import { canonical } from '../../../src/compiler/data.ts';
import { searchProperties } from '../../../src/verification.ts';
import { recorder } from '../../../tests/inspector-dom.mjs';
import { verificationExample } from '../../../examples/counterexamples.mjs';
import { sharedExamples } from '../../../examples/lean-histories.ts';
import medals from '../../../examples/medals.machine.json';

const bytes = readFileSync(join(out, 'reprise.wasm'));
for (const marker of ['/nix/store/', '/home/', 'sha256sum']) assert.equal(bytes.includes(marker), false);
assert.deepEqual(WebAssembly.Module.imports(new WebAssembly.Module(bytes)).map(i => `${i.module}.${i.name}`).sort(), [
  'env.emscripten_notify_memory_growth', ...['clock_time_get', 'environ_get', 'environ_sizes_get', 'fd_close',
    'fd_read', 'fd_seek', 'fd_write', 'proc_exit'].map(name => `wasi_snapshot_preview1.${name}`),
]);
const files = join(root, 'build/examples');
for (const [file, expected] of Object.entries(await bundle(bytes))) {
  assert.ok(read(join(files, file)) === expected, `Stale ${file}`);
}
const script = read(join(files, 'inspector-lean.js'));
assert.ok(script.includes(bytes.toString('base64')));
assert.deepEqual([...script.matchAll(/^\s*\/\/ (src\/[^\n]+)/gm)].map(match => match[1]).sort(), [
  'src/compiler/data.ts', 'src/contract.ts', 'src/evidence/request-sites.ts', 'src/evidence/sources.ts',
  'src/fingerprint.ts', 'src/inspector/file.ts',
  'src/inspector/lean.ts', 'src/inspector/presentation.ts', 'src/inspector/view.ts', 'src/lean/client.ts',
  'src/lean/requests.ts', 'src/lean/verification.ts', 'src/lean/wasm.ts', 'src/payload.ts', 'src/runtime/divergence.ts',
  'src/verification/contract.ts',
]);
await assert.rejects(createWasmClient(new ArrayBuffer(8)));
const k = await createWasmClient(Uint8Array.from(bytes).buffer);
await reads(k);
for (const compiledInput of [false, true]) {
  const counts = await runCases(r => {
    if (r.op === 'compile') return k.compile(r.machine, r.bindings);
    if (r.op === 'initialize') return k.initialize(r.definition, r.input);
    assert.equal(r.op, 'step');
    return k.step(r.definition, r.snapshot, r.recorded);
  }, { compiledInput });
  console.log('Wasm vs TS:', counts);
}

const sha = data => 'sha256:' + createHash('sha256').update(canonical(data)).digest('hex');
const label = '𐐀雪🎵\u0000Ω🪄\r\n';
const options = { timeline: label, input: {}, machine: { format: 'statechart/1', id: 'Unicode', version: '1',
  contextSchema: { label: 'string' }, context: { label }, events: { GO: {} }, initial: 'ready',
  states: { ready: { on: { GO: { target: 'done' } } }, done: { type: 'final' } } } };
const unicode = await k.createActor(options);
assert.deepEqual(await unicode.checkEvents([{ type: 'GO' }, { type: 'MISSING' }]), {
  revision: 0, outcomes: ['accepted', 'invalid'], accepted: [{ type: 'GO' }],
});
assert.equal((await unicode.inspect()).entries.length, 1);
await assert.rejects(unicode.send({ type: '\ud800' }));
const pending = unicode.send({ type: 'MISSING', '𐐀': 'Ω', '\ue000': '\n', '12': 1, '2': 2,
  n: Number.MAX_SAFE_INTEGER, min: Number.MIN_SAFE_INTEGER });
await assert.rejects(unicode.inspect(), /busy/);
assert.equal((await pending).decision.outcome, 'invalid');
const saved = await unicode.export();
assert.equal(saved.definition.fingerprint, sha({ profile: 'reprise-core/1', machine: options.machine, bindings: saved.bindings }));
const { entries, seal, ...header } = saved;
assert.deepEqual(saved.causes, entries.map(e => sha(e.cause)));
assert.equal(seal, sha(header));
await withLean(async native => {
  assert.deepEqual(await k.describe(), await native.describe());
  assert.deepEqual(await (await native.importJournal(saved)).export(), saved);
  // Exercise constants in the extension modules as well as ordinary Long arithmetic.
  for (const body of [
    { isLoopback: [{ ip: [{ Value: '127.0.0.1' }] }] },
    { lessThan: [{ decimal: [{ Value: '1.23' }] }, { decimal: [{ Value: '2.34' }] }] },
    { '==': { left: { offset: [{ datetime: [{ Value: '2024-02-28' }] }, { duration: [{ Value: '1d' }] }] },
      right: { datetime: [{ Value: '2024-02-29' }] } } },
  ]) {
    const machine = structuredClone(medals);
    machine.selectors.validAwards.body = body;
    const compiled = await k.compile(machine);
    assert.deepEqual(compiled, await native.compile(machine));
    assert.equal(compiled.ok, true);
    const initial = await k.initialize(compiled.definition, {});
    assert.equal(initial.snapshot.actors[0].context.valid, true);
    assert.deepEqual(initial, await native.initialize(compiled.definition, {}));
  }
  const altered = structuredClone(medals);
  altered.selectors.doubled.body['*'].right.Value = false;
  const rejected = await k.compile(altered);
  assert.equal(rejected.ok, false);
  assert.deepEqual(rejected, await native.compile(altered));
  altered.selectors.doubled.body['*'].right.Value = 5;
  const fresh = await k.createActor({ machine: altered, input: {}, timeline: 'different' });
  const entry = await fresh.send({ type: 'COUNT', minimum: 2 });
  assert.equal(entry.decision.projection.view.total, 40);
  assert.deepEqual(await (await native.importJournal(await fresh.export())).replay(), await fresh.replay());
  for (const actor of Object.values(await sharedExamples(native))) {
    const archive = await actor.export();
    const restored = await k.importJournal(archive);
    assert.deepEqual(await restored.export(), archive);
    assert.deepEqual(await restored.replay(), await actor.replay());
    assert.deepEqual(await restored.replay({ from: await restored.at(1) }), await actor.replay({ from: await actor.at(1) }));
    if (actor.timeline === 'booking/b42') {
      archive.entries[2].cause.recorded.receipt.reservationId = 'tamper';
      await assert.rejects(k.importJournal(archive), e => e instanceof Divergence && e.path === '/causeDigest');
    } else {
      archive.entries[1].decision.trace = [];
      await assert.rejects(k.importJournal(archive), Divergence);
    }
  }
});

// Exercise the exact classic script only after matching it against a fresh bundle.
const { Element, focused } = recorder();
const main = new Element('main');
const ready = Promise.withResolvers();
const status = { set textContent(message) {
  this.value = message;
  if (main.childElementCount) ready.resolve();
  if (message.startsWith('Cannot start')) ready.reject(new Error(message));
} };
globalThis.HTMLElement = Element;
globalThis.document = { createElement: name => new Element(name), get activeElement() { return focused(); },
  getElementById: id => ({ inspector: main, status })[id] };
await import(pathToFileURL(join(files, 'inspector-lean.js')).href);
await ready.promise;
const click = label => main.all('button').find(b => b.textContent.startsWith(label)).listeners.click();
async function submit(label, value) {
  const form = main.all('form').find(f => f.all('button')[0].textContent === label);
  for (const input of form.all('input')) input.value = value;
  await form.listeners.submit({ preventDefault() {} });
  assert.equal(main.inert, false);
}
async function open(witness) {
  const input = main.all('input').find(item => item.type === 'file');
  input.files = [new Blob([JSON.stringify(witness)])];
  await input.listeners.change();
  assert.equal(input.value, '');
}
async function medalsSource() {
  const picker = main.all('select')[0];
  picker.value = 'medals/m1';
  await picker.listeners.change();
  assert.match(status.value, /medals\/m1 · p1 · COUNT · accepted · r1 · State: counted/);
  assert.equal(main.all('form').length, 0);
  assert.deepEqual(main.all('code').slice(0, 2).map(c => JSON.parse(c.textContent).total), [16, 16]);
}
await medalsSource();
await click('p0 ');
await click('Fork r0');
await submit('Send COUNT', '9');
assert.match(status.value, /denied/);
await submit('Send COUNT', '3');
assert.match(main.textContent, /"total":12/);
await click('Verify from genesis');
assert.match(status.value, /3 entries recomputed/);
await medalsSource();
await click('p0 ');
await click('Verify from r0');
assert.match(status.value, /verified from r0 at p0 through p1 · 1 entries recomputed/);
await click('Fork r0');
assert.equal(main.all('input').find(i => i.name === 'COUNT.minimum').inputMode, 'numeric');
await submit('Send COUNT', '-17');
assert.deepEqual(main.all('code').slice(0, 2).map(c => JSON.parse(c.textContent).total), [18, 18]);
await click('Verify from r1');
assert.match(status.value, /verified from r1 at p1 through p1 · 0 entries recomputed/);
await medalsSource();
for (const demo of ['broken-order', 'broken-booking']) {
  const { start, companion, search } = verificationExample(demo);
  const report = await searchProperties(start, companion, search, 'legacy');
  const result = await k.searchProperties(start, companion, search, 'wasm');
  assert.deepEqual(result.results, report.results);
  const witness = report.results[0].counterexample;
  const altered = structuredClone(witness);
  altered.rule.id = 'unverified-secret';
  await open(altered);
  assert.match(status.value, /Could not verify/);
  assert.doesNotMatch(main.textContent + status.value, /unverified-secret/);
  await open(witness);
  assert.equal(focused().attributes['aria-labelledby'], 'failure-title');
  assert.equal(main.all('form').length, 0);
  await click('Fork before failure');
  if (demo === 'broken-booking') {
    await click('Record unknown');
    assert.match(status.value, /unknown/);
    await submit('Simulate success', 'fake-R');
    assert.match(main.textContent, /fake-R/);
  }
}
console.log('Bun Wasm and packaged IIFE + DOM recorder: parity, Cedar, archives, Unicode, forks, workers and witnesses passed.');
