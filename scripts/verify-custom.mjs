// Specialist job only. Neither the author CLI nor any data format imports this.
import { readFileSync, writeFileSync } from 'node:fs';
import { canonical } from '../src/compiler/data.ts';
import { fingerprint } from '../src/compiler/definition.ts';
import { createActor, importJournal } from '../src/runtime.ts';
import { keys, requireData } from '../src/runtime/decision.ts';
import { searchProperties } from '../src/verification.ts';
import { searchRequests } from '../src/verification/requests.ts';
import { prepareCustomTarget } from '../src/verification/target.ts';
import { checkLimits, proveInJob, readRequest } from './verify-proof.mjs';
import { summarize } from './verify-summary.mjs';
import { snapshot, withLibrary } from './custom/isolated.mjs';
import { notice, demo } from './custom/notice.mjs';

const usage = `Trusted, reviewed checkout only. Set VERIFIER_BUILD in the pinned Linux shell.
bun scripts/verify-custom.mjs --require-proof --trusted notice REQUEST.json [--witness NEW_FILE]
bun scripts/verify-custom.mjs --require-proof --trusted notice --demo booking|mismatch [--witness NEW_FILE]
bun scripts/verify-custom.mjs --inspect-pins --trusted notice (no consumer build)`;

export async function replay(registration, { start, attempts }) {
  const actor = await createActor(start);
  for (const sample of attempts) {
    requireData(keys(sample, 'recorded') || keys(sample, 'recorded', 'worker'), 'Invalid custom attempt');
    actor.record({ ...sample, timeline: start.timeline });
  }
  const archive = await actor.export();
  const journal = (await importJournal(archive)).inspect();
  const observed = registration.observe(journal);
  requireData(canonical(observed) === canonical(registration.observe(actor.inspect())), 'Divergent observation');
  const journalDigest = await fingerprint(canonical(journal));
  const artifactDigest = await fingerprint(canonical(journal.definition));
  let replayStatus = journal.entries[0].decision.outcome === 'accepted' ? 'Bounded' : 'Unknown';
  if (observed.firstFailure) replayStatus = 'Violated';
  return { archive, artifactDigest, journalDigest, observed, replayStatus };
}

export async function prepare(registration, request, verifierBuild, statementDigest) {
  requireData(keys(request, 'start', 'search', 'attempts') || keys(request, 'start', 'companion', 'search', 'attempts'),
    'Invalid custom request');
  const { start, search, companion, attempts } = request;
  requireData(Array.isArray(attempts) && attempts.length <= 128, 'Custom replay too large');
  const maxSites = checkLimits({ ...request, start: { start, attempts } });
  const rules = companion === undefined ? null : await searchProperties(start, companion, search, verifierBuild);
  requireData(!rules || rules.ok, 'Invalid companion');
  const reads = await searchRequests(start, search, verifierBuild, maxSites);
  const run = await replay(registration, request);
  const target = await prepareCustomTarget(start, registration.id, statementDigest);
  requireData(Buffer.byteLength(target.data) <= 128 * 1024 && run.artifactDigest === target.artifactDigest &&
    reads.evidence.artifactDigest === target.artifactDigest && (!rules || rules.evidence.artifactDigest === target.artifactDigest),
    'Custom target mismatch or too large');
  return { registration, request, verifierBuild, target, run, rules, reads };
}

