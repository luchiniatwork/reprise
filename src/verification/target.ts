// Private, data-only boundary shared by proof backends. This does not check a theorem.
import type { Scalar } from '../contract.ts';
import { canonical } from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import { importJournal } from '../runtime.ts';
import { compileSource, copy, requireData } from '../runtime/decision.ts';
import { compileProperties } from './compile.ts';
import type { Companion, Condition, Identity, Property, SearchResult, SearchStart } from './contract.ts';
import { readPath, requestProgram, type Site } from '../evidence/request-sites.ts';
import { derivation } from '../evidence/sources.ts';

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

async function recompile(input: SearchStart) {
  const { machine, bindings } = 'archive' in input ? (await importJournal(input.archive)).inspect() : input;
  return { machine, definition: await compileSource(machine, bindings) };
}

type Pinned = Omit<Identity, 'semantics'> & { semantics: string };
function matchIdentity(identity: Pinned, evidence: Pinned) {
  const { machine, profile, fingerprint, artifactDigest, propertiesDigest, semantics } = evidence;
  requireData(canonical(identity) === canonical({ machine, profile, fingerprint,
    artifactDigest, propertiesDigest, semantics }), 'Search identity mismatch');
}

// Select on translated syntax, like Lean: singleton and/or groups disappear.
function stateObligation({ when, assert }: ReturnType<typeof translated>) {
  if (typeof when === 'boolean' || !('stateIn' in when) || typeof assert === 'boolean' || !('not' in assert)
    || typeof assert.not === 'boolean' || !('eq' in assert.not)) return null;
  const [expr, rhs] = assert.not.eq;
  return 'context' in expr && 'literal' in rhs && rhs.literal === null
    ? { state: when.stateIn, expr: `$context.${expr.context}` } : null;
}

type SearchIdentity = Extract<SearchResult, { ok: true }>['evidence'];
type CheckedSearch = { evidence: SearchIdentity; results: { id: string; path: string }[] };

async function validate(start: SearchStart, rules: unknown, { executionModel: model, verifierBuild }: SearchIdentity) {
  if (model === 'lean/reprise-local/1') {
    const { withLean } = await import('../lean.ts');
    return withLean(async kernel => {
      const actor = 'archive' in start ? await kernel.importJournal(start.archive) : await kernel.createActor(start);
      const { machine, definition } = await actor.inspect();
      const checked = await kernel.verifyJournal(await actor.export(), rules, verifierBuild);
      requireData(checked.ok, 'Invalid proof companion');
      const { machine: name, profile, fingerprint, artifactDigest, propertiesDigest, semantics } = checked.evidence;
      return { machine, definition, identity: { machine: name, profile, fingerprint, artifactDigest, propertiesDigest, semantics } };
    });
  }
  requireData(model === 'typescript/reprise-local/1', 'Unsupported proof execution model');
  const { machine, definition } = await recompile(start);
  const compiled = await compileProperties(definition, rules);
  requireData(compiled.ok, 'Invalid proof companion');
  return { machine, definition, identity: compiled.program.identity };
}

/** Call immediately after a fresh local search, never with a report from disk. */
export async function prepareTargets(start: SearchStart, companion: unknown, search: CheckedSearch) {
  const rules = copy(companion);
  const { machine, definition, identity } = await validate(copy(start), rules, search.evidence);
  const { semantics } = identity;
  matchIdentity(identity, search.evidence);
  const { properties } = rules as Companion;
  requireData(properties.length === search.results.length, 'Missing rule');
  const targets = await Promise.all(properties.map(async (property, index) => {
    const result = search.results[index];
    requireData(result.path === `/properties/${index}` && result.id === property.id, 'Search rule mismatch');
    const data = canonical({ machine, definition, semantics, companion: rules, index });
    const term = translated(property);
    const [targetDigest, ruleDigest] = await Promise.all([fingerprint(data), fingerprint(canonical(term))]);
    const state = stateObligation(term);
    return { data, targetDigest, ruleDigest, checker: state ? 'Invariants' : 'Static',
      derivation: state ? derivation(machine, definition, state.state, state.expr) : undefined };
  }));
  return { identity, targets };
}

/** Only a trusted registration selects the reviewed source. No package metadata
 * is read from the machine, journal, search or proof request. */
export async function prepareCustomTarget(start: SearchStart, id: string, statementDigest: string) {
  const { machine, definition } = await recompile(copy(start));
  const semantics = 'reprise-custom/1';
  const property = { semantics, id, statementDigest };
  const data = canonical({ machine, definition, ...property });
  const [targetDigest, artifactDigest, propertiesDigest] = await Promise.all([
    fingerprint(data), fingerprint(canonical(definition)), fingerprint(canonical(property)),
  ]);
  const { profile, fingerprint: pinned, version } = definition;
  return { data, targetDigest, artifactDigest,
    identity: { machine: { id: definition.id, version }, profile, fingerprint: pinned,
      artifactDigest, semantics, propertiesDigest } };
}

type CheckedReads = {
  evidence: Pinned & { executionModel: string };
  results: { id: string; path: string; site: Site }[];
};

async function recompileReads(input: SearchStart, model: string) {
  if (model === 'lean/reprise-local/1') {
    const { withLean } = await import('../lean.ts');
    return withLean(async kernel => {
      const actor = 'archive' in input ? await (await kernel.importJournal(input.archive)).fork(input.revision, input.timeline)
        : await kernel.createActor(input);
      const { machine, definition } = await actor.inspect();
      return { machine, definition };
    });
  }
  requireData(model === 'typescript/reprise-local/1', 'Unsupported proof execution model');
  return recompile(input);
}

export async function prepareReadTargets(start: SearchStart, search: CheckedReads) {
  const { machine, definition } = await recompileReads(copy(start), search.evidence.executionModel);
  const { identity, sites } = await requestProgram(definition);
  matchIdentity(identity, search.evidence);
  requireData(sites.length === search.results.length, 'Missing request site');
  const targets = await Promise.all(sites.map(async (site, index) => {
    const result = search.results[index];
    requireData(result.id === readPath(definition, site) && result.path === result.id &&
      canonical(site) === canonical(result.site), 'Search site mismatch');
    const data = canonical({ machine, definition, semantics: identity.semantics, sites, index });
    const [targetDigest, ruleDigest] = await Promise.all([fingerprint(data), fingerprint(canonical(site))]);
    return { data, targetDigest, ruleDigest, checker: 'Requests' };
  }));
  return { identity, targets };
}
