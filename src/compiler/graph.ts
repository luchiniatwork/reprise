import type { Bindings, Edge as Transition, Schema, State as Node, Worker } from '../contract.ts';
import { actionKeys, actions, alternatives, child as readChild, type Relations, type Slots } from './actions.ts';
import { checkParallel } from './parallel.ts';
import {
  checked, compare, distinct, fail, list, members, name, pointer, record, worker, workerKey, type Raw,
} from './data.ts';
import { eventScope, fields, guard, type Scopes } from './expressions.ts';

type Source = { id: string; parent: string | null; path: string; raw: Raw };
type Entry = Source & { node: Node; invoke: Raw | null };
type Symbols = {
  nodes: Map<string, Node>;
  aliases: Map<string, string>;
  invocations: Map<string, Worker>;
  events: Record<string, Schema>;
  scopes: Scopes;
  slots: Slots;
};

function tree(machine: Raw, bindings: Bindings, scopes: Scopes, slots: Slots) {
  const pending: Source[] = [];
  function children(raw: Raw, path: string, parent: string | null): string | null {
    const states = record(raw.states, `${path}/states`);
    const keys = Object.keys(states);
    if (!keys.length) fail('shape', `${path}/states`, 'Expected at least one state');
    for (const key of keys) {
      const at = pointer(`${path}/states`, key);
      name(key, at);
      const id = parent ? `${parent}.${key}` : key;
      pending.push({ id, parent, path: at, raw: record(states[key], at) });
    }
    if (parent && raw.type === 'parallel') return null;
    if (raw.initial === undefined) fail('shape', `${path}/initial`, 'Missing initial');
    if (typeof raw.initial !== 'string' || !Object.hasOwn(states, raw.initial)) {
      fail('reference', `${path}/initial`, 'Initial must name an immediate child');
    }
    return parent ? `${parent}.${raw.initial}` : raw.initial;
  }

  const initial = children(machine, '/machine', null)!;
  const entries: Entry[] = [];
  for (const source of pending) {
    const { id, parent, raw, path } = source;
    const final = raw.type === 'final';
    const parallel = raw.type === 'parallel';
    if (raw.type !== undefined && !parallel && !final) {
      fail('unsupported', `${path}/type`, 'Unsupported node type');
    }
    const compound = parallel || raw.initial !== undefined || raw.states !== undefined;
    const allowed = ['id', 'tags', 'entry', 'exit'];
    if (final) allowed.push('type');
    else {
      allowed.push('on', 'always');
      if (compound) allowed.push('states', ...(parallel ? ['regions', 'type'] : ['initial']));
      allowed.push('invoke', 'after', ...(compound ? ['onDone'] : []));
    }
    members(raw, path, allowed);
    const child = compound ? children(raw, path, id) : null;
    const alias = raw.id === undefined ? null : name(raw.id, `${path}/id`);
    const tags = raw.tags === undefined ? [] : distinct(raw.tags, `${path}/tags`);
    for (const [i, tag] of tags.entries()) name(tag, `${path}/tags/${i}`);
    const node: Node = { id, parent, initial: child, alias, final, tags, invoke: null };
    if (parallel) {
      const regions = distinct(raw.regions, `${path}/regions`, true);
      const states = record(raw.states, `${path}/states`);
      if (Object.keys(states).length !== regions.length || regions.some(key => !Object.hasOwn(states, key))) {
        fail('reference', `${path}/regions`, 'List each region exactly once');
      }
      node.regions = regions.map(key => `${id}.${key}`);
    }
    let invoke: Raw | null = null;
    if (raw.invoke !== undefined) {
      const at = `${path}/invoke`;
      invoke = record(raw.invoke, at);
      if (Object.hasOwn(invoke, 'child')) {
        node.child = readChild(invoke, at, scopes, slots, false);
      } else {
        if (compound) fail('shape', at, 'Workers require an ordinary leaf');
        const keys = ['id', 'src', 'input', 'onDone', 'onError'];
        members(invoke, at, keys, keys);
        const src = workerKey(invoke.src, `${at}/src`);
        const { request } = worker(bindings, src, `${at}/src`);
        node.invoke = {
          id: name(invoke.id, `${at}/id`), src,
          input: fields(invoke.input, `${at}/input`, request, 'request', scopes),
        };
      }
    }
    entries.push({ ...source, node, invoke });
  }
  // A depth-first traversal isn't path order: e.g. a-b sorts before a.child.
  entries.sort((a, b) => compare(a.id, b.id));
  return { initial, entries };
}

