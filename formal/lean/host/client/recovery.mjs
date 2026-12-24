// Only the parent sees the stopped pair and the private worker scheduling pipe.
import assert from 'node:assert/strict';
import { rmSync, writeFileSync } from 'node:fs';
import { Database } from 'bun:sqlite';
import { client } from '../../../../src/remote/client.ts';
import { sqliteResume } from '../../../../src/remote/sqlite.ts';
import { canonical } from '../../../../src/remote/wire.ts';
import vectors from '../../../../specs/protocol/v1/positive.json';

const [listener, execution] = process.argv.slice(2);
assert.ok(listener && execution, 'Supply client/Driver and execution/Driver executables');
process.umask(0o077);
const { Request: requests, ServerFrame: frames } = vectors;
const { ref } = requests.get, { filter } = requests.byShow;
const targets = [{ ref }, { filter, limit: 50 }];
const confirmed = frames.confirmed.item, reserved = frames.reserved.items[0];
const success = [confirmed, frames.fenced.item, frames.released.item, frames.corrected.item, frames.draft.item];
const releaseOnly = [reserved, ...[frames.fenced, frames.released, frames.draft].map(({ item }, i) =>
  ({ ...item, revision: String(i + 3) }))];
const review = [...success.slice(0, 3), frames.review.item];

function read(path, query, ...args) {
  const db = new Database(path, { readonly: true });
  try { return db.query(query).all(...args); } finally { db.close(); }
}

async function until(check) {
  const deadline = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for an authorized cut');
    await Bun.sleep(10);
  }
}

function observe({ c, store }, target) {
  const views = [], key = canonical(target);
  const record = view => views.push({ ...view, saved: store.load(key) });
  if (target.ref) c.subscribe(ref, record); else c.watch(filter, record);
  return views;
}

async function checkStreams(streams, expected, resume = false) {
  for (const [i, views] of streams.entries()) {
    await until(() => !views.at(-1)?.stale && views.at(-1)?.items[0]?.revision === expected.at(-1).revision);
    const edits = views.filter(v => v.status !== 'synced');
    assert.deepEqual(edits.map(v => v.status), ['connecting', resume ? 'resumed' : 'ready',
      ...expected.slice(1).map(() => 'change')]);
    assert.deepEqual(edits[0].items, []);
    assert.deepEqual(edits.slice(1).map(v => v.items), expected.map(x => [x]));
    for (const v of views.slice(1)) assert.deepEqual(v.saved.items, v.items);
    if (resume) {
      assert.ok(edits[1].stale);
      const barrier = views.findIndex(v => !v.stale);
      if (i === 1) assert.equal(views[barrier].status, 'synced');
      assert.ok(views.slice(barrier).every(v => !v.stale));
    }
  }
}

