// Local recording and inspection only. No worker registry, clock, storage or transport.
import {
  FORMAT, type Attempt, type Effect, type Ingress, type Interval, type Journal, type Outcome, type Projection, type Search,
} from './runtime/contract.ts';
import { checkTimeline, compileSource, copy, decide, eventCause, keys, requireData, workerCause } from './runtime/decision.ts';
import { explore } from './runtime/explore.ts';
import { archive, checkpoint, replay, restore, writer } from './runtime/journal.ts';

export * from './runtime/contract.ts';
export { Divergence } from './runtime/journal.ts';

export type Options = { timeline: string; machine: unknown; bindings?: unknown; input: unknown };
export type LocalActor = ReturnType<typeof open>;

export async function createActor(options: Options): Promise<LocalActor> {
  const source = copy(options);
  requireData(keys(source, 'timeline', 'machine', 'input') || keys(source, 'timeline', 'machine', 'input', 'bindings'),
    'Invalid actor options');
  const { timeline, machine, input } = source;
  const bindings = Object.hasOwn(source, 'bindings') ? source.bindings : undefined;
  checkTimeline(timeline);
  const definition = await compileSource(machine, bindings);
  const entry = decide(definition, null, timeline, 0, { kind: 'initialize', input });
  return open({ format: FORMAT, machine, bindings: definition.bindings, definition,
    lineage: [{ timeline, after: -1 }], entries: [entry] });
}

export async function importJournal(archive: unknown): Promise<LocalActor> {
  return open(await restore(archive));
}

function open(journal: Journal, names = new Set(journal.lineage.map(part => part.timeline))) {
  const { entries, definition } = journal;
  const timeline = writer(journal);
  const listeners = new Set<(projection: Projection) => void>();
  let writing = false;
  let head = entries.findLast(entry => entry.decision.outcome === 'accepted')?.decision;

  function append(input: Attempt) {
    requireData(!writing, 'Reentrant writes are not allowed');
    requireData(head?.outcome === 'accepted', 'Initialization did not produce a checkpoint');
    writing = true;
    try {
      const entry = decide(definition, head, timeline, entries.length, copy(input));
      entries.push(entry);
      if (entry.decision.outcome === 'accepted') {
        head = entry.decision;
        for (const listener of [...listeners]) {
          try { listener(copy(entry.decision.projection)); } catch { /* Observers cannot veto an append. */ }
        }
      }
      return copy(entry);
    } finally {
      writing = false;
    }
  }

  return Object.freeze({
    timeline,
    sandbox: journal.lineage.length > 1,
    send: (event: unknown) => append(eventCause(timeline, event)),
    record: (input: Ingress) => append(input),
    advance: (to: number) => append({ timeline, recorded: { kind: 'advance', to } }),
    resolve: (effect: Effect, outcome: Outcome) => append(workerCause(copy(effect), copy(outcome))),
    getSnapshot: () => copy(head?.projection ?? null),
    subscribe(listener: (projection: Projection) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    inspect: () => copy(journal),
    at: (revision: number) => copy(checkpoint(journal, revision)),
    replay: (interval: Interval = {}) => copy(replay(journal, copy(interval))),
    export: () => archive(journal),
    fork(revision: number, fresh: string): LocalActor {
      const { position } = checkpoint(journal, revision);
      checkTimeline(fresh);
      requireData(!names.has(fresh), 'Timeline already used');
      const lineage = journal.lineage.filter(part => part.after <= position);
      lineage.push({ timeline: fresh, after: position });
      const prefix = copy({ ...journal, lineage, entries: entries.slice(0, position + 1) });
      // The only shared object is the family registry of IDs, never an actor or subscriber.
      names.add(fresh);
      return open(prefix, names);
    },
    explore(search: Search) {
      requireData(head?.outcome === 'accepted', 'Exploration requires a checkpoint');
      return copy(explore(definition, head, copy(search)));
    },
  });
}
