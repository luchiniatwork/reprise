import { test, afterEach } from 'bun:test';
import assert from 'node:assert/strict';
import { Database } from 'bun:sqlite';
import positive from '../specs/protocol/v1/positive.json';
import negative from '../specs/protocol/v1/negative.json';
import { client } from '../src/remote/client.ts';
import { feed } from '../src/remote/feed.ts';
import { endpoint, browserReader } from '../src/remote/http.ts';
import { sqliteResume } from '../src/remote/sqlite.ts';
import { decode, requireWire } from '../src/remote/wire.ts';

const { Request: req, Response: res, ServerFrame: frame } = positive;
const { WebSocket, fetch } = globalThis;
const options = { origin: 'https://demo.invalid', token: 'a'.repeat(64), expiresMs: Date.now() + 60000 };
const sockets = [], clients = [];
class Socket {
  sent = [];
  readyState = 0;
  protocol = 'reprise.v1.view1';
  constructor(url, init) { this.url = url; this.init = init; sockets.push(this); }
  open() { this.readyState = 1; this.onopen(); }
  send(text) { this.sent.push(JSON.parse(text)); }
  push(i, message) { this.onmessage({ data: JSON.stringify({ ...message, sub: this.sent[i].sub }) }); }
  close(code = 1000) { this.readyState = 3; this.onclose({ code }); }
}
function start(extra) {
  globalThis.WebSocket = Socket;
  const c = client({ ...options, ...extra });
  clients.push(c);
  return c;
}
afterEach(() => {
  for (const c of clients.splice(0)) c.disconnect();
  sockets.length = 0;
  Object.assign(globalThis, { WebSocket, fetch });
  delete globalThis.location;
});
const reply = (body, status = 200) => Response.json(body, { status });
const owner = store => ({ authority: 'test', tenant: 'acme', environment: 'test', principal: 'phone', generation: '1', store });

test('closed v1 messages: reject private fields, duplicate keys, lossy numbers and non-scalars', () => {
  for (const [direction, examples] of Object.entries(positive)) {
    for (const x of Object.values(examples)) requireWire(direction, x);
    for (const x of Object.values(negative[direction])) assert.throws(() => requireWire(direction, x));
  }
  for (const raw of Object.values(negative.Raw)) assert.throws(() => decode('Request', raw));
  for (const raw of ['{"v":1,"\\u0076":1', '{"v":1e0', '{"v":1.00000000000000001']) {
    assert.throws(() => decode('Response', raw + ',"op":"page","items":[],"next":null}'));
  }
});

test('strict origin, browser POST only, stable cut, invalidPage never combines cuts', async () => {
  for (const url of ['http://demo.invalid', 'https://a:b@demo.invalid', 'https://demo.invalid/?a',
    'https://demo.invalid#x', 'http://127.0.0.1:9999']) assert.throws(() => endpoint(url));
  assert.throws(() => endpoint('http://localhost:8888', true));
  globalThis.location = new URL(options.origin);
  assert.throws(() => endpoint('https://other.invalid'));
  assert.throws(() => endpoint('http://127.0.0.1:8888', true));
  const reader = browserReader(options.token);
  assert.deepEqual(Object.keys(reader), ['get', 'find', 'close']);
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push([url, init]);
    return calls.length % 2 ? reply(res.first) : calls.length === 2
      ? reply({ ...res.first, items: frame.state.items, next: null }) : reply({ v: 1, op: 'error', code: 'invalidPage' }, 400);
  };
  assert.deepEqual(await reader.find(req.all.filter, 1), frame.tag.items);
  await assert.rejects(reader.find(req.all.filter, 1), { code: 'invalidPage' });
  for (const [i, [url, init]] of calls.entries()) {
    assert.equal(url, options.origin + '/v1/actors');
    assert.deepEqual(JSON.parse(init.body), i % 2 ? req.page : req.first);
    assert.deepEqual([init.method, init.credentials, init.mode, init.cache, init.redirect, init.referrerPolicy],
      ['POST', 'omit', 'same-origin', 'no-store', 'error', 'strict-origin']);
    assert.ok(init.headers.Authorization === `Bearer ${options.token}`);
  }
  reader.close();
  await assert.rejects(reader.get(req.get.ref), { code: 'offline' });
  globalThis.location = new URL('http://127.0.0.1:7777');
  assert.throws(() => browserReader(options.token));
});

