// Run from formal/lean inside nix develop. Write only machine-readable JSON to stdout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import os from 'node:os';
import { inputs } from './inputs.mjs';

const flags = process.argv.slice(2);
const nativeFlow = flags[0] === '--lean-inputs';
if (nativeFlow) flags.shift();
assert.ok(!flags.length || (flags.length === 1 && flags[0] === '--check'));
const settings = { warmup: 10, samples: 31, repeats: 10 };
const exe = '.lake/build/bin/reprise';
const engines = { lean: [exe + 'Bench'], bun: ['bun'], node: ['node', '--experimental-transform-types'] };

function run([cmd, ...args], input = '') {
  const child = spawnSync(cmd, args, { input, encoding: 'utf8', timeout: 120_000, maxBuffer: 4 << 20 });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(`${cmd}: ${child.signal ?? child.status}\n${child.stderr}`);
  return child.stdout.trim();
}

const version = { lean: run(['lean', '--version']), bun: run(['bun', '--version']), node: run(['node', '-v']) };
assert.match(version.node, /^v24\./);
assert.equal(version.bun, '1.4.4');
assert.match(version.lean, /4\.37\.1/);
const environment = {
  ...(nativeFlow ? { inputProducer: 'lean/reprise-local/1' } : {}),
  version, cpu: os.cpus()[0].model, cores: os.cpus().length, platform: [os.platform(), os.arch(), os.release()],
  head: run(['git', 'rev-parse', 'HEAD']), threads: process.env.LEAN_NUM_THREADS,
  bytes: Object.fromEntries([exe, exe + 'Bench', 'bun', 'node', 'sha256sum'].map(path =>
    [path, statSync(path.includes('/') ? path : Bun.which(path)).size])),
  sha256sum: run(['sha256sum', '--version']).split('\n')[0],
};

function invoke(engine, flow, timing = false) {
  const cmd = [...engines[engine]];
  if (engine !== 'lean') cmd.push('bench/driver.mjs');
  const input = JSON.stringify(timing ? { flow, settings } : { flow }) + '\n';
  const response = JSON.parse(run(cmd, input));
  if (engine === 'lean') return response;
  assert.equal(response.runtime, version[engine]);
  return response.result;
}

function score(d) {
  return 1 + d.snapshot.revision + d.trace.length + d.intents.length;
}

function validate({ flow, expected }) {
  const { replies, ...native } = invoke('lean', flow);
  assert.deepStrictEqual(native, expected);
  assert.deepStrictEqual(replies.map(line => JSON.parse(line)), expected.decisions.map(result => ({ v: 1, result })));
  for (const engine of ['bun', 'node']) assert.deepStrictEqual(invoke(engine, flow), expected);
  const { journal, decisions, hashes, genesis, suffix } = expected;
  const { fingerprint, graph } = journal.definition;
  const kernel = decisions.reduce((n, d) => n + score(d), 0);
  const size = lines => lines.reduce((n, line) => n + Buffer.byteLength(line), 0);
  const first = score(decisions[0]);
  const last = score(genesis.checkpoint.decision);
  return {
    calls: decisions.length, outcomes: decisions.map(d => d.outcome), fingerprint, hashes: hashes.length,
    fromRevision: flow.revision, suffixCalls: suffix.entries.length,
    requestBytesWithLF: size(flow.requests) + decisions.length, replyBytesWithLF: size(replies) + decisions.length,
    witness: { hash: hashes.join('').length, compile: fingerprint.length + graph.nodes.length,
      kernel, genesis: genesis.entries.length + last, suffix: suffix.entries.length + last,
      wire: size(replies), bridge: kernel, warmInit: first, coldInit: first },
  };
}

function stats(rows, witness, repeats, calls = 1) {
  assert.equal(rows.length, settings.samples);
  assert.ok(witness > 0 && calls > 0);
  const batchNs = rows.map(([elapsed, count]) => {
    assert.equal(count, witness * repeats);
    assert.ok(Number.isSafeInteger(elapsed) && elapsed > 0);
    return elapsed;
  });
  const sorted = batchNs.toSorted((a, b) => a - b);
  function percentile(p) {
    const batchUs = sorted[Math.ceil(p * sorted.length) - 1] / 1000;
    const unitUs = batchUs / repeats;
    return { batchUs, unitUs, unitsPerSecond: 1e6 / unitUs, averageCallUs: unitUs / calls, callsPerSecond: 1e6 * calls / unitUs };
  }
  return { repeats, calls, p50: percentile(0.5), p95: percentile(0.95), batchNs };
}

function measure(engine, flow, info) {
  const output = invoke(engine, flow, true);
  const keys = ['hash', 'compile', 'kernel', 'genesis', 'suffix',
    ...(engine === 'lean' ? ['wire'] : ['bridge', 'warmInit', 'coldInit'])];
  return Object.fromEntries(keys.map(key => {
    const calls = key === 'suffix' ? info.suffixCalls : key === 'hash' ? info.hashes :
      ['kernel', 'genesis', 'bridge', 'wire'].includes(key) ? info.calls : 1;
    return [key, stats(output[key], info.witness[key], key === 'coldInit' ? 1 : settings.repeats, calls)];
  }));
}

function ratios(native, host) {
  const compare = (a, b) => ({ p50: a.p50.unitUs / b.p50.unitUs, p95: a.p95.unitUs / b.p95.unitUs });
  const result = {};
  for (const key of ['hash', 'compile', 'kernel', 'genesis', 'suffix']) {
    result[`${key}LeanOverTS`] = compare(native[key], host[key]);
  }
  result.bridgeOverTSKernel = compare(host.bridge, host.kernel);
  result.bridgeOverLeanKernel = compare(host.bridge, native.kernel);
  result.coldOverWarmInit = compare(host.coldInit, host.warmInit);
  return result;
}

// Separate process creation/import/exit probe. No requests, sources or digests.
function startup(engine) {
  const command = engine === 'lean' ? [exe] : [...engines[engine], '--input-type=module', '-e',
    `import '../../src/compiler.ts'; import '../../src/core.ts';`];
  const rows = [];
  for (let i = 0; i < settings.warmup + settings.samples; i++) {
    const start = process.hrtime.bigint();
    const stdout = run(command);
    const elapsed = Number(process.hrtime.bigint() - start);
    assert.equal(stdout, '');
    if (i >= settings.warmup) rows.push([elapsed, 1]);
  }
  return stats(rows, 1, 1);
}

const cases = await inputs(nativeFlow);
const flows = {};
for (const item of cases) flows[item.name] = { verified: validate(item) };
const report = { environment, flows };
if (!flags.length) {
  report.settings = settings;
  report.startup = Object.fromEntries(Object.keys(engines).map(engine => [engine, startup(engine)]));
  for (const { name, flow } of cases) {
    const data = flows[name];
    for (const engine of Object.keys(engines)) data[engine] = measure(engine, flow, data.verified);
    data.ratios = { bun: ratios(data.lean, data.bun), node: ratios(data.lean, data.node) };
  }
}
console.log(JSON.stringify(report, null, 2));
