import type { Definition, Invocation, Envelope } from '../contract.ts';
import { isName } from '../compiler/data.ts';
import { exact, fields, matches, record } from '../payload.ts';

export { readInput, exact, record } from '../payload.ts';

export type Delivery = Exclude<Envelope, { kind: 'unknown' }> | 'invalid' | 'stale' | 'unknown';

export function readRecorded(
  value: unknown, definition: Pick<Definition, 'public' | 'bindings'>, invocations: Invocation[],
): Delivery {
  const data = record(value);
  if (!data) return 'invalid';
  const { kind, id, generation } = data;
  if (kind === 'event') {
    if (!exact(data, ['kind', 'event'])) return 'invalid';
    const event = fields(data.event);
    const { events } = definition.public;
    if (!event || !Object.hasOwn(event, 'type') || typeof event.type !== 'string') return 'invalid';
    const type = event.type;
    if (!Object.hasOwn(events, type) || !matches(event, { ...events[type], type: 'id' })) return 'invalid';
    return { kind, event: { ...event, type } };
  }

  if (!isName(id) || typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation <= 0) {
    return 'invalid';
  }
  const keys = ['kind', 'id', 'generation'];
  const correlated = invocations.find(pending => id === pending.id && generation === pending.generation);
  if (kind === 'unknown' && exact(data, keys)) return correlated ? 'unknown' : 'stale';
  if (kind === 'done' && exact(data, [...keys, 'result', 'receipt'])) {
    const result = fields(data.result);
    const receipt = fields(data.receipt);
    if (!result || !receipt) return 'invalid';
    if (!correlated) return 'stale';
    const worker = definition.bindings.workers[correlated.src];
    if (!matches(result, worker.result) || !matches(receipt, worker.receipt)) return 'invalid';
    return { kind, id, generation, result, receipt };
  }
  if (kind === 'error' && exact(data, [...keys, 'error'])) {
    const error = fields(data.error);
    if (!error) return 'invalid';
    if (!correlated) return 'stale';
    if (!matches(error, definition.bindings.workers[correlated.src].error)) return 'invalid';
    return { kind, id, generation, error };
  }
  return 'invalid';
}
