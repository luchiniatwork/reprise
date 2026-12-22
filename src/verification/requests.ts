// Private opt-in request checks. No companion, public observation or worker registry.
import type { Definition } from '../contract.ts';
import { canonical, pointer } from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import { Failure, type RequestRead } from '../core/evaluate.ts';
import { readInput } from '../core/ingress.ts';
import { initial } from '../core/tree.ts';
import { Turn } from '../core/turn.ts';
import { createActor, importJournal, type Accepted, type Entry, type Journal, type Search } from '../runtime.ts';
import { copy, keys, requireData } from '../runtime/decision.ts';
import { walk } from '../runtime/explore.ts';
import type { SearchStart } from './contract.ts';
import { derivation, route } from './sources.ts';

export const REQUESTS = 'reprise-request-ids/1';
type Site = { state: string; worker: string; src: string; field: string };
type Link = { previous: Link | null; sample: number; entry: Entry };

export async function requestProgram(d: Definition) {
  const sites: Site[] = [];
  for (const { id: state, invoke } of d.graph.nodes) {
    if (!invoke) continue;
    const { id: worker, src } = invoke;
    const { request } = d.bindings.workers[src];
    for (const field of Object.keys(request).sort()) {
      if (request[field] === 'id') sites.push({ state, worker, src, field });
    }
  }
  const { id, version, profile, fingerprint: pinned } = d;
  const semantics = REQUESTS;
  const identity = { machine: { id, version }, profile, fingerprint: pinned, semantics,
    artifactDigest: await fingerprint(canonical(d)), propertiesDigest: await fingerprint(canonical({ semantics, sites })) };
  return { identity, sites };
}

export function readPath(d: Definition, site: Pick<Site, 'state' | 'field'>) {
  return pointer(`${d.sourceMap[site.state]}/invoke/input`, site.field);
}

// Replay the very same Turn on a disposable draft. A local wrapper refusal
// cannot enter the kernel. An enter trace alone never implies *any* field read.
export function inspectReads(d: Definition, previous: Accepted | null, { decision, cause }: Entry) {
  const reads: RequestRead[] = [];
  if (!decision.trace.some(item => item.kind === 'enter' && item.actor === 0)) return reads;
  let turn: Turn;
  if ('input' in cause) {
    const fields = readInput(cause.input, d.input);
    requireData(fields, 'Invalid request replay input');
    turn = new Turn(d, initial(d, fields), reads);
  } else {
    requireData(previous, 'Missing request replay start');
    turn = new Turn(d, copy(previous.snapshot), reads);
  }
  try {
    if ('recorded' in cause) turn.step(cause.recorded);
    else turn.initialize();
  } catch (error) {
    if (!(error instanceof Failure) || decision.outcome !== 'failed' || decision.error !== error.code) throw error;
  }
  requireData(canonical(turn.trace) === canonical(decision.trace), 'Request replay divergence');
  return reads;
}

function replayReads({ definition, entries }: Journal, observe: (entry: Entry, read: RequestRead) => void) {
  let previous: Accepted | null = null;
  for (const entry of entries) {
    for (const read of inspectReads(definition, previous, entry)) observe(entry, read);
    if (entry.decision.outcome === 'accepted') previous = entry.decision;
  }
}

function failure(d: Definition, entry: Entry, read: RequestRead) {
  const { decision, position, revision } = entry;
  requireData(read.fault && decision.outcome === 'failed' && decision.error === 'type' && !decision.intents.length,
    'Inconsistent request failure');
  return { position, revision, assertion: readPath(d, read), cause: `/entries/${position}/cause`,
    outcome: decision.outcome, error: decision.error, fault: read.fault,
    transitions: decision.trace.flatMap(item => item.kind === 'take' && item.actor === 0 ? [d.sourceMap[item.transition]] : []) };
}

