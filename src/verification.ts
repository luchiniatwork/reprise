// Author boundary: recompile and verify the entire private recording before checking a rule.
import { restore } from './runtime/journal.ts';
import type { VerificationResult } from './verification/contract.ts';
import { capture, checkRun, evidence } from './verification/run.ts';

export * from './verification/contract.ts';
export { compileProperties } from './verification/compile.ts';
export { searchProperties } from './verification/search.ts';
export { openCounterexample, type OpenCounterexample } from './verification/counterexample.ts';

export async function verifyJournal(
  archive: unknown, companion: unknown, verifierBuild: string,
): Promise<VerificationResult> {
  const rules = capture(companion, verifierBuild);
  if (!rules.ok) return rules;
  const journal = await restore(archive);
  const checked = await checkRun(journal, rules.data);
  if (!checked.ok) return checked;
  return {
    ok: true, results: checked.results,
    evidence: {
      ...evidence(checked.identity, journal, verifierBuild),
      domain: { kind: 'journal', entries: journal.entries.length, digest: checked.digest },
    },
  };
}
