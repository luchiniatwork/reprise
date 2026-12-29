// Independent bounded regressions. No change to the TS/native parity runners.
import assert from 'node:assert/strict';
import legacyOrder from '../../../examples/protocol/v1/order.machine.json';
import order from '../../../examples/order.machine.json';
import wire from '../../../specs/protocol/v1/positive.json';

await import('./coverage/no-engine.mjs');
// Fail if this Bun version stops intercepting a forbidden transitive import.
await assert.rejects(import('../../../src/core.ts'), /TS engine dependency: core.ts/);
const { withLean } = await import('../../../src/lean.ts');
const { portable, hash } = await import('./coverage/portable.mjs');
const { reads } = await import('./coverage/reads.mjs');
const { limits } = await import('./coverage/limits.mjs');
const { evidence } = await import('./coverage/evidence.mjs');
const { rewind } = await import('./coverage/rewind.mjs');
const { leanInputs } = await import('../bench/inputs.mjs');
const game = await import('../../../examples/toy-battle/native.mjs');

async function publicViews(k, booking, proof) {
  const { Request: requests, Response: replies, ServerFrame: frames } = wire;
  const item = (ref, { projection }) => ({ ...projection, epoch: '1', ref, revision: String(projection.revision) });
  const view = (journal, i) => item(journal.entries[i].timeline, journal.entries[i].decision);
  assert.deepEqual([view(booking, 2)], replies.reserved.items);
  assert.deepEqual(view(booking, 3), frames.notifying.item);
  assert.deepEqual(view(booking, 4), frames.confirmed.item);
  assert.deepEqual(view(proof, 0), replies.proof.item);
  assert.equal(proof.entries[2].decision.outcome, replies.rejected.reason);

  const { definition: first } = await k.compile(legacyOrder);
  const { definition: second } = await k.compile(order);
  assert.notEqual(first.fingerprint, second.fingerprint);
  const { ref, input } = requests.legacy;
  const initial = await k.initialize(first, input);
  const other = await k.initialize(second, requests.order.input);
  const rows = [item(ref, initial), item(requests.order.ref, other)];
  assert.deepEqual(rows.filter(x => x.tags.includes('open')), frames.tag.items);
  assert.deepEqual(rows.filter(x => x.version === '2' && x.paths.includes('open')), frames.state.items);
  // Authored protocol fixture: migration occupies r1. No live upgrade or feed.
  const migrated = await k.initialize(second, input);
  assert.deepEqual({ ...item(ref, migrated), revision: '1' }, frames.enter.item);
  assert.deepEqual(frames.update.item, frames.enter.item);
  const paid = await k.step(second, { ...migrated.snapshot, revision: 1 }, { kind: 'event', event: requests.pay.event });
  assert.deepEqual(item(ref, paid), frames.paid.item);
  assert.deepEqual(item(ref, paid), frames.paidV2.item);
  const shipped = await k.step(second, paid.snapshot, { kind: 'event', event: requests.ship.event });
  assert.deepEqual(item(ref, shipped), replies.shipped.item);
  console.log('Consumers: 4 pinned benchmark captures and Booking, Proof, Order v1/v2 public fixtures');
}

async function castles() {
  const record = game.scenario(1);
  for (const [build, verify, version] of [[game.buildV2, game.verifyV2, '2'], [game.build, game.verify, '3']]) {
    const { definition } = await build();
    assert.equal(definition.version, version);
    const [decisions] = await game.batch(definition, [record]);
    const end = verify(record, decisions);
    assert.equal(end.status, 'done');
    assert.equal(end.version, version);
    const ctx = decisions[0].snapshot.actors[0].context;
    if (version === '2') ctx.below[0] = 100;
    else ctx.box[0] = ctx.box[1];
    assert.throws(() => verify(record, decisions), assert.AssertionError);
  }
  console.log('Castle: seed 1 checked against each physical oracle; link and box corruptions detected');
}

const captures = await leanInputs();
const [booking, , proof] = captures.map(c => c.observed.journal);
// Rebuild the archive header independently over the anchored Proof journal.
const { entries, ...header } = proof;
const causes = entries.map(e => 'sha256:' + hash(e.cause));
const archive = { ...proof, causes, seal: 'sha256:' + hash({ ...header, causes }) };
assert.equal(archive.seal, 'sha256:2ae6373aa09d55afaf1c5ee55023b5e737b4326ed83136cfbb79467216362f3b');
await withLean(async k => {
  const archives = await portable(k);
  await publicViews(k, booking, proof);
  await limits(k);
  await reads(k);
  await evidence(k, archives, archive);
});
rewind();
await castles();
