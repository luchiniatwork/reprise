// Bun-only adapter. Never pass a file, package, argument or name from a target to a tool.
import { spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { canonical } from '../src/compiler/data.ts';
import { fingerprint } from '../src/compiler/definition.ts';
import { keys, requireData } from '../src/runtime/decision.ts';
import { prepareReadTargets, prepareTargets } from '../src/verification/target.ts';

const root = resolve(import.meta.dir, '..');
const cwd = join(root, 'formal/lean');
const baseEnv = { PATH: process.env.PATH, LEAN_NUM_THREADS: '2' };
const moduleName = 'Reprise.Proofs.Verification.Application';
const theorem = 'Reprise.Local.checked';
const allowed = ['propext', 'Classical.choice', 'Quot.sound'];
const reasons = ['unsupported-chart', 'unsupported-rule', 'no-proposal-within-limit', 'open-obligations'];

export function readRequest(path) {
  const file = statSync(path);
  requireData(file.isFile() && file.size <= 2 ** 20, 'Invalid proof request file');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path)));
}

export function checkLimits({ start, companion, search }) {
  function size(x, depth = 0) {
    requireData(depth <= 96, 'Input too deep');
    if (!x || typeof x !== 'object') return 1;
    return Object.values(x).reduce((sum, child) => sum + size(child, depth + 1), 1);
  }
  size(start);
  size(search);
  requireData(search.maxSteps <= 4096 && search.maxStates <= 512 && search.maxDepth <= 128,
    'Search too large for proof mode');
  if (companion === undefined) return 16;
  requireData(Array.isArray(companion.properties) && companion.properties.length <= 16 &&
    companion.properties.every(rule => size(rule) <= 256), 'Property budget exceeded');
  return 16 - companion.properties.length;
}

// Hash the checked-out sources as well as recording the caller's trusted build ID.
// This deliberately overbinds to the two libraries, not just a guessed import graph.
function sourceDigest() {
  const paths = ['scripts/verify.mjs', 'scripts/verify-proof.mjs', 'scripts/verify-summary.mjs', 'examples/counterexamples.mjs',
    'package.json', 'bun.lock', 'flake.nix', 'flake.lock', 'formal/lean/lean-toolchain',
    'formal/lean/lakefile.toml', 'formal/lean/lake-manifest.json', 'formal/lean/cedar/prepare.mjs',
    'formal/lean/Main.lean', 'formal/lean/client.mjs'];
  for (const pattern of ['src/**/*.ts', 'formal/lean/Reprise/**/*.lean', 'formal/lean/cedar/vendor/**/*.lean']) {
    paths.push(...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true }));
  }
  return fingerprint(canonical(Object.fromEntries(paths.map(path => [path, readFileSync(join(root, path), 'utf8')]))));
}

function build() {
  function run(args) {
    const result = spawnSync(args[0], args.slice(1), { cwd, env: baseEnv, timeout: 300_000, encoding: 'utf8' });
    requireData(!result.error && result.status === 0, 'Proof toolchain unavailable');
    return result.stdout.trim();
  }
  const pin = readFileSync(join(cwd, 'lean-toolchain'), 'utf8').trim();
  const lean = run(['lean', '--version']);
  const lake = run(['lake', '--version']);
  const version = pin.split(':v')[1];
  requireData(lean.startsWith(`Lean (version ${version},`) && lake.includes(`(Lean version ${version})`),
    'Wrong proof toolchain');
  run(['lake', '--no-cache', '--rehash', 'build', moduleName, '--wfail']);
  return { lean, lake, bun: Bun.version };
}

// Only a lowercase hex literal is variable. Data reaches compiled%, property% and site% as
// string syntax nodes, never through Lean's source parser, a shell or a path.
export function application(data) {
  const hex = Buffer.from(data).toString('hex');
  return `import ${moduleName}
set_option maxRecDepth 8192
set_option maxHeartbeats 5000000
#prove_static "${hex}"
`;
}

function check(input, timeout) {
  const result = spawnSync('lean', ['-DElab.async=false', '-DwarningAsError=true', '-M2048', '--stdin'], {
    cwd, env: { ...baseEnv, LEAN_PATH: join(cwd, '.lake/build/lib/lean') },
    input, timeout, killSignal: 'SIGKILL', maxBuffer: 1024 * 1024, encoding: 'utf8',
  });
  return checkedOutput(result);
}

export function checkedOutput(result) {
  if (result.error?.code === 'ETIMEDOUT' || result.signal === 'SIGKILL') return null;
  if (result.status !== 0 && /maximum (number of heartbeats|recursion depth)|out of memory/i.test(result.stdout)) {
    return null;
  }
  requireData(!result.error && result.status === 0 && !result.stderr, 'Lean check failed');
  return JSON.parse(result.stdout);
}

