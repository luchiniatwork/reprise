// Run from repo root with the normal build.sh / link_host Main.lean executable.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, renameSync } from 'node:fs';
import * as Bun from 'bun';
import { Database } from 'bun:sqlite';
import { client } from '../../../../src/remote/client.ts';
import { sqliteResume } from '../../../../src/remote/sqlite.ts';
import vectors from '../../../../specs/protocol/v1/positive.json';

const server = process.argv[2];
if (!server) throw new Error('Supply the path to the native server');
const { Request: r } = vectors;
const { ref } = r.get, { filter } = r.byShow;
const init = Bun.spawnSync(['python3', 'formal/lean/host/init.py']);
assert.equal(init.exitCode, 0);
const state = init.stdout.toString().trim();
assert.match(state, /^\/tmp\/reprise-[\w-]+$/);
const policy = await Bun.file(`${state}/policy.json`).json();
let host, origin;
const sessions = [];
async function start() {
  host = Bun.spawn([server, state], { stdout: 'pipe', stderr: 'inherit' });
  const { value } = await host.stdout.getReader().read();
  const match = /^port (\d+)\n$/.exec(new TextDecoder().decode(value));
  assert.ok(match, 'Native did not become ready');
  origin = `http://127.0.0.1:${match[1]}`;
}
async function stop() {
  for (const { c, db } of sessions.splice(0)) { c.disconnect(); db.close(); }
  if (host) {
    host.kill('SIGTERM');
    assert.equal(await host.exited, 0);
    host = undefined;
  }
}
function connect(principal, invalid = false) {
  const { token, expiresMs, tenant, environment } = policy.find(entry => entry.principal === principal);
  const db = new Database(`${state}/cache-${principal}.sqlite`);
  const c = client({ origin, token: invalid ? '0'.repeat(64) : token, expiresMs, isolatedLoopback: true,
    resume: { authority: 'isolated', tenant, environment, principal, generation: '1', store: sqliteResume(db) } });
  sessions.push({ c, db });
  return c;
}
function attach(c) {
  const root = [], window = [];
  const cancelRoot = c.subscribe(ref, view => root.push(view));
  const cancelWindow = c.watch(filter, view => window.push(view));
  return { root, window, cancel() { cancelWindow(); cancelRoot(); } };
}
async function until(check) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for public delivery');
    await Bun.sleep(10);
  }
}
async function expectCut({ root, window }, status, revisions) {
  for (const views of [root, window]) {
    await until(() => !views.at(-1)?.stale && views.at(-1)?.items[0]?.revision === revisions.at(-1));
    const applied = views.filter(view => view.items.length && view.status !== 'synced');
    if (status === 'resumed') assert.ok(applied[0].stale);
    assert.equal(applied[0].status, status);
    assert.deepEqual(applied.map(view => view.items[0].revision), revisions);
    for (const view of applied) {
      assert.equal(view.items.length, 1);
      const item = view.items[0];
      assert.equal(item.ref, ref);
      assert.deepEqual(item.view, { seatId: 'A1', showId: 'S9' });
      assert.deepEqual(item.value, [{ 2: 'reserved', 3: 'notifying', 4: 'confirmed' }[item.revision]]);
    }
  }
}
async function race(c, request) {
  try { return await c.send(request); }
  catch (error) {
    if (error.code !== 'conflict') throw error;
    return { outcome: error.code, ...error.head };
  }
}
try {
  await start();
  const phone = connect('phone'), desk = connect('desk'), inspector = connect('inspector');
  assert.equal((await phone.create(r.booking)).revision, '0');
  assert.equal((await phone.send(r.reserve)).revision, '1');
  const reserved = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Reservation timeout')), 10000);
    const cancel = inspector.subscribe(ref, v => {
      if (v.items[0]?.revision === '2') { clearTimeout(timeout); cancel(); resolve(v.items[0]); }
    });
  });
  await assert.rejects(inspector.send(r.confirm), { code: 'forbidden' });
  for (const c of [phone, desk]) {
    assert.deepEqual(await c.get(ref), reserved);
    assert.deepEqual(await c.find(filter, 1), [reserved]);
    const both = attach(c);
    await expectCut(both, 'ready', ['2']);
    both.cancel(); // Miss both deliveries while offline. The applied r2 pairs must survive.
  }
  const results = await Promise.all([race(phone, r.confirm), race(desk, r.race)]);
  assert.deepEqual(results.map(x => x.outcome).sort(), ['committed', 'conflict']);
  assert.equal(results.find(x => x.outcome === 'committed').revision, '3');
  await stop();
  await start();
  const a = connect('phone'), b = connect('desk');
  const pairs = [attach(a), attach(b)];
  assert.deepEqual(await Promise.all([race(a, r.confirm), race(b, r.race)]), results);
  for (const both of pairs) await expectCut(both, 'resumed', ['2', '3', '4']);
  // Cancel both unsuccessful and successful opens on a live shared socket.
  // A subsequent ready is ordered after their open replies. No peer may be
  // disconnected, and a successful cancellation must free its host slot.
  const cancelled = [];
  a.subscribe('booking/absent', v => cancelled.push(v.status))();
  a.watch({ machine: 'booking' }, v => cancelled.push(v.status))();
  const barrier = [];
  const cancelBarrier = a.watch({ machine: 'booking', version: '1' }, v => barrier.push(v));
  await until(() => barrier.at(-1).status === 'ready');
  assert.deepEqual(cancelled, ['connecting', 'cancelled', 'connecting', 'cancelled']);
  assert.ok(pairs[0].root.concat(pairs[0].window).every(v => !['offline', 'revoked'].includes(v.status)));
  assert.equal(sessions[0].db.query('SELECT count(*) n FROM reprise_views').get().n, 3);
  cancelBarrier();
  assert.equal((await a.get(ref)).revision, '4');
  assert.deepEqual(await a.create(r.booking), vectors.Response.created);
  await assert.rejects(a.send({ ...r.confirm, expectedRevision: '4' }), { code: 'idReused' });
  await stop();

  // Stop-and-replace: simulate a stale client that was not told about policy rotation.
  const record = policy.find(x => x.principal === 'desk');
  record.generation = '2';
  record.refs.push(r.legacy.ref, r.order.ref, r.completed.ref);
  record.grants.push('discover:Order', 'observe:Order', 'create:Order:1', 'create:Order:2', 'send:CANCEL');
  writeFileSync(`${state}/replacement`, JSON.stringify(policy), { flag: 'wx', mode: 0o600 });
  renameSync(`${state}/replacement`, `${state}/policy.json`);
  await start();
  const updated = connect('desk');
  const rotated = attach(updated);
  for (const views of [rotated.root, rotated.window]) {
    await until(() => !views.at(-1).stale && views.at(-1).items[0]?.revision === '4');
    assert.ok(views.some(v => v.status === 'reset'));
    assert.equal(views.find(v => v.items.length).status, 'ready');
  }
  // Two different cuts have identical content. Replaying the intervening
  // open order must not show it as current after cancellation.
  rotated.cancel();
  const initial = [], resumed = [];
  const off = updated.watch(r.tag.filter, v => initial.push(v));
  await until(() => initial.at(-1).status === 'ready');
  assert.deepEqual(initial.at(-1).items, []);
  off();
  await updated.create(r.completed);
  await updated.send(r.cancel);
  assert.deepEqual(await updated.find(r.tag.filter), []);
  updated.watch(r.tag.filter, v => resumed.push(v));
  await until(() => resumed.at(-1).status === 'synced');
  assert.deepEqual(resumed.map(v => [v.status, v.stale, v.items.length]), [
    ['connecting', true, 0], ['resumed', true, 0], ['change', true, 1],
    ['change', true, 0], ['synced', false, 0],
  ]);
  assert.equal(resumed[2].items[0].ref, r.completed.ref);
  const limited = [];
  updated.watch(r.all.filter, v => limited.push(v), 1);
  await until(() => limited.at(-1).status === 'ready');
  await updated.create(r.order);
  await until(() => limited.at(-1).items[0]?.ref === r.order.ref);
  await updated.create(r.legacy);
  await until(() => limited.at(-1).items[0]?.ref === r.legacy.ref);
  await until(() => resumed.at(-1).items.length === 2);
  assert.equal(resumed.at(-1).stale, false);
  assert.deepEqual((await updated.find(r.all.filter, 1)).map(x => x.ref), [r.legacy.ref, r.order.ref, r.completed.ref]);
  assert.deepEqual(await updated.find(r.tag.filter, 1), vectors.ServerFrame.tag.items);
  assert.deepEqual(await updated.find(r.state.filter, 1), vectors.ServerFrame.state.items);
  const denied = attach(connect('phone', true));
  await until(() => denied.root.at(-1).status === 'revoked');
  assert.ok(denied.root.concat(denied.window).every(v => v.stale && !v.items.length));
  assert.equal(sessions.at(-1).db.query('SELECT count(*) n FROM reprise_views').get().n, 0);
  console.log('PASS Native · public race, read-only denial, restart, exact retries, four resumed streams, rotation, Order 3/2/1, revocation');
} finally {
  await stop();
  rmSync(state, { recursive: true });
}
