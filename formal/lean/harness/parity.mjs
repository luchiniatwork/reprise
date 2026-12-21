import { compile } from '../../../src/compiler.ts';
import { initialize, step } from '../../../src/core.ts';
import schema from '../../../specs/case.schema.json';
import { readCases, readSource } from '../../../tests/case-files.mjs';

const pointerPattern = new RegExp(schema.$defs.pointer.pattern);
const object = value => value !== null && typeof value === 'object';
const json = value => JSON.parse(JSON.stringify(value));

function reverseKeys(value) {
  if (Array.isArray(value)) return value.map(reverseKeys);
  if (!object(value)) return value;
  return Object.fromEntries(Object.entries(value).reverse().map(([key, item]) => [key, reverseKeys(item)]));
}

// Compare JSON, not serialization order, and stop at the first divergent member.
function compare(actual, expected, where, pointer = '') {
  if (actual === expected) return;
  if (!object(actual) || !object(expected) || Array.isArray(actual) !== Array.isArray(expected)) {
    throw new Error(`${where} at ${JSON.stringify(pointer)}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
  for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
    const path = `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
    if (!Object.hasOwn(actual, key)) throw new Error(`${where}: missing ${JSON.stringify(path)}`);
    if (!Object.hasOwn(expected, key)) throw new Error(`${where}: extra ${JSON.stringify(path)}`);
    compare(actual[key], expected[key], where, path);
  }
}

export function checkPointers(value, checks, where) {
  for (const [pointer, expected] of Object.entries(checks)) {
    if (!pointerPattern.test(pointer)) throw new Error(`${where}: invalid pointer ${JSON.stringify(pointer)}`);
    let item = value;
    for (const part of pointer.split('/').slice(1)) {
      const key = part.replaceAll('~1', '/').replaceAll('~0', '~');
      if (!object(item) || !Object.hasOwn(item, key) || (Array.isArray(item) && !/^(0|[1-9]\d*)$/.test(key))) {
        throw new Error(`${where}: missing pointer ${JSON.stringify(pointer)}`);
      }
      item = item[key];
    }
    compare(item, expected, where, pointer);
  }
}

function checkCompile(result, expected, where) {
  if (expected.ok && result.ok === false) {
    throw new Error(`${where}: unexpected compilation failure: ${JSON.stringify(result.diagnostics)}`);
  }
  compare(result.ok, expected.ok, where, '/ok');
  if (result.ok) {
    if (!/^sha256:[0-9a-f]{64}$/.test(result.definition.fingerprint)) throw new Error(`${where}: invalid fingerprint`);
    checkPointers(result.definition, expected.checks ?? {}, `${where} definition`);
    return result;
  }
  if (Object.hasOwn(result, 'definition')) throw new Error(`${where}: failed compilation returned a definition`);
  const diagnostics = result.diagnostics.map(({ message, ...diagnostic }) => {
    if (typeof message !== 'string') throw new Error(`${where}: missing diagnostic message`);
    return diagnostic;
  });
  for (const { code, path } of expected.diagnostics) {
    if (!diagnostics.some(d => d.code === code && d.path === path)) {
      throw new Error(`${where}: missing diagnostic ${code} at ${JSON.stringify(path)}`);
    }
  }
  return { ...result, diagnostics };
}

function checkDecision(decision, turn, definition, onlyInitialization, where) {
  checkPointers(decision, turn.expect, where);
  if (decision.snapshot === null) {
    if (!onlyInitialization || decision.outcome === 'accepted') throw new Error(`${where}: unexpected null snapshot`);
  } else {
    checkPointers(decision, { '/snapshot/fingerprint': definition.fingerprint }, where);
  }
}

const variants = [
  ['original', structuredClone],
  ['JSON round trip', json],
  ['reversed keys', reverseKeys],
];

async function runCase(request, { path, fixture }, compiledInput, counts) {
  const sources = { machine: readSource(fixture.machine) };
  if (Object.hasOwn(fixture, 'bindings')) sources.bindings = readSource(fixture.bindings);
  const { compile: expected, turns = [] } = fixture;
  let original;
  for (const [variant, copy] of variants) {
    const label = `${path} (${variant})`;
    let where = `${label} compile`;
    try {
      const { machine, bindings } = copy(sources);
      const baseline = checkCompile(await compile(machine, bindings), expected, 'TypeScript');
      if (original) compare(baseline, original.compile, 'TypeScript vs original');
      else original = { compile: baseline, decisions: [] };

      let candidate;
      if (compiledInput) {
        candidate = json(baseline.definition);
      } else {
        const result = await request({ v: 1, op: 'compile', ...copy(sources) });
        const checked = checkCompile(result, expected, 'native');
        compare(checked, baseline, 'native vs TypeScript');
        counts.compiles++;
        if (!checked.ok) continue;
        candidate = checked.definition;
      }

      // Advance each side from its own previous decision, including refusals.
      let previous, nativePrevious;
      for (const [position, turn] of turns.entries()) {
        where = `${label} position ${position}`;
        const definition = copy(baseline.definition);
        const decision = position === 0 ? initialize(definition, copy(turn.input))
          : step(definition, copy(previous), copy(turn.input));
        where += ` revision ${decision.snapshot?.revision ?? 'null'}`;
        checkDecision(decision, turn, definition, turns.length === 1, 'TypeScript');
        if (variant === 'original') original.decisions.push(decision);
        else compare(decision, original.decisions[position], 'TypeScript vs original');

        const native = await request(position === 0
          ? { v: 1, op: 'initialize', definition: copy(candidate), input: copy(turn.input) }
          : { v: 1, op: 'step', definition: copy(candidate), snapshot: copy(nativePrevious), recorded: copy(turn.input) });
        checkDecision(native, turn, candidate, turns.length === 1, 'native');
        compare(native, decision, 'native vs TypeScript');
        counts.decisions++;
        previous = decision.snapshot;
        nativePrevious = native.snapshot;
      }
    } catch (error) {
      throw new Error(`${where}: ${error.message}`, { cause: error });
    }
  }
}

function checkFixture({ path, fixture: { compile, turns } }) {
  if (typeof compile.ok !== 'boolean' || (!compile.ok && (!compile.diagnostics?.length || turns !== undefined))) {
    throw new Error(`${path}: invalid compile expectations`);
  }
  if (turns === undefined) return; // Valid compile-only case.
  if (!Array.isArray(turns) || !turns.length) throw new Error(`${path}: expected nonempty turns`);
  for (const [position, turn] of turns.entries()) {
    if (!Object.hasOwn(turn, 'input') || !Object.hasOwn(turn.expect, '/outcome') || !Array.isArray(turn.expect['/intents'])) {
      throw new Error(`${path} position ${position}: incomplete turn`);
    }
  }
}

export async function runCases(request, { booking = false, compiledInput = false } = {}, cases = readCases()) {
  const counts = { cases: 0, turns: 0, excludedNegatives: 0, compiles: 0, decisions: 0 };
  for (const item of cases) {
    const { path, fixture } = item;
    if (fixture.format !== schema.properties.format.const) throw new Error(`${path}: unsupported case format`);
    if (booking && fixture.machine.file !== 'examples/booking.machine.json') continue;
    checkFixture(item);
    const { compile, turns } = fixture;
    if (compiledInput && !compile.ok) {
      counts.excludedNegatives++;
      continue;
    }
    if (compiledInput && !turns) throw new Error(`${path}: no turns to run with compiled input`);
    await runCase(request, item, compiledInput, counts);
    counts.cases++;
    counts.turns += turns?.length ?? 0;
  }
  if (!counts.cases || counts.compiles !== (compiledInput ? 0 : counts.cases * variants.length)
    || counts.decisions !== counts.turns * variants.length) throw new Error('Empty or incomplete conformance run');
  return counts;
}
