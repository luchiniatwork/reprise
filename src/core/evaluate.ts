import type { Decision, Expression, Expressions, Fields, Guard, Scalar, Schema } from '../contract.ts';
import { fits } from '../compiler/expressions.ts';

export class Failure extends Error {
  constructor(readonly code: Extract<Decision, { outcome: 'failed' }>['error']) {
    super(code);
  }
}

type Scopes = Record<string, Fields>;

// References have a statically checked scope and exactly one field. Never interpret data twice.
function read(expression: Expression, scopes: Scopes): Scalar {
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
      current = read(current.eq[0], scopes) === read(current.eq[1], scopes);
    } else {
      const left = read(current.gte[0], scopes);
      const right = read(current.gte[1], scopes);
      current = typeof left === 'number' && typeof right === 'number' && left >= right;
    }
  }
}
