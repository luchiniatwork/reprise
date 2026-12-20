import type { Expressions, FieldType, Guard, Scalar, Schema } from '../contract.ts';
import { checked, fail, list, members, pointer, record } from './data.ts';

export type Scopes = Record<string, Schema>;

export function fits(value: unknown, type: FieldType): value is Scalar {
  if (value === null) return type.endsWith('?');
  switch (type) {
    case 'integer': case 'integer?': return Number.isSafeInteger(value);
    case 'boolean': case 'boolean?': return typeof value === 'boolean';
    case 'string': case 'string?': return typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value);
    case 'id': case 'id?': return typeof value === 'string' && value.length > 0 && !/[\uD800-\uDFFF]/u.test(value);
  }
}

export function reference(value: string, path: string, scopes: Scopes): FieldType {
  if (!value.startsWith('$')) fail('reference', path, 'Expected a field reference');
  const parts = value.slice(1).split('.');
  const [scope, field] = parts;
  if (parts.length !== 2 || !Object.hasOwn(scopes, scope) || !Object.hasOwn(scopes[scope], field)) {
    fail('reference', path, `Unknown field reference ${value}`);
  }
  return scopes[scope][field];
}

function expression(value: unknown, path: string, scopes: Scopes, destination?: FieldType): Scalar {
  if (typeof value === 'string' && value.startsWith('$') && !value.startsWith('$$')) {
    const source = reference(value, path, scopes).replace('?', '');
    const target = destination?.replace('?', '');
    if (target && target !== source && !(source === 'id' && target === 'string')) {
      fail('type', path, `Cannot use ${source} as ${target}`);
    }
    return value;
  }
  if (value !== null && typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
    fail('type', path, 'Expected a scalar expression');
  }
  // An escape remains a nonempty string; retain the authored spelling for the interpreter.
  if (destination && !fits(value, destination)) fail('type', path, `Expected ${destination}`);
  return value;
}

// Context is data. Requests are exact expression records. Assignments are nonempty patches.
export function fields(value: unknown, path: string, schema: Schema, mode: 'context' | 'request' | 'assign', scopes: Scopes): Expressions {
  const patch = mode === 'assign';
  const raw = record(value, path, patch ? 'shape' : 'type');
  const keys = Object.keys(raw);
  if (patch && !keys.length) fail('shape', path, 'Empty assignment');
  if (!patch) {
    checked(Object.keys(schema), key => {
      if (!Object.hasOwn(raw, key)) fail('type', pointer(path, key), `Missing field ${key}`);
    });
  }
  return Object.fromEntries(checked(keys, key => {
    const at = pointer(path, key);
    if (!Object.hasOwn(schema, key)) fail(patch ? 'reference' : 'type', at, `Unknown field ${key}`);
    const type = schema[key];
    const item = raw[key];
    if (mode !== 'context') return [key, expression(item, at, scopes, type)] as const;
    if (!fits(item, type)) fail('type', at, `Expected ${type}`);
    return [key, item] as const;
  }));
}

export function eventScope(events: Record<string, Schema>, descriptor: string, path: string): Schema {
  if (Object.hasOwn(events, descriptor)) return { ...events[descriptor], type: 'id' };
  const prefix = descriptor.slice(0, -1);
  const names = Object.keys(events).filter(event => descriptor === '*'
    || (descriptor.endsWith('.*') && event.startsWith(prefix)));
  if (!names.length) fail('reference', path, 'Descriptor matches no declared event');
  const common = Object.entries(events[names[0]]).filter(([key, type]) =>
    names.every(event => Object.hasOwn(events[event], key) && events[event][key] === type));
  return { ...Object.fromEntries(common), type: 'id' };
}

export function guard(value: unknown, path: string, scopes: Scopes, nodes: ReadonlyMap<string, unknown>): Guard {
  // Check every subexpression, including branches that will short-circuit at run time.
  const pending = [{ value, path }];
  while (pending.length) {
    const item = pending.pop()!;
    if (typeof item.value === 'boolean') continue;
    const raw = record(item.value, item.path, 'type');
    members(raw, item.path, ['and', 'or', 'not', 'stateIn', 'eq', 'gte']);
    const keys = Object.keys(raw);
    if (keys.length !== 1) fail('shape', item.path, 'Expected exactly one guard operator');
    const op = keys[0];
    const argument = raw[op];
    const at = `${item.path}/${op}`;
    if (op === 'and' || op === 'or') {
      const terms = list(argument, at, true);
      for (let i = terms.length - 1; i >= 0; i--) pending.push({ value: terms[i], path: `${at}/${i}` });
    } else if (op === 'not') {
      pending.push({ value: argument, path: at });
    } else if (op === 'stateIn') {
      if (typeof argument !== 'string' || !nodes.has(argument)) fail('reference', at, 'Expected an absolute state path');
    } else {
      const operands = list(argument, at);
      if (operands.length !== 2) fail('shape', at, 'Expected two operands');
      checked(operands, (operand, i) => expression(operand, `${at}/${i}`, scopes, op === 'gte' ? 'integer' : undefined));
    }
  }
  return value as Guard;
}