function resolve(target: unknown, node: Node, path: string, symbols: Symbols): string {
  if (typeof target !== 'string') fail('reference', path, 'Expected a target');
  const relative = node.parent ? `${node.parent}.${target}` : target;
  const id = target.startsWith('#') ? symbols.aliases.get(target.slice(1)) : relative;
  if (!id || !symbols.nodes.has(id)) fail('reference', path, `Unknown target ${target}`);
  return id;
}

type Group = { node: Node; trigger: Transition['trigger']; event: string | null; scopes: Scopes };

function branch(value: unknown, path: string, group: Group, index: number, symbols: Symbols): Transition {
  const { node, trigger, event, scopes } = group;
  const raw = record(value, path);
  const keys = [...actionKeys, 'history'];
  if (trigger === 'after') keys.push('delay');
  members(raw, path, ['guard', 'deny', 'target', ...keys]);
  if (completion(trigger)) {
    if (raw.guard !== undefined) fail('shape', `${path}/guard`, 'Completion must be unguarded');
    if (raw.target === undefined) fail('shape', `${path}/target`, 'Completion must have a target');
  }
  const deny = raw.deny !== undefined;
  if (deny) {
    if (raw.deny !== true || trigger !== 'on') fail('shape', `${path}/deny`, 'Only events can use deny:true');
    for (const key of ['target', ...keys]) {
      if (raw[key] !== undefined) fail('shape', `${path}/${key}`, 'A denial cannot have actions or a target');
    }
  } else if (raw.target === undefined && !actionKeys.some(key => raw[key] !== undefined)) {
    fail('shape', path, 'Expected a target or action');
  }
  const edge: Transition = {
    id: `${node.id}:${trigger}${event === null ? '' : `:${event}`}:${index}`,
    source: node.id, trigger, event, deny, ...actions(raw, path, scopes, symbols.events, symbols.slots),
    guard: raw.guard === undefined ? null : guard(raw.guard, `${path}/guard`, scopes, symbols.nodes),
    target: raw.target === undefined ? null : resolve(raw.target, node, `${path}/target`, symbols),
  };
  if (raw.history !== undefined) {
    const target = edge.target && symbols.nodes.get(edge.target);
    if (!target || (!target.initial && !target.regions) || (raw.history !== 'shallow' && raw.history !== 'deep')) {
      fail('shape', `${path}/history`, 'Expected deep or shallow history on a composite target');
    }
    edge.history = raw.history;
  }
  if (trigger === 'after') {
    if (typeof raw.delay !== 'number' || raw.delay <= 0 || !Number.isSafeInteger(raw.delay)) {
      fail('type', `${path}/delay`, 'Expected a positive delay');
    }
    edge.delay = raw.delay;
  }
  return edge;
}

function completion(trigger: Transition['trigger']) {
  return trigger === 'onDone' || trigger === 'onError' || trigger === 'childDone' || trigger === 'complete';
}

function transitions(entry: Entry, symbols: Symbols, pointers: Map<string, string>): Transition[] {
  const { node, raw, path, invoke } = entry;
  const { scopes, events } = symbols;
  const edges: Transition[] = [];
  function append(value: unknown, at: string, group: Group) {
    if (Array.isArray(value) && completion(group.trigger)) {
      fail('shape', at, 'Expected one completion branch');
    }
    const branches = alternatives(value, at, (item, location, index) => {
      const next = branch(item, location, group, index, symbols);
      if (group.trigger !== 'after' && next.guard === null && Array.isArray(value) && index < value.length - 1) {
        fail('shape', location, 'An unguarded branch must be last');
      }
      pointers.set(next.id, location);
      return next;
    });
    for (const next of branches) edges.push(next);
  }
  if (raw.on !== undefined) {
    const on = record(raw.on, `${path}/on`);
    checked(Object.keys(on).sort(), event => {
      const at = pointer(`${path}/on`, event);
      const schema = eventScope(events, event, at);
      append(on[event], at, { node, trigger: 'on', event, scopes: { ...scopes, event: schema } });
    });
  }
  if (raw.always !== undefined) append(raw.always, `${path}/always`, { node, trigger: 'always', event: null, scopes });
  if (invoke && node.invoke) {
    const { result, error } = symbols.invocations.get(node.invoke.id)!;
    append(invoke.onDone, `${path}/invoke/onDone`, { node, trigger: 'onDone', event: null, scopes: { ...scopes, result } });
    append(invoke.onError, `${path}/invoke/onError`, { node, trigger: 'onError', event: null, scopes: { ...scopes, error } });
  }
  for (const key of ['entry', 'exit'] as const) {
    if (raw[key] === undefined) continue;
    const at = `${path}/${key}`;
    const data = record(raw[key], at);
    members(data, at, actionKeys);
    if (!Object.keys(data).length) fail('shape', at, 'Expected at least one action');
    node[key] = actions(data, at, scopes, events, symbols.slots);
  }
  if (invoke && node.child && invoke.onDone !== undefined) {
    append(invoke.onDone, `${path}/invoke/onDone`, { node, trigger: 'childDone', event: null, scopes });
  }
  if (raw.onDone !== undefined) append(raw.onDone, `${path}/onDone`, { node, trigger: 'complete', event: null, scopes });
  if (raw.after !== undefined) {
    const at = `${path}/after`;
    append(list(raw.after, at, true), at, { node, trigger: 'after', event: null, scopes });
  }
  return edges;
}

