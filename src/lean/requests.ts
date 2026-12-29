// Native search returns private failure candidates, not trusted verdicts.
import { canonical, pointer } from '../compiler/data.ts';
import { fingerprint } from '../fingerprint.ts';
import type { Search } from '../runtime/contract.ts';
import type { SearchDomain } from '../verification/contract.ts';
import { readPath, requestProgram, type Site } from '../evidence/request-sites.ts';
import { derivation, route } from '../evidence/sources.ts';
import type { LeanActor, Session } from './client.ts';
import type { LeanJournal, LeanRequestRead, RequestFailure } from './contract.ts';

async function reproduce(session: Session, source: LeanActor, journal: LeanJournal, search: Search,
  index: number, site: Site, failure: RequestFailure) {
  const { position, sampleIndexes, suffix, reads } = failure;
  const { entries, definition: d } = journal;
  const head = entries[entries.length - 1];
  if (suffix.length !== sampleIndexes.length || (suffix.length && position !== head.position + suffix.length)) {
    throw new Error('Incomplete read path');
  }
  // A retained failure (including failed initialization) needs no fork.
  if (suffix.length && head.revision === null) throw new Error('No request checkpoint');
  const branch = suffix.length && head.revision !== null
    ? await source.fork(head.revision, `${source.timeline}/read/${index}`) : source;
  try {
    for (const [k, sample] of sampleIndexes.entries()) {
      const actual = await branch.record({ ...search.samples[sample], timeline: branch.timeline });
      if (canonical(actual.decision) !== canonical(suffix[k])) throw new Error('Request decision divergence');
    }
    const archive = await branch.export();
    const restored = await session.importJournal(archive);
    try {
      const replay = await restored.inspect();
      const logs = await restored.reads();
      const matches = (r: LeanRequestRead) => r.worker === site.worker && r.src === site.src && r.field === site.field
        && (r.fault === 'null' || r.fault === 'invalid-id');
      const entry = replay.entries[position];
      const offending = logs[position]?.find(matches);
      const expected = suffix.length ? suffix[suffix.length - 1] : entries[position]?.decision;
      if (!entry || !expected || !offending || entry.decision.outcome !== 'failed' || entry.decision.error !== 'type'
        || entry.decision.intents.length || canonical(entry.decision) !== canonical(expected)
        || logs.length !== replay.entries.length || logs.findIndex(log => log.some(matches)) !== position
        || canonical(logs[position]) !== canonical(reads) || canonical(replay.definition) !== canonical(d)) {
        throw new Error('Request failure divergence');
      }
      const { decision, revision } = entry;
      const firstFailure = { position, revision, assertion: readPath(d, site), cause: `/entries/${position}/cause`,
        outcome: decision.outcome, error: decision.error, fault: offending.fault,
        transitions: decision.trace.flatMap(item => item.kind === 'take' && item.actor === 0 ? [d.sourceMap[item.transition]] : []) };
      return { archive, journalDigest: await fingerprint(canonical(replay)), firstFailure, sampleIndexes };
    } finally { await restored.close(); }
  } finally { if (branch !== source) await branch.close(); }
}

export async function requestReport(session: Session, source: LeanActor, prefix: boolean, search: Search,
  verifierBuild: string, executionModel: string, maxSites: number) {
  const journal = await source.inspect();
  const { entries, definition: d, machine } = journal;
  const { position, revision } = entries[entries.length - 1];
  const { identity, sites } = await requestProgram(d);
  if (!(sites.length <= maxSites)) throw new Error('Obligation budget exceeded');
  const scan = await source.scanRequests(search);
  if (canonical(scan.sites) !== canonical(sites) || scan.results.length !== sites.length) {
    throw new Error('Request sites mismatch');
  }
  const results = [];
  for (const [i, site] of sites.entries()) {
    const path = readPath(d, site);
    const { triggers, failure } = scan.results[i];
    const invoke = d.graph.nodes.find(n => n.id === site.state)?.invoke;
    if (!invoke || !Number.isSafeInteger(triggers) || triggers < 0) throw new Error('Invalid request site');
    const expr = invoke.input[site.field];
    const info = { id: path, path, site, observations: entries.length + scan.stats.steps, triggers,
      binding: pointer(`${pointer('/bindings/workers', site.src)}/request`, site.field),
      derivation: derivation(machine, d, site.state, expr) };
    if (failure === null) {
      results.push(revision === null
        ? { ...info, status: 'Unknown' as const, firstFailure: null, reason: 'no-accepted-initialization' }
        : { ...info, status: 'Bounded' as const, firstFailure: null });
      continue;
    }
    if (triggers === 0) throw new Error('Request failure without a trigger');
    const { firstFailure, ...witness } = await reproduce(session, source, journal, search, i, site, failure);
    const prior = witness.archive.entries.slice(0, firstFailure.position + 1);
    results.push({ ...info, ...witness, status: 'Violated' as const,
      firstFailure: { ...firstFailure, route: route(d, prior, info.derivation) } });
  }
  const digest = await fingerprint(canonical(journal));
  const domain: SearchDomain = { kind: 'search', start: { kind: prefix ? 'prefix' : 'initialize', position, revision, digest },
    ...search, ...scan.stats };
  return { results, evidence: { ...identity, verifierBuild, executionModel, domain,
    assumptions: ['Trusted local recorder and build identity; simulated outcomes only',
      'Only sampled attempts and retained prefix; revision distance to overflow ignored'] } };
}
