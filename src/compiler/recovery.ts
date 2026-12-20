import type { Bindings, Policy, Recovery, Worker } from '../contract.ts';
import { checked, distinct, fail, members, pointer, readMap, record, worker, workerKey } from './data.ts';
import { fields } from './expressions.ts';

const root = '/machine/recovery';
const policiesPath = `${root}/policies`;

function text(value: unknown, path: string): string {
  if (typeof value !== 'string' || !value.length) fail('shape', path, 'Expected a nonempty string');
  return value;
}

function policy(value: unknown, path: string, forward: Worker, bindings: Bindings): Policy {
  const raw = record(value, path);
  const mode = raw.mode;
  if (mode === 'boundary') {
    members(raw, path, ['mode', 'reason'], ['reason'], 'policy');
    return { mode, reason: text(raw.reason, `${path}/reason`) };
  }
  if (mode !== 'compensate' && mode !== 'remedy') fail('policy', `${path}/mode`, 'Unknown recovery mode');
  const required = mode === 'remedy' ? ['with', 'input', 'residual'] : ['with', 'input'];
  members(raw, path, ['mode', 'after', ...required], required, 'policy');
  const key = workerKey(raw.with, `${path}/with`);
  const remedy = worker(bindings, key, `${path}/with`);
  const scopes = { request: forward.request, receipt: forward.receipt };
  const input = fields(raw.input, `${path}/input`, remedy.request, 'request', scopes);
  const after = raw.after === undefined ? {} : { after: distinct(raw.after, `${path}/after`) };
  const common = { with: key, input, ...after };
  return mode === 'remedy' ? { mode, ...common, residual: text(raw.residual, `${path}/residual`) } : { mode, ...common };
}

// A blocked policy need not itself be in a cycle. Test reachability back to the
// candidate only on the error path, in ascending ID order.
function cycle(pending: Map<string, string[]>): never {
  for (const [id, prerequisites] of pending) {
    const stack = [...prerequisites];
    const visited = new Set<string>();
    while (stack.length) {
      const current = stack.pop()!;
      if (current === id) fail('dependency', `${policiesPath}/${id}/after`, 'Cyclic prerequisites');
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of pending.get(current) ?? []) stack.push(next);
    }
  }
  throw new Error('Blocked dependency graph without a cycle');
}

function order(policies: Recovery['policies']): string[] {
  const pending = new Map<string, string[]>();
  for (const id of Object.keys(policies).sort()) {
    const policy = policies[id];
    if (policy.mode !== 'boundary') pending.set(id, policy.after ?? []);
  }
  for (const [id, prerequisites] of pending) {
    checked(prerequisites, (other, i) => {
      if (other === id || !pending.has(other)) {
        fail('dependency', `${policiesPath}/${id}/after/${i}`, 'Expected a different non-boundary policy');
      }
    });
  }
  const result: string[] = [];
  while (pending.size) {
    let ready: string | undefined;
    for (const [id, prerequisites] of pending) {
      if (prerequisites.every(other => !pending.has(other))) {
        ready = id;
        break;
      }
    }
    if (!ready) cycle(pending);
    result.push(ready);
    pending.delete(ready);
  }
  return result;
}

export function recovery(value: unknown, bindings: Bindings, invocations: Map<string, Worker>, quiescent: Set<string>): Recovery {
  const raw = record(value, root);
  members(raw, root, ['policies', 'landing']);
  const declared = record(raw.policies === undefined ? {} : raw.policies, policiesPath);
  checked([...new Set([...invocations.keys(), ...Object.keys(declared)])], id => {
    if (!invocations.has(id) || !Object.hasOwn(declared, id)) {
      fail('policy', pointer(policiesPath, id), 'Expected exactly one policy per invocation');
    }
  });
  const policies = readMap(declared, policiesPath, (id, value, at) => policy(value, at, invocations.get(id)!, bindings));
  const landing = readMap(raw.landing === undefined ? {} : raw.landing, `${root}/landing`, (key, value, path) => {
    if (!quiescent.has(key)) fail('landing', path, 'Expected a quiescent target leaf');
    const rule = record(value, path);
    members(rule, path, ['from', 'restore'], ['from', 'restore']);
    if (rule.restore !== 'checkpoint') fail('landing', `${path}/restore`, 'Expected checkpoint');
    const from = distinct(rule.from, `${path}/from`, true);
    checked(from, (source, i) => {
      if (!quiescent.has(source)) fail('landing', `${path}/from/${i}`, 'Expected a quiescent source leaf');
    });
    return { from, restore: 'checkpoint' as const };
  });
  return { policies, landing, order: order(policies) };
}
