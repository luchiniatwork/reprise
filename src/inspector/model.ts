// Local developer view. Only the model holds writers; the DOM gets detached data.
import { canonical } from '../compiler/data.ts';
import { Chart } from '../core/chart.ts';
import { readInput, record } from '../core/ingress.ts';
import { Divergence, type Definition, type Effect, type Entry, type LocalActor, type Outcome } from '../runtime.ts';
import type { Actor } from '../contract.ts';
import { copy } from '../runtime/decision.ts';
import type { OpenCounterexample, Property } from '../verification.ts';
import { openFile } from './file.ts';

type Evidence = Pick<OpenCounterexample, 'rule' | 'previous'> & { property: Property };

function actors(entry?: Entry) {
  return entry?.decision.snapshot?.actors ?? [];
}

// Include lifetimes that ended in this turn, so their last transitions remain inspectable.
function charts(definition: Definition, entry: Entry, previous?: Entry) {
  const current = actors(entry);
  const byId = new Map([...actors(previous), ...current].map(actor => [actor.incarnation, actor]));
  function pinned(actor: Actor): Definition {
    const parent = actor.parent === null ? null : byId.get(actor.parent);
    const chart = actor.incarnation === 0 ? definition : parent && actor.slot && pinned(parent).children[actor.slot];
    if (!chart || chart.fingerprint !== actor.fingerprint) {
      throw new Error(`Missing pinned definition for actor #${actor.incarnation}`);
    }
    return chart;
  }
  return [...byId.values()].map(actor => {
    const { incarnation, parent, slot, owner } = actor;
    const active = current.some(item => item.incarnation === incarnation);
    const origin = parent === null ? 'Root' : `Child of #${parent} · ${slot} · ${owner ? `invoked by ${owner}` : 'spawned'}`;
    return { definition: pinned(actor), incarnation, lifetime: active ? origin : `${origin} · ended this turn`,
      leaves: active ? actor.value : [] };
  });
}

export function attemptLabel({ cause }: Entry) {
  if ('kind' in cause) return cause.kind;
  const outer = cause.recorded;
  const inner = outer.kind === 'deliver' ? record(outer.recorded) : outer;
  const type = record(inner?.event)?.type;
  if (inner?.kind === 'event' && typeof type === 'string') return type;
  if (typeof inner?.kind !== 'string') return 'Malformed attempt';
  return ['done', 'error', 'unknown'].includes(inner.kind) ? `Simulated ${inner.kind}` : inner.kind;
}

export function describeError(error: unknown) {
  if (error instanceof Divergence) {
    return `${error.message} · cause ${JSON.stringify(error.cause)} · recorded ${JSON.stringify(error.recorded)} · computed ${JSON.stringify(error.computed)}`;
  }
  return error instanceof Error ? error.message : 'Inspection failed';
}

export function createInspector(sources: LocalActor[]) {
  const writers = new Map(sources.map(actor => [actor.timeline, actor]));
  if (!writers.size || writers.size !== sources.length) throw new Error('Expected distinct example timelines');
  const evidence = new Map<string, Evidence>();
  const reserved = new Set(sources.flatMap(source => source.inspect().lineage.map(part => part.timeline)));
  let actor = sources[0];
  let cursor: number | null = null; // null follows the latest attempt, even after a refusal
  let next = 1;

  function select(timeline: string) {
    const target = writers.get(timeline);
    if (!target) throw new Error('Unavailable timeline');
    actor = target;
    cursor = evidence.get(timeline)?.rule.firstFailure.position ?? null;
  }

  // Sandbox lineage describes where a witness came from, not permission to edit it.
  function describe(source: LocalActor) {
    const { timeline } = source;
    const rule = evidence.get(timeline)?.rule.id;
    return { timeline, rule, sandbox: !evidence.has(timeline) && source.sandbox };
  }

  function branchAt(revision: number) {
    while (reserved.has(`sandbox/${next}`)) next++;
    const branch = actor.fork(revision, `sandbox/${next++}`);
    reserved.add(branch.timeline);
    writers.set(branch.timeline, branch);
    select(branch.timeline);
  }

  function view() {
    const { entries, definition, lineage } = actor.inspect();
    const last = entries.length - 1;
    const entry = entries[cursor ?? last];
    const point = entry.revision === null ? null : actor.at(entry.revision);
    const snapshot = point?.decision.snapshot;
    const projection = point?.decision.projection;
    const leaves = projection?.value ?? [];
    const eventTypes = projection?.status === 'active' ? new Chart(definition).eventTypes(leaves) : [];
    const events = Object.fromEntries(eventTypes.map(type => [type, definition.public.events[type]]));
    const { timeline, sandbox } = describe(actor);
    return {
      timelines: Array.from(writers.values(), describe),
      timeline, sandbox, head: actor.getSnapshot(), last,
      evidence: copy(evidence.get(timeline) ?? null),
      entries, entry, definition, lineage, point, events,
      writable: !!point && sandbox && entry.position === last,
      charts: charts(definition, entry, entries[entry.position - 1]),
      clock: snapshot ? { time: snapshot.time, timers: snapshot.timers } : null,
    };
  }

  function write(run: (state: View) => Entry) {
    const state = view();
    if (!state.writable) throw new Error('Writes require the latest position of a sandbox');
    const entry = run(state);
    cursor = null;
    return entry;
  }

  return {
    view, select,
    async open(file: Blob) {
      const { actor: source, rule, previous, companion } = await openFile(file);
      const { timeline } = source;
      if (writers.has(timeline)) throw new Error('Timeline already open. Reload to start a new session.');
      const property = companion.properties.find(item => item.id === rule.id)!;
      for (const part of source.inspect().lineage) reserved.add(part.timeline);
      evidence.set(timeline, { rule, previous, property });
      writers.set(timeline, source);
      select(timeline);
    },
    seek(position: number) {
      if (!Number.isSafeInteger(position) || !actor.inspect().entries[position]) throw new Error('Unavailable position');
      cursor = position;
    },
    fork() {
      const { point, entry, evidence } = view();
      if (evidence || !point || point.position !== entry.position) throw new Error('Select an accepted checkpoint to fork');
      branchAt(point.revision);
    },
    forkPrevious() {
      const item = evidence.get(actor.timeline);
      if (!item?.previous || cursor !== item.rule.firstFailure.position) throw new Error('No preceding checkpoint here');
      branchAt(item.previous.revision);
    },
    verify(start: 'genesis' | 'checkpoint') {
      if (start === 'genesis') return actor.replay();
      const { point } = view();
      if (!point) throw new Error('No checkpoint available');
      return actor.replay({ from: point }); // include trailing attempts, not just the last revision
    },
    send: (type: string, fields: unknown) => write(({ definition }) => {
      const { events } = definition.public;
      const payload = Object.hasOwn(events, type) && readInput(fields, events[type]);
      if (!payload) throw new Error(`Invalid event or fields for ${type}`);
      return actor.send({ type, ...payload });
    }),
    resolve: (effect: Effect, outcome: Outcome) => write(({ point }) => {
      const reference = canonical(effect);
      const current = point?.pending.find(item => canonical(item) === reference);
      if (!current) throw new Error('Not a current pending request on this timeline');
      // The runtime checks the outcome against this exact worker’s schemas, recording invalid attempts.
      return actor.resolve(current, outcome);
    }),
    advance: (to: number) => write(() => actor.advance(to)),
  };
}

export type Inspector = ReturnType<typeof createInspector>;
export type View = ReturnType<Inspector['view']>;
