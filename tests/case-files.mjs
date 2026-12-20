import { readFileSync, readdirSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import schema from '../specs/case.schema.json';

const root = realpathSync(join(import.meta.dir, '..'));
const portable = new RegExp(schema.$defs.source.properties.file.pattern);

function readJSON(path) {
  // Check the real path too: even a portable filename could be a symlink out of the repo.
  const target = realpathSync(join(root, path));
  if (!target.startsWith(root + sep)) throw new Error(`Outside repository: ${path}`);
  return JSON.parse(readFileSync(target, 'utf8'));
}

export function* readCases() {
  for (const name of readdirSync(join(root, 'tests/cases')).sort()) {
    if (!name.endsWith('.case.json')) continue;
    const path = `tests/cases/${name}`;
    yield { path, fixture: readJSON(path) };
  }
}

export function readSource(source) {
  if (Object.keys(source).length !== 1) throw new Error('Expected one case source');
  if (Object.hasOwn(source, 'inline')) return source.inline;
  if (!Object.hasOwn(source, 'file') || typeof source.file !== 'string' || !portable.test(source.file)) {
    throw new Error(`Invalid repository-relative source: ${source.file}`);
  }
  return readJSON(source.file);
}
