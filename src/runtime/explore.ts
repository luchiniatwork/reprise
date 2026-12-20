import { canonical } from '../compiler/data.ts';
import type { Accepted, Decision, Definition, Search } from './contract.ts';
import { decide, keys, requireData } from './decision.ts';

type Node = { path: number[]; decision: Accepted };
type Edge = { from: number; sample: number; to: number | null; decision: Decision };

// Nothing in the language observes revision. Retain everything else, including
// allocation counters and time. See specs/runtime.md for the overflow caveat.
function stateKey({ snapshot }: Accepted) {
  const { revision: _, ...state } = snapshot;
  return canonical(state);
}

export function explore(definition: Definition, start: Accepted, search: Search) {
  requireData(keys(search, 'samples', 'maxDepth', 'maxStates', 'maxSteps'), 'Missing or unsupported search option');
  const { samples, maxDepth, maxStates, maxSteps } = search;
  requireData(Array.isArray(samples) && samples.every(sample => keys(sample, 'recorded') || keys(sample, 'recorded', 'worker')),
    'Supply hypothetical samples without a timeline');
  requireData([maxDepth, maxStates, maxSteps].every(n => Number.isSafeInteger(n) && n >= 0) && maxStates > 0,
    'Invalid exploration bounds');
  const nodes: Node[] = [{ path: [], decision: start }];
  const edges: Edge[] = [];
  const seen = new Map([[stateKey(start), 0]]);
  const limits: string[] = [];

  // nodes doubles as the FIFO. Keep all attempted edges, even alternate orders
  // converging on a known node; only the first path to each node is expanded.
  searchLoop: for (let from = 0; from < nodes.length; from++) {
    const { decision, path } = nodes[from];
    if (path.length === maxDepth) {
      if (samples.length) limits.push('maxDepth');
      break;
    }
    for (const [sample, data] of samples.entries()) {
      if (edges.length === maxSteps) {
        limits.push('maxSteps');
        break searchLoop;
      }
      const cause = { timeline: 'hypothetical', ...data };
      const result = decide(definition, decision, cause.timeline, path.length + 1, cause).decision;
      const edge: Edge = { from, sample, to: null, decision: result };
      edges.push(edge);
      if (result.outcome !== 'accepted') continue;
      const key = stateKey(result);
      const known = seen.get(key);
      if (known !== undefined) edge.to = known;
      else {
        if (nodes.length === maxStates) {
          limits.push('maxStates');
          break searchLoop;
        }
        edge.to = nodes.length;
        seen.set(key, edge.to);
        nodes.push({ path: [...path, sample], decision: result });
      }
    }
  }
  return { samples, nodes, edges, limits };
}
