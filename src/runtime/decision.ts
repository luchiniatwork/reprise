import { compile as compileSingle } from '../compiler.ts';
import { canonical } from '../compiler/data.ts';
import * as single from '../core.ts';
import { exact, record } from '../core/ingress.ts';
import * as tree from '../extended.ts';
import type { Accepted, Attempt, Cause, Decision, Definition, Effect, Entry, Ingress, Outcome } from './contract.ts';

// Use the same data boundary as compilation. No getter/toJSON calls or lossy JSON coercion.
export function copy<T>(value: T): T {
  return JSON.parse(canonical(value));
}

export function requireData(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}

export function keys(value: unknown, ...names: string[]): boolean {
  const data = record(value);
  return !!data && exact(data, names);
}

export function checkTimeline(value: unknown) {
  requireData(typeof value === 'string' && value.length > 0, 'Expected a nonempty timeline ID');
}

export async function compileSource(machine: unknown, bindings?: unknown): Promise<Definition> {
  const format = record(machine)?.format;
  requireData(format === 'statechart/1' || format === 'statechart/2', 'Unsupported machine format');
  const compile = format === 'statechart/1' ? compileSingle : tree.compile;
  const result = await compile(machine, bindings);
  if (!result.ok) throw new Error(`Invalid definition: ${canonical(result.diagnostics)}`);
  return result.definition;
}

export function pending(snapshot: Accepted['snapshot'], timeline: string): Effect[] {
  if ('actors' in snapshot) {
    return snapshot.actors.flatMap(actor => actor.pending.map(work => ({ ...work, actor: actor.incarnation, timeline })));
  }
  return snapshot.pending ? [{ ...snapshot.pending, actor: 0, timeline }] : [];
}

export function eventCause(timeline: string, event: unknown): Attempt {
  return { timeline, recorded: { kind: 'event', event } };
}

export function workerCause(effect: Effect, outcome: Outcome): Ingress {
  requireData(keys(effect, 'timeline', 'actor', 'id', 'generation', 'src', 'request'), 'Invalid effect reference');
  requireData(record(outcome) && ['done', 'error', 'unknown'].includes(outcome.kind)
    && !Object.hasOwn(outcome, 'id') && !Object.hasOwn(outcome, 'generation'), 'Invalid worker outcome wrapper');
  const { actor, timeline, src, request, id, generation } = effect;
  const reply = { ...outcome, id, generation };
  const recorded = actor === 0 ? reply : { kind: 'deliver' as const, actor, recorded: reply };
  return { timeline, recorded, worker: { src, request } };
}

function checkIngress(cause: Attempt) {
  requireData(keys(cause, 'timeline', 'recorded') || keys(cause, 'timeline', 'recorded', 'worker'),
    'Invalid ingress wrapper');
  checkTimeline(cause.timeline);
  const outer = record(cause.recorded);
  const envelope = outer?.kind === 'deliver' ? record(outer.recorded) : outer;
  requireData(outer && envelope, 'Missing recorded envelope');
  const { kind } = envelope;
  requireData(outer.kind === 'advance' || kind === 'event' || kind === 'done' || kind === 'error' || kind === 'unknown',
    'Unsupported recorded envelope');
  return { actor: outer.kind === 'deliver' ? outer.actor : 0, envelope };
}

function step(definition: Definition, previous: Accepted, timeline: string, cause: Attempt): Decision {
  const { actor, envelope } = checkIngress(cause);
  const { snapshot } = previous;
  const refused = (outcome: 'stale' | 'invalid'): Decision => ({ ...previous, outcome, trace: [], intents: [] });
  if (cause.timeline !== timeline) return refused('stale');
  const { recorded } = cause;
  const hasWorker = Object.hasOwn(cause, 'worker');
  if (envelope.kind === 'event' || envelope.kind === 'advance') {
    if (hasWorker) return refused('invalid');
  } else {
    const worker = hasWorker && record(cause.worker);
    if (!worker || !exact(worker, ['src', 'request']) || typeof worker.src !== 'string' || !record(worker.request)) {
      return refused('invalid');
    }
    const match = pending(snapshot, timeline).find(work => work.actor === actor && work.id === envelope.id
      && work.generation === envelope.generation);
    // Leave ordinary stale/invalid envelope disposition (including schema checks) to the core.
    if (match && (match.src !== worker.src || canonical(match.request) !== canonical(worker.request))) return refused('stale');
  }
  if (definition.profile === tree.PROFILE && 'actors' in snapshot) return tree.step(definition, snapshot, recorded);
  if (definition.profile !== tree.PROFILE && !('actors' in snapshot)) return single.step(definition, snapshot, recorded);
  throw new Error('Incompatible checkpoint profile');
}

// The only transition boundary for recording, verification, forks and search.
export function decide(definition: Definition, previous: Accepted | null, timeline: string, position: number, cause: Cause): Entry {
  let decision: Decision;
  if (position === 0) {
    requireData(keys(cause, 'kind', 'input') && 'kind' in cause && cause.kind === 'initialize', 'Missing initialization');
    decision = definition.profile === tree.PROFILE
      ? tree.initialize(definition, cause.input) : single.initialize(definition, cause.input);
  } else {
    requireData(previous && record(cause) && 'recorded' in cause, `Unavailable ingress at position ${position}`);
    decision = step(definition, previous, timeline, cause);
  }
  const snapshot = decision.snapshot;
  if (snapshot && 'actors' in snapshot) {
    requireData(!snapshot.mail.length && snapshot.actors.every(actor => !actor.queue.length), 'Unsettled decision');
  }
  return { position, timeline, revision: snapshot?.revision ?? null, cause, decision };
}
