// Internal, pure operations on a single program's verified entries or freshly decided search edges.
import { canonical } from '../compiler/data.ts';
import type { PublicEvent } from '../contract.ts';
import { passes } from '../core/evaluate.ts';
import type { Entry } from '../runtime/contract.ts';
import type { Coverage, PropertyProgram } from './contract.ts';

export type Monitor = { facts: string[]; results: Coverage[] };

export function startMonitor(program: PropertyProgram): Monitor {
  const results = program.properties.map(({ id }, i) => ({
    id, path: `/properties/${i}`, observations: 0, triggers: 0, firstFailure: null,
  }));
  return { facts: [], results };
}

// Combine with the private snapshot key *after* checking a successor. Within a program,
// only the sorted set of true facts can affect later observations, never the counters.
export function monitorKey(monitor: Monitor): string {
  return canonical(monitor.facts);
}

export function advanceMonitor(program: PropertyProgram, before: Monitor, entry: Entry): Monitor {
  const { cause, position, decision } = entry;
  if (decision.outcome !== 'accepted') return before;
  const { snapshot, projection, trace } = decision;
  if (snapshot.fingerprint !== program.identity.fingerprint) throw new Error('Property program mismatch');
  const { input, context, value } = snapshot.actors[0];
  // Verified projection.paths is Chart.active(value), including all ancestors and regions.
  const paths = [...projection.paths, ...before.facts];
  const results = before.results.map((result, index) => {
    const rule = program.properties[index];
    const triggered = passes(rule.when, { input, context }, paths);
    let firstFailure = result.firstFailure;
    if (triggered && !passes(rule.assert, { input, context }, paths) && !firstFailure) {
      firstFailure = {
        position, revision: snapshot.revision,
        assertion: `${result.path}/assert`, cause: `/entries/${position}/cause`,
        states: value.map(path => program.sourceMap[path]),
        transitions: trace.flatMap(item => item.actor === 0 && item.kind === 'take'
          ? [program.sourceMap[item.transition]] : []),
      };
    }
    return { ...result, observations: result.observations + 1, triggers: result.triggers + Number(triggered), firstFailure };
  });

  const seen = new Set(before.facts);
  for (const path of projection.paths) seen.add(`previouslyIn:${path}`);
  // Acceptance validates the payload. Never consult a nested delivery, trace or failed attempt.
  if (position > 0 && 'recorded' in cause && cause.recorded.kind === 'event') {
    seen.add(`previouslyAccepted:${(cause.recorded.event as PublicEvent).type}`);
  }
  return { facts: program.facts.filter(key => seen.has(key)), results };
}

export function monitorEntries(program: PropertyProgram, entries: readonly Entry[]): Monitor {
  return entries.reduce((state, entry) => advanceMonitor(program, state, entry), startMonitor(program));
}
