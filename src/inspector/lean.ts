// The renderer reads one detached view. Refresh it only after Lean responds.
import { canonical } from '../compiler/data.ts';
import { copy, type LeanActor } from '../lean/client.ts';
import type { LeanClient, LeanEntry } from '../lean.ts';
import { readInput } from '../payload.ts';
import type { Effect, Outcome } from '../runtime/contract.ts';
import type { Property } from '../verification/contract.ts';
import { openFile } from './file.ts';
import { charts } from './presentation.ts';

type Opened = Awaited<ReturnType<LeanClient['openCounterexample']>>;
type Evidence = Pick<Opened, 'previous' | 'rule'> & { property: Property };
type Source = { actor: LeanActor; evidence: null } | { actor: Opened['actor']; evidence: Evidence };

function describe({ actor, evidence }: Source) {
  return { timeline: actor.timeline, sandbox: !evidence && actor.sandbox, rule: evidence?.rule.id };
}

async function inspect(source: Source, position?: number) {
  const { actor, evidence } = source;
  const { entries, definition, lineage } = await actor.inspect();
  const last = entries.length - 1;
  const entry = entries[position ?? evidence?.rule.firstFailure.position ?? last];
  if (!entry) throw new Error('Unavailable position');
  const point = entry.revision === null ? null : await actor.at(entry.revision);
  const types = point ? await actor.eventTypes(point.revision) : [];
  const events = Object.fromEntries(types.map(type => [type, definition.public.events[type]]));
  const snapshot = point?.decision.snapshot;
  const { timeline, sandbox } = describe(source);
  return { timeline, sandbox, last, evidence, entries, definition, lineage, entry, point, events,
    head: await actor.getSnapshot(), writable: !!point && sandbox && entry.position === last,
    charts: charts(definition, entry, entries[entry.position - 1]),
    clock: snapshot ? { time: snapshot.time, timers: snapshot.timers } : null };
}

export async function createLeanInspector(kernel: LeanClient, examples: LeanActor[]) {
  const sources = new Map<string, Source>();
  const reserved = new Set<string>();
  for (const actor of examples) {
    if (sources.has(actor.timeline)) throw new Error('Duplicate timeline');
    sources.set(actor.timeline, { actor, evidence: null });
    for (const { timeline } of (await actor.inspect()).lineage) reserved.add(timeline);
  }
  const first = sources.values().next().value;
  if (!first) throw new Error('Missing examples');
  let source: Source = first;
  let current = await inspect(source);
  let next = 1;
  let busy = false;

  async function exclusive<T>(run: () => Promise<T>) {
    if (busy) throw new Error('Inspector busy');
    busy = true;
    try { return await run(); } finally { busy = false; }
  }

  async function select(target: Source) {
    const state = await inspect(target);
    for (const { timeline } of state.lineage) reserved.add(timeline);
    sources.set(state.timeline, target);
    source = target;
    current = state;
  }

  async function branch(revision: number) {
    while (reserved.has(`sandbox/${next}`)) next++;
    const actor = await source.actor.fork(revision, `sandbox/${next++}`);
    await select({ actor, evidence: null });
  }

  const write = (run: (actor: LeanActor) => Promise<LeanEntry>) => exclusive(async () => {
    if (!current.writable || source.evidence !== null) throw new Error('Writes require the latest position of a sandbox');
    const result = await run(source.actor);
    current = await inspect(source);
    return result;
  });

  return {
    view: () => ({ ...copy(current), timelines: Array.from(sources.values(), describe) }),
    select: (timeline: string) => exclusive(async () => {
      const target = sources.get(timeline);
      if (!target) throw new Error('Unavailable timeline');
      await select(target);
    }),
    open: (file: Blob) => exclusive(async () => {
      const { actor, previous, rule, companion } = await openFile(file, kernel.openCounterexample);
      if (sources.has(actor.timeline)) {
        await actor.close();
        throw new Error('Timeline already open. Reload to start a new session.');
      }
      const property = companion.properties.find(item => item.id === rule.id);
      if (!property) throw new Error('Missing verified rule');
      await select({ actor, evidence: { previous, rule, property } });
    }),
    seek: (position: number) => exclusive(async () => {
      if (!Number.isSafeInteger(position)) throw new Error('Unavailable position');
      current = await inspect(source, position);
    }),
    fork: () => exclusive(async () => {
      const { point, entry, evidence } = current;
      if (evidence || !point || point.position !== entry.position) throw new Error('Select an accepted checkpoint to fork');
      await branch(point.revision);
    }),
    forkPrevious: () => exclusive(async () => {
      const { evidence, entry } = current;
      if (!evidence?.previous || evidence.rule.firstFailure.position !== entry.position) throw new Error('No preceding checkpoint here');
      await branch(evidence.previous.revision);
    }),
    verify: (start: 'genesis' | 'checkpoint') => exclusive(async () => {
      if (start === 'genesis') return source.actor.replay();
      if (!current.point) throw new Error('No checkpoint available');
      return source.actor.replay({ from: current.point });
    }),
    send: (type: string, data: unknown) => write(actor => {
      const { events } = current.definition.public;
      const payload = Object.hasOwn(events, type) && readInput(data, events[type]);
      if (!payload) throw new Error(`Invalid event or fields for ${type}`);
      return actor.send({ type, ...payload });
    }),
    resolve: (work: Effect, outcome: Outcome) => write(actor => {
      const reference = canonical(work);
      const effect = current.point?.pending.find(item => canonical(item) === reference);
      if (!effect) throw new Error('Not a current pending request on this timeline');
      return actor.resolve(effect, outcome);
    }),
    advance: (tick: number) => write(actor => actor.advance(tick)),
  };
}

export type LeanInspector = Awaited<ReturnType<typeof createLeanInspector>>;
