// Plumbing tests only. Run explicitly with Bun, without a Lake build.
import assert from 'node:assert/strict';
import { compile } from '../../../src/compiler.ts';
import { initialize, step } from '../../../src/core.ts';
import { readCases } from '../../../tests/case-files.mjs';
import { withClient } from './client.mjs';
import { checkPointers, runCases } from './parity.mjs';

const corpus = [...readCases()];
const booking = corpus.find(item => item.path.endsWith('/booking-admission.case.json'));
const negative = corpus.find(item => !item.fixture.compile.ok);

// Evaluate requests afresh, not from the runner's results or authored expectations.
// Detach at the same JSON boundary as the child, including for injected errors.
const json = value => JSON.parse(JSON.stringify(value));
async function standIn(message) {
  const request = json(message);
  assert.equal(request.v, 1);
  const keys = Object.keys(request).sort();
  switch (request.op) {
    case 'compile': {
      const expected = ['machine', 'op', 'v'];
      if (Object.hasOwn(request, 'bindings')) expected.unshift('bindings');
      assert.deepEqual(keys, expected);
      const result = json(await compile(request.machine, request.bindings));
      if (!result.ok) for (const d of result.diagnostics) d.message = 'different wording';
      return result;
    }
    case 'initialize':
      assert.deepEqual(keys, ['definition', 'input', 'op', 'v']);
      return json(initialize(request.definition, request.input));
    case 'step':
      assert.deepEqual(keys, ['definition', 'op', 'recorded', 'snapshot', 'v']);
      return json(step(request.definition, request.snapshot, request.recorded));
    default: throw new Error(`Unexpected op: ${request.op}`);
  }
}

const full = { cases: 34, turns: 121, excludedNegatives: 0, compiles: 102, decisions: 363 };
const bookings = { cases: 4, turns: 40, excludedNegatives: 0, compiles: 12, decisions: 120 };
assert.deepEqual(await runCases(standIn), full);
assert.deepEqual(await runCases(standIn, { booking: true }), bookings);
function interpreterOnly(request) {
  assert.notEqual(request.op, 'compile');
  return standIn(request);
}
assert.deepEqual(await runCases(interpreterOnly, { compiledInput: true }), {
  ...full, cases: 22, excludedNegatives: 12, compiles: 0,
});
assert.deepEqual(await runCases(interpreterOnly, { booking: true, compiledInput: true }), { ...bookings, compiles: 0 });
await assert.rejects(runCases(standIn, {}, []), /incomplete/);

const pointers = { '': { 'a/b': [null, { '~1': true }] } };
checkPointers(pointers, { '': pointers, '//a~1b/0': null, '//a~1b/1/~01': true }, 'pointer');
for (const key of ['no slash', '/~9', '/missing', '/constructor', '//a~1b/01', '//a~1b/length', '//a~1b/2']) {
  assert.throws(() => checkPointers(pointers, { [key]: null }, 'pointer'), /pointer/);
}
assert.throws(() => checkPointers([1, 2], { '': [2, 1] }, 'order'), /order/);
assert.throws(() => checkPointers(pointers, { '': {} }, 'shape'), /extra/);

// A shared bug must still fail the independent case oracle.
const badCase = structuredClone(booking);
badCase.fixture.turns[0].expect['/projection/revision'] = 17;
await assert.rejects(runCases(standIn, {}, [badCase]), /TypeScript.*projection\/revision/);
const badNegative = structuredClone(negative);
badNegative.fixture.compile.diagnostics[0].path = '/not-the-defect';
await assert.rejects(runCases(standIn, {}, [badNegative]), /TypeScript.*missing diagnostic/);

