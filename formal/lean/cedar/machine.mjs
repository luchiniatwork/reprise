// Trusted build step only. No expression parsing, rewriting or evaluation on replay.
import { canonical, fail, Invalid, pointer } from '../../../src/compiler/data.ts';
import { withLean } from '../../../src/lean.ts';
import { cedar, parser } from './author.mjs';

function expression(value, path) {
  if (!value || !Object.hasOwn(value, 'cedar')) return;
  for (const key of ['parser', 'est']) {
    if (Object.hasOwn(value, key)) fail('unsupported', `${path}/${key}`, 'Generated field in authoring source');
  }
  value.est = cedar(value.cedar, `${path}/cedar`);
  value.parser = parser;
}

function entries(map, path, visit) {
  if (map && typeof map === 'object') {
    for (const key of Object.keys(map).sort()) visit(map[key], pointer(path, key));
  }
}

function oneOrMany(value, path, visit) {
  if (Array.isArray(value)) value.forEach((item, i) => visit(item, `${path}/${i}`));
  else if (value != null) visit(value, path);
}

function actions(action, path) {
  if (!action) return;
  expression(action.guard, `${path}/guard`);
  oneOrMany(action.assign, `${path}/assign`, (patch, loc) => entries(patch, loc, expression));
  if (Array.isArray(action.mutate)) action.mutate.forEach((op, i) => {
    if (op?.op === 'set' || op?.op === 'insert') expression(op.value, `${path}/mutate/${i}/value`);
  });
}

// Walk only grammar positions. In particular, a catalog record, a literal,
// or a Cedar record can contain fields named cedar, guard, bind or states.
function state(node, path) {
  if (!node) return;
  entries(node.states, `${path}/states`, state);
  entries(node.on, `${path}/on`, (group, loc) => oneOrMany(group, loc, actions));
  for (const key of ['always', 'after', 'onDone', 'entry', 'exit']) oneOrMany(node[key], `${path}/${key}`, actions);
  for (const key of ['onDone', 'onError']) oneOrMany(node.invoke?.[key], `${path}/invoke/${key}`, actions);
}

function lower(machine, path) {
  if (!machine) return;
  entries(machine.children, `${path}/children`, lower);
  entries(machine.selectors, `${path}/selectors`, (stage, loc) => expression(stage?.body, `${loc}/body`));
  entries(machine.states, `${path}/states`, state);
}

/** Pass the ordinary native client. Publish nothing until Lean has checked every use. */
export async function author(kernel, source, bindings) {
  try {
    const input = bindings === undefined ? { machine: source } : { machine: source, bindings };
    const copy = JSON.parse(canonical(input));
    lower(copy.machine, '/machine');
    const result = await kernel.compile(copy.machine, copy.bindings);
    return result.ok ? { ...result, machine: copy.machine } : result;
  } catch (error) {
    if (error instanceof Invalid) return { ok: false, diagnostics: error.diagnostics };
    throw error;
  }
}

// As in the inspector, check the JSON tokens that JSON.parse would discard or
// round. This scan never tokenizes the contents of a Cedar string.
async function read(path) {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(await Bun.file(path).arrayBuffer());
  const value = JSON.parse(text);
  const levels = [];
  for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"\s*:?|[{}[\]]|-?\d[\d.eE+-]*/g)) {
    if (token === '{' || token === '[') levels.push(new Set());
    else if (token === '}' || token === ']') levels.pop();
    else if (token.endsWith(':')) {
      const key = JSON.parse(token.slice(0, -1));
      if (levels.at(-1).has(key)) throw new Error(`Duplicate JSON key: ${key}`);
      levels.at(-1).add(key);
    } else if (token[0] !== '"' && !/^-?\d+$/.test(token)) throw new Error('Expected an integer literal');
  }
  return value;
}

if (import.meta.main) {
  const args = Bun.argv.slice(2);
  const check = args[0] === '--check';
  if (check) args.shift();
  const source = args.shift();
  const artifact = check ? args.shift() : undefined;
  if (!source || (check && !artifact) || args.length > 1) {
    throw new Error('Usage: bun machine.mjs [--check] SOURCE [ARTIFACT for --check] [BINDINGS]');
  }
  const input = await read(source);
  const bindings = args.length ? await read(args[0]) : undefined;
  const result = await withLean(kernel => author(kernel, input, bindings));
  if (!result.ok) {
    console.error(JSON.stringify(result.diagnostics));
    process.exitCode = 1;
  } else if (check) {
    if (canonical(await read(artifact)) !== canonical(result.machine)) throw new Error('Cedar machine differs from source');
    console.log(result.definition.fingerprint);
  } else console.log(canonical(result.machine));
}
