import type { Definition as Single, PublicEvent } from '../contract.ts';
import type { Actor, Definition, Edge, Projection, State, Trace } from '../extended-contract.ts';
import { evaluate, passes } from './evaluate.ts';

export type Machine = Definition | Single;
export const within = (root: string, path: string) => root === path || path.startsWith(`${root}.`);

function descriptors(type: string): string[] {
  const keys = [`on:${type}`];
  for (let i = type.lastIndexOf('.'); i > 0; i = type.lastIndexOf('.', i - 1)) {
    keys.push(`on:${type.slice(0, i)}.*`);
  }
  keys.push('on:*');
  return keys;
}

// Derived per call, never serialized. DFS rank orders siblings, not object keys or aliases.
export class Chart {
  readonly nodes = new Map<string, State>();
  readonly groups = new Map<string, Edge[]>();
  private readonly rank = new Map<string, number>();
  private readonly depth = new Map<string, number>();

  constructor(readonly definition: Machine) {
    const children = new Map<string | null, string[]>();
    for (const node of definition.graph.nodes) {
      this.nodes.set(node.id, node);
      const list = children.get(node.parent) ?? [];
      list.push(node.id);
      children.set(node.parent, list);
      this.depth.set(node.id, node.parent ? this.depth.get(node.parent)! + 1 : 1);
    }
    const pending = children.get(null)!.reverse();
    while (pending.length) {
      const id = pending.pop()!;
      this.rank.set(id, this.rank.size);
      const next = this.nodes.get(id)!.regions ?? children.get(id) ?? [];
      for (let i = next.length - 1; i >= 0; i--) pending.push(next[i]);
    }
    for (const edge of definition.graph.transitions) {
      const key = `${edge.source}:${edge.trigger}` + (edge.event === null ? '' : `:${edge.event}`);
      const group = this.groups.get(key) ?? [];
      group.push(edge);
      this.groups.set(key, group);
    }
  }

  order(ids: Iterable<string>, deepest = false) {
    return [...ids].sort((a, b) => this.compare(a, b, deepest));
  }

  private compare(a: string, b: string, deepest: boolean) {
    return (this.depth.get(a)! - this.depth.get(b)!) * (deepest ? -1 : 1) || this.rank.get(a)! - this.rank.get(b)!;
  }

  private path(id: string) {
    const path: string[] = [];
    let current: string | null = id;
    while (current !== null) {
      path.push(current);
      current = this.nodes.get(current)!.parent;
    }
    return path.reverse();
  }

  active(leaves: string[]) {
    return this.order(new Set(leaves.flatMap(id => this.path(id))));
  }

  // Structural candidates, not a promise that guards pass for an unfinished payload.
  // An unconditional denial blocks less-specific descriptors and ancestor fallback.
  eventTypes(leaves: string[]) {
    return Object.keys(this.definition.public.events).filter(type => {
      const keys = descriptors(type);
      return leaves.some(leaf => {
        for (const id of this.path(leaf).reverse()) {
          for (const key of keys) {
            for (const edge of this.groups.get(`${id}:${key}`) ?? []) {
              if (!edge.deny) return true;
              if (edge.guard === null) return false;
            }
          }
        }
        return false;
      });
    });
  }

  project(actor: Actor, revision: number): Projection {
    const { id, version, publicView, public: contract } = this.definition;
    const { value, status, input, context } = actor;
    const paths = this.active(value);
    const tags = [...new Set(paths.flatMap(path => this.nodes.get(path)!.tags))].sort();
    const view = evaluate(publicView, contract.view, { input, context });
    return { machine: id, version, revision, status, value: [...value], paths, tags, view };
  }

  // First non-retained source and destination. With no target there is no exit set.
  private boundary(edge: Edge) {
    const from = this.path(edge.source);
    const to = this.path(edge.target!);
    let keep = 0;
    while (keep < from.length - 1 && keep < to.length - 1 && from[keep] === to[keep]) keep++;
    return { exit: from[keep], enter: to[keep] };
  }

  exiting(edges: Edge[], active: string[]) {
    const roots = edges.filter(edge => edge.target).map(edge => this.boundary(edge).exit);
    return this.order(active.filter(id => roots.some(root => within(root, id))), true);
  }

  // Retain unaffected regions. Walk each new subtree once, with explicit paths or
  // history overriding default descent. Other regions of a newly entered parallel default.
  leaves(actor: Actor, edges: Edge[], exited: Set<string>) {
    const leaves = actor.value.filter(id => !exited.has(id));
    if (!edges.length) this.descend(this.definition.initial, [], leaves);
    for (const edge of edges) {
      if (!edge.target) continue;
      const target = edge.target;
      let via = [target];
      if (edge.history && Object.hasOwn(actor.history, target)) {
        via = actor.history[target];
        if (edge.history === 'shallow') via = via.map(id => this.path(id)[this.depth.get(target)!]);
      }
      this.descend(this.boundary(edge).enter, via, leaves);
    }
    return leaves.sort((a, b) => this.rank.get(a)! - this.rank.get(b)!);
  }

  private descend(root: string, via: string[], leaves: string[]) {
    const route = new Map<string, string>();
    for (const id of via) {
      const path = this.path(id);
      for (let i = 1; i < path.length; i++) route.set(path[i - 1], path[i]);
    }
    const stack = [root];
    while (stack.length) {
      const node = this.nodes.get(stack.pop()!)!;
      if (node.regions) {
        for (const region of node.regions) stack.push(region);
      } else if (node.initial) stack.push(route.get(node.id) ?? node.initial);
      else leaves.push(node.id);
    }
  }

  completed(active: string[]) {
    const complete = new Set<string>();
    for (const id of this.order(active, true)) {
      const node = this.nodes.get(id)!;
      if (node.final && node.parent) complete.add(node.parent);
      if (node.regions?.every(region => complete.has(region))) complete.add(id);
    }
    return this.order(complete, true);
  }

  enabled(edge: Edge, actor: Actor, trace: Trace[], event?: PublicEvent, paths = this.active(actor.value)) {
    if (edge.guard === null) return true;
    const { input, context } = actor;
    const pass = passes(edge.guard, event ? { input, context, event } : { input, context }, paths);
    trace.push({ actor: actor.incarnation, kind: 'guard', transition: edge.id, pass });
    return pass;
  }

  select(actor: Actor, trace: Trace[], event?: PublicEvent) {
    const keys = event ? descriptors(event.type) : ['always'];
    const paths = this.active(actor.value);
    const visited = new Map<string, Edge | undefined>();
    const candidates: Edge[] = [];
    let denied = false;
    for (const leaf of actor.value) {
      for (const id of this.path(leaf).reverse()) {
        if (visited.has(id)) {
          if (visited.get(id)) break;
          continue;
        }
        let match: Edge | undefined;
        for (const key of keys) {
          const group = this.groups.get(`${id}:${key}`);
          match = group?.find(edge => this.enabled(edge, actor, trace, event, paths));
          if (match) break;
        }
        visited.set(id, match);
        if (!match) continue;
        if (match.deny) {
          denied = true;
          trace.push({ actor: actor.incarnation, kind: 'deny', transition: match.id });
        } else candidates.push(match);
        break;
      }
    }
    const exits: string[] = [];
    const edges = candidates.sort((a, b) => this.compare(a.source, b.source, true)).filter(edge => {
      if (!edge.target) return true;
      const { exit } = this.boundary(edge);
      if (exits.some(other => within(other, exit) || within(exit, other))) return false;
      exits.push(exit);
      return true;
    });
    return { edges, denied };
  }
}