test('lost command reply stays unknown; exact retry only; rejected and conflict remain distinct', async () => {
  const c = start();
  const requests = [];
  globalThis.fetch = async (_, init) => {
    requests.push(init.body);
    if (requests.length === 1) throw new Error('sensitive details');
    return [null, reply(res.committed), reply(res.conflict, 409), reply(res.rejected), reply(res.created),
      reply(res.unknown, 503), reply(res.committed)][requests.length - 1];
  };
  await assert.rejects(c.send(req.confirm), { code: 'unknownCommit', message: 'unknownCommit' });
  await assert.rejects(c.send({ ...req.confirm, expectedRevision: '3' }), { code: 'idReused' });
  assert.deepEqual(await c.send(req.confirm), res.committed);
  assert.equal(requests[0], requests[1]);
  await assert.rejects(c.send(req.race), { code: 'conflict', head: { epoch: '1', revision: '3' } });
  assert.deepEqual(await c.send(req.deny), res.rejected);
  assert.deepEqual(await c.create(req.booking), res.created);
  await assert.rejects(c.send(req.reserve), { code: 'unknownCommit' });
  await assert.rejects(c.send(req.reserve), { code: 'unknownCommit' });
  await assert.rejects(c.send(negative.Request.worker), { code: 'invalid' });
  assert.equal(requests.length, 7);
});

test('disconnect during a command cannot acknowledge success; token expiry clears views', async () => {
  let finish;
  globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
  const c = start();
  const pending = c.send(req.confirm);
  c.disconnect();
  finish(reply(res.committed));
  await assert.rejects(pending, { code: 'unknownCommit' });
  const db = new Database(':memory:'), views = [];
  const expiring = start({ expiresMs: Date.now() + 50, resume: owner(sqliteResume(db)) });
  expiring.subscribe(req.get.ref, v => views.push(v));
  sockets[0].open(); sockets[0].push(0, frame.reserved);
  await Bun.sleep(75);
  assert.deepEqual(views.at(-1), { status: 'revoked', stale: true, items: [] });
  assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
  await assert.rejects(expiring.get(req.get.ref), { code: 'offline' });
  db.close();
});

const readyAt = ({ item, cursor }) => ({ ...frame.reserved, items: [item], cursor });
const asUpdate = message => ({ ...message, op: 'update' });
const recovery = [frame.fenced, frame.released, frame.corrected, frame.draft];

test('direct and watch apply one contiguous recovery, including the epoch change, exactly once', () => {
  const c = start(), root = [], show = [];
  c.subscribe(req.get.ref, v => root.push(v));
  c.watch(req.byShow.filter, v => show.push(v));
  const [ws] = sockets;
  ws.open();
  for (const i of [0, 1]) ws.push(i, readyAt(frame.confirmed));
  for (const entry of [...recovery, frame.draft]) {
    ws.push(0, entry);
    ws.push(1, asUpdate(entry));
  }
  assert.deepEqual(root, show);
  assert.deepEqual(root.slice(2), recovery.map(({ item }) => ({ status: 'change', stale: false, items: [item] })));
  ws.push(0, { ...frame.notifying, prev: frame.draft.cursor, item: { ...frame.notifying.item,
    value: ['reserving'], paths: ['reserving'], epoch: '2', revision: '9' } });
  assert.equal(root.at(-1).items[0].revision, '9');
});

test('durable release-only shortcut requires the observed reserved source, not a revision guess', async () => {
  // A refused notice can bring reserved back at r4. Both histories have the same release item.
  const reserved = { ...frame.reserved.items[0], revision: '4' };
  const draft = { ...frame.draft, prev: frame.released.cursor, item: { ...frame.draft.item, revision: '7' } };
  for (const source of [reserved, frame.confirmed.item]) {
    const db = new Database(':memory:'), resume = owner(sqliteResume(db));
    const a = start({ resume });
    a.subscribe(req.get.ref, () => {});
    a.watch(req.byShow.filter, () => {});
    const first = sockets.at(-1);
    first.open();
    for (const i of [0, 1]) {
      first.push(i, readyAt({ ...frame.confirmed, item: source }));
      for (const step of recovery.slice(0, 2)) first.push(i, i ? asUpdate(step) : step);
    }
    a.disconnect();
    globalThis.fetch = async () => reply({ v: 1, op: 'actor', item: draft.item });
    for (const watch of [false, true]) {
      const b = start({ resume }), views = [];
      const listen = v => views.push(v);
      if (watch) b.watch(req.byShow.filter, listen); else b.subscribe(req.get.ref, listen);
      const next = sockets.at(-1);
      next.open();
      assert.equal(next.sent[0].after, frame.released.cursor);
      next.push(0, { ...frame.resumed, cursor: frame.released.cursor });
      assert.equal(views.at(-1).stale, true);
      next.push(0, watch ? asUpdate(draft) : draft);
      if (source === reserved) {
        if (watch) {
          assert.equal(views.at(-1).stale, true);
          next.push(0, { ...frame.synced, prev: draft.cursor });
        }
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(views.at(-1), { status: 'synced', stale: false, items: [draft.item] });
      } else assert.equal(views.at(-2).status, 'reset');
      b.disconnect();
    }
    db.close();
  }
});

