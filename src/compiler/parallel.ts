import type { Schema } from '../contract.ts';
import type { Actions, Edge, State } from '../extended-contract.ts';
import { fail } from './data.ts';

const within = (root: string, id: string) => root === id || id.startsWith(`${root}.`);

type Writer = { region: string | null; path: string; edge?: Edge };

function matches(descriptor: string, event: string) {
  return descriptor === event || descriptor === '*' ||
    (descriptor.endsWith('.*') && event.startsWith(descriptor.slice(0, -1)));
}

// Shared ancestors can be selected via an unhandled sibling. Two targeted
// candidates cannot coexist if either exits the enclosing parallel itself.
function concurrent(a: Writer, b: Writer, events: string[]) {
  if (a.region === b.region) return false;
  if (!a.edge || !b.edge) return true; // conservative for entry/exit effects
  if (a.edge.trigger !== b.edge.trigger) return false;
  if (a.edge.target && b.edge.target &&
      (!a.region || !within(a.region, a.edge.target) || !b.region || !within(b.region, b.edge.target))) return false;
  return a.edge.trigger === 'always' || events.some(event =>
    matches(a.edge!.event!, event) && matches(b.edge!.event!, event));
}

export function checkParallel(
  nodes: Map<string, State>, edges: Edge[], pointers: Map<string, string>, events: Record<string, Schema>,
) {
  const names = Object.keys(events);
  for (const { regions, id } of nodes.values()) {
    if (!regions) continue;
    for (const region of regions) {
      const node = nodes.get(region)!;
      if (!node.initial && !node.regions) fail('shape', pointers.get(region)!, 'Expected a composite region');
    }
    const regionOf = (node: string) => regions.find(region => within(region, node));
    const writers = new Map<string, Writer[]>();
    function add(actions: Actions, writer: Writer) {
      const keys = new Set(actions.assign.flatMap(map => Object.keys(map)));
      if (actions.spawn) keys.add(`slot:${actions.spawn.child}`);
      if (actions.stop) keys.add(`slot:${actions.stop}`);
      for (const key of keys) {
        const previous = writers.get(key) ?? [];
        if (previous.some(other => concurrent(other, writer, names))) {
          fail('shape', writer.path, `Ambiguous parallel write to ${key} under ${id}`);
        }
        previous.push(writer);
        writers.set(key, previous);
      }
    }
    for (const node of nodes.values()) {
      const region = regionOf(node.id);
      if (!region) continue;
      for (const key of ['entry', 'exit'] as const) {
        if (node[key]) add(node[key], { region, path: `${pointers.get(node.id)}/${key}` });
      }
    }
    for (const edge of edges) {
      const region = regionOf(edge.source);
      const path = pointers.get(edge.id)!;
      if (region && edge.target && within(id, edge.target) && edge.target !== id && !within(region, edge.target)) {
        fail('reference', `${path}/target`, 'Cannot jump between parallel regions');
      }
      if (edge.trigger !== 'on' && edge.trigger !== 'always') continue;
      if (region || (regions.length > 1 && within(edge.source, id))) add(edge, { region: region ?? null, path, edge });
    }
  }
}
