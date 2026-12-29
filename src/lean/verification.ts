// Only evidence packaging and witness handoff. Lean checks the rules and traverses histories.
import { canonical, Invalid } from '../compiler/data.ts';
import { fingerprint } from '../fingerprint.ts';
import type { Search } from '../runtime/contract.ts';
import { COUNTEREXAMPLE, SEMANTICS, type Companion, type Coverage, type Evidence, type Identity,
  type InvalidProperties, type PropertyResult, type SearchDomain, type SearchStart,
  type VerificationResult } from '../verification/contract.ts';
import { requestReport } from './requests.ts';
import { copy, type LeanActor, type Session } from './client.ts';
import type { LeanDefinition, LeanJournal, LeanSearchResult, LeanWitness } from './contract.ts';

const digest = (data: unknown) => fingerprint(canonical(data));
export const executionModel = 'lean/reprise-local/1';

async function identify(d: LeanDefinition, companion: unknown): Promise<Identity> {
  return { machine: { id: d.id, version: d.version }, profile: d.profile, fingerprint: d.fingerprint,
    artifactDigest: await digest(d), semantics: SEMANTICS, propertiesDigest: await digest({ semantics: SEMANTICS, companion }) };
}

function verdict({ id, path, observations, triggers, firstFailure }: Coverage): PropertyResult {
  const counts = { id, path, observations, triggers };
  if (firstFailure) return { ...counts, firstFailure, status: 'Violated' };
  return observations ? { ...counts, firstFailure, status: 'Bounded' }
    : { ...counts, firstFailure, status: 'Unknown', reason: 'no-accepted-initialization' };
}

function capture(companion: unknown, verifierBuild: string) {
  if (typeof verifierBuild !== 'string' || !copy(verifierBuild).trim()) throw new Error('Missing verifier build');
  try { return { ok: true, data: copy(companion) } as const; }
  catch (error) {
    if (error instanceof Invalid) return { ok: false, diagnostics: error.diagnostics } as const;
    throw error;
  }
}

const assumptions = ['Trusted local recorder and build identity', 'Recorded outcomes are supplied data, not verified effects'];

async function check(actor: LeanActor, companion: unknown) {
  const scan = await actor.scan(companion);
  if (!scan.ok) return scan;
  const journal = await actor.inspect();
  return { ok: true, journal, results: scan.results.map(verdict), identity: await identify(journal.definition, companion),
    journalDigest: await digest(journal) } as const;
}

async function reproduce(session: Session, archive: LeanWitness['archive'], companion: unknown, id: string) {
  const actor = await session.importJournal(archive);
  try {
    const result = await check(actor, companion);
    if (!result.ok) throw new Error('Invalid counterexample properties');
    const rule = result.results.find(item => item.id === id);
    if (!rule || rule.status !== 'Violated') throw new Error('Counterexample did not reproduce');
    const { identity, journalDigest, journal } = result;
    const artifact: LeanWitness = { format: COUNTEREXAMPLE, archive, companion: companion as Companion,
      identity, journalDigest, rule };
    return { actor, journal, artifact };
  } catch (error) {
    await actor.close();
    throw error;
  }
}

async function portable(session: Session, journal: LeanJournal, rule: LeanWitness['rule']) {
  const { definition, entries, machine, bindings } = journal;
  const turns: { input: unknown }[] = [], omittedPositions: number[] = [];
  for (const { position, cause, decision } of entries) {
    if (position > rule.firstFailure.position) break;
    if ('input' in cause) {
      turns.push({ input: cause.input });
      continue;
    }
    if (decision.outcome !== 'accepted') {
      const snapshot = entries[position - 1].decision.snapshot;
      if (!snapshot) throw new Error('Missing previous checkpoint');
      const bare = await session.step(definition, snapshot, cause.recorded);
      if (canonical(bare) !== canonical(decision)) {
        omittedPositions.push(position);
        continue;
      }
    }
    turns.push({ input: cause.recorded });
  }
  return { omittedPositions, draft: { format: 'statechart-case/1', name: `${definition.id}: ${rule.id}`,
    machine: { inline: machine }, bindings: { inline: bindings }, turns } };
}

type SearchReport = InvalidProperties | { ok: true; evidence: Evidence<SearchDomain>; results: LeanSearchResult[] };

