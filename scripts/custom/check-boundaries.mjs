// Explicit synthetic checks only. No driver, registration, consumer, real
// dependency data, launcher, toolchain or subprocess. Never a bun test import.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { offlineInputs, supportSource } from './inventory.mjs';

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
function denied(action) {
  assert.throws(action, error => error.message === 'Invalid offline inputs' && !error.cause &&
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
for (const name of ['../' + secret, '/absolute', 'Cedar/../../escape.lean', 'Cedar\\Bad.lean', 'Cedar//Bad.lean',
  'Cedar/./Bad.lean', 'Cedar/Bad.lean\n', 'Cedar/Bad\0.lean', 'manifest.json', '__proto__']) {
  // Only corrupt JSON, never materialize these names. Even with a matching
  // synthetic map digest, unsafe names are not inventory paths.
  invalid(f => {
    Object.defineProperty(f.manifest.files, name, { value: hash(secret), enumerable: true });
    f.expected.manifest = identity(f.manifest);
    f.save();
  });
}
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
invalid(() => {}, { ...fixture, [shim]: Buffer.from([0xff]) });
invalid(() => {}, { ...fixture, [shim]: 'import Batteries.Missing\n' });
console.log('PASS synthetic offline inventory and support source checks');