test('review can retain or record progress but cannot resume, even with a success tag', () => {
  for (const [prior, tags] of [[frame.fenced, []], [frame.fenced, ['released']], [frame.released, ['released']],
    [frame.released, ['corrected']], [frame.corrected, ['corrected']]]) {
    const c = start(), views = [];
    c.subscribe(req.get.ref, v => views.push(v));
    const ws = sockets.at(-1);
    ws.open(); ws.push(0, readyAt(prior));
    const revision = Number(prior.item.revision) + 1;
    const item = { ...frame.review.item, tags, revision: String(revision) };
    ws.push(0, { ...frame.review, prev: prior.cursor, item });
    assert.deepEqual(views.at(-1), { status: 'change', items: [item], stale: false });
    ws.push(0, { ...frame.draft, prev: frame.review.cursor, item: { ...frame.draft.item, revision: String(revision + 1) } });
    assert.equal(views.at(-2).status, 'reset');
    c.disconnect();
  }
});

test('bad recovery edges, gaps, audience mismatches and epoch jumps discard the pair before disclosure', () => {
  const { corrected, draft, released, fenced, confirmed } = frame;
  const changed = patch => ({ ...draft, item: { ...draft.item, ...patch } });
  const cases = [
    [corrected, { ...draft, prev: 'f_wrong' }], [corrected, changed({ revision: '9' })],
    [corrected, changed({ epoch: '3' })], [corrected, changed({ epoch: '1' })],
    [corrected, changed({ status: 'done' })], [corrected, changed({ value: ['reserved'] })],
    [corrected, changed({ paths: ['draft', 'confirmed'] })], [corrected, changed({ tags: ['corrected'] })],
    [corrected, changed({ view: corrected.item.view })], [corrected, changed({ ref: 'booking/other' })],
    [corrected, changed({ view: { showId: 'S8', seatId: null } })],
    [draft, { ...confirmed, prev: draft.cursor, item: { ...confirmed.item, revision: '9' } }],
    [confirmed, { ...fenced, item: { ...fenced.item, epoch: '2' } }],
    [confirmed, { ...fenced, item: { ...fenced.item, tags: ['released'] } }],
    [fenced, { ...released, item: { ...released.item, tags: ['corrected'] } }],
    [fenced, { ...released, item: { ...released.item, view: { showId: 'S9', seatId: 'A2' } } }],
    [released, { ...changed({ revision: '7' }), prev: released.cursor }], // joined mid-run
    [confirmed, { ...changed({ revision: '5' }), prev: confirmed.cursor }],
    [confirmed, { ...fenced, item: { ...fenced.item, revision: '6' } }],
  ];
  for (const watch of [false, true]) for (const [before, bad] of cases) {
    const db = new Database(':memory:'), views = [], c = start({ resume: owner(sqliteResume(db)) });
    const listen = v => views.push(v);
    if (watch) c.watch(req.byShow.filter, listen); else c.subscribe(req.get.ref, listen);
    const ws = sockets.at(-1);
    ws.open(); ws.push(0, readyAt(before));
    ws.push(0, watch ? asUpdate(bad) : bad);
    ws.push(0, draft); // queued on the fenced socket
    assert.deepEqual(views.map(v => v.status), ['connecting', 'ready', 'reset', 'offline']);
    assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
    c.disconnect(); db.close();
  }
});

