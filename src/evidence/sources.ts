// Explanations for people, not a second verifier. Report pointers and schema
// types only; never render literal assignments, payloads or evaluated values.
import type { Definition, Edge, Expression } from '../contract.ts';
import type { LeanDefinition, LeanEntry } from '../lean/contract.ts';
import { pointer, type Raw } from '../compiler/data.ts';
import type { Entry } from '../runtime.ts';

function reference(value: unknown) {
  return typeof value === 'string' && value.startsWith('$') && !value.startsWith('$$')
    ? value.slice(1).split('.') : null;
}

// A single compiled patch can come from either an object or a singleton array.
function assignment(machine: unknown, transition: string, index: number, field: string) {
  const at = transition.split('/').slice(2).reduce((item, token) =>
    item[token.replaceAll('~1', '/').replaceAll('~0', '~')] as Raw, machine as Raw);
  const path = `${transition}/assign`;
  return pointer(Array.isArray(at.assign) ? `${path}/${index}` : path, field);
}

function origin(d: Definition | LeanDefinition, edge: Pick<Edge, 'source' | 'event'>, expr: unknown) {
  const source = reference(expr);
  if (!source) return { kind: expr === null ? 'clear' : 'literal' };
  const [kind, field] = source;
  if (kind === 'result' || kind === 'error') {
    const worker = d.graph.nodes.find(node => node.id === edge.source)?.invoke;
    if (worker) return { kind, worker: worker.id,
      schema: pointer(`${pointer('/bindings/workers', worker.src)}/${kind}`, field),
      type: d.bindings.workers[worker.src][kind][field] };
  }
  if (kind === 'event' && edge.event && field !== 'type' && Object.hasOwn(d.public.events, edge.event)) {
    return { kind, schema: pointer(pointer('/machine/events', edge.event), field),
      type: d.public.events[edge.event][field] };
  }
  if (kind === 'input') return { kind, schema: pointer('/machine/input', field), type: d.input[field] };
  return { kind, field };
}

// Structural facts: source of the field, transition writes and direct incoming
// branches (including retries). Only a checked proof can establish closure.
export function derivation(machine: unknown, d: Definition | LeanDefinition, state: string, expr: Expression) {
  const at = d.sourceMap[state];
  const source = reference(expr);
  if (!source) return { state: at, kind: 'literal' };
  const [kind, field] = source;
  if (kind === 'input') return { state: at, kind, schema: pointer('/machine/input', field), type: d.input[field] };
  const writes = d.graph.transitions.flatMap(edge => edge.assign.flatMap((patch, i) => {
    if (!Object.hasOwn(patch, field)) return [];
    const transition = d.sourceMap[edge.id];
    return [{ transition, assignment: assignment(machine, transition, i, field), from: origin(d, edge, patch[field]) }];
  }));
  const incoming = d.graph.transitions.filter(edge => edge.target === state).map(edge => d.sourceMap[edge.id]);
  return { state: at, kind, initial: pointer('/machine/context', field), schema: pointer('/machine/contextSchema', field),
    type: d.contextSchema[field], writes, incoming };
}

// Keep the actual earlier route separate from the structural explanation.
// Include writes on the failed attempt, never those on earlier rollbacks.
export function route(machine: unknown, d: Definition | LeanDefinition, entries: (Entry | LeanEntry)[], expr: Expression) {
  const [scope, field] = reference(expr) ?? [];
  return entries.flatMap(({ position, decision }, i) => {
    if (decision.outcome !== 'accepted' && i !== entries.length - 1) return [];
    return decision.trace.flatMap(item => {
      if (item.kind !== 'take' || item.actor !== 0) return [];
      const edge = d.graph.transitions.find(e => e.id === item.transition);
      if (!edge) throw new Error('Unknown transition');
      const transition = d.sourceMap[edge.id];
      const assignments = scope === 'context' ? edge.assign.flatMap((patch, index) =>
        Object.hasOwn(patch, field) ? [assignment(machine, transition, index, field)] : []) : [];
      return [{ position, transition, assignments }];
    });
  });
}
