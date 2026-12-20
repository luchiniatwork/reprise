import { PROFILE, type Bindings, type Definition, type FieldType, type Schema } from '../contract.ts';
import { PROFILE as TREE, TREE_LIMIT, type Definition as Tree } from '../extended-contract.ts';
import {
  Invalid, canonical, checked, distinct, fail, isName, members, pointer, name, readMap,
  record, schema, version as readVersion,
} from './data.ts';
import { fields, reference } from './expressions.ts';
import { graph } from './graph.ts';
import { recovery } from './recovery.ts';

export async function fingerprint(json: string): Promise<string> {
  const bytes = new TextEncoder().encode(json);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const hex = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0'));
  return `sha256:${hex.join('')}`;
}

function declarations(machine: unknown, format: 'statechart/1' | 'statechart/2') {
  const raw = record(machine, '/machine');
  if (raw.format !== format) {
    fail(raw.format === undefined ? 'shape' : 'unsupported', '/machine/format', `Expected ${format}`);
  }
  const required = ['id', 'version', 'initial', 'states'];
  const optional = ['input', 'events', 'context', 'contextSchema', 'publicView', 'indexes', 'recovery'];
  if (format === 'statechart/2') optional.push('children');
  members(raw, '/machine', ['format', ...required, ...optional], required);
  const id = name(raw.id, '/machine/id');
  const version = readVersion(raw.version, '/machine/version');
  const {
    input: inputs = {}, events: declarations = {}, publicView: viewFields = {}, indexes: keys = [],
    recovery: rules = {},
  } = raw;
  const input = schema(inputs, '/machine/input');
  const events = readMap(declarations, '/machine/events', (event, value, at) => {
    if (!event.split('.').every(isName)) fail('shape', at, 'Expected a dotted event name');
    const payload = schema(value, at);
    if (Object.hasOwn(payload, 'type')) fail('shape', `${at}/type`, 'Reserved event envelope field');
    return payload;
  });
  if ((raw.context === undefined) !== (raw.contextSchema === undefined)) {
    const missing = raw.context === undefined ? 'context' : 'contextSchema';
    fail('shape', `/machine/${missing}`, 'Declare context and contextSchema together');
  }
  const contextSchema = raw.contextSchema === undefined ? {} : schema(raw.contextSchema, '/machine/contextSchema');
  const context = raw.context === undefined ? {} : fields(raw.context, '/machine/context', contextSchema, 'context', {});
  const scopes = { input, context: contextSchema };
  const view = new Map<string, FieldType>();
  const publicView = readMap(viewFields, '/machine/publicView', (key, value, at) => {
    name(key, at);
    if (typeof value !== 'string') fail('reference', at, 'Expected a field reference');
    view.set(key, reference(value, at, scopes));
    return value;
  });
  const indexes = distinct(keys, '/machine/indexes');
  checked(indexes, (key, i) => {
    if (!view.has(key)) fail('reference', `/machine/indexes/${i}`, 'Index must be a public field');
  });
  const contract = { machine: id, version, events, view: Object.fromEntries(view), indexes };
  return { raw, rules, scopes, contract, common: { id, version, input, context, contextSchema, publicView } };
}

type Relations = { children: Tree['children']; parent?: Record<string, Schema> };

function build(data: ReturnType<typeof declarations>, bindings: Bindings, relations?: Relations) {
  const { raw, scopes, contract, common, rules } = data;
  const { initial, graph: compiled, sourceMap, invocations, quiescent } =
    graph(raw, bindings, scopes, contract.events, relations);
  const paths = compiled.nodes.map(node => node.id);
  const tags = [...new Set(compiled.nodes.flatMap(node => node.tags))].sort();
  return {
    ...common, initial, bindings, public: { ...contract, paths, tags },
    graph: compiled, sourceMap, recovery: recovery(rules, bindings, invocations, quiescent),
  };
}

export function definition(machine: unknown, bindings: Bindings): Omit<Definition, 'fingerprint'> {
  const data = build(declarations(machine, 'statechart/1'), bindings);
  // Without relations graph() permits only v1 nodes, actions and triggers.
  return { ...data, profile: PROFILE, graph: data.graph as Definition['graph'] };
}

export async function treeDefinition(
  machine: unknown, bindings: Bindings, depth = 1, parent?: Relations['parent'],
): Promise<Tree> {
  if (depth > TREE_LIMIT) fail('shape', '/machine', 'Too many nested child definitions');
  const data = declarations(machine, 'statechart/2');
  const children: Tree['children'] = {};
  const sources = record(data.raw.children === undefined ? {} : data.raw.children, '/machine/children');
  for (const key of Object.keys(sources).sort()) {
    const path = pointer('/machine/children', key);
    name(key, path);
    try {
      children[key] = await treeDefinition(sources[key], bindings, depth + 1, data.contract.events);
    } catch (error) {
      if (!(error instanceof Invalid)) throw error;
      throw new Invalid(error.diagnostics.map(d => ({ ...d, path: path + d.path.slice('/machine'.length) })));
    }
  }
  const compiled = build(data, bindings, { children, parent });
  const json = canonical({ profile: TREE, machine, bindings });
  return { ...compiled, profile: TREE, children, fingerprint: await fingerprint(json) };
}
