import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'bun:test';
import { bookingHistory, proofHistory } from '../examples/histories.ts';
import legacy from '../examples/protocol/v1/order.machine.json';
import order from '../examples/order.machine.json';
import { compile } from '../src/compiler.ts';
import { initialize, step } from '../src/core.ts';
import api from '../specs/protocol/v1/openapi.json';
import schema from '../specs/protocol/v1/wire.schema.json';
import positive from '../specs/protocol/v1/positive.json';
import negative from '../specs/protocol/v1/negative.json';

const { Request: requests, Response: replies, ClientFrame: controls, ServerFrame: frames } = positive;
const defs = schema.$defs;

// Only the vocabulary in wire.schema.json, for parsed fixture data. Not an ingress parser.
function matches(rule, x) {
  if (rule.$ref) return matches(defs[rule.$ref.slice('#/$defs/'.length)], x);
  if (rule.oneOf) return rule.oneOf.filter(option => matches(option, x)).length === 1;
  if ('const' in rule) return rule.const === x;
  if (rule.enum) return rule.enum.includes(x);
  switch (rule.type) {
    case 'null': return x === null;
    case 'boolean': return typeof x === 'boolean';
    case 'integer': return Number.isInteger(x) && x >= rule.minimum && x <= rule.maximum;
    case 'string': return typeof x === 'string' && [...x].length >= (rule.minLength ?? 0)
      && [...x].length <= (rule.maxLength ?? Infinity) && (!rule.pattern || new RegExp(rule.pattern, 'u').test(x));
    case 'array': return Array.isArray(x) && x.length >= (rule.minItems ?? 0) && x.length <= (rule.maxItems ?? Infinity)
      && (!rule.uniqueItems || new Set(x).size === x.length) && x.every(item => matches(rule.items, item));
    case 'object':
      assert.equal(rule.additionalProperties, false);
      return x !== null && typeof x === 'object' && !Array.isArray(x)
        && rule.required.every(key => Object.hasOwn(x, key))
        && Object.keys(x).every(key => Object.hasOwn(rule.properties, key) && matches(rule.properties[key], x[key]));
    default: assert.fail(`unsupported rule ${JSON.stringify(rule)}`);
  }
}

test('v1 directions are disjoint, examples validate, private and malformed messages fail', () => {
  for (const [direction, fixtures] of Object.entries(positive)) {
    for (const [name, value] of Object.entries(fixtures)) {
      assert.ok(matches(defs[direction], value) && matches(schema, value), `${direction}.${name}`);
    }
    for (const [name, value] of Object.entries(negative[direction])) {
      assert.ok(!matches(schema, value), `${direction}.${name}`);
    }
  }
  const spec = readFileSync('specs/protocol.md', 'utf8');
  for (const [, json] of spec.matchAll(/^```json\n([\s\S]*?)^```/gm)) assert.ok(matches(schema, JSON.parse(json)), json);
  for (const n of [0, 1, 10, 999999999999999, 1000000000000000, Number.MAX_SAFE_INTEGER, 2 ** 53]) {
    assert.equal(matches(defs.Counter, String(n)), Number.isSafeInteger(n));
    assert.equal(matches(defs.Epoch, String(n)), n > 0 && Number.isSafeInteger(n));
  }
  // These raw vectors must be rejected before conversion to ordinary JSON values.
  const { trailing, ...lossy } = negative.Raw;
  assert.throws(() => JSON.parse(trailing));
  for (const text of Object.values(lossy)) assert.ok(matches(defs.Request, JSON.parse(text)), text);
});

test('OpenAPI binds authenticated operations, status codes and feed directions to v1', () => {
  assert.deepEqual(api.security, [{ bearer: [] }]);
  assert.equal(api.components.securitySchemes.bearer.scheme, 'bearer');
  assert.deepEqual(Object.keys(api.paths).sort(), ['/v1/actors', '/v1/feed']);
  const post = api.paths['/v1/actors'].post;
  const feed = api.paths['/v1/feed'].get;
  const ref = name => ({ $ref: `wire.schema.json#/$defs/${name}` });
  assert.deepEqual(post.requestBody.content['application/json'].schema, ref('Request'));
  assert.deepEqual(feed['x-client-frame'], ref('ClientFrame'));
  assert.deepEqual(feed['x-server-frame'], ref('ServerFrame'));
  assert.equal(feed.responses[101].headers['Sec-WebSocket-Protocol'].schema.const, 'reprise.v1.view1');
  for (const status of [200, 400, 401, 403, 404, 409, 413, 415, 503]) {
    const response = post.responses[status];
    const resolved = response.$ref ? api.components.responses[response.$ref.split('/').at(-1)] : response;
    const name = status === 200 ? 'Success' : `Error${status}`;
    assert.ok(defs[name]);
    assert.deepEqual(resolved.content['application/json'].schema, ref(name));
  }
  assert.ok(matches(defs.Error409, replies.conflict));
  assert.ok(matches(defs.Error503, replies.unknown));
});

