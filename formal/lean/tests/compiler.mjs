// Run from formal/lean after lake build. Only the test oracle imports TypeScript.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { compile } from '../../../src/compiler.ts';
import { readCases, readSource } from '../../../tests/case-files.mjs';
import { checkPointers } from '../harness/parity.mjs';

const requests = [];
function add(label, machine, bindings, expected = { ok: true }) {
  requests.push({ label, source: { machine, bindings }, expected });
}

function reverse(value) {
  if (Array.isArray(value)) return value.map(reverse);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, reverse(v)]));
}

const cases = [...readCases()];
assert(cases.length);
for (const { path, fixture } of cases) {
  const machine = readSource(fixture.machine);
  const bindings = fixture.bindings && readSource(fixture.bindings);
  add(path, machine, bindings, fixture.compile);
  add(path + ' reordered', reverse(machine), reverse(bindings), fixture.compile);
}
for (const id of ['proof', 'booking', 'order']) {
  const machine = readSource({ file: `examples/${id}.machine.json` });
  const bindings = id === 'order' ? undefined : readSource({ file: `examples/${id}.bindings.json` });
  add(id, machine, bindings);
  add(id + ' reordered', reverse(machine), reverse(bindings));
}

const base = { format: 'statechart/1', id: 'Example', version: '1', initial: 'a', states: { a: {} } };
const chart = node => ({ ...base, states: { a: node } });
const kid = { child: 'kid', input: {} };
const family = { ...base, children: { kid: base } };
const max = Number.MAX_SAFE_INTEGER;
const idle = { initial: 'x', states: { x: {} } };
const cycle = { a: { always: { target: 'z' } }, z: { always: { target: 'b' } },
  b: { ...idle, always: [{ target: 'z' }] } };
const region = x => ({ initial: 'x', states: { x } });
const parallel = (l, r) => ({ ...chart({
  type: 'parallel', states: { l: region(l), r: region(r) }, regions: ['r', 'l'],
}), contextSchema: { n: 'integer' }, context: { n: 0 }, events: { 'a.b': {} } });
const w = { request: { n: 'integer' }, error: { e: 'id' }, result: { ref: 'id' }, receipt: {} };
const manifest = { format: 'bindings/1', workers: { 'test@1': w } };
const invoke = { id: 'job', src: 'test@1', input: { n: 0 },
  onDone: { target: 'a' }, onError: { target: 'a' } };
const worker = change => chart({ invoke: { ...invoke, ...change } });

add('minimal', base);
add('omissions', { ...base, events: {}, indexes: [] });
add('unused binding', base, manifest);
add('UTF-8, escapes and limits', {
  ...chart({ tags: ['z', 'a'], after: [{ target: 'a', delay: max }] }),
  context: { n: -max, s: '$x.🌤\n"\u0000' }, contextSchema: { s: 'string', n: 'integer' },
});
add('shadow inherited forced transition', { ...base, states: { ...cycle,
  b: { ...cycle.b, ...region({ always: [{ guard: false, target: 'x' }, { target: 'x' }] }) },
} });
add('history not forced', chart({ ...idle, always: { history: 'shallow', target: 'a' } }));
add('parallel descent not forced', chart({
  type: 'parallel', regions: ['r'], states: { r: idle }, always: { target: 'a' },
}));
add('completion and timer order', { ...family, events: { GO: {} }, states: { a: {
  ...idle, on: { GO: { deny: true } }, always: { target: 'a', guard: false },
  invoke: { ...kid, onDone: { target: 'a' } }, onDone: { target: 'a' },
  after: [{ target: 'a', delay: 1 }, { target: 'a', delay: 2 }],
} } });
add('aliases and path order', { ...base, states: {
  a: region({ always: { target: '#local' } }), 'a-b': { id: 'local' },
} });

function reject(machine, code, path, bindings) {
  add(code + ' ' + path, machine, bindings, { ok: false, diagnostics: [{ code, path }] });
}
reject(null, 'shape', '/machine');
reject(base, 'shape', '/bindings', null);
reject(base, 'unsupported', '/bindings/workers/test@1/result/x', {
  format: 'bindings/1', workers: { 'test@1': { ...w, result: { x: 'float' } } },
});
reject({ ...base, bad: { 'x~/': [0.5] } }, 'type', '/machine/bad/x~0~1/0');
reject({ ...base, bad: max + 1 }, 'type', '/machine/bad');
reject({ ...base, id: 'prototype' }, 'shape', '/machine/id');
reject({ ...base, version: '01' }, 'shape', '/machine/version');
reject({ ...base, initial: 'a.x', states: { a: idle } }, 'reference', '/machine/initial');
// Object.keys visits array indices before ordinary keys, unlike canonical JSON.
reject({ ...base, states: { '10': {}, '2': {}, a: {} } }, 'shape', '/machine/states/2');
reject(chart({ initial: 'x', states: { '01': {}, '4294967294': {}, x: {} } }),
  'shape', '/machine/states/a/states/4294967294');
