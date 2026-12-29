// Bun-only entry point. Never print the private report or propagate raw replay errors.
import { readFileSync, writeFileSync } from 'node:fs';
import { verificationExample } from '../examples/counterexamples.mjs';
import { canonical } from '../src/compiler/data.ts';
import { summarize } from './verify-summary.mjs';
import { keys } from '../src/runtime/decision.ts';
import { openCounterexample, searchProperties } from '../src/verification.ts';
import { searchRequests } from '../src/verification/requests.ts';

const usage = `Set VERIFIER_BUILD to the exact source and toolchain ID.
bun scripts/verify.mjs [--lean] [--require-proof] [--requests] REQUEST.json [--witness RULE NEW_FILE [--draft NEW_FILE]]
bun scripts/verify.mjs [--lean] [--require-proof] [--requests] --demo order|broken-order|booking|broken-booking|cleared-booking
--lean uses the private native session for companion rules. It cannot be combined with --requests.
--require-proof checks every obligation with the pinned Lean toolchain. Otherwise search is bounded only.
--requests infers root worker ID reads. A read witness is a private archive, not a companion draft.
REQUEST.json contains {start, companion, search}. With --requests, companion is optional. See src/README.md.`;

function save(path, value) {
  writeFileSync(path, `${canonical(value)}\n`, { flag: 'wx', mode: 0o600 });
}

async function saveWitness(counterexample, file, draftFile, open) {
  const verified = draftFile ? await open(counterexample) : null;
  save(file, counterexample);
  if (!draftFile) return;
  const { draft, omittedPositions } = verified;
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
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(source)));
}

async function main(args) {
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return 0;
  }
  if (args[0] === '--lean') {
    const { withLean } = await import('../src/lean.ts');
    return withLean(kernel => verify(args.slice(1), kernel));
  }
  return verify(args, { searchProperties, openCounterexample });
}

async function verify(args, kernel) {
  const required = args[0] === '--require-proof';
  if (required) args.shift();
  const requests = args[0] === '--requests';
  if (requests && kernel.capabilities) throw new Error('Request observation requires the shared subset');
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
  const search = rules ? await kernel.searchProperties(request.start, request.companion, request.search, build) : null;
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
    } else await saveWitness(found.counterexample, file, draftFile, kernel.openCounterexample);
  }
  const summary = rules ? await summarize(report) : {};
  if (requests) summary.requests = await summarize(report.requests);
  console.log(JSON.stringify(summary, null, 2));
  if (results.some(rule => rule.status === 'Violated')) return 1;
  if (requests && !report.requests.results.length) return 3;
  const success = required ? 'Proved' : 'Bounded';
  return results.length && results.every(rule => rule.status === success) ? 0 : 3;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('Verification error. Check input, build/toolchain, proof and replay integrity, and unused output paths. See --help.');
  process.exitCode = 2;
}