async function detect(item, inject, pattern) {
  await assert.rejects(runCases(async request => {
    const result = await standIn(request);
    inject(result, request);
    return result;
  }, {}, [item]), pattern);
}
await detect(negative, r => { r.diagnostics[0].path = ''; }, /native: missing diagnostic/);
await detect(negative, r => { r.diagnostics.push(r.diagnostics[0]); }, /extra .*diagnostics/);
await detect(negative, r => { delete r.diagnostics[0].message; }, /missing diagnostic message/);
await detect(negative, r => { r.definition = null; }, /failed compilation returned a definition/);
await detect(booking, r => { r.definition.graph.transitions.reverse(); }, /native vs TypeScript.*graph\/transitions/);
await detect(booking, r => { r.definition.recovery.order.reverse(); }, /native definition.*recovery\/order/);
await detect(booking, r => { if (r.intents?.length) r.intents = []; }, /position 1 revision 1.*native.*intents/);
await detect(booking, r => { if (r.trace?.length) r.trace = []; }, /position 0 revision 0.*native.*trace/);
await detect(booking, r => {
  if (r.outcome === 'stale') r.snapshot.actors[0].history.extra = [];
}, /position 7 revision 6.*native vs TypeScript.*history\/extra/);

// Distinct key order witnesses which definition and checkpoint the candidate got.
const reversed = value => Object.fromEntries(Object.entries(value).reverse());
let history = 0;
let sourceOrder, definitionOrder, snapshotOrder;
await detect(booking, (result, request) => {
  if (request.op === 'compile') {
    history++;
    if (history === 1) sourceOrder = Object.keys(request.machine);
    if (history === 3) assert.deepEqual(Object.keys(request.machine), sourceOrder.toReversed());
    result.definition = reversed(result.definition);
    definitionOrder = Object.keys(result.definition);
    return;
  }
  const order = keys => history === 3 ? keys.toReversed() : keys;
  assert.deepEqual(Object.keys(request.definition), order(definitionOrder));
  if (request.op === 'step') assert.deepEqual(Object.keys(request.snapshot), order(snapshotOrder));
  result.snapshot = reversed(result.snapshot);
  snapshotOrder = Object.keys(result.snapshot);
  if (history === 3) result.extra = true;
}, /reversed keys.*position 0.*extra/);
assert.equal(history, 3);

// Tiny subprocesses exercise framing and lifecycle, not statechart logic.
const child = script => [process.execPath, '-e', script];
const ping = { v: 1, op: 'compile', machine: { value: 'π\n☀'.repeat(30000) } };
await withClient(child(`
  let n = 0;
  for await (const line of console) if (line) console.log(JSON.stringify({ v: 1, result: [++n, JSON.parse(line)] }));
`), async request => {
  for (let n = 1; n <= 3; n++) assert.deepEqual(await request(ping), [n, ping]);
});
const once = request => request({ v: 1, op: 'compile', machine: {} });
const reply = `console.log(JSON.stringify({v:1,result:{}}));`;
for (const [script, pattern] of [
  [`console.log('not JSON')`, /JSON/],
  [`console.log('{"v":2,"result":{}}')`, /Invalid response/],
  [`console.log('{"v":1,"error":"unsupported op"}')`, /Native error: unsupported op/],
  [`console.log('{"v":1,"result":{},"extra":0}')`, /Invalid response/],
  [`console.log('{"v":1,"skip":true}')`, /Missing response result/],
  [`process.exit(0)`, /Missing or unterminated/],
  [`process.stdout.write('{"v":1,"result":{}}')`, /Missing or unterminated/],
  [reply + reply, /Extra output/],
  [reply + `process.exit(7)`, /exited with 7/],
]) {
  const respond = `for await (const line of console) { ${script}; break; }`;
  await assert.rejects(withClient(child(respond), once), pattern);
}
await assert.rejects(withClient(child(`for await (const line of console) if (line) { ${reply} } console.log('trailer');`), once), /Extra output/);
await assert.rejects(withClient(child('await Bun.sleep(60000)'), once, 100), /timed out/);
await assert.rejects(withClient(['/no/such/reprise'], once), /ENOENT/);
console.log('Harness self-checks passed (in-memory adapters and transport probes only; no Lean parity tested).');
