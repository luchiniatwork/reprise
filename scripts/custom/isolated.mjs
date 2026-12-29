// Trusted local driver. Nothing in a request chooses a command, path, import,
// pin or package. Never mount a checkout, a user's .lake, or the whole store.
import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { canonical } from '../../src/compiler/data.ts';
import { fingerprint } from '../../src/compiler/definition.ts';
import { requireData } from '../../src/runtime/decision.ts';
import { checkedOutput } from '../verify-proof.mjs';
import { offlineInputs, supportSource } from './inventory.mjs';
import { compilerOutcome } from './outcome.mjs';

const repo = resolve(import.meta.dir, '../..');
const source = (dir, file) => {
  const path = join(dir, file);
  const stat = lstatSync(path);
  requireData(stat.isFile() && stat.size <= 1024 * 1024, 'Invalid build source');
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
};
const read = (dir, paths) => Object.fromEntries(paths.map(path => [path, source(dir, path)]));
const digest = object => fingerprint(canonical(object));
const ro = (path, dest = path) => ['--ro-bind', path, dest];
const ok = r => !r.error && r.status === 0 && !r.stderr.length;
const leanFlags = ['-j2', '-M2048', '-DElab.async=false', '-DwarningAsError=true'];
const audit = `import Statement
import Reprise.Custom.Audit
#eval Reprise.Custom.Audit.checkTarget Reviewed.chart
#audit_custom
`;

// Stage the transitive Reprise sources, not host, bridge or development files.
// A missing edge cannot pull in other code: Lake sees only this fresh tree.
function library(modules) {
  // Independently reconstructed prerequisites, not approval of the build.
  // Check before inspection, the fresh build and each consumer recheck.
  const files = offlineInputs(repo, {
    lake: '80dc4d34a62493ca08495dc951fed8972e618a508410ced05d31809245c2c3a7',
    recipe: '30f15903055160422b0655705a2cba1b5e62276de37e98c342c5e43bbcda585f',
    manifest: '7946480c8a52255917c851a59b6818531090ddc17260c851ccc592cd8efc13b3',
    sources: 'af906f4b3a1cf4ae2a9c14c5af262ede9e7c7f80f289f69e0e4999e6a060560c',
  });
  for (const file of ['lakefile.toml', 'lean-toolchain']) files[file] = supportSource(repo, file);
  // Async elaboration can reserve an extra GiB of address space per waiting
  // task even with LEAN_NUM_THREADS=2. Pin the same limits for support builds.
  files['lakefile.toml'] = `moreLeanArgs = ${JSON.stringify(leanFlags)}\n${files['lakefile.toml']}`;
  function visit(name) {
    requireData(/^Reprise(\.[A-Za-z0-9_]+)+$/.test(name), 'Bad support module');
    const path = name.replaceAll('.', '/') + '.lean';
    if (Object.hasOwn(files, path)) return;
    files[path] = supportSource(repo, path);
    for (const [, dependency] of files[path].matchAll(/^import (Reprise\.[A-Za-z0-9_.]+)$/gm)) visit(dependency);
  }
  modules.forEach(visit);
  return files;
}

function closure(tool) {
  requireData(/^\/nix\/store\/[a-z0-9]{32}-[^/]+\/bin\/\w+$/.test(tool), 'Use the pinned Nix shell');
  const result = spawnSync('nix-store', ['-qR', dirname(dirname(tool))], {
    env: { PATH: process.env.PATH }, timeout: 15_000, encoding: 'utf8',
  });
  requireData(ok(result), 'Cannot resolve Nix closure');
  const paths = result.stdout.trim().split('\n').sort();
  requireData(paths.includes(dirname(dirname(tool))) && paths.every(p => /^\/nix\/store\/[a-z0-9]{32}-[^/]+$/.test(p)),
    'Invalid store closure');
  return paths;
}

