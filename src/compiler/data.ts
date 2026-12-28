import type { Bindings, Diagnostic, FieldType, Schema, Worker } from '../contract.ts';

export type Raw = Record<string, unknown>;
type Code = Diagnostic['code'];

export class Invalid extends Error {
  constructor(readonly diagnostics: Diagnostic[]) {
    super(diagnostics[0].message);
  }
}

export function fail(code: Code, path: string, message: string): never {
  throw new Invalid([{ code, path, message }]);
}

// Collect defects in independent siblings. Never pass a partially read value to a later phase.
export function checked<T, U>(items: T[], read: (item: T, index: number) => U): U[] {
  const errors: Diagnostic[] = [];
  const values: U[] = [];
  for (const [index, item] of items.entries()) {
    try {
      values.push(read(item, index));
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
      for (const diagnostic of error.diagnostics) errors.push(diagnostic);
    }
  }
  if (errors.length) throw new Invalid(errors);
  return values;
}

export function pointer(path: string, key: string): string {
  return `${path}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// Scan data properties only. In particular, JSON.stringify on an input object could call toJSON.
// Use a stack so even a deeply nested unsupported subtree can be diagnosed at its own pointer.
export function canonical(root: unknown): string {
  type Part = string | { kind: 'read'; value: unknown; path: string } | { kind: 'end'; close: string; object: object };
  const stack: Part[] = [{ kind: 'read', value: root, path: '' }];
  const ancestors = new Set<object>();
  const output: string[] = [];
  while (stack.length) {
    const part = stack.pop()!;
    if (typeof part === 'string') {
      output.push(part);
      continue;
    }
    if (part.kind === 'end') {
      ancestors.delete(part.object);
      output.push(part.close);
      continue;
    }
    const { value, path } = part;
    if (value === null || typeof value === 'boolean' || typeof value === 'string' || typeof value === 'number') {
      if (typeof value === 'string' && /[\uD800-\uDFFF]/u.test(value)) fail('type', path, 'Unpaired surrogate');
      if (typeof value === 'number' && !Number.isSafeInteger(value)) fail('type', path, 'Expected a safe integer');
      output.push(JSON.stringify(value));
      continue;
    }
    if (typeof value !== 'object' || ancestors.has(value)) fail('shape', path, 'Expected a JSON tree');
    const list = Array.isArray(value);
    const prototype = Object.getPrototypeOf(value);
    if (!list && prototype !== Object.prototype && prototype !== null) fail('shape', path, 'Expected a plain record');
    ancestors.add(value);
    const keys = Object.keys(value);
    if (Reflect.ownKeys(value).length !== keys.length + (list ? 1 : 0)) fail('shape', path, 'Non-JSON member');
    if (list && keys.length !== value.length) fail('shape', path, 'Expected a dense array');
    if (!list) keys.sort();
    output.push(list ? '[' : '{');
    stack.push({ kind: 'end', close: list ? ']' : '}', object: value });
    for (let i = keys.length - 1; i >= 0; i--) {
      const key = keys[i];
      const at = pointer(path, key);
      if (list && key !== String(i)) fail('shape', at, 'Unexpected array member');
      if (/[\uD800-\uDFFF]/u.test(key)) fail('shape', at, 'Unpaired surrogate in key');
      const property = Object.getOwnPropertyDescriptor(value, key);
      if (!property || !Object.hasOwn(property, 'value')) fail('shape', at, 'Expected a data property');
      stack.push({ kind: 'read', value: property.value, path: at });
      if (!list) stack.push(`${JSON.stringify(key)}:`);
      if (i > 0) stack.push(',');
    }
  }
  return output.join('');
}

export function record(value: unknown, path: string, code: Code = 'shape'): Raw {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(code, path, 'Expected an object');
  // Optional source members must never be inherited, even if the host extends Object.prototype.
  return Object.assign(Object.create(null), value);
}

export function members(raw: Raw, path: string, allowed: string[], required: string[] = [], code: Code = 'shape') {
  checked(Object.keys(raw), key => {
    if (!allowed.includes(key)) fail('unsupported', pointer(path, key), `Unsupported member ${key}`);
  });
  checked(required, key => {
    if (!Object.hasOwn(raw, key)) fail(code, pointer(path, key), `Missing ${key}`);
  });
}

export function readMap<T>(value: unknown, path: string, read: (key: string, value: unknown, at: string) => T): Record<string, T> {
  const raw = record(value, path);
  return Object.fromEntries(checked(Object.keys(raw).sort(), key => [key, read(key, raw[key], pointer(path, key))] as const));
}

export function list(value: unknown, path: string, nonempty = false): unknown[] {
  if (!Array.isArray(value)) fail('shape', path, 'Expected a list');
  if (nonempty && !value.length) fail('shape', path, 'Expected a nonempty list');
  return value;
}

export function distinct(value: unknown, path: string, nonempty = false): string[] {
  const seen = new Set<string>();
  return checked(list(value, path, nonempty), (item, i) => {
    if (typeof item !== 'string' || seen.has(item)) fail('shape', `${path}/${i}`, 'Expected a distinct string');
    seen.add(item);
    return item;
  });
}

export function isName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(value)
    && value !== '__proto__' && value !== 'constructor' && value !== 'prototype';
}

export function name(value: unknown, path: string): string {
  if (!isName(value)) fail('shape', path, 'Expected a name');
  return value;
}

export function version(value: unknown, path: string): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) fail('shape', path, 'Expected a version string');
  return value;
}

export function workerKey(value: unknown, path: string): string {
  if (typeof value !== 'string') fail('shape', path, 'Expected a versioned worker key');
  const parts = value.split('@');
  if (parts.length !== 2 || !parts[0].split('.').every(isName)) fail('shape', path, 'Invalid worker key');
  version(parts[1], path);
  return value;
}

export function worker(bindings: Bindings, key: string, path: string): Worker {
  if (!Object.hasOwn(bindings.workers, key)) fail('binding', path, `Unknown worker ${key}`);
  return bindings.workers[key];
}

export function schema(value: unknown, path: string, privateContext = false): Schema {
  return readMap(value, path, (key, type, at) => {
    name(key, at);
    if (privateContext && type === 'integers') return type;
    if (typeof type !== 'string' || !/^(id|string|integer|boolean)\??$/.test(type)) {
      fail('unsupported', at, 'Unsupported schema type');
    }
    return type as FieldType;
  });
}

export function manifest(value: unknown): Bindings {
  const raw = record(value, '/bindings');
  if (raw.format !== 'bindings/1') {
    fail(raw.format === undefined ? 'shape' : 'unsupported', '/bindings/format', 'Expected bindings/1');
  }
  members(raw, '/bindings', ['format', 'workers'], ['workers']);
  const workers = readMap(raw.workers, '/bindings/workers', (key, value, path) => {
    workerKey(key, path);
    const entry = record(value, path);
    const fields = ['request', 'result', 'error', 'receipt'];
    members(entry, path, fields, fields);
    return {
      request: schema(entry.request, `${path}/request`),
      result: schema(entry.result, `${path}/result`),
      error: schema(entry.error, `${path}/error`),
      receipt: schema(entry.receipt, `${path}/receipt`),
    };
  });
  return { format: raw.format, workers };
}