test('read-only snapshots and fresh feeds reject malformed host progress', async () => {
  const c = start(), views = [];
  c.subscribe(req.get.ref, v => views.push(v));
  const [ws] = sockets;
  ws.open();
  globalThis.location = new URL(options.origin);
  const reader = browserReader(options.token);
  for (const patch of [{ epoch: '2' }, { status: 'done' }, { paths: ['confirmed'] }, { tags: ['fenced', 'released'] },
    { tags: ['awaiting-entry'] }, { view: frame.draft.item.view }]) {
    const item = { ...frame.fenced.item, ...patch };
    globalThis.fetch = async () => reply({ v: 1, op: 'actor', item });
    await assert.rejects(reader.get(item.ref), { code: 'protocol' });
    globalThis.fetch = async () => reply({ v: 1, op: 'page', items: [item], next: null });
    await assert.rejects(reader.find(req.byShow.filter), { code: 'protocol' });
  }
  reader.close();
  ws.push(0, readyAt({ ...frame.review, item: { ...frame.review.item, tags: ['fenced'] } }));
  assert.deepEqual(views.map(v => v.status), ['connecting', 'reset', 'offline']);
});

test('a watch refill cannot smuggle an epoch change for a retained row', () => {
  const c = start(), views = [];
  c.watch(req.byShow.filter, v => views.push(v));
  const [ws] = sockets;
  ws.open(); ws.push(0, readyAt(frame.confirmed));
  ws.push(0, { ...frame.window, prev: frame.confirmed.cursor, items: [frame.draft.item] });
  assert.equal(views.at(-2).status, 'reset');
});

test('multiplex Order watches: update, enter, leave, atomic refill, duplicate and cancellation', () => {
  const c = start(), tag = [], state = [], one = [];
  const cancel = c.watch(req.tag.filter, v => tag.push(v));
  c.watch(req.state.filter, v => state.push(v));
  c.watch(req.all.filter, v => one.push(v), 1);
  assert.equal(sockets.length, 1);
  const [ws] = sockets;
  ws.open();
  assert.equal(ws.url, 'wss://demo.invalid/v1/feed');
  assert.ok(ws.init.headers.Authorization === `Bearer ${options.token}`);
  assert.equal(ws.init.perMessageDeflate, false);
  ws.push(0, frame.tag);
  ws.push(1, frame.state);
  ws.push(2, { ...frame.state, cursor: frame.window.prev });
  ws.push(2, frame.window);
  ws.push(0, frame.update);
  ws.push(1, frame.enter);
  ws.push(1, frame.enter);
  assert.equal(state.length, 3);
  assert.deepEqual(state.at(-1).items, tag.at(-1).items);
  assert.deepEqual(one.at(-1).items, frame.window.items);
  ws.push(0, frame.paid);
  ws.push(1, frame.paidV2);
  ws.push(0, frame.leave);
  ws.push(1, frame.leaveV2);
  assert.deepEqual(state.at(-1).items, frame.state.items);
  assert.deepEqual(tag.at(-1).items, frame.state.items);
  cancel(); cancel();
  assert.deepEqual(ws.sent.at(-1), { v: 1, op: 'cancel', sub: ws.sent[0].sub });
  ws.push(0, frame.cancelled);
  assert.equal(tag.at(-1).status, 'cancelled');
  ws.push(1, frame.error);
  assert.equal(state.at(-1).status, 'notFound');
  assert.equal(one.at(-1).stale, false);
});

test('opening cancellation waits for acceptance, retires errors and holds slots until terminal', () => {
  const c = start(), peer = [], cancelled = [];
  c.subscribe(req.get.ref, v => peer.push(v.status));
  const [ws] = sockets;
  ws.open(); ws.push(0, frame.reserved);
  const add = i => c.subscribe('booking/absent' + i, v => cancelled.push(v.status));
  for (let i = 1; i <= 15; i++) add(i)();
  assert.equal(ws.sent.length, 16);
  assert.throws(() => add(16), { code: 'invalid' });
  ws.push(1, frame.error);
  ws.push(2, frame.reset);
  assert.equal(ws.sent.length, 16);
  add(16)(); add(17)();
  assert.throws(() => add(18), { code: 'invalid' });
  ws.push(3, frame.reserved);
  ws.push(4, frame.resumed);
  assert.deepEqual(ws.sent.slice(-2), [3, 4].map(i => ({ v: 1, op: 'cancel', sub: ws.sent[i].sub })));
  assert.throws(() => add(18), { code: 'invalid' });
  ws.push(3, frame.cancelled);
  add(18)();
  assert.deepEqual(cancelled, Array(18).fill(['connecting', 'cancelled']).flat());
  ws.push(0, frame.notifying);
  assert.deepEqual(peer, ['connecting', 'ready', 'change']);
});

