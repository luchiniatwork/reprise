// Cross-build inputs only. No dependency build scripts, upstream binaries or stage0 C.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export const root = resolve(import.meta.dir, '../../..');
export const lean = join(root, 'formal/lean');
export const out = join(root, 'build/lean-browser');
export const read = file => readFileSync(file, 'utf8');
export const sha = bytes => createHash('sha256').update(bytes).digest('hex');
export const run = (cmd, args, cwd = out) => execFileSync(cmd, args, { cwd, stdio: 'inherit' });
const output = (cmd, ...args) => execFileSync(cmd, args, { encoding: 'utf8' }).trim();
const revision = '6be762c4573d467cf3159beda61a8e74cc269a36';
const digest = '3ccdca9610fe36d56417e0ffd13272894a75f669c3143da288905d11d2261f97';

// Also usable as a source-only pre-stage for an offline build (no Lake or C output).
function stageSources() {
  if (!process.env.REPRISE_EMSCRIPTEN || Bun.version !== '1.4.4' || output('lean', '-V') !== '4.37.1' ||
      output('lean', '--githash') !== revision || !output('emcc', '--version').includes('6.0.9-git')) {
    throw new Error('Run in the pinned nix develop --no-update-lock-file .#browser shell');
  }
  mkdirSync(out, { recursive: true });
  const archive = join(out, 'lean.tar.gz');
  if (process.env.REPRISE_BROWSER_OFFLINE === '1' &&
      (!existsSync(archive) || !existsSync(join(lean, 'cedar/vendor/manifest.json')))) {
    throw new Error('Missing offline sources. Stage browser/prepare.mjs before disconnecting.');
  }
  if (!existsSync(archive)) {
    run('curl', ['--proto', '=https', '-fsSL', '--retry', '2', '-o', archive + '.part',
      `https://codeload.github.com/leanprover/lean4/tar.gz/${revision}`]);
    if (sha(readFileSync(archive + '.part')) !== digest) throw new Error('Lean runtime source digest mismatch');
    renameSync(archive + '.part', archive);
  } else if (sha(readFileSync(archive)) !== digest) throw new Error('Unexpected cached Lean runtime source');
  run('bun', ['cedar/prepare.mjs'], lean);
  return archive;
}

if (import.meta.main) stageSources();

export function prepare() {
  const archive = stageSources();
  const prefix = output('lean', '--print-prefix');
  run('tar', ['-xzf', archive, '--strip-components=1',
    ...['src/runtime', 'src/include/lean', 'src/util/io.h', 'src/util/macros.h', 'LICENSE', 'LICENSES']
      .map(path => `lean4-${revision}/${path}`)]);
  writeFileSync(join(out, 'src/githash.h'), `#define LEAN_GITHASH "${revision}"\n`);
  const include = join(out, 'src/include/lean');
  writeFileSync(join(include, 'version.h.new'), read(join(prefix, 'include/lean/version.h')));
  renameSync(join(include, 'version.h.new'), join(include, 'version.h'));
  writeFileSync(join(include, 'config.h'), '#pragma once\n#include <lean/version.h>\n#define LEAN_IS_STAGE0 0\n');

  // Build ST.Ref from the actual runtime. The rest of io.cpp needs libuv and a host OS.
  const io = read(join(out, 'src/runtime/io.cpp'));
  const begin = io.indexOf('extern "C" LEAN_EXPORT obj_res lean_st_mk_ref');
  const end = io.indexOf('/* {α : Type} (act : BaseIO α)');
  if (begin < 0 || end < begin) throw new Error('Lean ST.Ref ABI changed');
  writeFileSync(join(out, 'ref.cpp'), `// Extracted from Lean src/runtime/io.cpp; see LICENSE.
#include "runtime/object.h"
#include "runtime/thread.h"
namespace lean {
${io.slice(begin, end)}
}
`);
  run('lake', ['build', 'reprise', '--wfail'], lean);
  run('lake', ['env', 'lean', '-DwarningAsError=true', '--run', 'tests/Fingerprint.lean'], lean);
  run('lake', ['env', 'lean', '-DwarningAsError=true', '-c', join(out, 'Session.c'), 'browser/Session.lean'], lean);
  return join(prefix, 'src/lean');
}

export function notices() {
  const sdk = join(process.env.REPRISE_EMSCRIPTEN, 'share/emscripten');
  const sources = [
    [out, ['LICENSE', 'LICENSES']],
    [join(lean, 'cedar/vendor'), ['cedar-spec-LICENSE', 'cedar-spec-NOTICE', 'batteries-LICENSE']],
    [sdk, ['LICENSE', 'AUTHORS', 'system/lib/libc/musl/COPYRIGHT', 'system/lib/compiler-rt/LICENSE.TXT',
      'system/lib/libcxx/LICENSE.TXT', 'system/lib/libcxxabi/LICENSE.TXT']],
  ];
  return 'Reprise offline inspector: third-party notices\n' +
    'Lean 4.37.1: compiled for WebAssembly; only ST.Ref extracted from io.cpp.\n' +
    'Cedar and Batteries: see formal/lean/cedar/README.md for pins and tactic imports.\n' +
    'Emscripten 6.0.9, musl, compiler-rt, libc++ and libc++abi.\n' +
    sources.flatMap(([dir, files]) => files.map(file => `\n=== ${file} ===\n${read(join(dir, file))}`)).join('\n');
}