reject({ ...base, states: { '4294967295': {}, '01': {}, a: {} } }, 'shape', '/machine/states/01');
reject({ ...base, states: { '!': {}, '0': {}, a: {} } }, 'shape', '/machine/states/0');
reject({ ...base, events: { a: { type: 'id' } } }, 'shape', '/machine/events/a/type');
reject({ ...base, contextSchema: {} }, 'shape', '/machine/context');
reject({ ...base, publicView: { x: '$event.type' } }, 'reference', '/machine/publicView/x');
reject({ ...base, indexes: ['private'] }, 'reference', '/machine/indexes/0');
reject({ ...base, states: cycle }, 'cycle', '/machine/states/b/always/0');
reject({ ...chart({ always: { raise: ['E'] } }), events: { E: {} } }, 'cycle', '/machine/states/a/always');
reject({ ...base, states: { a: region({ id: 'same' }), 'a-b': { id: 'same' } } },
  'duplicate', '/machine/states/a/states/x/id');
reject({ ...family, states: { a: { invoke: kid }, b: { invoke: kid } } },
  'duplicate', '/machine/states/b/invoke/child');
reject({ ...family, states: { a: { entry: { spawn: kid } }, b: { invoke: kid } } },
  'reference', '/machine/states/a/entry/spawn/child');
reject({ ...family, children: { kid: { ...family, children: { kid: { ...base, format: 'statechart/2' } } } } },
  'unsupported', '/machine/children/kid/children/kid/format');
reject({ ...base, events: { E: {} }, states: { a: {}, z: { on: { E: [
  { guard: true, deny: true }, { 'spawn~/': {} }, { guard: { or: [true, { 'a/b~': 1 }] }, deny: true },
] } } } }, 'unsupported', '/machine/states/z/on/E/1/spawn~0~1');
reject(parallel({ entry: { assign: { n: 0 } } }, { on: { '*': { assign: { n: 1 } } } }),
  'shape', '/machine/states/a/states/r/states/x/on/*');
reject(parallel({ on: { 'a.*': { assign: { n: 0 } } } }, { on: { 'a.b': { assign: { n: 1 } } } }),
  'shape', '/machine/states/a/states/r/states/x/on/a.b');
reject(worker({}), 'binding', '/machine/states/a/invoke/src');
reject(worker({}), 'policy', '/machine/recovery/policies/job', manifest);
reject(worker({ input: { n: '$event.n' } }), 'reference', '/machine/states/a/invoke/input/n', manifest);
reject(worker({ onError: [invoke.onError] }), 'shape', '/machine/states/a/invoke/onError', manifest);
for (const [node, code, part] of [
  [{ type: 'final', on: {} }, 'unsupported', 'on'],
  [{ type: 'parallel', states: { r: idle }, regions: ['a'] }, 'reference', 'regions'],
  [{ always: { target: '#a' } }, 'reference', 'always/target'],
  [{ always: { target: 'a', history: 'deep' } }, 'shape', 'always/history'],
  [{ always: [{ target: 'a' }, { target: 'a' }] }, 'shape', 'always/0'],
  [{ entry: { sendTo: [{ to: '$parent', event: 'E', payload: {} }] } }, 'reference', 'entry/sendTo/0/to'],
  [{ after: { delay: 1, target: 'a' } }, 'shape', 'after'],
  [{ after: [{ delay: 0, target: 'a' }] }, 'type', 'after/0/delay'],
]) reject(chart(node), code, '/machine/states/a/' + part);

let nested = base;
for (let i = 1; i < 32; i++) nested = { ...base, children: { kid: nested } };
add('32 levels', nested);
reject({ ...base, children: { kid: nested } }, 'shape', '/machine' + '/children/kid'.repeat(32));

const run = spawnSync('lake', ['env', 'lean', '--run', 'tests/Compiler.lean'], {
  input: JSON.stringify(requests.map(r => r.source)), cwd: import.meta.dir + '/..',
  stdio: ['pipe', 'pipe', 'inherit'], encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
});
if (run.error) throw run.error;
assert.equal(run.status, 0, run.signal ?? 'Compiler.lean failed');
const lines = run.stdout.trimEnd().split('\n');
assert.equal(lines.length, requests.length);

function comparable(result) {
  if (result.ok) return result;
  return { ...result, diagnostics: result.diagnostics.map(({ message, ...rest }) => {
    assert(typeof message === 'string' && message.length > 0);
    return rest;
  }) };
}
for (const [i, { source, label, expected }] of requests.entries()) {
  const actual = comparable(JSON.parse(lines[i]));
  assert.equal(actual.ok, expected.ok, label);
  if (actual.ok) checkPointers(actual.definition, expected.checks ?? {}, label);
  else for (const { code, path } of expected.diagnostics) {
    assert(actual.diagnostics.some(d => d.code === code && d.path === path), label);
  }
  const baseline = comparable(await compile(source.machine, source.bindings));
  assert.deepStrictEqual(actual, baseline, label);
}
console.log(`Compiler: ${cases.length} cases + reordered inputs, examples and boundaries (${requests.length} comparisons) passed`);