test('reset racing a sent cancel fences the old socket without revoking its peers', async () => {
  const db = new Database(':memory:'), c = start({ resume: owner(sqliteResume(db)) });
  const peer = [], cancelled = [];
  const seed = c.watch(req.tag.filter, () => {});
  sockets[0].open(); sockets[0].push(0, frame.tag);
  seed();
  c.subscribe(req.get.ref, v => peer.push(v.status));
  const ws = sockets[1];
  ws.open(); ws.push(0, frame.reserved);
  c.watch(req.tag.filter, v => cancelled.push(v.status))();
  ws.push(1, { ...frame.resumed, cursor: frame.tag.cursor });
  assert.deepEqual(ws.sent[2], { v: 1, op: 'cancel', sub: ws.sent[1].sub });
  // The host retired the name before processing cancel, e.g. at the cursor cap.
  ws.push(1, frame.reset);
  ws.close(1008);
  assert.deepEqual(cancelled, ['connecting', 'cancelled']);
  assert.deepEqual(peer, ['connecting', 'ready', 'offline']);
  assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 2);
  globalThis.fetch = async () => reply(res.notifying);
  assert.deepEqual(await c.get(req.get.ref), res.notifying.item);
  await Bun.sleep(320);
  const next = sockets[2];
  next.open();
  assert.deepEqual(next.sent.map(x => x.after), [frame.reserved.cursor]);
  next.push(0, frame.resumed);
  next.push(0, frame.notifying);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(peer.at(-1), 'synced');
  next.close(1008); // A policy close on the current socket still revokes.
  assert.equal(peer.at(-1), 'revoked');
  assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
  db.close();
});

test('watch acknowledgment chains to applied rows, not equal HTTP results', async () => {
  const db = new Database(':memory:'), resume = owner(sqliteResume(db)), views = [];
  const c = start({ resume });
  let probes = 0;
  globalThis.fetch = async () => { probes++; return reply(res.first); };
  const watch = () => c.watch(req.tag.filter, v => views.push(v));
  const open = () => { const ws = sockets.at(-1); ws.open(); return ws; };
  const cancel = watch();
  open().push(0, frame.tag);
  cancel();
  const stop = watch();
  const replay = open();
  assert.equal(replay.sent[0].sync, true);
  replay.push(0, { ...frame.resumed, cursor: frame.tag.cursor });
  await Promise.resolve();
  assert.equal(probes, 0);
  replay.push(0, frame.update);
  replay.push(0, frame.paid);
  replay.push(0, frame.leave);
  assert.ok(views.slice(-4).every(v => v.stale));
  const ack = { ...frame.synced, prev: frame.leave.cursor };
  replay.push(0, ack);
  replay.push(0, ack);
  assert.deepEqual(views.at(-1), { status: 'synced', items: frame.state.items, stale: false });
  assert.equal(views.filter(v => v.status === 'synced').length, 1);
  stop();
  watch();
  const next = open();
  assert.equal(next.sent[0].after, ack.cursor);
  next.push(0, { ...frame.resumed, cursor: ack.cursor });
  next.push(0, { ...ack, cursor: 'f_gap' }); // wrong prev; never certify the window
  assert.equal(views.at(-2).status, 'reset');
  assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
  c.disconnect();
  db.close();
});

test('socket loss, durable resume, prev gap and terminal reset replace from scratch', async () => {
  const db = new Database(':memory:'), resume = owner(sqliteResume(db)), views = [];
  const c = start({ resume });
  c.subscribe(req.get.ref, v => views.push(v));
  const [first] = sockets;
  first.open(); first.push(0, frame.reserved);
  views.at(-1).items[0].view.seatId = 'modified';
  first.close(1013);
  assert.equal(views.at(-1).stale, true);
  assert.equal(sockets.length, 1);
  await Bun.sleep(320);
  const second = sockets[1]; second.open();
  assert.equal(second.sent[0].after, frame.reserved.cursor);
  globalThis.fetch = async () => reply(res.notifying);
  second.push(0, frame.resumed);
  assert.deepEqual(views.at(-1).items, frame.reserved.items);
  assert.equal(views.at(-1).stale, true);
  await Bun.sleep(10);
  second.push(0, frame.notifying);
  assert.equal(views.at(-1).stale, false);
  second.push(0, { ...frame.confirmed, prev: frame.reserved.cursor });
  first.push(0, frame.notifying);
  assert.ok(views.some(v => v.status === 'reset'));
  await Bun.sleep(320);
  const third = sockets[2]; third.open();
  assert.equal(third.sent[0].after, undefined);
  third.push(0, frame.reserved);
  third.push(0, frame.reset);
  await Bun.sleep(320);
  const fourth = sockets[3]; fourth.open();
  assert.equal(fourth.sent[0].after, undefined);
  fourth.push(0, frame.reserved);
  fourth.close(1008);
  assert.deepEqual(views.at(-1), { status: 'revoked', stale: true, items: [] });
  assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
  db.close();
});