const item = (ref, projection) => ({ ...projection, ref, epoch: '1', revision: String(projection.revision) });

test('Booking and Proof wire examples match the private histories without private evidence', async () => {
  const booking = (await bookingHistory()).inspect().entries;
  assert.deepEqual(booking.map(entry => entry.revision), [0, 1, 2, 3, 4]);
  const [, reserve, inventory, confirm, mail] = booking;
  assert.deepEqual(requests.reserve.event, reserve.cause.recorded.event);
  assert.equal(inventory.cause.recorded.receipt.reservationId, 'R7');
  assert.equal(requests.confirm.expectedRevision, String(inventory.revision));
  assert.deepEqual(requests.confirm.event, confirm.cause.recorded.event);
  assert.notEqual(requests.race.commandId, requests.confirm.commandId);
  assert.deepEqual({ ...requests.race, commandId: replies.committed.commandId }, requests.confirm);
  assert.equal(replies.conflict.revision, replies.committed.revision);
  assert.equal(replies.committed.revision, String(confirm.revision));
  assert.equal(confirm.decision.intents.length, 1);
  assert.equal(mail.cause.recorded.receipt.messageId, 'M8');
  const wire = entry => item(entry.timeline, entry.decision.projection);
  assert.deepEqual(replies.reserved.items, [wire(inventory)]);
  assert.deepEqual(frames.reserved.items, replies.reserved.items);
  assert.equal(controls.resume.after, frames.reserved.cursor);
  assert.equal(frames.resumed.cursor, frames.notifying.prev);
  assert.equal(frames.notifying.cursor, frames.confirmed.prev);
  assert.deepEqual(frames.notifying.item, wire(confirm));
  assert.deepEqual(replies.notifying.item, wire(confirm));
  assert.deepEqual(frames.confirmed.item, wire(mail));
  const proof = (await proofHistory()).inspect().entries;
  assert.deepEqual(replies.proof.item, wire(proof[0]));
  assert.deepEqual(proof.map(entry => entry.revision), [0, 1, 1, 2]);
  assert.equal(proof[2].decision.outcome, replies.rejected.reason);
  assert.equal(replies.rejected.revision, String(proof[2].revision));
});

test('Order fixture maps only pending r0 to v2 r1; open watches update, enter and leave', async () => {
  const { definition: v1 } = await compile(legacy);
  const { definition: v2 } = await compile(order);
  assert.notEqual(v1.fingerprint, v2.fingerprint);
  const { ref, input } = requests.legacy;
  const before = initialize(v1, input);
  const after = initialize(v2, input);
  for (const d of [before, after]) {
    assert.equal(d.snapshot.time, 0);
    assert.equal(d.snapshot.actors.length, 1);
    assert.deepEqual([d.snapshot.timers, d.snapshot.mail, d.snapshot.actors[0].pending, d.intents], [[], [], [], []]);
  }
  const send = (snapshot, request) => {
    assert.equal(request.expectedRevision, String(snapshot.revision));
    return step(v2, snapshot, { kind: 'event', event: request.event });
  };
  const old = item(ref, before.projection);
  const second = item(requests.order.ref, initialize(v2, requests.order.input).projection);
  const third = item(requests.completed.ref, send(initialize(v2, requests.completed.input).snapshot, requests.cancel).projection);
  const rows = [old, second, third];
  assert.deepEqual(requests.all.filter, { machine: 'Order' });
  assert.deepEqual(controls.tag.filter, requests.tag.filter);
  assert.deepEqual(controls.state.filter, requests.state.filter);
  const { tag } = controls.tag.filter;
  const { version, state } = controls.state.filter;
  const tagged = rows.filter(row => row.tags.includes(tag));
  const open = rows.filter(row => row.version === version && row.paths.includes(state));
  assert.deepEqual([rows.length, tagged.length, open.length], [3, 2, 1]);
  assert.deepEqual(frames.tag.items, tagged);
  assert.deepEqual(frames.state.items, open);
  assert.deepEqual(replies.first.items, [old]);
  assert.deepEqual(requests.page, { ...requests.first, page: replies.first.next });
  const migrated = item(ref, { ...after.projection, revision: 1 });
  const paid = send({ ...after.snapshot, revision: 1 }, requests.pay);
  const shipped = send(paid.snapshot, requests.ship);
  for (const [initial, change, update, leave, op] of [
    [frames.tag, frames.update, frames.paid, frames.leave, 'update'],
    [frames.state, frames.enter, frames.paidV2, frames.leaveV2, 'enter'],
  ]) {
    assert.deepEqual([change.op, update.op, leave.op], [op, 'update', 'leave']);
    assert.deepEqual([change.prev, update.prev, leave.prev], [initial.cursor, change.cursor, update.cursor]);
    assert.deepEqual(change.item, migrated);
    assert.deepEqual(update.item, item(ref, paid.projection));
    assert.equal(leave.ref, ref);
  }
  assert.deepEqual(replies.shipped.item, item(ref, shipped.projection));
});
