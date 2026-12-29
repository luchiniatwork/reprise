// Explicit synthetic checks only. No driver, registration, consumer, real
// dependency data, launcher, toolchain or subprocess. Never a bun test import.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { offlineInputs, supportSource, verifyManifest } from './inventory.mjs';
import { compilerOutcome } from './outcome.mjs';

const secret = 'private-fixture-value';
const lake = 'synthetic Lake manifest\n';
const recipe = 'synthetic recipe\n';
const evaluator = 'Cedar/Spec/Evaluator.lean';
const typechecker = 'Cedar/Validation/Typechecker.lean';
const shared = 'Cedar/Shared.lean';
const shim = 'Batteries/Shim.lean';
const notice = 'cedar-spec-NOTICE';
const module = 'Reprise/Fixture/Root.lean';
// Recipe order: notices, then preorder from the two roots, emitting once.
const fixture = {
  'cedar-spec-LICENSE': 'one', [notice]: 'two', 'batteries-LICENSE': 'three',
  [evaluator]: 'import Cedar.Shared\n',
  [shared]: 'public meta import all Batteries.Shim\n',
  [shim]: '\ufeff-- 🧪\r\n',
  [typechecker]: 'private import Cedar.Shared\n',
};
const hash = data => createHash('sha256').update(data).digest('hex');
const sorted = files => Object.fromEntries(Object.keys(files).sort().map(key => [key, files[key]]));
const identity = ({ files, version }) => hash(JSON.stringify({ files: sorted(files), version }));
const remove = path => rmSync(path, { recursive: true });
const put = (path, data) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, data);
};
function denied(action, message = 'Invalid offline inputs') {
  assert.throws(action, error => error.message === message && !error.cause &&
    !String(error.stack).includes(secret) && !JSON.stringify(error).includes(secret));
}