function discover(journal: Journal, timeline: string, search: Search, sites: Site[]) {
  const { entries, definition: d } = journal;
  const head = entries.at(-1);
  requireData(head, 'Empty request history');
  const counts = new Map(sites.map(site => [readPath(d, site), { triggers: 0,
    witness: null as { firstFailure: ReturnType<typeof failure>; last: Link | null } | null }]));
  function observe(entry: Entry, read: RequestRead, last: Link | null = null) {
    const count = counts.get(readPath(d, read));
    requireData(count, 'Unexpected request field');
    count.triggers++;
    if (read.fault && !count.witness) count.witness = { firstFailure: failure(d, entry, read), last };
  }
  replayReads(journal, observe);
  const { nodes, ...stats } = walk<Link | null>(d, head.decision.outcome === 'accepted' ? head.decision : null, search, {
    timeline, position: head.position, initial: null, key: () => '',
    accept: (previous, entry, sample) => ({ previous, entry, sample }),
    attempt(previous, before, entry, sample) {
      for (const read of inspectReads(d, before, entry)) observe(entry, read, { previous, entry, sample });
    },
  });
  return { head, counts, stats: { ...stats, states: nodes.length } };
}

export async function searchRequests(start: SearchStart, options: Search, verifierBuild: string, maxSites = Infinity) {
  const input = copy(start);
  const search = copy(options);
  requireData(typeof verifierBuild === 'string' && verifierBuild.trim(), 'Missing verifier build');
  const prefix = 'archive' in input;
  requireData(!prefix || keys(input, 'archive', 'revision', 'timeline'), 'Invalid prefix options');
  const source = prefix ? (await importJournal(input.archive)).fork(input.revision, input.timeline) : await createActor(input);
  const journal = source.inspect();
  const { definition: d, machine, entries } = journal;
  const { identity, sites } = await requestProgram(d);
  requireData(sites.length <= maxSites, 'Obligation budget exceeded');
  const { head: { position, revision }, counts, stats } = discover(journal, source.timeline, search, sites);

  async function report(site: Site, index: number) {
    const path = readPath(d, site);
    const count = counts.get(path);
    const invoke = d.graph.nodes.find(n => n.id === site.state)?.invoke;
    requireData(invoke && count, 'Missing request site');
    const expr = invoke.input[site.field];
    const info = { id: path, path, site, observations: entries.length + stats.steps, triggers: count.triggers,
      binding: pointer(`${pointer('/bindings/workers', site.src)}/request`, site.field),
      derivation: derivation(machine, d, site.state, expr) };
    if (!count.witness) return revision === null
      ? { ...info, status: 'Unknown', firstFailure: null, reason: 'no-accepted-initialization' }
      : { ...info, status: 'Bounded', firstFailure: null };

    const { firstFailure, last } = count.witness;
    const suffix: Link[] = [];
    for (let link = last; link; link = link.previous) suffix.push(link);
    suffix.reverse();
    // A prefix failure, including failed initialization, needs no fork.
    const branch = last && revision !== null ? source.fork(revision, `${source.timeline}/read/${index}`) : source;
    for (const { entry, sample } of suffix) {
      const actual = branch.record({ ...search.samples[sample], timeline: branch.timeline });
      requireData(canonical(actual.decision) === canonical(entry.decision), 'Request decision divergence');
    }
    const archive = await branch.export();
    const replay = (await importJournal(archive)).inspect();
    let first: ReturnType<typeof failure> | null = null;
    replayReads(replay, (entry, read) => {
      if (!first && read.fault && readPath(d, read) === path) first = failure(d, entry, read);
    });
    requireData(canonical(first) === canonical(firstFailure), 'Request failure divergence');
    const prior = replay.entries.slice(0, firstFailure.position + 1);
    return { ...info, status: 'Violated', firstFailure: { ...firstFailure, route: route(machine, d, prior, expr) },
      sampleIndexes: suffix.map(link => link.sample), archive, journalDigest: await fingerprint(canonical(replay)) };
  }

  const results = [];
  for (const [index, site] of sites.entries()) results.push(await report(site, index));
  const digest = await fingerprint(canonical(journal));
  return { results, evidence: { ...identity, verifierBuild, executionModel: `typescript/${journal.format}`,
    assumptions: ['Trusted local recorder and build identity; simulated outcomes only',
      'Only sampled attempts and retained prefix; revision distance to overflow ignored'],
    domain: { kind: 'search', start: { kind: prefix ? 'prefix' : 'initialize', position, revision, digest },
      ...search, ...stats } } };
}
