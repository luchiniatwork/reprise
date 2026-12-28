import type { Definition, Guard } from '../contract.ts';
import {
  Invalid, canonical, checked, compare, fail, list, members, name, record, version, type Raw,
} from '../compiler/data.ts';
import { fingerprint } from '../compiler/definition.ts';
import { guard } from '../compiler/expressions.ts';
import { SEMANTICS, type PropertyCompilation } from './contract.ts';

function readProperties(definition: Definition, companion: unknown) {
  const document = record(companion, '');
  members(document, '', ['machine', 'properties'], ['machine', 'properties']);
  const machine = record(document.machine, '/machine');
  members(machine, '/machine', ['id', 'version'], ['id', 'version']);
  if (name(machine.id, '/machine/id') !== definition.id) fail('reference', '/machine/id', 'Wrong machine ID');
  if (version(machine.version, '/machine/version') !== definition.version) {
    fail('reference', '/machine/version', 'Wrong machine version');
  }

  const scopes = { input: definition.input, context: definition.contextSchema };
  const nodes = new Map(definition.graph.nodes.map(node => [node.id, node]));
  const facts = new Set<string>();
  // Lower history leaves on the detached copy only. A colon cannot occur in a node path.
  // Validate authored stateIn against real nodes only, never against these private keys.
  function condition(value: unknown, path: string): Guard {
    const pending = [{ value, path }];
    while (pending.length) {
      const item = pending.pop()!;
      if (typeof item.value === 'boolean') continue;
      const raw = record(item.value, item.path, 'type');
      const keys = Object.keys(raw);
      if (keys.length !== 1) {
        members(raw, item.path, ['and', 'or', 'not', 'stateIn', 'eq', 'gte', 'previouslyIn', 'previouslyAccepted']);
        fail('shape', item.path, 'Expected exactly one condition operator');
      }
      const op = keys[0];
      const argument = raw[op];
      const at = `${item.path}/${op}`;
      if (op === 'not') {
        pending.push({ value: argument, path: at });
      } else if (op === 'and' || op === 'or') {
        const terms = list(argument, at, true);
        for (let i = terms.length - 1; i >= 0; i--) pending.push({ value: terms[i], path: `${at}/${i}` });
      } else if (op === 'previouslyIn' || op === 'previouslyAccepted') {
        if (op === 'previouslyIn') {
          if (typeof argument !== 'string' || !nodes.has(argument)) fail('reference', at, 'Expected an absolute state path');
        } else if (typeof argument !== 'string' || !Object.hasOwn(definition.public.events, argument)) {
          fail('reference', at, 'Expected a declared root event type');
        }
        const key = `${op}:${argument}`;
        facts.add(key);
        const leaf = item.value as Raw;
        delete leaf[op];
        leaf.stateIn = key;
      } else {
        guard(raw, item.path, scopes, nodes, true);
      }
    }
    return value as Guard;
  }

  const ids = new Set<string>();
  const properties = checked(list(document.properties, '/properties', true), (value, index) => {
    const path = `/properties/${index}`;
    const raw = record(value, path);
    members(raw, path, ['id', 'when', 'assert'], ['id', 'when', 'assert']);
    const id = name(raw.id, `${path}/id`);
    if (ids.has(id)) fail('duplicate', `${path}/id`, `Duplicate property ${id}`);
    ids.add(id);
    return { id, when: condition(raw.when, `${path}/when`), assert: condition(raw.assert, `${path}/assert`) };
  });
  return { properties, facts: [...facts].sort() };
}

export async function compileProperties(definition: Definition, companion: unknown): Promise<PropertyCompilation> {
  try {
    const data = JSON.parse(canonical(companion));
    const authored = canonical({ semantics: SEMANTICS, companion: data });
    const rules = readProperties(definition, data);
    const { id, version, profile, fingerprint: pinned } = definition;
    const sourceMap = { ...definition.sourceMap };
    const [artifactDigest, propertiesDigest] = await Promise.all([
      fingerprint(canonical(definition)), fingerprint(authored),
    ]);
    const identity = { machine: { id, version }, profile, fingerprint: pinned, artifactDigest,
      semantics: SEMANTICS, propertiesDigest } as const;
    return { ok: true, program: { ...rules, identity, sourceMap } };
  } catch (error) {
    if (!(error instanceof Invalid)) throw error;
    return { ok: false, diagnostics: error.diagnostics.sort((a, b) => compare(a.path, b.path) || compare(a.code, b.code)) };
  }
}
