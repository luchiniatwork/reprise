// Author boundary: recompile and verify the entire private recording before checking a rule.
import { Invalid, canonical } from './compiler/data.ts';
import { fingerprint } from './compiler/definition.ts';
import { fits } from './compiler/expressions.ts';
import { copy, requireData } from './runtime/decision.ts';
import { restore } from './runtime/journal.ts';
import { compileProperties } from './verification/compile.ts';
import type { PropertyResult, VerificationResult } from './verification/contract.ts';
import { monitorEntries } from './verification/monitor.ts';

export * from './verification/contract.ts';
export { compileProperties };

export async function verifyJournal(
  archive: unknown, companion: unknown, verifierBuild: string,
): Promise<VerificationResult> {
  requireData(fits(verifierBuild, 'id') && verifierBuild.trim(), 'Supply the exact verifier build ID');
  let data: unknown;
  try {
    data = copy(companion);
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, diagnostics: error.diagnostics };
  }
  const journal = await restore(archive);
  const compiled = await compileProperties(journal.definition, data);
  if (!compiled.ok) return compiled;
  const { program } = compiled;
  const monitor = monitorEntries(program, journal.entries);
  const results = monitor.results.map(({ firstFailure, ...coverage }): PropertyResult => {
    if (firstFailure) return { ...coverage, firstFailure, status: 'Violated' };
    if (coverage.observations) return { ...coverage, firstFailure, status: 'Bounded' };
    return { ...coverage, firstFailure, status: 'Unknown', reason: 'no-accepted-initialization' };
  });
  const digest = await fingerprint(canonical(journal));
  return {
    ok: true, results,
    evidence: {
      ...program.identity, verifierBuild, executionModel: `typescript/${journal.format}`,
      assumptions: ['Trusted local recorder and build identity', 'Recorded outcomes are supplied data, not verified effects'],
      domain: { kind: 'journal', entries: journal.entries.length, digest },
    },
  };
}
