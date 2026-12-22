// Bun-only entry point. Never print the private report or propagate raw replay errors.
import { readFileSync, writeFileSync } from 'node:fs';
import { verificationExample } from '../examples/counterexamples.mjs';
import { canonical } from '../src/compiler/data.ts';
import { fingerprint } from '../src/compiler/definition.ts';
import { keys } from '../src/runtime/decision.ts';
import { openCounterexample, searchProperties } from '../src/verification.ts';

const usage = `Set VERIFIER_BUILD to the exact source and toolchain ID.
bun scripts/verify.mjs [--require-proof] REQUEST.json [--witness RULE NEW_FILE [--draft NEW_FILE]]
bun scripts/verify.mjs [--require-proof] --demo order|broken-order|booking|broken-booking [same options]
--require-proof checks every rule with the pinned Lean toolchain. Otherwise search is bounded only.
REQUEST.json contains {start, companion, search}. Outputs are private. See src/README.md.`;

function save(path, value) {
  writeFileSync(path, `${canonical(value)}\n`, { flag: 'wx', mode: 0o600 });
}

async function saveWitness(counterexample, file, draftFile) {
  save(file, counterexample);
  if (!draftFile) return;
  const { draft, omittedPositions } = await openCounterexample(counterexample);
  save(draftFile, draft);
  if (omittedPositions.length) console.error('Local-only attempts omitted at positions:', omittedPositions.join(', '));
}

function validOutput(args) {
  if (!args.length) return true;
  const [flag, id, file, draftFlag, draftFile] = args;
  return flag === '--witness' && id && file && (args.length === 3
    || (args.length === 5 && draftFlag === '--draft' && draftFile));
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const required = args[0] === '--require-proof';
  if (required) args.shift();
  const source = args.shift();
  const demo = source === '--demo' ? args.shift() : null;
  if (!source || !process.env.VERIFIER_BUILD?.trim() || !validOutput(args)) {
    console.error(usage);
    return 2;
  }
  const backend = required ? await import('./verify-proof.mjs') : null;
  const request = demo !== null ? verificationExample(demo)
    : backend ? backend.readRequest(source) : JSON.parse(readFileSync(source, 'utf8'));
  if (!keys(request, 'start', 'companion', 'search')) throw new Error('Invalid request');
  backend?.checkLimits(request);
  const search = await searchProperties(request.start, request.companion, request.search, process.env.VERIFIER_BUILD);
  if (!search.ok) {
    console.error(JSON.stringify({ error: 'Invalid companion', codes: search.diagnostics.map(d => d.code) }));
    return 2;
  }
  const report = backend ? await backend.prove(request, search) : search;
  const { results } = report;
  if (args.length) {
    const [, id, file, , draftFile] = args;
    const found = results.find(rule => rule.id === id && rule.status === 'Violated');
    if (!found) {
      console.error('No reproduced violation for the requested property.');
      return 2;
    }
    await saveWitness(found.counterexample, file, draftFile);
  }
  await printSummary(report);
  if (results.some(rule => rule.status === 'Violated')) return 1;
  const success = required ? 'Proved' : 'Bounded';
  return results.length && results.every(rule => rule.status === success) ? 0 : 3;
}

async function printSummary({ evidence, proofEvidence, results }) {
  // Allowlist: new private evidence fields must not silently become CI output.
  const { machine, profile, fingerprint: pinned, artifactDigest, semantics, propertiesDigest,
    verifierBuild, executionModel, assumptions, domain } = evidence;
  const { kind, start, samples, maxDepth, maxStates, maxSteps, depth, states, steps, limits, outcomes } = domain;
  const samplesDigest = await fingerprint(canonical(samples));
  console.log(JSON.stringify({
    evidence: { machine, profile, fingerprint: pinned, artifactDigest, semantics, propertiesDigest,
      verifierBuild, executionModel, assumptions,
      domain: { kind, start, sampleCount: samples.length, samplesDigest,
        maxDepth, maxStates, maxSteps, depth, states, steps, limits, outcomes } },
    proofEvidence,
    results: results.map(({ id, path, status, reason, observations, triggers, firstFailure, sampleIndexes,
      searchStatus, searchReason, proof }) => ({ id, path, status, reason, observations, triggers, firstFailure,
      sampleIndexes, searchStatus, searchReason, proof })),
  }, null, 2));
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('Verification error. Check input, build/toolchain, proof and replay integrity, and unused output paths. See --help.');
  process.exitCode = 2;
}