export function graph(machine: Raw, bindings: Bindings, scopes: Scopes, events: Record<string, Schema>, relations: Relations) {
  const slots = { ...relations, invoked: new Set<string>() };
  const { initial, entries } = tree(machine, bindings, scopes, slots);
  const pointers = new Map<string, string>();
  const aliases = new Map<string, string>();
  const invocations = new Map<string, Worker>();
  checked(entries, ({ node, path }) => {
    pointers.set(node.id, path);
    if (node.alias !== null) {
      if (aliases.has(node.alias)) fail('duplicate', `${path}/id`, 'Duplicate alias');
      aliases.set(node.alias, node.id);
    }
    if (node.invoke) {
      if (invocations.has(node.invoke.id)) fail('duplicate', `${path}/invoke/id`, 'Duplicate invocation');
      invocations.set(node.invoke.id, bindings.workers[node.invoke.src]);
    }
  });
  const nodes = entries.map(entry => entry.node);
  const byId = new Map(nodes.map(node => [node.id, node]));
  const symbols = { nodes: byId, aliases, invocations, events, scopes, slots };
  const edges = checked(entries, entry => transitions(entry, symbols, pointers)).flat();
  checkParallel(byId, edges, pointers, events);
  const quiescent = analyze(byId, edges, pointers);
  // A spawned child can survive a transition to an otherwise idle leaf.
  if (relations.parent || nodes.some(n => n.entry?.spawn || n.exit?.spawn) || edges.some(e => e.spawn)) {
    quiescent.clear();
  }
  return { initial, graph: { nodes, transitions: edges }, sourceMap: Object.fromEntries(pointers), invocations, quiescent };
}

// In path order the parent has already inherited its nearest always. A guarded first
// alternative shadows the parent for this analysis even when the guard is a literal.
function analyze(byId: Map<string, Node>, edges: Transition[], pointers: Map<string, string>): Set<string> {
  const nearest = new Map<string, Transition>();
  for (const edge of edges) {
    if (edge.trigger === 'always' && !nearest.has(edge.source)) nearest.set(edge.source, edge);
  }
  const busy = new Set(edges.filter(edge => edge.trigger === 'after').map(edge => edge.source));
  const forced = new Map<string, { to: string; id: string }>();
  const quiescent = new Set<string>();
  for (const node of byId.values()) {
    const edge = nearest.get(node.id) ?? (node.parent && nearest.get(node.parent));
    if (edge) nearest.set(node.id, edge);
    if (node.regions || node.child || node.invoke || (node.parent && busy.has(node.parent))) busy.add(node.id);
    if ((node.final && !node.parent) || node.initial || node.regions) continue;
    if (!edge && !node.final && !busy.has(node.id)) quiescent.add(node.id);
    if (!edge || edge.guard !== null || edge.history) continue;
    let target = edge.target ? byId.get(edge.target)! : node;
    while (target.initial) target = byId.get(target.initial)!;
    forced.set(node.id, { to: target.id, id: edge.id });
  }

  // At most one forced edge per leaf. Only the repeated suffix is a cycle, not its incoming tail.
  const visited = new Set<string>();
  let smallest: string | undefined;
  for (const start of forced.keys()) {
    const trail = new Set<string>();
    let cursor = start;
    while (forced.has(cursor) && !visited.has(cursor)) {
      visited.add(cursor);
      trail.add(cursor);
      cursor = forced.get(cursor)!.to;
    }
    if (!trail.has(cursor)) continue;
    const first = cursor;
    do {
      const { to, id } = forced.get(cursor)!;
      if (!smallest || id < smallest) smallest = id;
      cursor = to;
    } while (cursor !== first);
  }
  if (smallest) fail('cycle', pointers.get(smallest)!, 'Forced eventless cycle');
  return quiescent;
}
