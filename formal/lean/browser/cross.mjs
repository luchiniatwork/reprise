// Pinned Lean 4.37.1 → C → wasm32 reactor. Never link the native archives.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { lean, out, prepare, read, run, sha } from './prepare.mjs';

const here = import.meta.dir;
const runtime = ['alloc', 'apply', 'exception', 'interrupt', 'mpn', 'mpz', 'object', 'platform', 'stackinfo', 'utf8'];
// Pure top-level values required by this entry point, in dependency order. No
// Lean elaborator, command line, tactic registration, filesystem or libuv init.
const startup = [
  'Init.Prelude', 'Init.Data.Format.Basic', 'Init.Data.Repr', 'Lean.Data.Json.Parser',
  'Std.Time.Zoned.TimeZone', 'Std.Time.Format.Basic', 'Std.Time.Format.DateFormat',
  'Cedar.Data.Int64', 'Cedar.Spec.Ext.IPAddr', 'Cedar.Spec.Ext.Datetime',
  'Reprise.Compiler.Validation', 'Reprise.Compiler.Fingerprint',
  'Reprise.Core.Turn', // drain is a persistent TreeM closure, not a startup turn.
  'Reprise.Local', // The session descriptor depends on the capability handshake.
];
const boot = name => 'boot_' + name.replaceAll('.', '_');

// Reuse the compiler's exact assignments, persistence and declaration order.
// Leave every other non-literal external undefined: a new reachable global
// must fail the link rather than silently start with a null/zero initializer.
function constants(name, c) {
  const keep = new Set();
  if (startup.includes(name)) {
    const lines = [];
    for (const [assignment, symbol] of c.matchAll(/^(\w+) = _init_\1\(\);(?:\nlean_mark_persistent\(\1\);)?/gm)) {
      keep.add(symbol);
      lines.push(assignment);
    }
    if (!lines.length) throw new Error(`Missing initializers: ${name}`);
    c += `\nvoid ${boot(name)}(void) {\n${lines.join('\n')}\n}\n`;
  }
  return c.replace(/^LEAN_EXPORT (\w+\*?) (\w+);$/gm, (line, type, symbol) =>
    keep.has(symbol) ? line : `extern ${type} ${symbol};`);
}

export function cross() {
  Object.assign(process.env, { LEAN_NUM_THREADS: '2', EMCC_CORES: '2', BINARYEN_CORES: '2',
    EM_CACHE: join(out, 'em-cache'), SOURCE_DATE_EPOCH: '1' });
  const stdlib = prepare();
  const cache = join(out, 'obj');
  mkdirSync(cache, { recursive: true });
  const flags = read(join(here, 'compile_flags.txt')).trim().split('\n');
  const objects = [];
  // Cache only within a trusted local build tree. Runtime headers, ABI flags,
  // compiler pass and sources are pinned together, including Emscripten's store path.
  const version = sha([stdlib, process.env.REPRISE_EMSCRIPTEN, read(import.meta.path),
    read(join(here, 'prepare.mjs')), ...flags].join('\n'));
  function compile(file) {
    const cpp = file.endsWith('.cpp');
    const key = sha(version + file + sha(readFileSync(file)));
    const object = join(cache, key + '.o');
    if (!existsSync(object)) {
      run(cpp ? 'em++' : 'emcc', [...flags.filter(x => cpp || !x.startsWith('-std=')),
        '-O1', '-ffunction-sections', '-fdata-sections', '-c', file, '-o', object + '.tmp'], here);
      renameSync(object + '.tmp', object);
    }
    objects.push(object);
  }
  for (const name of runtime) compile(join(out, 'src/runtime', name + '.cpp'));
  compile(join(out, 'ref.cpp'));
  compile(join(here, 'session.cpp'));

  function emit(name, source) {
    const file = join(out, name + '.c');
    writeFileSync(file, constants(name, source));
    compile(file);
  }
  const modules = read(join(here, 'stdlib.txt')).trim().split('\n');
  console.log(`Building ${modules.length} standard library modules from the pinned Lean distribution`);
  for (const name of modules) {
    const source = join(stdlib, name.replaceAll('.', '/') + '.lean');
    const generated = join(cache, sha(stdlib + name + sha(readFileSync(source))) + '.c');
    if (!existsSync(generated)) {
      run('lean', ['-R', stdlib, '-c', generated + '.tmp', source]);
      renameSync(generated + '.tmp', generated);
    }
    emit(name, read(generated));
  }

  // Follow only Lake output reachable from the private bridge, not unrelated
  // tests or stale C files elsewhere in the build directory.
  const application = new Set(['Reprise.Bridge']);
  for (const name of application) {
    const c = read(join(lean, '.lake/build/ir', name.replaceAll('.', '/') + '.c'));
    for (const [, dependency] of c.split('\n', 3)[2].matchAll(/import (?:all )?((?:Reprise|Cedar|Batteries)\.[\w.]+)/g)) {
      application.add(dependency);
    }
    emit(name, c);
  }
  console.log(`Building session with ${application.size} project and vendor modules`);
  compile(join(out, 'Session.c'));
  emit('bootstrap', startup.map(name => `void ${boot(name)}(void);`).join('\n') +
    '\nvoid initialize_constants(void) {\n' + startup.map(name => `${boot(name)}();`).join('\n') + '\n}\n');
  const artifact = join(out, 'reprise.wasm');
  run('em++', [...objects, '-o', artifact, '--no-entry', '-O1', '-sSTANDALONE_WASM', '-sALLOW_MEMORY_GROWTH',
    '-sSTACK_SIZE=8MB', '-sINITIAL_MEMORY=32MB', '-Wl,--fatal-warnings', '-Wl,--threads=2',
    '-sEXPORTED_FUNCTIONS=_malloc,_free,_start,_exchange,_reply_size,_release']);
  return readFileSync(artifact);
}
