import { canonical } from '../compiler/data.ts';
import type { Accepted, Decision, Definition, Entry, Search } from './contract.ts';
import { decide, keys, requireData } from './decision.ts';

type Edge = { from: number; sample: number; to: number | null; decision: Decision };
type Node<T> = { depth: number; decision: Accepted; data: T };
type Traversal<T> = {
  timeline: string;
  position: number;
  initial: T;
  key(data: T): string;
  attempt?(before: T, previous: Accepted, entry: Entry, sample: number): void;
  accept(before: T, entry: Entry, sample: number): T;
  edge?(edge: Edge): void;
};

// Nothing in the language observes revision. Retain everything else, including
// allocation counters and time. See specs/runtime.md for the overflow caveat.
function stateKey({ snapshot }: Accepted, facts: string) {
  const { revision: _, ...state } = snapshot;
  return canonical([state, facts]);
}

function validate(search: Search) {
  requireData(keys(search, 'samples', 'maxDepth', 'maxStates', 'maxSteps'), 'Missing or unsupported search option');
  const { samples, maxDepth, maxStates, maxSteps } = search;
  requireData(Array.isArray(samples) && samples.every(sample => keys(sample, 'recorded') || keys(sample, 'recorded', 'worker')),
    'Supply hypothetical samples without a timeline');
  requireData([maxDepth, maxStates, maxSteps].every(n => Number.isSafeInteger(n) && n >= 0) && maxStates > 0,
    'Invalid exploration bounds');
}

// Internal traversal only. Public options contain data, never callbacks.
export function walk<T>(definition: Definition, start: Accepted | null, search: Search, track: Traversal<T>) {
  validate(search);
  const { samples, maxDepth, maxStates, maxSteps } = search;
  const nodes: Node<T>[] = [];
  const seen = new Map<string, number>();
  const limits: ('maxDepth' | 'maxStates' | 'maxSteps')[] = [];
  const outcomes: Partial<Record<Decision['outcome'], number>> = {};
  let steps = 0, depth = 0;
  if (start) {
    nodes.push({ depth: 0, decision: start, data: track.initial });
    seen.set(stateKey(start, track.key(track.initial)), 0);
  }

  // nodes doubles as the FIFO. Only the first path to each node is expanded.
  searchLoop: for (let from = 0; from < nodes.length; from++) {
    const node = nodes[from];
    if (node.depth === maxDepth) {
      if (samples.length) limits.push('maxDepth');
      break;
    }
    for (const [sample, data] of samples.entries()) {
      if (steps === maxSteps) {
        limits.push('maxSteps');
        break searchLoop;
      }
      const cause = { timeline: track.timeline, ...data };
      const entry = decide(definition, node.decision, track.timeline, track.position + node.depth + 1, cause);
      const { decision } = entry;
      steps++;
      outcomes[decision.outcome] = (outcomes[decision.outcome] ?? 0) + 1;
      track.attempt?.(node.data, node.decision, entry, sample);
      let to: number | null = null;
      if (decision.outcome === 'accepted') {
        // This observation counts even on a duplicate or the first over-budget edge.
        depth = node.depth + 1;
        const next = track.accept(node.data, entry, sample);
        const key = stateKey(decision, track.key(next));
        to = seen.get(key) ?? null;
        if (to === null) {
          if (nodes.length === maxStates) limits.push('maxStates');
          else {
            to = nodes.length;
            seen.set(key, to);
            nodes.push({ depth, decision, data: next });
          }
        }
      }
      track.edge?.({ from, sample, to, decision });
      if (limits.length) break searchLoop;
    }
  }
  return { nodes, limits, steps, depth, outcomes };
}

export function explore(definition: Definition, start: Accepted, search: Search): {
  samples: Search['samples']; nodes: { path: number[]; decision: Accepted }[]; edges: Edge[]; limits: string[];
} {
  const edges: Edge[] = [];
  const { nodes, limits } = walk<number[]>(definition, start, search, {
    timeline: 'hypothetical', position: 0, initial: [], key: () => '',
    accept: (path, _, sample) => [...path, sample],
    edge: edge => edges.push(edge),
  });
  return { samples: search.samples, nodes: nodes.map(({ data: path, decision }) => ({ path, decision })), edges, limits };
}