// Review helper: describe the actual sources without building any of them.
export async function snapshot(registration) {
  const { directory, supportModule, observer } = registration;
  const modules = ['Reprise.Custom.Audit', supportModule];
  const support = library(modules);
  const files = read(directory, ['Statement.lean', 'Proof.lean', 'lean-toolchain', 'lakefile.toml', 'lake-manifest.json']);
  const launcher = source(import.meta.dir, 'Build.lean');
  const lean = Bun.which('lean');
  const sha = Bun.which('sha256sum');
  const tools = { lean, leanClosure: closure(lean), sha, shaClosure: closure(sha), bun: process.execPath };
  requireData(files['lean-toolchain'] === support['lean-toolchain'], 'Incompatible toolchain pin');
  const pins = {
    supportDigest: await digest({ modules, support }),
    toolchainDigest: await digest({ tools, ...read(repo, ['flake.nix', 'flake.lock', 'package.json', 'bun.lock']) }),
    packageDigest: await digest(files), statementDigest: await fingerprint(files['Statement.lean']),
    observerDigest: await fingerprint(source(repo, observer)),
    driverDigest: await digest({ launcher, ...read(repo, ['scripts/custom/isolated.mjs',
      'scripts/custom/inventory.mjs', 'scripts/custom/outcome.mjs', 'scripts/verify-custom.mjs',
      'scripts/verify-proof.mjs', 'scripts/verify-summary.mjs']) }),
  };
  return { modules, support, files, launcher, tools, pins };
}

function stage(dir, files) {
  for (const [file, content] of Object.entries(files)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, { flag: 'wx', mode: 0o600 });
  }
}

function sandbox({ lean, leanClosure, sha, shaClosure }) {
  const bin = dirname(lean);
  return ({ mounts, command = lean, args, shaNeeded = false, timeout = 60_000, input, binary = false }) => {
    const paths = new Set([...leanClosure, ...(shaNeeded ? shaClosure : [])]);
    return spawnSync('/usr/bin/prlimit', [
      '--core=0', '--cpu=60', '--as=17179869184', '--fsize=33554432', '--nofile=256', '--nproc=2048', '--',
      '/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--new-session', '--die-with-parent',
      '--clearenv', '--cap-drop', 'ALL', ...[...paths].flatMap(p => ro(p)),
      '--proc', '/proc', '--remount-ro', '/proc', '--dev-bind', '/dev/null', '/dev/null',
      '--dev-bind', '/dev/urandom', '/dev/urandom', '--size', '67108864', '--tmpfs', '/tmp',
      '--dir', '/work', ...mounts, '--remount-ro', '/',
      '--setenv', 'PATH', shaNeeded ? `${bin}:${dirname(sha)}` : bin,
      '--setenv', 'LEAN_PATH', '/support:/review', '--setenv', 'LEAN_NUM_THREADS', '2',
      '--chdir', '/work', '--', command, ...args,
    ], { cwd: '/', env: {}, timeout, killSignal: 'SIGKILL', input, maxBuffer: 16 * 1024 * 1024,
      encoding: binary ? 'buffer' : 'utf8' });
  };
}

