// Bun-only entry point. Never print the private report or propagate raw replay errors.
import { readFileSync, writeFileSync } from 'node:fs';
import { verificationExample } from '../examples/counterexamples.mjs';
import { canonical } from '../src/compiler/data.ts';
import { fingerprint } from '../src/compiler/definition.ts';
import { keys } from '../src/runtime/decision.ts';
import { openCounterexample, searchProperties } from '../src/verification.ts';
import { searchRequests } from '../src/verification/requests.ts';

const usage = `Set VERIFIER_BUILD to the exact source and toolchain ID.
bun scripts/verify.mjs [--require-proof] [--requests] REQUEST.json [--witness RULE NEW_FILE [--draft NEW_FILE]]
bun scripts/verify.mjs [--require-proof] [--requests] --demo order|broken-order|booking|broken-booking|cleared-booking
--require-proof checks every obligation with the pinned Lean toolchain. Otherwise search is bounded only.
--requests infers root worker ID reads. A read witness is a private archive, not a companion draft.
REQUEST.json contains {start, companion, search}. With --requests, companion is optional. See src/README.md.`;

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

function readSource(source, demo, requests, backend) {
  if (demo !== null) return verificationExample(demo, { requests });
  if (backend) return backend.readRequest(source);
  return JSON.parse(readFileSync(source, 'utf8'));
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  const required = args[0] === '--require-proof';
  if (required) args.shift();
  const requests = args[0] === '--requests';
  if (requests) args.shift();
  const source = args.shift();
  const demo = source === '--demo' ? args.shift() : null;
  if (!source || !process.env.VERIFIER_BUILD?.trim() || !validOutput(args)) {
    console.error(usage);
    return 2;
  }
  const backend = required ? await import('./verify-proof.mjs') : null;
  const request = readSource(source, demo, requests, backend);
  const rules = keys(request, 'start', 'companion', 'search');
  if (!rules && !(requests && keys(request, 'start', 'search'))) throw new Error('Invalid request');
  const maxSites = backend?.checkLimits(request);
  const build = process.env.VERIFIER_BUILD;
  const search = rules ? await searchProperties(request.start, request.companion, request.search, build) : null;
  if (search && !search.ok) {
    console.error(JSON.stringify({ error: 'Invalid companion', codes: search.diagnostics.map(d => d.code) }));
    return 2;
  }
  const reads = requests ? await searchRequests(request.start, request.search, build, maxSites) : null;
  const report = backend ? await backend.prove(request, search, reads) : { ...search, requests: reads };
  const results = [...(report.results ?? []), ...(report.requests?.results ?? [])];
  if (args.length) {
    const [, id, file, , draftFile] = args;
    const found = results.find(rule => rule.id === id && rule.status === 'Violated');
    if (!found) {
      console.error('No reproduced violation for the requested property.');
      return 2;
    }
    if (found.site) {
      if (draftFile) throw new Error('Read witness cannot use --draft');
      save(file, found.archive);
    } else await saveWitness(found.counterexample, file, draftFile);
  }
  const summary = rules ? await summarize(report) : {};
  if (requests) summary.requests = await summarize(report.requests);
  console.log(JSON.stringify(summary, null, 2));
  if (results.some(rule => rule.status === 'Violated')) return 1;
  if (requests && !report.requests.results.length) return 3;
  const success = required ? 'Proved' : 'Bounded';
  return results.length && results.every(rule => rule.status === success) ? 0 : 3;
}

async function summarize({ evidence, proofEvidence, results }) {
  // Allowlist: new private evidence fields must not silently become CI output.
  const { machine, profile, fingerprint: pinned, artifactDigest, semantics, propertiesDigest,
    verifierBuild, executionModel, assumptions, domain } = evidence;
  const { kind, start, samples, maxDepth, maxStates, maxSteps, depth, states, steps, limits, outcomes } = domain;
  const samplesDigest = await fingerprint(canonical(samples));
  return {
    ...(!results.length && { reason: 'no-required-id-reads' }),
    evidence: { machine, profile, fingerprint: pinned, artifactDigest, semantics, propertiesDigest,
      verifierBuild, executionModel, assumptions,
      domain: { kind, start, sampleCount: samples.length, samplesDigest,
        maxDepth, maxStates, maxSteps, depth, states, steps, limits, outcomes } },
    proofEvidence,
    results: results.map(({ id, path, status, reason, observations, triggers, firstFailure, sampleIndexes,
      searchStatus, searchReason, proof, site, binding, derivation, journalDigest }) => ({ id, path, status, reason,
      observations, triggers, firstFailure, sampleIndexes, searchStatus, searchReason, proof,
      site, binding, derivation, journalDigest })),
  };
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('Verification error. Check input, build/toolchain, proof and replay integrity, and unused output paths. See --help.');
  process.exitCode = 2;
}
