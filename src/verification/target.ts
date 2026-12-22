// Private, data-only boundary shared by proof backends. This does not check a theorem.
import type { Scalar } from '../contract.ts';
import { canonical } from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import { importJournal } from '../runtime.ts';
import { compileSource, copy, requireData } from '../runtime/decision.ts';
import { compileProperties } from './compile.ts';
import type { Companion, Condition, Property, SearchResult, SearchStart } from './contract.ts';

// Independent description of the syntax expected back from Target.translated.
// Do not reuse compileProperties' private lowered stateIn keys as authored paths.
type Operand = { literal: Scalar } | { input: string } | { context: string };
type Term = boolean | { stateIn: string } | { previouslyIn: string } | { previouslyAccepted: string }
  | { eq: Operand[] } | { gte: Operand[] } | { not: Term } | { and: [Term, Term] } | { or: [Term, Term] };

function operand(x: Scalar): Operand {
  if (typeof x !== 'string' || !x.startsWith('$')) return { literal: x };
  if (x.startsWith('$$')) return { literal: x.slice(1) };
  const [scope, key] = x.slice(1).split('.');
  if (scope === 'input') return { input: key };
  requireData(scope === 'context', 'Unexpected operand scope');
  return { context: key };
}

function condition(x: Condition): Term {
  if (typeof x === 'boolean') return x;
  if ('not' in x) return { not: condition(x.not) };
  if ('eq' in x) return { eq: x.eq.map(operand) };
  if ('gte' in x) return { gte: x.gte.map(operand) };
  if ('and' in x || 'or' in x) {
    const terms = 'and' in x ? x.and : x.or;
    return terms.map(condition).reduceRight((right, left): Term => 'and' in x
      ? { and: [left, right] } : { or: [left, right] });
  }
  return x;
}

export function translated({ id, when, assert }: Property) {
  return { id, when: condition(when), assert: condition(assert) };
}

/** Call immediately after a fresh local search, never with a report from disk. */
export async function prepareTargets(start: SearchStart, companion: unknown, search: Extract<SearchResult, { ok: true }>) {
  const input = copy(start);
  const rules = copy(companion);
  const { machine, bindings } = 'archive' in input ? (await importJournal(input.archive)).inspect() : input;
  const definition = await compileSource(machine, bindings);
  const compiled = await compileProperties(definition, rules);
  requireData(compiled.ok, 'Invalid proof companion');
  const { identity } = compiled.program;
  const { semantics } = identity;
  const { machine: name, profile, fingerprint: pinned, artifactDigest, propertiesDigest, semantics: meaning } = search.evidence;
  requireData(canonical(identity) === canonical({ machine: name, profile, fingerprint: pinned,
    artifactDigest, propertiesDigest, semantics: meaning }), 'Search identity mismatch');
  const { properties } = rules as Companion;
  requireData(properties.length === search.results.length, 'Missing rule');
  const targets = await Promise.all(properties.map(async (property, index) => {
    const result = search.results[index];
    requireData(result.path === `/properties/${index}` && result.id === property.id, 'Search rule mismatch');
    const data = canonical({ machine, definition, semantics, companion: rules, index });
    const [targetDigest, ruleDigest] = await Promise.all([fingerprint(data), fingerprint(canonical(translated(property)))]);
    return { data, targetDigest, ruleDigest };
  }));
  return { identity, targets };
}
