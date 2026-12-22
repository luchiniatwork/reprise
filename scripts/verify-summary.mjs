import { canonical } from '../src/compiler/data.ts';
import { fingerprint } from '../src/compiler/definition.ts';

export async function summarize({ evidence, proofEvidence, results }) {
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
