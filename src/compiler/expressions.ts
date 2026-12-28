import { EXPRESSION_LIMIT, VECTOR_LIMIT, type Context, type Expression, type Expressions,
  type FieldType, type Guard, type Operation, type Scalar, type Value, type Schema } from '../contract.ts';
import { checked, fail, list, members, pointer, record } from './data.ts';

export type Scopes = Record<string, Schema>;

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

export function reference(value: string, path: string, scopes: Scopes): FieldType {
  if (!value.startsWith('$')) fail('reference', path, 'Expected a field reference');
  const parts = value.slice(1).split('.');
  const [scope, field] = parts;
  if (parts.length !== 2 || !Object.hasOwn(scopes, scope) || !Object.hasOwn(scopes[scope], field)) {
    fail('reference', path, `Unknown field reference ${value}`);
  }
  return scopes[scope][field];
}

// Operator signatures use i for an integer and v for an integer vector.
const operations: Record<Operation, [string, 'integer' | 'integers']> = {
  pack: ['*', 'integers'], add: ['ii', 'integer'], mod: ['ii', 'integer'], div: ['ii', 'integer'],
  length: ['v', 'integer'], max: ['v', 'integer'], at: ['vi', 'integer'], indexOf: ['vi', 'integer'],
  put: ['vii', 'integers'], slice: ['vii', 'integers'], indices: ['vii', 'integers'],
  append: ['vi', 'integers'], removeAt: ['vi', 'integers'], unique: ['v', 'integers'],
  intersect: ['vv', 'integers'], except: ['vv', 'integers'], neighbors: ['vv', 'integers'],
};

function expression(value: unknown, path: string, scopes: Scopes, destination?: FieldType, depth = 0, scalarOnly = false): Expression {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    if (depth >= EXPRESSION_LIMIT) fail('shape', path, 'Expression nesting limit');
    const keys = Object.keys(value);
    if (keys.length !== 1) fail('shape', path, 'Expected a single value operation');
    const op = keys[0] as Operation;
    const at = pointer(path, op);
    const args = list(record(value, path)[op], at);
    if (!Object.hasOwn(operations, op)) fail('unsupported', at, 'Unknown value operation');
    const [signature, result] = operations[op];
    if (signature === '*' ? args.length > VECTOR_LIMIT : args.length !== signature.length) {
      fail('shape', at, 'Wrong operand count');
    }
    if (destination && destination.replace('?', '') !== result) fail('type', path, 'Wrong result type');
    args.forEach((item, i) => {
      expression(item, at + '/' + i, scopes, signature[i] === 'v' ? 'integers' : 'integer', depth + 1);
    });
    return value as Expression;
  }
  if (typeof value === 'string' && value.startsWith('$') && !value.startsWith('$$')) {
    const source = reference(value, path, scopes).replace('?', '');
    if (source === 'integers' && scalarOnly) fail('type', path, 'Expected a scalar reference');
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
export function fields(value: unknown, path: string, schema: Schema, mode: 'context', scopes: Scopes): Context;
export function fields(value: unknown, path: string, schema: Schema, mode: 'request' | 'assign', scopes: Scopes): Expressions;
export function fields(value: unknown, path: string, schema: Schema, mode: 'context' | 'request' | 'assign', scopes: Scopes): Context | Expressions {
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
    if (mode === 'request' && item && typeof item === 'object') fail('type', at, 'Expected a scalar request expression');
    if (mode !== 'context') return [key, expression(item, at, scopes, type)] as const;
    if (!fits(item, type)) fail('type', at, `Expected ${type}`);
    return [key, item] as const;
  })) as Context | Expressions;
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

export function guard(value: unknown, path: string, scopes: Scopes, nodes: ReadonlyMap<string, unknown>, scalarOnly = false): Guard {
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
      checked(operands, (operand, i) => {
        const loc = at + '/' + i;
        if (scalarOnly && operand && typeof operand === 'object') fail('type', loc, 'Expected scalar property operand');
        return expression(operand, loc, scopes, op === 'gte' ? 'integer' : undefined, 0, scalarOnly);
      });
    }
  }
  return value as Guard;
}
