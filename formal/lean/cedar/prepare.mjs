// Build-only dependency materialization. Never run dependency build scripts or
// accept dependency paths, revisions or hashes from an authored machine.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';

const pins = [
  ['cedar-policy/cedar-spec', '031ba9512ee863f709a3497b19133da7186c64ab', '0099364fb60dddaa6dc78a637925f6f1501ab6205bf6abf849037a032e2e520e'],
  ['leanprover-community/batteries', '18769424d1fbdc9c879be31a1c59d2f3aa5622b1', '86e01592294b3700f6c35155ad08c8ac79f52f4c93c46cb5d34326862c6d6a7b'],
];
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const output = join(import.meta.dir, 'vendor');
const version = sha(readFileSync(import.meta.path));
const text = path => readFileSync(path, 'utf8');

function prepare() {
  if (existsSync(output)) {
    const manifest = JSON.parse(text(join(output, 'manifest.json')));
    if (manifest.version === version && Object.entries(manifest.files).every(([file, digest]) =>
      sha(readFileSync(join(output, file))) === digest)) return;
    throw new Error('Cedar sources changed. Inspect cedar/vendor, then move it aside before rebuilding.');
  }
  const tmp = mkdtempSync(join(tmpdir(), 'reprise-cedar-'));
  const stage = mkdtempSync(join(import.meta.dir, '.install-'));
  try {
    const files = {};
    function emit(file, content) {
      const path = join(stage, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, content);
      files[file] = sha(content);
    }
    for (const [repo, rev, hash] of pins) {
      const archive = join(tmp, 'source.tar.gz');
      execFileSync('curl', ['-fsSL', '--retry', '2', '-o', archive, `https://codeload.github.com/${repo}/tar.gz/${rev}`]);
      if (sha(readFileSync(archive)) !== hash) throw new Error(`Unexpected source digest: ${repo}`);
      const dest = join(tmp, repo.split('/')[1]);
      mkdirSync(dest);
      execFileSync('tar', ['-xzf', archive, '--strip-components=1', '-C', dest]);
      for (const name of ['LICENSE', 'NOTICE']) {
        if (existsSync(join(dest, name))) emit(repo.split('/')[1] + '-' + name, text(join(dest, name)));
      }
    }
    function visit(name) {
      const file = name.replaceAll('.', '/') + '.lean';
      if (Object.hasOwn(files, file)) return;
      const root = name.startsWith('Cedar.') ? 'cedar-spec/cedar-lean' : 'batteries';
      let source = text(join(tmp, root, file));
      // Lean 4.37 requires the by_contra tactic import at each use site.
      // Do not change the upstream definitions or omit their proofs.
      if (['Cedar.Data.Int64', 'Cedar.Thm.Data.String', 'Cedar.Thm.Data.Set'].includes(name)) {
        source = source.replace('\nmodule\n', '\nmodule\nimport Batteries.Tactic.Init\n');
      }
      emit(file, source);
      for (const match of source.matchAll(/^(?:(?:public|meta|private) )*import (?:all )?((?:Cedar|Batteries)\.[\w.]+)/gm)) {
        visit(match[1]);
      }
    }
    visit('Cedar.Spec.Evaluator');
    visit('Cedar.Validation.Typechecker');
    writeFileSync(join(stage, 'manifest.json'), JSON.stringify({ version, files }, null, 2));
    renameSync(stage, output);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
  }
}
prepare();