function setup(run, contents = fixture) {
  const tmp = mkdtempSync('/tmp/inventory-');
  try {
    const repo = join(tmp, secret);
    const formal = join(repo, 'formal');
    const lean = join(formal, 'lean');
    const cedar = join(lean, 'cedar');
    const vendor = join(cedar, 'vendor');
    const path = name => join(vendor, name);
    const json = path('manifest.json');
    const script = join(cedar, 'prepare.mjs');
    const input = join(lean, 'lake-manifest.json');
    put(input, lake);
    put(script, recipe);
    for (const key of [module, 'lakefile.toml', 'lean-toolchain']) put(join(lean, key), key);
    const manifest = { version: hash(recipe), files: {} };
    const sources = {};
    for (const [name, data] of Object.entries(contents)) {
      put(path(name), data);
      manifest.files[name] = hash(data);
      if (name.endsWith('.lean')) sources[`cedar/vendor/${name}`] = data;
    }
    const save = () => put(json, JSON.stringify(manifest, null, 2));
    save();
    // Expectations come only from these synthetic constants, not from disk.
    const expected = { lake: hash(lake), recipe: hash(recipe), manifest: identity(manifest),
      sources: hash(JSON.stringify(sorted(sources))) };
    run({ tmp, repo, formal, lean, cedar, vendor, path, json, script, input, manifest, save, expected,
      read: () => offlineInputs(repo, expected), source: file => supportSource(repo, file) });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

setup(f => {
  assert.deepEqual(f.read(), { 'lake-manifest.json': lake,
    ...Object.fromEntries([evaluator, shared, shim, typechecker].map(name => [`cedar/vendor/${name}`, fixture[name]])) });
  for (const name of [module, 'lakefile.toml', 'lean-toolchain']) assert.equal(f.source(name), name);
  for (const name of ['../' + secret, 'Reprise/../Root.lean', 'Reprise//Root.lean', 'Reprise\\Root.lean',
    'Reprise/.hidden.lean', 'Reprise/Bad.olean', 'cedar/prepare.mjs', f.input]) denied(() => f.source(name));
  // The next snapshot must not reuse the successful check.
  put(f.path(shim), secret);
  denied(f.read);
});

function invalid(mutate, contents) {
  setup(f => { mutate(f); denied(f.read); }, contents);
}
for (const key of ['formal', 'lean', 'cedar', 'vendor', 'json', 'input', 'script']) invalid(f => remove(f[key]));
for (const key of ['lake', 'recipe', 'manifest', 'sources']) invalid(f => { f.expected[key] = hash(secret); });
invalid(f => put(f.input, lake + '\n'));
invalid(f => put(f.script, recipe + '\n'));
invalid(f => { put(f.script, secret); f.manifest.version = hash(secret); f.save(); });
for (const value of ['', '{', 'null', '[]', '{}', Buffer.from([255]), '{"files":null}', '{"files":[]}']) {
  invalid(f => put(f.json, value));
}
invalid(f => put(f.json, JSON.stringify(f.manifest, null, 2).replace('{\n', '{\n  "version": "duplicate",\n')));
invalid(f => put(f.json, JSON.stringify(f.manifest, null, 2) + '\n'));
invalid(f => { f.manifest.extra = secret; f.save(); });
invalid(f => { f.manifest.files = sorted(f.manifest.files); f.save(); });
invalid(f => { f.manifest.files = {}; f.save(); });
invalid(f => { f.manifest.files[shim] = secret; f.save(); });
invalid(f => { f.manifest.files[shim] = [hash(fixture[shim])]; f.save(); });
for (const name of Object.keys(fixture)) {
  invalid(f => remove(f.path(name)));
  invalid(f => { delete f.manifest.files[name]; f.save(); });
  invalid(f => { remove(f.path(name)); delete f.manifest.files[name]; f.save(); });
  invalid(f => put(f.path(name), secret));
  invalid(f => { put(f.path(name), secret); f.manifest.files[name] = hash(secret); f.save(); });
}
// Exercise the production pre-read boundary alone: no tree, path or file
// access. Give each case the matching map digest and exact serialization.
function validate(files) {
  const manifest = { version: hash(recipe), files };
  return verifyManifest(JSON.stringify(manifest, null, 2), manifest.version, identity(manifest));
}
const valid = { [shim]: hash(secret) };
assert.deepEqual(validate(valid), { names: [shim], files: valid });
for (const name of ['../' + secret, '/absolute', 'Cedar/../../escape.lean', 'Cedar\\Bad.lean', 'Cedar//Bad.lean',
  'Cedar/./Bad.lean', 'Cedar/Bad.lean\n', 'Cedar/Bad\0.lean', 'manifest.json', '__proto__']) {
  denied(() => validate({ [name]: hash(secret) }));
}
for (const value of [null, 0, secret, [hash(secret)], { nested: [[hash(secret)]] }]) {
  denied(() => validate({ [shim]: value }));
}
const raw = JSON.stringify({ version: hash(recipe), files: valid }, null, 2);
const digest = identity({ version: hash(recipe), files: valid });
denied(() => verifyManifest(raw, hash(recipe), hash(secret)));
denied(() => verifyManifest(raw + '\n', hash(recipe), digest));
denied(() => verifyManifest(raw.replace('{\n', '{\n  "files": {},\n'), hash(recipe), digest));
for (const name of ['.hidden', 'X.olean', 'Cedar/Extra.lean', 'Cedar/Spec/.hidden', 'unlisted/LICENSE']) {
  invalid(f => put(f.path(name), secret));
}
invalid(f => mkdirSync(f.path('Cedar/Empty')));
invalid(f => { remove(f.path(shim)); mkdirSync(f.path(shim)); });
invalid(f => { put(f.path('Cedar/Extra.lean'), secret); f.manifest.files['Cedar/Extra.lean'] = hash(secret); f.save(); });
invalid(f => symlinkSync('missing', f.path('.extra')));
invalid(f => put(f.path(shim), Buffer.alloc(1024 * 1024 + 1)));
for (const get of [f => f.input, f => f.json, f => f.script, f => f.path(shim), f => f.path(notice)]) {
  invalid(f => linkSync(get(f), join(f.tmp, 'alias')));
}
function replaceWithLink(f, target) {
  const moved = join(f.tmp, 'moved');
  renameSync(target, moved);
  symlinkSync(moved, target);
}
for (const get of [f => f.repo, f => f.formal, f => f.lean, f => f.cedar, f => f.vendor,
  f => f.input, f => f.json, f => f.script, f => f.path('Cedar'), f => f.path('Cedar/Spec'),
  f => f.path('Batteries'), f => f.path(evaluator), f => f.path(shim), f => f.path(notice)]) {
  invalid(f => replaceWithLink(f, get(f)));
}
for (const name of ['Reprise', 'Reprise/Fixture', module, 'lakefile.toml', 'lean-toolchain']) {
  setup(f => {
    replaceWithLink(f, join(f.lean, name));
    denied(() => f.source(name.startsWith('Reprise') ? module : name));
  });
}
// Check closure independently of digest failures with alternative synthetic
// identities: unreachable modules, missing roots/imports and invalid UTF-8.
for (const name of [evaluator, typechecker, shared, shim]) {
  const files = { ...fixture };
  delete files[name];
  invalid(() => {}, files);
}
invalid(() => {}, { ...fixture, 'Cedar/Unused.lean': '-- extra\n' });
invalid(() => {}, { ...fixture, [shim]: 'import Batteries.Missing\n' });
// A lossy decoder would produce exactly the accepted control's source map.
// Change only the raw bytes and their inventory identities, not that map.
const lossy = { ...fixture, [shim]: '\ufffd' };
setup(f => assert.equal(f.read()[`cedar/vendor/${shim}`], '\ufffd'), lossy);
invalid(f => {
  const malformed = Buffer.from([0xff]);
  put(f.path(shim), malformed);
  f.manifest.files[shim] = hash(malformed);
  f.expected.manifest = identity(f.manifest);
  f.save();
}, lossy);
console.log('PASS synthetic offline inventory and support source checks');

// Simulate the synchronous binary launch boundary, never a proof verdict.
const empty = Buffer.alloc(0);
const opaque = Buffer.from([0, 255, 10, 0, 128]);
const diagnostic = Buffer.from(secret);
const success = { status: 0, signal: null, stdout: opaque, stderr: empty };
const ambiguous = { status: 1, signal: null, stdout: empty, stderr: empty };
const oversized = Buffer.alloc(16 * 1024 * 1024 + 1);
const limit = oversized.subarray(0, -1);
const failure = action => denied(action, 'Isolation or tools unavailable');
for (const stage of ['statement', 'Proof.lean', secret, null]) {
  let called = false;
  failure(() => compilerOutcome(stage, () => { called = true; return success; }));
  assert.equal(called, false);
}
for (const [stage, reason] of [['Statement', 'statement-build-failed'], ['Proof', 'proof-build-failed']]) {
  const finish = result => compilerOutcome(stage, () => result);
  const failed = result => failure(() => finish(result));
  const unknown = { unknown: { status: 'Unknown', reason } };
  assert.deepEqual(finish(success), { object: opaque });
  assert.equal(finish({ ...success, stdout: limit }).object, limit);
  const fake = Buffer.from('{"status":"Proved"}');
  assert.deepEqual(finish({ ...success, stdout: fake }), { object: fake });
  // A valid nonzero status alone cannot identify a signal or its origin.
  for (const status of [1, 2, 42, 124, 126, 127, 137, 152, 255]) {
    assert.deepEqual(finish({ ...ambiguous, status }), unknown);
    assert.deepEqual(finish({ ...ambiguous, status, stderr: diagnostic }), unknown);
  }
  assert.deepEqual(finish({ ...ambiguous, stderr: limit }), unknown);
  for (const result of [null, undefined, {}, secret, Object.assign([], success), Object.create(ambiguous)]) failed(result);
  // Real Buffer instances with inconsistent metadata, not just array-like objects.
  for (const length of [-1, 0.5, 2, NaN]) {
    const invalidCount = Object.defineProperty(Buffer.alloc(1), 'length', { value: length });
    assert(Buffer.isBuffer(invalidCount));
    failed({ ...success, stdout: invalidCount });
    failed({ ...ambiguous, stderr: invalidCount });
  }
  failed({ ...success, stdout: empty });
  failed({ ...success, stderr: diagnostic });
  failed({ ...ambiguous, stdout: opaque });
  for (const base of [ambiguous, success]) {
    for (const key of ['status', 'stdout', 'stderr']) {
      const result = { ...base };
      delete result[key];
      failed(result);
    }
    for (const status of [null, undefined, false, '0', -1, 0.5, 256, Infinity, NaN]) failed({ ...base, status });
    for (const signal of ['SIGKILL', 'SIGTERM', 'SIGXCPU', 'SIGXFSZ', 'SIGSEGV', 9, '']) failed({ ...base, signal });
    for (const code of ['EAGAIN', 'ENOENT', 'EACCES', 'ENOMEM', 'EMFILE', 'ETIMEDOUT', 'ENOBUFS', 'EPIPE']) {
      const error = Object.assign(new Error(secret), { code });
      failed({ ...base, error });
      failure(() => compilerOutcome(stage, () => { throw error; }));
    }
    for (const stream of [null, undefined, '', secret, [], new Uint8Array(1), oversized,
      { length: -1 }, { length: 0.5 }, { length: 0 }, { length: 1, byteLength: 1 }]) {
      failed({ ...base, stdout: stream });
      failed({ ...base, stderr: stream });
    }
  }
}
console.log('PASS synthetic Statement and Proof outer failure checks');