test('shared retry backs off through failed probes and incomplete replay until every target syncs', async () => {
  const { setTimeout, clearTimeout } = globalThis;
  let timer, healthy = false;
  const views = [];
  globalThis.WebSocket = Socket;
  globalThis.setTimeout = (run, ms) => timer = { run, ms };
  globalThis.clearTimeout = () => { timer = undefined; };
  const f = feed(options.origin, () => 'Bearer test', undefined, assert.fail, async target => {
    assert.equal(target.ref, req.get.ref);
    if (!healthy) throw new Error('unavailable');
    return frame.reserved.items;
  });
  try {
    f.watch(req.tag.filter, () => {});
    f.subscribe(req.get.ref, v => views.push(v));
    const ws = sockets[0];
    ws.open(); ws.push(0, frame.tag); ws.push(1, frame.reserved);
    ws.close(1013);
    const reconnect = (delay, sync = true) => {
      assert.equal(timer.ms, delay);
      timer.run();
      const next = sockets.at(-1);
      next.open();
      const cursor = next.sent[0].after;
      next.push(0, { ...frame.resumed, cursor });
      if (sync) next.push(0, { ...frame.synced, prev: cursor, cursor: 'f_ack' + sockets.length });
      next.push(1, frame.resumed);
      return next;
    };
    for (const ms of [250, 500, 1000, 2000, 4000, 8000, 15000, 15000]) {
      reconnect(ms);
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(views.at(-1).status, 'offline');
    }
    healthy = true;
    const partial = reconnect(15000, false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(views.at(-1).status, 'synced');
    partial.close(1013); // direct root healthy; watch still replaying
    const restored = reconnect(15000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(views.at(-1).status, 'synced');
    restored.close(1013);
    assert.equal(timer.ms, 250);
  } finally {
    f.stop('offline');
    Object.assign(globalThis, { setTimeout, clearTimeout });
  }
});

test('failed atomic apply never publishes or advances resume; identity changes purge cache', () => {
  const db = new Database(':memory:'), store = sqliteResume(db), resume = owner(store), views = [];
  const c = start({ resume: { ...resume, store: { ...store, save(key, pair) {
    if (pair?.cursor === frame.notifying.cursor) throw new Error('disk full');
    store.save(key, pair);
  } } } });
  c.subscribe(req.get.ref, v => views.push(v));
  const [ws] = sockets;
  ws.open(); ws.push(0, frame.reserved); ws.push(0, frame.notifying);
  assert.deepEqual(views.map(v => v.status), ['connecting', 'ready', 'storage']);
  const next = start({ resume });
  next.subscribe(req.get.ref, v => views.push(v));
  assert.deepEqual(views.at(-1).items, []);
  sockets[1].open();
  assert.equal(sockets[1].sent[0].after, frame.reserved.cursor);
  next.disconnect();
  const other = start({ resume: { ...resume, principal: 'desk' } });
  other.subscribe(req.get.ref, v => views.push(v));
  sockets[2].open();
  assert.equal(sockets[2].sent[0].after, undefined);
  assert.equal(db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
  other.disconnect(); db.close();
});

test('private or misaddressed replies fail closed, HTTP denial clears streams and fences pending reads', async () => {
  const c = start(), views = [];
  c.subscribe(req.get.ref, v => views.push(v));
  sockets[0].open(); sockets[0].push(0, frame.reserved);
  for (const body of [res.proof, negative.Response.privateView]) {
    globalThis.fetch = async () => reply(body);
    await assert.rejects(c.get(req.get.ref), { code: 'protocol' });
  }
  let finish;
  globalThis.fetch = () => new Promise(resolve => { finish = resolve; });
  const pending = c.get(req.get.ref);
  globalThis.fetch = async () => reply({}, 401);
  await assert.rejects(c.get(req.get.ref), { code: 'unauthenticated' });
  finish(reply(res.notifying));
  await assert.rejects(pending, { code: 'offline' });
  assert.deepEqual(views.at(-1), { status: 'revoked', stale: true, items: [] });
});