export function verification(session: Session) {
  async function verifyJournal(archive: unknown, companion: unknown, verifierBuild: string): Promise<VerificationResult> {
    const rules = capture(companion, verifierBuild);
    if (!rules.ok) return rules;
    const actor = await session.importJournal(archive);
    try {
      const result = await check(actor, rules.data);
      if (!result.ok) return result;
      const domain = { kind: 'journal' as const, entries: result.journal.entries.length, digest: result.journalDigest };
      return { ok: true, results: result.results, evidence: { ...result.identity, verifierBuild, executionModel,
        assumptions: [...assumptions], domain } };
    } finally { await actor.close(); }
  }

  async function openCounterexample(value: unknown) {
    const data = copy(value) as LeanWitness;
    if (data?.format !== COUNTEREXAMPLE || typeof data.rule?.id !== 'string') throw new Error('Invalid counterexample');
    const { actor, journal, artifact } = await reproduce(session, data.archive, data.companion, data.rule.id);
    try {
      if (canonical(artifact) !== canonical(data)) throw new Error('Counterexample metadata mismatch');
      const { rule, companion, identity, journalDigest } = artifact;
      const { revision } = rule.firstFailure;
      const previous = revision ? { position: (await actor.at(revision - 1)).position, revision: revision - 1 } : null;
      const { timeline, sandbox, at, getSnapshot, inspect, replay, fork, eventTypes, close } = actor;
      const reader = Object.freeze({ timeline, sandbox, at, getSnapshot, inspect, replay, fork, eventTypes, close });
      return { actor: reader, rule, companion, identity, journalDigest, previous,
        ...await portable(session, journal, rule) };
    } catch (error) {
      await actor.close();
      throw error;
    }
  }

  async function startActor(input: SearchStart) {
    if (!('archive' in input)) return session.createActor(input);
    if (Object.keys(input).sort().join(',') !== 'archive,revision,timeline') throw new Error('Invalid prefix');
    const root = await session.importJournal(input.archive);
    try { return await root.fork(input.revision, input.timeline); }
    finally { await root.close(); }
  }

  async function searchProperties(start: SearchStart, companion: unknown, options: Search,
    verifierBuild: string): Promise<SearchReport> {
    const rules = capture(companion, verifierBuild);
    if (!rules.ok) return rules;
    const search = copy(options), input = copy(start);
    const source = await startActor(input);
    try {
      const scan = await source.scan(rules.data, search);
      if (!scan.ok) return scan;
      if (!scan.stats) throw new Error('Missing native search statistics');
      const journal = await source.inspect();
      const { position, revision } = journal.entries[journal.entries.length - 1];
      const identity = await identify(journal.definition, rules.data);
      const results: LeanSearchResult[] = [];
      for (const [i, count] of scan.results.entries()) {
        const result = verdict(count);
        if (result.status !== 'Violated') {
          results.push(result);
          continue;
        }
        const { sampleIndexes, suffix } = count;
        if (revision === null || !sampleIndexes || !suffix || suffix.length !== sampleIndexes.length) {
          throw new Error('Incomplete counterexample path');
        }
        const branch = await source.fork(revision, `${source.timeline}/witness/${i}`);
        try {
          for (const [k, sample] of sampleIndexes.entries()) {
            const actual = await branch.record({ timeline: branch.timeline, ...search.samples[sample] });
            if (canonical(actual.decision) !== canonical(suffix[k])) throw new Error('Search decision divergence');
          }
          const { actor, artifact } = await reproduce(session, await branch.export(), rules.data, result.id);
          await actor.close();
          if (canonical(artifact.rule.firstFailure) !== canonical(result.firstFailure) ||
              canonical(artifact.identity) !== canonical(identity)) throw new Error('Search evidence divergence');
          results.push({ ...result, sampleIndexes, counterexample: artifact });
        } finally { await branch.close(); }
      }
      const domain: SearchDomain = { kind: 'search', start: { kind: 'archive' in input ? 'prefix' : 'initialize',
        position, revision, digest: await digest(journal) }, ...search, ...scan.stats };
      return { ok: true, results, evidence: { ...identity, verifierBuild, executionModel, domain,
        assumptions: [...assumptions, 'Only supplied samples and explored orders; revision distance to overflow ignored'] } };
    } finally { await source.close(); }
  }

  async function searchRequests(start: SearchStart, options: Search, verifierBuild: string, maxSites = Infinity) {
    if (typeof verifierBuild !== 'string' || !copy(verifierBuild).trim()) throw new Error('Missing verifier build');
    const search = copy(options), input = copy(start);
    const source = await startActor(input);
    try { return await requestReport(session, source, 'archive' in input, search, verifierBuild, executionModel, maxSites); }
    finally { await source.close(); }
  }

  return { verifyJournal, searchProperties, searchRequests, openCounterexample };
}
