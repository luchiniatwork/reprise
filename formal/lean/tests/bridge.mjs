import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { withReprise } from '../client.mjs';

const binary = fileURLToPath(new URL('../.lake/build/bin/reprise', import.meta.url));
const order = JSON.parse(readFileSync(new URL('../../../examples/order.machine.json', import.meta.url)));
const customerId = 'Zoë 東京 🐈\n'.repeat(8192); // multiple pipe buffers, embedded LF

await assert.rejects(withReprise(client => client.compile(order), { binary: `${binary}.missing` }));
await withReprise(async ({ compile, initialize, step }) => {
  await assert.rejects(compile(undefined), /JSON/);
  await assert.rejects(compile({ ...order, version: '\ud800' }), /JSON/);
  const pending = compile(order);
  await assert.rejects(compile(order), /busy/);
  const compiled = await pending;
  assert.equal(compiled.ok, true);
  const { definition } = compiled;
  assert.equal((await compile(order, null)).ok, false);
  assert.equal((await compile(null)).ok, false);
  await assert.rejects(initialize(null, {}), /Native error/);
  assert.equal((await initialize(definition, null)).outcome, 'invalid');
  const start = await initialize(definition, { customerId });
  assert.equal(start.outcome, 'accepted');
  assert.equal(start.projection.view.customerId, customerId);
  await assert.rejects(step(definition, {}, null), /Native error/);
  const refused = await step(definition, start.snapshot, null);
  assert.equal(refused.outcome, 'invalid');
  assert.deepEqual(refused.snapshot, start.snapshot);
  const end = await step(definition, refused.snapshot, { kind: 'event', event: { type: 'CANCEL' } });
  assert.equal(end.outcome, 'accepted');
  assert.equal(end.projection.status, 'done');
  assert.equal(end.projection.view.customerId, customerId);
});

function batch(lines, env = process.env) {
  const { status, stdout, error } = spawnSync(binary, [], {
    input: lines.map(line => `${line}\n`).join(''), encoding: 'utf8', timeout: 30_000, env,
  });
  if (error) throw error;
  assert.equal(status, 0);
  const replies = stdout.split('\n');
  assert.equal(replies.pop(), '');
  assert.equal(replies.length, lines.length);
  return replies.map(line => JSON.parse(line));
}

assert.deepEqual(batch([]), []);
const invalid = [
  '', '{', 'null', '[]', '{}', '{"v":1,"op":"execute"}',
  '{"v":1,"op":"compile"}', '{"v":2,"op":"compile","machine":null}',
  '{"v":1,"op":"compile","machine":null,"extra":0}',
  '{"v":1,"op":"initialize","definition":{},"input":{}}',
  '{"v":1,"op":"step","definition":{},"snapshot":{}}',
];
const negative = '{"v":1,"op":"compile","machine":null}';
const replies = batch([...invalid, negative]);
assert.equal(replies.pop().result.ok, false);
for (const reply of replies) {
  assert.deepEqual(Object.keys(reply).sort(), ['error', 'v']);
  assert.equal(reply.v, 1);
  assert.equal(typeof reply.error, 'string');
}

// No external hash helper: preserve the pinned Order identity and source validation without a PATH.
const [compiled, rejected] = batch([JSON.stringify({ v: 1, op: 'compile', machine: order }), negative],
  { ...process.env, PATH: '/nonexistent' });
assert.equal(compiled.result.ok, true);
assert.equal(compiled.result.definition.fingerprint, 'sha256:19124b6bae445553947084a818944bb136f5f56d504a8740e93c61888617c3f5');
assert.equal(rejected.result.ok, false);

const runtime = process.versions.bun ? `Bun ${process.versions.bun}` : `Node ${process.version}`;
console.log(`Native bridge passed (${runtime})`);
