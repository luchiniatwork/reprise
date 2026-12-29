// Explanations for people, not a second verifier. Never emit values or plans.
import type { Definition, Edge, Expression } from '../contract.ts';
import type { LeanDefinition, LeanEntry } from '../lean/contract.ts';
import { pointer, type Raw } from '../compiler/data.ts';
import type { Entry } from '../runtime.ts';

type Chart = Definition | LeanDefinition;
type Branch = Pick<Edge, 'source' | 'event'>;
type Location = { transition: string; action?: never } | { transition: null; action: string };

function reference(value: unknown) {
  return typeof value === 'string' && value.startsWith('$') && !value.startsWith('$$')
    ? value.slice(1).split('.') : null;
}

function origin(d: Chart, expr: unknown, edge?: Branch) {
  // Classify the authored RHS, not a lowered selector plan. Literal wrappers are opaque.
  if (expr && typeof expr === 'object') {
    if ('literal' in expr) return { kind: expr.literal === null ? 'clear' : 'literal' };
    return { kind: 'selector' in expr ? 'selector' : 'computed' };
  }
  const source = reference(expr);
  if (!source) return { kind: expr === null ? 'clear' : 'literal' };
  const [kind, field] = source;
  if (kind === 'selectors') return { kind: 'selector' };
  if (edge && (kind === 'result' || kind === 'error')) {
    const worker = d.graph.nodes.find(node => node.id === edge.source)?.invoke;
    if (worker) return { kind, worker: worker.id,
      schema: pointer(`${pointer('/bindings/workers', worker.src)}/${kind}`, field),
      type: d.bindings.workers[worker.src][kind][field] };
  }
  if (kind === 'event' && edge?.event && field !== 'type' && Object.hasOwn(d.public.events, edge.event)) {
    return { kind, schema: pointer(pointer('/machine/events', edge.event), field),
      type: d.public.events[edge.event][field] };
  }
  if (kind === 'input') return { kind, schema: pointer('/machine/input', field), type: d.input[field] };
  return { kind, field };
}

// These are compiled, validated action sites. Use the source map to preserve
// singleton arrays and exact source indexes, including nested states and branches.
function writesFor(machine: unknown, d: Chart, field: string) {
  const writes: (Location & { assignment: string; from: ReturnType<typeof origin> })[] = [];
  function visit(location: Location, edge?: Branch) {
    const path = location.transition ?? location.action;
    const source = path.split('/').slice(2).reduce((item, token) =>
      item[token.replaceAll('~1', '/').replaceAll('~0', '~')] as Raw, machine as Raw);
    const patches = source.assign;
    if (patches) {
      const list = Array.isArray(patches) ? patches : [patches];
      for (const [i, patch] of list.entries()) {
        if (!Object.hasOwn(patch, field)) continue;
        const at = Array.isArray(patches) ? `${path}/assign/${i}` : `${path}/assign`;
        writes.push({ ...location, assignment: pointer(at, field), from: origin(d, patch[field], edge) });
      }
    }
    if (!Array.isArray(source.mutate)) return;
    for (const [i, op] of source.mutate.entries()) {
      if (op.at?.root !== field && op.from?.root !== field && op.to?.root !== field) continue;
      const from = op.op === 'move' || op.op === 'remove' ? { kind: op.op } : origin(d, op.value, edge);
      writes.push({ ...location, assignment: `${path}/mutate/${i}`, from });
    }
  }
  for (const edge of d.graph.transitions) visit({ transition: d.sourceMap[edge.id] }, edge);
  for (const node of d.graph.nodes) {
    for (const phase of ['entry', 'exit'] as const) {
      if (node[phase]) visit({ transition: null, action: `${d.sourceMap[node.id]}/${phase}` });
    }
  }
  return writes;
}

export function derivation(machine: unknown, d: Chart, state: string, expr: Expression) {
  const at = d.sourceMap[state];
  const source = reference(expr);
  if (!source) return { state: at, kind: 'literal' };
  const [kind, field] = source;
  if (kind === 'input') return { state: at, kind, schema: pointer('/machine/input', field), type: d.input[field] };
  const incoming = d.graph.transitions.filter(edge => edge.target === state).map(edge => d.sourceMap[edge.id]);
  return { state: at, kind, initial: pointer('/machine/context', field), schema: pointer('/machine/contextSchema', field),
    type: d.contextSchema[field], structural: true, writes: writesFor(machine, d, field), incoming };
}

// Called only AFTER replay reproduces a faulting root read. All preceding
// accepted actions completed. On the failing turn, entering the observed site
// follows exits and branch actions; its own entry actions precede invocation.
// A take alone precedes even exits. Keep trace order, not a claimed write order.
export function route(d: Chart, entries: (Entry | LeanEntry)[], info: ReturnType<typeof derivation>) {
  const pointers = new Map<string, string[]>();
  for (const write of info.writes ?? []) {
    const path = write.transition ?? write.action;
    const list = pointers.get(path) ?? [];
    list.push(write.assignment);
    pointers.set(path, list);
  }
  const result: (Location & { position: number; assignments: string[] })[] = [];
  for (const [i, { position, decision }] of entries.entries()) {
    const accepted = decision.outcome === 'accepted';
    if (!accepted && i !== entries.length - 1) continue;
    const { trace } = decision;
    const through = accepted ? trace.length : trace.findLastIndex(item =>
      item.actor === 0 && item.kind === 'enter' && d.sourceMap[item.node] === info.state);
    for (const [index, item] of trace.entries()) {
      if (item.actor !== 0) continue;
      if (item.kind === 'take') {
        const transition = d.sourceMap[item.transition];
        if (!transition) throw new Error('Unknown transition');
        result.push({ position, transition, assignments: index < through ? pointers.get(transition) ?? [] : [] });
      } else if (index <= through && (item.kind === 'enter' || item.kind === 'exit')) {
        const action = `${d.sourceMap[item.node]}/${item.kind === 'enter' ? 'entry' : 'exit'}`;
        const assignments = pointers.get(action);
        if (assignments) result.push({ position, transition: null, action, assignments });
      }
    }
  }
  return result;
}