const checkerName = checker => `Reprise.Verification.${checker}.verify_sound`;

async function specialize({ data, targetDigest, ruleDigest, checker }, artifactDigest, deadline, run) {
  const binding = { targetDigest, ruleDigest, checker: checkerName(checker) };
  const unknown = reason => ({ ...binding, status: 'Unknown', reason });
  const timeout = Math.min(60_000, Math.floor(deadline - performance.now()));
  if (timeout <= 0 || Buffer.byteLength(data) > 128 * 1024) return unknown('resource-limit');
  const input = application(data);
  const result = run(input, timeout);
  if (result === null) return unknown('resource-limit');
  requireData(result.artifactDigest === artifactDigest && result.targetDigest === targetDigest &&
    result.ruleDigest === ruleDigest && result.checker === binding.checker, 'Mismatched proof input');
  if (keys(result, ...Object.keys(binding), 'artifactDigest', 'reason') && reasons.includes(result.reason)) {
    return unknown(result.reason);
  }
  requireData(keys(result, ...Object.keys(binding), 'artifactDigest', 'theorem', 'axioms') &&
    result.theorem === theorem && Array.isArray(result.axioms) && result.axioms.every(ax => allowed.includes(ax)),
    'Invalid application audit');
  const statement = checker === 'Requests'
    ? 'Reprise.Verification.Requests.Safe Reprise.Local.chart Reprise.Local.property'
    : 'Reprise.Verification.Rule.Safe Reprise.Local.property Reprise.Local.chart';
  return { ...binding, status: 'Proved', theorem, statement,
    axioms: result.axioms, applicationDigest: await fingerprint(input) };
}

// Evidence is output only. The gate always recompiles and specializes all rules,
// including any for which search found a counterexample.
export function prove(request, search, reads) {
  return proveInJob(request, search, reads, build, check);
}

// Private trusted driver hooks: the isolated job builds a fresh library once and
// runs the same fixed applications and validation inside its namespaces.
export async function proveInJob({ start, companion }, search, reads, prepare, run) {
  requireData((search || reads) && Boolean(search) === (companion !== undefined), 'Missing search');
  requireData(!search || !reads || search.evidence.verifierBuild === reads.evidence.verifierBuild, 'Build mismatch');
  requireData(!search || !reads || search.evidence.executionModel === reads.evidence.executionModel, 'Kernel mismatch');
  requireData((search?.results.length ?? 0) + (reads?.results.length ?? 0) <= 16, 'Obligation budget exceeded');
  const rules = search && await prepareTargets(start, companion, search);
  const requests = reads && await prepareReadTargets(start, reads);
  const inputs = { toolchain: prepare(), sourceDigest: await sourceDigest() };
  const deadline = performance.now() + 180_000;
  const report = rules ? await proveSet(rules, search, inputs, deadline, false, run) : {};
  if (requests) report.requests = await proveSet(requests, reads, inputs, deadline, true, run);
  return report;
}

async function proveSet({ identity, targets }, search, inputs, deadline, reads, run) {
  const checkers = [...new Set(targets.map(t => t.checker))];
  const proofEvidence = { ...identity, verifierBuild: search.evidence.verifierBuild, ...inputs,
    executionModel: 'Reprise Lean kernel', checker: checkers.length === 1 ? checkerName(checkers[0]) : 'per-result',
    ...(checkers.includes('Static') && { pointLimit: 32 }),
    ...(checkers.some(c => c !== 'Static') && { passLimit: 32 }),
    domain: { kind: 'kernel-histories', initialize: reads ? 'All raw Core.initialize inputs, including failures'
      : 'All accepted Core.initialize inputs',
      steps: 'All finite sequences of raw JSON Core.step attempts' },
    assumptions: [reads ? 'Trusted source compilation, request site inference and quotation'
      : 'Trusted source compilation, companion validation, translation and quotation',
      'Trusted checkout, build and Lean toolchain; no TypeScript equivalence or external effects claim'] };
  const results = [];
  for (const [i, target] of targets.entries()) {
    const proof = await specialize(target, identity.artifactDigest, deadline, run);
    const { status: searchStatus, reason: searchReason, ...result } = search.results[i];
    requireData(searchStatus !== 'Violated' || proof.status !== 'Proved', 'Replay contradicts proof');
    const status = searchStatus === 'Violated' ? searchStatus : proof.status;
    results.push({ ...result, searchStatus, searchReason, proof, status,
      derivation: target.derivation ?? result.derivation,
      reason: status === 'Unknown' ? proof.reason : undefined });
  }
  return { evidence: search.evidence, proofEvidence, results };
}
