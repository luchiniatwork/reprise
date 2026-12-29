// Flat public form and ingress validation only. No dispatch or chart evaluation.
import { VECTOR_LIMIT, type FieldType, type Fields, type Scalar, type Schema, type Value } from './contract.ts';
import { isName, type Raw } from './compiler/data.ts';

export function fits(value: unknown, type: Exclude<FieldType, 'integers'>): value is Scalar;
export function fits(value: unknown, type: FieldType): value is Value;
export function fits(value: unknown, type: FieldType): value is Value {
  if (value === null) return type.endsWith('?');
  switch (type) {
    case 'integers': return Array.isArray(value) && value.length <= VECTOR_LIMIT && value.every(Number.isSafeInteger);
    case 'integer': case 'integer?': return Number.isSafeInteger(value);
    case 'boolean': case 'boolean?': return typeof value === 'boolean';
    case 'string': case 'string?': return typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value);
    case 'id': case 'id?': return typeof value === 'string' && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value);
  }
}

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
export function fields(value: unknown): Fields | null {
  const data = record(value);
  if (!data) return null;
  const payload: Fields = Object.create(null);
  for (const [key, item] of Object.entries(data)) {
    if (!isName(key) || !(fits(item, 'string?') || fits(item, 'integer') || fits(item, 'boolean'))) return null;
    payload[key] = item === 0 ? 0 : item;
  }
  return { ...payload };
}

export function matches(payload: Fields, schema: Schema): boolean {
  const keys = Object.keys(schema);
  return exact(payload, keys) && keys.every(key => fits(payload[key], schema[key]));
}

export function readInput(value: unknown, schema: Schema): Fields | null {
  const input = fields(value);
  return input && matches(input, schema) ? input : null;
}