// A job owns a single fresh trusted library build. No reuse across jobs. The
// consumer can write only its private tmpfs; a single object leaves via stdout.
export async function withLibrary(registration, approved, run) {
  const build = await snapshot(registration);
  requireData(canonical(build.pins) === canonical(approved), 'Unreviewed inputs');
  const temp = mkdtempSync('/tmp/reprise-custom-');
  try {
    const lib = join(temp, 'lib');
    const lakeDir = join(temp, 'lake');
    const lake = join(dirname(build.tools.lean), 'lake');
    stage(lib, build.support);
    mkdirSync(join(lib, '.lake'));
    mkdirSync(lakeDir);
    const exec = sandbox(build.tools);
    function version(command) {
      const result = exec({ command, mounts: [], args: ['--version'] });
      requireData(ok(result), 'Isolation or tools unavailable');
      return result.stdout.trim();
    }
    const toolchain = { lean: version(build.tools.lean), lake: version(lake), bun: Bun.version };
    const pin = build.support['lean-toolchain'].trim().split(':v')[1];
    requireData(toolchain.lean.startsWith(`Lean (version ${pin},`) && toolchain.lake.includes(`(Lean version ${pin})`),
      'Unexpected toolchain');
    const built = exec({ command: lake, mounts: [...ro(lib, '/work'), '--bind', lakeDir, '/work/.lake'],
      args: ['--no-cache', '--rehash', 'build', ...build.modules, '--wfail'], timeout: 300_000 });
    requireData(ok(built), `Isolated support build failed: ${built.status} ${built.stderr} ${built.stdout}`);
    const support = ro(join(lakeDir, 'build/lib/lean'), '/support');
    const check = (input, timeout) => checkedOutput(exec({ mounts: support, shaNeeded: true,
      input, timeout, args: [...leanFlags, '--stdin'] }));
    const consumer = async (target, registered, review) => {
      // More than one separately reviewed implementation can share the fresh
      // support build, but never build a caller-supplied blob or stale source.
      const { files, pins } = await snapshot(registered);
      requireData(canonical(pins) === canonical(review.pins) && pins.supportDigest === approved.supportDigest &&
        pins.toolchainDigest === approved.toolchainDigest && pins.driverDigest === approved.driverDigest,
        'Unreviewed consumer');
      const data = JSON.parse(target.data);
      requireData(data.statementDigest === pins.statementDigest && data.id === registered.id &&
        data.semantics === 'reprise-custom/1' && await digest(data) === target.targetDigest &&
        target.targetDigest === review.targetDigest, 'Unreviewed target');
      const dir = mkdtempSync(join(temp, 'consumer-'));
      stage(dir, { 'Build.lean': build.launcher, 'target.json': target.data });
      const statement = join(dir, 'Statement.olean');
      const proof = join(dir, 'Proof.olean');
      for (const name of ['Statement', 'Proof']) {
        const file = `${name}.lean`;
        stage(dir, { [file]: files[file] });
        const { object, unknown } = compilerOutcome(name, () => exec({
          binary: true, args: ['--run', '/Build.lean', file], mounts: [
            ...support, ...ro(join(dir, 'Build.lean'), '/Build.lean'), ...ro(join(dir, file), `/work/${file}`),
            ...(name === 'Proof' ? ro(statement, '/review/Statement.olean') : []),
          ],
        }));
        if (unknown) return unknown;
        stage(dir, { [`${name}.olean`]: object });
      }
      // Different namespace. No proof module on LEAN_PATH; read declarations as
      // data, not commands, and recheck them in the independent environment.
      const result = exec({ input: audit, args: [...leanFlags, '--stdin'], shaNeeded: true, mounts: [
        ...support, ...ro(statement, '/review/Statement.olean'), ...ro(proof, '/Proof.olean'),
        ...ro(join(dir, 'target.json'), '/target.json'),
      ] });
      requireData(ok(result), `Consumer replay or audit failed: ${result.status} ${result.stderr} ${result.stdout}`);
      const lines = result.stdout.trim().split('\n');
      requireData(lines.length === 3 && lines[0] === target.targetDigest && lines[1] === target.artifactDigest,
        'Mismatched reviewed target');
      const axioms = JSON.parse(lines[2]);
      requireData(Array.isArray(axioms) && axioms.every(ax => ['propext', 'Classical.choice', 'Quot.sound'].includes(ax)),
        'Bad axiom audit');
      const applicationDigest = await digest({ audit, pins, targetDigest: target.targetDigest });
      return { status: 'Proved', theorem: 'Proof.checked', statement: 'Reviewed.Property Reviewed.chart',
        axioms, applicationDigest };
    };
    return await run({ toolchain, check, consumer });
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