export async function checkInJob(prepared, approved, job) {
  const { registration, request, verifierBuild, target, run, rules, reads } = prepared;
  const builtin = await proveInJob(request, rules, reads, () => job.toolchain, job.check);
  const report = rules ? await summarize(builtin) : {};
  report.requests = await summarize(builtin.requests);
  const { targetDigest, identity } = target;
  const { observed, replayStatus, journalDigest } = run;
  const proof = targetDigest !== approved.targetDigest ? { status: 'Unknown', reason: 'different-reviewed-target' }
    : await job.consumer(target, registration, approved);
  requireData(replayStatus !== 'Violated' || proof.status !== 'Proved', 'Replay contradicts custom proof');
  const status = replayStatus === 'Violated' ? replayStatus : proof.status;
  report.custom = {
    evidence: { ...identity, verifierBuild, executionModel: 'typescript/reprise-local/1',
      domain: { kind: 'journal', entries: observed.observations, journalDigest },
      assumptions: ['Trusted local recorder, observer and build; supplied worker outcomes'] },
    proofEvidence: { ...identity, ...approved.pins, verifierBuild, toolchain: job.toolchain,
      sourceDigest: report.requests.proofEvidence.sourceDigest, reviewedTargetDigest: approved.targetDigest,
      executionModel: 'Reprise Lean kernel', checker: 'Reprise.Custom.Audit',
      domain: { kind: 'kernel-histories', initialize: 'All raw Core.initialize inputs, including failures',
        steps: 'All finite sequences of raw JSON Core.step attempts after accepted initialization' },
      assumptions: ['Trusted checkout, source pins, compilation, artifact codec, isolation and Lean toolchain',
        'Reviewed proposition; no TypeScript equivalence, delivery or external effects claim'] },
    results: [{ id: registration.id, reviewedStatement: registration.statement, ...observed, replayStatus,
      status, reason: status === 'Unknown' ? proof.reason : undefined, proof: { ...proof, targetDigest } }],
  };
  const results = [...(report.results ?? []), ...report.requests.results, ...report.custom.results];
  let code = report.requests.results.length && results.every(r => r.status === 'Proved') ? 0 : 3;
  if (results.some(r => r.status === 'Violated')) code = 1;
  return { code, report };
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const [mode, trust, key, ...rest] = args;
  requireData(trust === '--trusted' && key === 'notice', 'Select a trusted registration');
  if (mode === '--inspect-pins' && !rest.length) {
    const { pins } = await snapshot(notice);
    const { targetDigest } = await prepareCustomTarget(demo('booking').start, notice.id, pins.statementDigest);
    console.log(JSON.stringify({ pins, targetDigest }, null, 2));
    return 0;
  }
  const build = process.env.VERIFIER_BUILD;
  requireData(mode === '--require-proof' && build?.trim(), 'Explicit trusted proof job required');
  const path = rest.shift();
  requireData(path && (!path.startsWith('-') || path === '--demo'), 'Missing proof request');
  const request = path === '--demo' ? demo(rest.shift()) : readRequest(path);
  requireData(!rest.length || (rest.length === 2 && rest[0] === '--witness' && rest[1]), 'Invalid output');
  const approved = JSON.parse(readFileSync(new URL('./custom/notice.lock.json', import.meta.url), 'utf8'));
  requireData(keys(approved, 'pins', 'targetDigest') && /^sha256:[0-9a-f]{64}$/.test(approved.targetDigest),
    'Invalid trusted registration');
  const prepared = await prepare(notice, request, build, approved.pins.statementDigest);
  const { code, report } = await withLibrary(notice, approved.pins,
    job => checkInJob(prepared, approved, job));
  if (rest.length) {
    requireData(prepared.run.replayStatus === 'Violated', 'No reproduced custom violation');
    writeFileSync(rest[1], `${canonical(prepared.run.archive)}\n`, { flag: 'wx', mode: 0o600 });
  }
  console.log(JSON.stringify(report, null, 2));
  return code;
}

if (import.meta.main) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    // Never forward Lean output, input values, paths or replay errors to CI.
    const messages = ['Unreviewed inputs', 'Unreviewed consumer', 'Unreviewed target', 'Invalid trusted registration',
      'Use the pinned Nix shell', 'Incompatible toolchain pin', 'Unexpected toolchain', 'Cannot resolve Nix closure',
      'Isolation or tools unavailable', 'Isolated support build failed', 'Consumer replay or audit failed',
      'Replay contradicts custom proof', 'No reproduced custom violation'];
    const reason = messages.find(m => error.message?.startsWith(m)) ?? 'Check request, package and output paths';
    console.error(JSON.stringify({ error: 'Custom verification error', reason }));
    process.exitCode = 2;
  }
}