async function scenario(seed, expected) {
  const init = Bun.spawnSync(['python3', 'formal/lean/host/init.py']);
  assert.equal(init.exitCode, 0);
  const dir = init.stdout.toString().trim();
  assert.match(dir, /^\/tmp\/reprise-[\w-]+$/);
  const policy = await Bun.file(`${dir}/policy.json`).json();
  // Match the private fixture's scope, but use real, distinct public credentials.
  for (const record of policy) record.tenant = 't';
  writeFileSync(`${dir}/policy.json`, JSON.stringify(policy));
  const sessions = [];
  let host, origin;
  async function open() {
    host = Bun.spawn([listener, dir], { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
    const { value } = await host.stdout.getReader().read();
    const match = /^port (\d+)\n$/.exec(new TextDecoder().decode(value));
    assert.ok(match, 'Listener did not start');
    origin = `http://127.0.0.1:${match[1]}`;
  }
  async function close() {
    for (const { c, db } of sessions.splice(0)) { c.disconnect(); db.close(); }
    if (!host) return;
    await host.stdin.end();
    host.kill('SIGTERM');
    assert.equal(await host.exited, 0);
    host = undefined;
  }
  function offline(op) {
    assert.ok(!host);
    const result = Bun.spawnSync([execution, dir, op, ['seed', 'reserved', 'fence'].includes(op) ? '1000' : '90000']);
    assert.equal(result.exitCode, 0, `Offline ${op} failed`);
    return JSON.parse(result.stdout.toString());
  }
  function connect(principal) {
    const { token, expiresMs, tenant, environment, generation } = policy.find(p => p.principal === principal);
    const db = new Database(`${dir}/${principal}.sqlite`), store = sqliteResume(db);
    const c = client({ origin, token, expiresMs, isolatedLoopback: true,
      resume: { authority: 'disposable', tenant, environment, principal, generation, store } });
    const session = { c, db, store };
    sessions.push(session);
    return session;
  }
  const attach = session => targets.map(target => observe(session, target));
  const actors = `${dir}/actors.sqlite`;
  const ledger = () => read(`${dir}/provider.sqlite`, 'SELECT * FROM simulation_v1 ORDER BY id');
  const final = expected.at(-1);
  try {
    assert.deepEqual(offline(seed), expected[0]);
    await open();
    const initial = { phone: attach(connect('phone')), desk: attach(connect('desk')) };
    for (const streams of Object.values(initial)) await checkStreams(streams, [expected[0]]);
    assert.deepEqual(await connect('inspector').c.get(ref), expected[0]);
    await close(); // no listener or open client caches while the offline operator owns this pair
    assert.deepEqual(offline('fence'), expected[1]);
    const refused = final.value[0] === 'needsReview';
    if (refused) {
      assert.deepEqual(offline('step'), expected[2]);
      assert.deepEqual(offline('refuse'), final);
    }

    await open();
    const desk = attach(connect('desk')), inspector = connect('inspector');
    const inspect = async item => {
      assert.deepEqual(await inspector.c.get(ref), item);
      assert.deepEqual(await inspector.c.find(filter), [item]);
      assert.deepEqual(await inspector.c.find({ ...filter, tag: 'awaiting-entry' }), []);
    };
    const firstCut = refused ? expected.length : 2;
    await checkStreams(desk, expected.slice(0, firstCut), true);
    await inspect(expected[firstCut - 1]);
    for (let n = firstCut; n < expected.length; n++) {
      host.stdin.write('step\n');
      await host.stdin.flush();
      await checkStreams(desk, expected.slice(0, n + 1), true);
      await inspect(expected[n]);
    }
    const mobile = connect('phone'), phone = attach(mobile); // cursors still at the original booking
    await checkStreams(phone, expected, true);
    for (const views of phone) {
      assert.ok(views.slice(1, -1).every(v => v.stale));
      assert.deepEqual(views.at(-1).items, [final]);
    }
    const stale = { ...requests.reserve, commandId: 'old-epoch', expectedRevision: final.revision };
    await assert.rejects(mobile.c.send(stale), refused ? { code: 'unavailable' }
      : { code: 'conflict', head: { epoch: '2', revision: final.revision } });

    // Same permissions to read this row do not make another principal's cursor valid.
    for (const [i, target] of targets.entries()) {
      inspector.store.save(canonical(target), initial.desk[i][1].saved);
      const views = observe(inspector, target);
      await until(() => views.at(-1)?.status === 'ready');
      assert.deepEqual(views.slice(0, 3).map(v => v.status), ['connecting', 'reset', 'offline']);
      assert.ok(views.slice(0, -1).every(v => !v.items.length));
      assert.deepEqual(views.at(-1).items, [final]);
    }
    await assert.rejects(inspector.c.send(stale), { code: 'forbidden' });
    await close();

    // Compare applied cursors with their durable cuts only after the owner exits.
    for (const [principal, streams] of Object.entries({ desk, phone })) {
      for (const [i, views] of streams.entries()) {
        assert.ok(views[1].saved.cursor === initial[principal][i][1].saved.cursor);
        const operation = i ? 'watch' : 'subscribe';
        const cuts = views.filter(v => v.items.length && (i || v.status !== 'synced'));
        assert.equal(new Set(cuts.map(v => v.saved.cursor)).size, cuts.length);
        for (const { saved } of cuts) {
          const bound = read(actors, 'SELECT tenant,environment,principal,operation,cut FROM cursors WHERE token=?', saved.cursor);
          assert.deepEqual(bound, [{ tenant: 't', environment: 'test', principal, operation,
            cut: Number(saved.items[0].revision) + 1 }]);
        }
      }
    }
    // Reauthorize the operator on this private fixture before worker-free replay.
    assert.deepEqual(offline('retry'), final);
    const before = ledger();
    assert.deepEqual(before.map(row => row.adapter), seed === 'reserved' ? ['inventory.reserve@1', 'inventory.release@1']
      : ['inventory.reserve@1', 'mail.confirm@1', 'inventory.release@1', 'mail.correct@1']);
    assert.deepEqual(offline('replay'), expected[0]);
    assert.ok(JSON.stringify(ledger()) === JSON.stringify(before), 'Replay changed simulated provider evidence');
    console.log(`PASS Booking r${expected[0].revision} → epoch ${final.epoch} r${final.revision} ${final.value[0]} · desk, phone, inspector, private replay`);
  } finally {
    await close();
    rmSync(dir, { recursive: true });
  }
}

await scenario('seed', success);
await scenario('reserved', releaseOnly);
await scenario('seed', review);
