import { record } from '../payload.ts';
import { Divergence } from '../runtime/divergence.ts';
import type { Definition, Entry } from '../runtime/contract.ts';
import type { LeanDefinition, LeanEntry } from '../lean/contract.ts';

function actors(entry?: Entry | LeanEntry) {
  return entry?.decision.snapshot?.actors ?? [];
}

// Include lifetimes that ended in this turn, so their last transitions remain inspectable.
export function charts(definition: Definition | LeanDefinition, entry: Entry | LeanEntry, previous?: Entry | LeanEntry) {
  const current = actors(entry);
  const byId = new Map([...actors(previous), ...current].map(actor => [actor.incarnation, actor]));
  function pinned(actor: typeof current[number]): Definition | LeanDefinition {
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

export function attemptLabel({ cause }: Entry | LeanEntry) {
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
