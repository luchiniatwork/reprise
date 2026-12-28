import { VECTOR_LIMIT, type Context, type Decision, type Expression, type Expressions,
  type Fields, type Guard, type Operation as ValueOp, type Value, type Schema } from '../contract.ts';
import { fits } from '../compiler/expressions.ts';

export class Failure extends Error {
  constructor(readonly code: Extract<Decision, { outcome: 'failed' }>['error']) {
    super(code);
  }
}

type Scopes = Record<string, Context>;

// Only the compiler supplies operations; its signatures fix the operand types.
function operation(op: ValueOp, args: Value[]): Value {
  if (args.includes(null)) return null;
  const [a, b, end] = args as number[];
  const [v, w] = args as number[][];
  switch (op) {
    case 'add': return Number.isSafeInteger(a + b) ? a + b : null;
    case 'div': return a >= 0 && b > 0 ? Number(BigInt(a) / BigInt(b)) : null;
    case 'mod': return a >= 0 && b > 0 ? a % b : null;
    case 'pack': return args as number[];
    case 'length': return v.length;
    case 'max': return v.length ? Math.max(...v) : null;
    case 'at': return b >= 0 && b < v.length ? v[b] : null;
    case 'indexOf': return v.indexOf(b);
    case 'put': return b >= 0 && b < v.length ? v.with(b, end) : null;
    case 'append': return v.length < VECTOR_LIMIT ? [...v, b] : null;
    case 'removeAt': return b >= 0 && b < v.length ? v.toSpliced(b, 1) : null;
    case 'slice': return b >= 0 && b <= end && end <= v.length ? v.slice(b, end) : null;
    case 'indices': return v.flatMap((x, i) => x >= b && x <= end ? [i] : []);
    case 'unique': return [...new Set(v)];
    case 'intersect': case 'except': {
      const members = new Set(w);
      return [...new Set(v.filter(x => members.has(x) === (op === 'intersect')))];
    }
    case 'neighbors': {
      if (v.length % 2) return null;
      const sources = new Set(w), out = new Set<number>();
      for (let i = 0; i < v.length; i += 2) {
        if (sources.has(v[i])) out.add(v[i + 1]);
        if (sources.has(v[i + 1])) out.add(v[i]);
      }
      return [...out];
    }
  }
}

// References have a statically checked scope and exactly one field. Never interpret data twice.
function read(expression: Expression, scopes: Scopes): Value {
  if (expression && typeof expression === 'object') {
    const op = Object.keys(expression)[0] as ValueOp;
    return operation(op, expression[op]!.map(x => read(x, scopes)));
  }
  if (typeof expression !== 'string' || !expression.startsWith('$')) return expression;
  if (expression.startsWith('$$')) return expression.slice(1);
  const [scope, key] = expression.slice(1).split('.');
  return scopes[scope][key];
}

// Private, value-free observations on a verifier replay only. Record the actual
// field in evaluation order, before throwing (later keys have not been read).
export type RequestRead = { state: string; field: string; fault: 'null' | 'invalid-id' | null };

export function evaluate(map: Expressions, schema: Schema, scopes: Scopes,
  observe?: { state: string; reads: RequestRead[] }): Fields {
  // Public fields and worker requests are scalar by construction.
  return evaluatePatch(map, schema, scopes, observe) as Fields;
}

export function evaluatePatch(map: Expressions, schema: Schema, scopes: Scopes,
  observe?: { state: string; reads: RequestRead[] }): Context {
  return Object.fromEntries(Object.keys(map).sort().map(key => {
    const value = read(map[key], scopes);
    const valid = fits(value, schema[key]);
    if (observe && schema[key] === 'id') {
      observe.reads.push({ state: observe.state, field: key, fault: valid ? null : value === null ? 'null' : 'invalid-id' });
    }
    if (!valid) throw new Failure('type');
    return [key, value];
  }));
}

type Operation = Exclude<Guard, boolean>;

function has<K extends string>(guard: Operation, key: K): guard is Extract<Operation, Record<K, unknown>> {
  return Object.hasOwn(guard, key);
}

// A boolean is a completed subtree. Resume its parent only if the value doesn't
// short-circuit it. Stack space is proportional to nesting, not operand count.
type Frame = 'not' | { terms: Guard[]; all: boolean; next: number };

export function passes(guard: Guard, scopes: Scopes, paths: string[]): boolean {
  const stack: Frame[] = [];
  let current = guard;
  while (true) {
    if (typeof current === 'boolean') {
      const frame = stack.pop();
      if (!frame) return current;
      if (frame === 'not') {
        current = !current;
      } else if (current === frame.all && frame.next < frame.terms.length) {
        current = frame.terms[frame.next++];
        stack.push(frame);
      }
    } else if (has(current, 'not')) {
      stack.push('not');
      current = current.not;
    } else if (has(current, 'and')) {
      stack.push({ terms: current.and, all: true, next: 1 });
      current = current.and[0];
    } else if (has(current, 'or')) {
      stack.push({ terms: current.or, all: false, next: 1 });
      current = current.or[0];
    } else if (has(current, 'stateIn')) {
      current = paths.includes(current.stateIn);
    } else if (has(current, 'eq')) {
      const left = read(current.eq[0], scopes), right = read(current.eq[1], scopes);
      current = Array.isArray(left) && Array.isArray(right)
        ? left.length === right.length && left.every((x, i) => x === right[i]) : left === right;
    } else {
      const left = read(current.gte[0], scopes);
      const right = read(current.gte[1], scopes);
      current = typeof left === 'number' && typeof right === 'number' && left >= right;
    }
  }
}
