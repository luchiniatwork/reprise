// Offline only. Require a trusted, immutable checkout (including its root and
// mount layout). Walk parents first; do not use this as a concurrent-writer jail.
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const text = bytes => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
const check = valid => { if (!valid) throw new Error('Invalid offline inputs'); };
const moduleName = /^(Cedar|Batteries)(\/[A-Za-z0-9_]+)+\.lean$/;
const notices = ['cedar-spec-LICENSE', 'cedar-spec-NOTICE', 'batteries-LICENSE', 'batteries-NOTICE'];

function directory(path) {
  check(lstatSync(path).isDirectory());
  return path;
}

function bytes(path) {
  const info = lstatSync(path);
  check(info.isFile() && info.nlink === 1 && info.size <= 1024 * 1024);
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    check(file.isFile() && file.nlink === 1 && file.dev === info.dev && file.ino === info.ino && file.size === info.size);
    const data = readFileSync(fd);
    check(data.length === info.size);
    return data;
  } finally {
    closeSync(fd);
  }
}

function supportRoot(repo) {
  const formal = directory(join(directory(repo), 'formal'));
  return directory(join(formal, 'lean'));
}

// The other Lake inputs and the driver's selected Reprise modules are still
// bound by supportDigest. Do not follow a link in a module directory either.
export function supportSource(repo, file) {
  try {
    check(file === 'lakefile.toml' || file === 'lean-toolchain' || /^Reprise(\/[A-Za-z0-9_]+)+\.lean$/.test(file));
    let path = supportRoot(repo);
    const parts = file.split('/');
    const leaf = parts.pop();
    for (const part of parts) path = directory(join(path, part));
    return text(bytes(join(path, leaf)));
  } catch {
    throw new Error('Invalid offline inputs');
  }
}

// Names may direct reads only AFTER checking the complete path-to-hash map
// against the independent reconstruction. No directory listing supplies paths.
function checkTree(root, names) {
  const tree = new Map([['', new Set(['manifest.json'])]]);
  for (const name of names) {
    let prefix = '';
    for (const part of name.split('/')) {
      if (!tree.has(prefix)) tree.set(prefix, new Set());
      tree.get(prefix).add(part);
      prefix = prefix ? `${prefix}/${part}` : part;
    }
  }
  // Insertion order checks every parent before any of its children.
  for (const [prefix, wanted] of tree) {
    const actual = readdirSync(directory(join(root, prefix)));
    check(actual.length === wanted.size && actual.every(name => wanted.delete(name)));
  }
}

// Pure preflight: do not pretty-print nested input or use any listed paths
// before validating the flat map, its independent digest and exact encoding.
export function verifyManifest(raw, version, digest) {
  let files;
  try {
    files = JSON.parse(raw)?.files;
  } catch {
    throw new Error('Invalid offline inputs');
  }
  check(files && typeof files === 'object' && !Array.isArray(files));
  const names = Object.keys(files).sort();
  check(names.every(name => (moduleName.test(name) || notices.includes(name)) &&
    typeof files[name] === 'string' && /^[0-9a-f]{64}$/.test(files[name])));
  const ordered = Object.fromEntries(names.map(name => [name, files[name]]));
  check(sha(JSON.stringify({ files: ordered, version })) === digest);
  check(raw === JSON.stringify({ version, files }, null, 2)); // no duplicates or other fields
  return { files, names };
}

function inventory(root, version, expected) {
  const raw = text(bytes(join(root, 'manifest.json')));
  const { files, names } = verifyManifest(raw, version, expected.manifest);
  checkTree(root, names);

  const sources = {};
  for (const name of names) {
    const data = bytes(join(root, name));
    check(sha(data) === files[name]);
    if (moduleName.test(name)) sources[`cedar/vendor/${name}`] = text(data);
  }
  // Inserted above in sorted order; these exact strings go into support.
  check(sha(JSON.stringify(sources)) === expected.sources);

  // Replay the recipe's emission order and import closure in memory only.
  // A module name from source is never used to open a file.
  const emitted = {};
  for (const name of notices) if (Object.hasOwn(files, name)) emitted[name] = files[name];
  function visit(module) {
    const name = module.replaceAll('.', '/') + '.lean';
    if (Object.hasOwn(emitted, name)) return;
    const path = `cedar/vendor/${name}`;
    check(Object.hasOwn(sources, path));
    emitted[name] = files[name];
    for (const match of sources[path].matchAll(/^(?:(?:public|meta|private) )*import (?:all )?((?:Cedar|Batteries)\.[\w.]+)/gm)) {
      visit(match[1]);
    }
  }
  visit('Cedar.Spec.Evaluator');
  visit('Cedar.Validation.Typechecker');
  check(names.some(name => name.startsWith('Batteries/')));
  check(raw === JSON.stringify({ version, files: emitted }, null, 2));
  return sources;
}

// The specialist driver supplies fixed constants, never a registration,
// request, discovered inventory or a value from the local preparation script.
export function offlineInputs(repo, expected) {
  try {
    const lean = supportRoot(repo);
    const lake = bytes(join(lean, 'lake-manifest.json'));
    check(sha(lake) === expected.lake);
    const cedar = directory(join(lean, 'cedar'));
    const version = sha(bytes(join(cedar, 'prepare.mjs')));
    check(version === expected.recipe);
    const vendor = directory(join(cedar, 'vendor'));
    return { 'lake-manifest.json': text(lake), ...inventory(vendor, version, expected) };
  } catch {
    // Do not expose OS errors, JSON diagnostics, filenames or source bytes.
    throw new Error('Invalid offline inputs');
  }
}
