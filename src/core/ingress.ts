import type { Definition, Fields, Invocation, Recorded, Schema } from '../contract.ts';
import { isName, type Raw } from '../compiler/data.ts';
import { fits } from '../compiler/expressions.ts';

// Never read a caller's property through ordinary lookup (or a serialization hook).
export function record(value: unknown): Raw | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) return null;
  const data: Raw = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') return null;
    const property = Object.getOwnPropertyDescriptor(value, key);
    if (!property?.enumerable || !Object.hasOwn(property, 'value')) return null;
    data[key] = property.value;
  }
  return data;
}

export function exact(data: Raw, keys: string[]): boolean {
  return Object.keys(data).length === keys.length && keys.every(key => Object.hasOwn(data, key));
}

// Payload shape is independent of the particular worker. Check the latter only after correlation.
function fields(value: unknown): Fields | null {
  const data = record(value);
  if (!data) return null;
  const payload: Fields = Object.create(null);
  for (const [key, item] of Object.entries(data)) {
    if (!isName(key) || !(fits(item, 'string?') || fits(item, 'integer') || fits(item, 'boolean'))) return null;
    payload[key] = item === 0 ? 0 : item;
  }
  return { ...payload };
}

function matches(payload: Fields, schema: Schema): boolean {
  const keys = Object.keys(schema);
  return exact(payload, keys) && keys.every(key => fits(payload[key], schema[key]));
}

export function readInput(value: unknown, schema: Schema): Fields | null {
  const input = fields(value);
  return input && matches(input, schema) ? input : null;
}

export type Delivery = Exclude<Recorded, { kind: 'unknown' }> | 'invalid' | 'stale' | 'unknown';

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
