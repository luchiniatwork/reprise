import { canonical } from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import {
  createActor, Divergence, importJournal, type Entry, type Journal, type LocalActor, type Search,
} from '../runtime.ts';
import { copy, keys, requireData } from '../runtime/decision.ts';
import { walk } from '../runtime/explore.ts';
import { compileProperties } from './compile.ts';
import type { Coverage, PropertyProgram, SearchPropertyResult, SearchResult, SearchStart } from './contract.ts';
import { reproduce } from './counterexample.ts';
import { advanceMonitor, monitorEntries, monitorKey, type Monitor } from './monitor.ts';
import { capture, evidence, verdict } from './run.ts';

type Link = { previous: Link | null; sample: number; entry: Entry };
type Cursor = { monitor: Monitor; path: Link | null };
type ReplayContext = { source: LocalActor; revision: number | null; search: Search; companion: unknown };

function discover(journal: Journal, timeline: string, search: Search, program: PropertyProgram) {
  const { definition, entries } = journal;
  const { position, decision } = entries.at(-1)!;
  const monitor = monitorEntries(program, entries);
  // Per-path history is immutable. Aggregate coverage counts prefix observations
  // once and each checked edge once, not the path to every checked edge.
  const totals = copy(monitor.results);
  const witnesses = new Map<number, Link>();
  const { nodes, ...stats } = walk<Cursor>(definition, decision.outcome === 'accepted' ? decision : null, search, {
    timeline, position, initial: { monitor, path: null },
    key: cursor => monitorKey(cursor.monitor),
    accept(before, entry, sample) {
      const monitor = advanceMonitor(program, before.monitor, entry);
      const path = { previous: before.path, sample, entry };
      monitor.results.forEach(({ triggers, firstFailure }, i) => {
        const total = totals[i];
        total.observations++;
        total.triggers += triggers - before.monitor.results[i].triggers;
        if (firstFailure && !total.firstFailure) {
          total.firstFailure = firstFailure;
          witnesses.set(i, path);
        }
      });
      return { monitor, path };
    },
  });
  return { totals, witnesses, stats: { ...stats, states: nodes.length } };
}

async function report(
  { source, revision, search, companion }: ReplayContext, total: Coverage, index: number, last: Link | null,
): Promise<SearchPropertyResult> {
  const candidate = verdict(total);
  if (candidate.status !== 'Violated') return candidate;
  requireData(revision !== null, 'Cannot reproduce without a checkpoint');
  const branch = source.fork(revision, `${source.timeline}/witness/${index}`);
  const path: Link[] = [];
  for (let link = last; link; link = link.previous) path.push(link);
  path.reverse();
  for (const { sample, entry } of path) {
    const actual = branch.record({ timeline: branch.timeline, ...search.samples[sample] });
    if (canonical(actual.decision) !== canonical(entry.decision)) {
      throw new Divergence(entry.position, actual.cause, '/decision', entry.decision, actual.decision);
    }
  }
  const { artifact } = await reproduce(await branch.export(), companion, candidate.id);
  if (canonical(artifact.rule.firstFailure) !== canonical(candidate.firstFailure)) {
    throw new Divergence(candidate.firstFailure.position, candidate.id, '/firstFailure',
      candidate.firstFailure, artifact.rule.firstFailure);
  }
  return { ...candidate, sampleIndexes: path.map(link => link.sample), counterexample: artifact };
}

export async function searchProperties(
  start: SearchStart, companion: unknown, options: Search, verifierBuild: string,
): Promise<SearchResult> {
  const rules = capture(companion, verifierBuild);
  if (!rules.ok) return rules;
  const search = copy(options);
  const input = copy(start);
  requireData(input && typeof input === 'object', 'Invalid search start');
  const prefix = 'archive' in input;
  requireData(!prefix || keys(input, 'archive', 'revision', 'timeline'), 'Invalid prefix options');
  const source = prefix
    ? (await importJournal(input.archive)).fork(input.revision, input.timeline)
    : await createActor(input);
  const journal = source.inspect();
  const compiled = await compileProperties(journal.definition, rules.data);
  if (!compiled.ok) return compiled;
  const { program } = compiled;
  const { totals, witnesses, stats } = discover(journal, source.timeline, search, program);
  const { position, revision } = journal.entries.at(-1)!;
  const digest = await fingerprint(canonical(journal));
  const context = { source, revision, search, companion: rules.data };
  const results: SearchPropertyResult[] = [];
  for (const [index, total] of totals.entries()) {
    results.push(await report(context, total, index, witnesses.get(index) ?? null));
  }
  const base = evidence(program.identity, journal, verifierBuild);
  return copy({
    ok: true, results,
    evidence: {
      ...base,
      assumptions: [...base.assumptions, 'Only supplied samples and explored orders; revision distance to overflow ignored'],
      domain: { kind: 'search', start: { kind: prefix ? 'prefix' : 'initialize', position, revision, digest },
        ...search, ...stats },
    },
  });
}
