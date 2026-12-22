import { Invalid, canonical } from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import { fits } from '../compiler/expressions.ts';
import type { Journal } from '../runtime/contract.ts';
import { copy, requireData } from '../runtime/decision.ts';
import { compileProperties } from './compile.ts';
import type { Coverage, Identity, InvalidProperties, PropertyResult } from './contract.ts';
import { monitorEntries } from './monitor.ts';

export function capture(companion: unknown, verifierBuild: string): { ok: true; data: unknown } | InvalidProperties {
  requireData(fits(verifierBuild, 'id') && verifierBuild.trim(), 'Supply the exact verifier build ID');
  try {
    return { ok: true, data: copy(companion) };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, diagnostics: error.diagnostics };
  }
}

export function evidence(identity: Identity, journal: Journal, verifierBuild: string) {
  return {
    ...identity, verifierBuild, executionModel: `typescript/${journal.format}`,
    assumptions: ['Trusted local recorder and build identity', 'Recorded outcomes are supplied data, not verified effects'],
  };
}

// Only for observations checked from genesis. Search must reproduce any candidate first.
export function verdict({ firstFailure, ...coverage }: Coverage): PropertyResult {
  if (firstFailure) return { ...coverage, firstFailure, status: 'Violated' };
  if (coverage.observations) return { ...coverage, firstFailure, status: 'Bounded' };
  return { ...coverage, firstFailure, status: 'Unknown', reason: 'no-accepted-initialization' };
}

// Internal: journal must already have passed full restore.
export async function checkRun(journal: Journal, companion: unknown) {
  const compiled = await compileProperties(journal.definition, companion);
  if (!compiled.ok) return compiled;
  const { program } = compiled;
  const results = monitorEntries(program, journal.entries).results.map(verdict);
  const digest = await fingerprint(canonical(journal));
  return { ok: true, results, identity: program.identity, digest } as const;
}
