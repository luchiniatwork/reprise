// Synthetic private cuts only. Build every input without running either engine.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import admission from '../../../../tests/cases/booking-admission.case.json';
import example from '../../../../examples/booking.rewind.json';
import { encode, hash } from './portable.mjs';

const { tenant, environment, ref, target } = example;
const { turns } = admission;
const copy = x => JSON.parse(JSON.stringify(x));
const claim = attempt => ({ attempt, claim: `worker/${attempt}`, expiresMs: 1234 + attempt,
  mode: attempt === 1 ? 'dispatch' : 'lookup' });

// The case spells out the entire snapshot at r3. Other positions supply the
// changed actor fields, counters, requests, projection, trace and intents.
function entry({ input, expect }, position) {
  const snapshot = copy(turns[3].expect['/snapshot']);
  const intents = expect['/intents'];
  const generation = Math.ceil(position / 2);
  const actor = snapshot.actors[0];
  if (position !== 3) {
    snapshot.revision = position;
    snapshot.generation = generation;
    actor.status = position === 6 ? 'done' : 'active';
    actor.value = expect['/snapshot/actors/0/value'];
    actor.context = expect['/snapshot/actors/0/context'];
    actor.pending = expect['/snapshot/actors/0/pending'];
  }
  const cause = position ? { timeline: ref, recorded: input } : { kind: 'initialize', input };
  if (input.kind === 'done') {
    const [{ src, request }] = turns[position - 1].expect['/intents'];
    cause.worker = { src, request };
  }
  return { position, revision: position, timeline: ref, cause, decision: {
    outcome: 'accepted', snapshot, projection: expect['/projection'], intents, trace: expect['/trace'],
  } };
}

function cutThrough(n) {
  const entries = turns.slice(0, n + 1).map(entry);
  const { snapshot, projection } = entries[n].decision;
  const stamp = { epoch: 1, position: n, revision: n, profile: snapshot.profile, fingerprint: snapshot.fingerprint };
  const head = { stamp, timeline: ref, snapshot, projection, clock: { originMs: 0, tickMs: 1 } };
  const effects = [];
  for (let i = 1; i <= n; i += 2) {
    const [intent] = entries[i].decision.intents;
    const { src: adapter, request, generation } = intent;
    const effect = encode([tenant, environment, ref, 1, i, 0, 0]);
    const facts = [];
    if (i < n) {
      const cause = entries[i + 1].cause;
      const { kind, result, receipt } = cause.recorded;
      facts.push({ seq: generation, providerEvent: 'result/1', cause, consumedPosition: i + 1, reconciliation: 'applied',
        evidence: { effect, adapter, request, event: 'result/1', outcome: { kind, result, receipt } } });
    }
    effects.push({ effect, timeline: ref, adapter, intent, status: facts.length ? 'complete' : 'pending',
      attempts: facts.length, claim: null, expiresMs: null, claims: facts.length ? [claim(1)] : [], facts });
  }
  return copy({ tenant, environment, ref, target, head, entries, effects, conflicts: [], boundaries: [] });
}

function uncertain(resolution) {
  const cut = cutThrough(5);
  const work = cut.effects[2];
  const { effect, adapter, intent: { request } } = work;
  const cause = { timeline: ref, recorded: { kind: 'unknown', id: 'entry', generation: 3 }, worker: { src: adapter, request } };
  const { snapshot, projection } = cut.head;
  cut.entries.push({ position: 6, timeline: ref, revision: 5, cause,
    decision: { outcome: 'unknown', snapshot, projection, intents: [], trace: [] } });
  cut.head.stamp.position++;
  Object.assign(work, { status: 'paused', attempts: 1, claims: [claim(1)] });
  work.facts.push({ seq: 3, providerEvent: 'unknown/1', cause, consumedPosition: 6,
    evidence: { effect, adapter, request, event: 'unknown/1', outcome: { kind: 'unknown' } },
    reconciliation: resolution ? 'resolved' : 'review' });
  if (resolution) {
    const admitted = cutThrough(6);
    const terminal = admitted.entries[6];
    const fact = admitted.effects[2].facts[0];
    if (resolution === 'error') {
      const outcome = { kind: 'error', error: { code: 'REFUSED' } };
      terminal.cause.recorded = { id: 'entry', generation: 3, ...outcome };
      fact.cause = terminal.cause;
      fact.evidence.outcome = outcome;
      const { decision } = cut.entries[4];
      const prior = copy(decision);
      prior.snapshot.revision = prior.projection.revision = 6;
      prior.snapshot.generation = 3;
      prior.trace[0].transition = 'admitting:onError:0';
      prior.trace[1].node = 'admitting';
      terminal.decision = prior;
    }
    cut.entries.push({ ...terminal, position: 7 });
    Object.assign(cut.head, { snapshot: terminal.decision.snapshot, projection: terminal.decision.projection });
    Object.assign(cut.head.stamp, { position: 7, revision: 6 });
    work.status = 'complete';
    work.claims.push(claim(++work.attempts));
    work.facts.push({ ...fact, seq: 4, consumedPosition: 7 });
  }
  return copy(cut);
}

function cases() {
  const tests = [
    [cutThrough(0), 'notLanding'], [cutThrough(1), 'pending'], [cutThrough(2), example.reserved],
    [cutThrough(3), 'pending'], [cutThrough(4), example.confirmed], [cutThrough(5), example.admitting],
    [cutThrough(6), example.admitted], [uncertain(), 'unknown'], [uncertain('done'), example.admitted],
    [uncertain('error'), example.confirmed],
  ];
  // Pins captured with the TS store fixture at 13f8af6, not planner output.
  for (const [i, digest] of [
    [4, '66b6602957b2964dcb3e32e30992d679a30264e55bb81b5e82f8c30de5a97369'],
    [6, '921825d40226aad3f26ac0a5cb8efd849c71d12460c4b7082e9e9542fcae4d27'],
    [7, 'e35cb4a6d03cbb97079994e7dd494d7dd61e8f3d4bb4615f10275c8f82cbc126'],
    [9, 'a4e6d59e44c814768db4e3773314ccd51a277540d9967fac41f227c994a6b280'],
  ]) assert.equal(hash(tests[i][0]), digest, `synthetic cut ${i}`);
  for (const mutate of [
    c => { c.entries[4].cause.recorded.receipt.messageId = 'other'; },
    c => { c.effects[0].facts[0].evidence.outcome.receipt.reservationId = 'other'; },
    c => { c.effects[1].facts[0].evidence.request.customerId = 'other'; },
    c => { c.effects[1].facts[0].cause.recorded.generation++; },
    c => { c.effects[1].facts[0].consumedPosition = null; },
    c => { c.effects[1].facts[0].seq = 1; },
    c => { c.effects[0].facts[0].reconciliation = 'review'; },
    c => { c.effects[1].claims = []; }, c => { c.effects.reverse(); }, c => { c.effects.pop(); },
    c => { c.conflicts.push(c.effects[0].facts[0].evidence); },
    c => { c.entries[1].decision.trace = []; }, c => { c.head.stamp.position++; },
  ]) {
    const cut = cutThrough(4);
    mutate(cut);
    tests.push([cut, 'review']);
  }
  const claimed = cutThrough(4);
  claimed.effects[0].claims[0].expiresMs++;
  tests.push([claimed, example.confirmed]);
  const foreign = cutThrough(4);
  foreign.head.stamp.epoch = 2;
  tests.push([foreign, 'unsupported']);
  const prior = cutThrough(4);
  prior.boundaries.push({ kind: 'booking-recovery' });
  tests.push([prior, 'priorRecovery']);
  return tests;
}

export function rewind() {
  const tests = cases();
  const run = spawnSync('lake', ['env', 'lean', '-DwarningAsError=true', '--run', 'tests/Recovery.lean'], {
    cwd: import.meta.dir + '/../..', input: JSON.stringify(tests.map(([cut]) => cut)),
    encoding: 'utf8', maxBuffer: 8 << 20, timeout: 120000,
  });
  if (run.error) throw run.error;
  assert.equal(run.status, 0, 'Recovery.lean failed');
  const rows = run.stdout.trim().split('\n').map(s => JSON.parse(s));
  assert.equal(rows.length, tests.length);
  for (const [i, [cut, expected]] of tests.entries()) {
    const { identity, result } = rows[i];
    if (typeof expected === 'string') {
      assert.deepEqual([result.status, result.steps, result.block.code], ['blocked', [], expected], `block ${i}`);
    } else assert.deepEqual(result, expected, `plan ${i}`);
    const { definition } = JSON.parse(identity);
    assert.equal(hash(definition), '74bc07f93b81a7caad84658386b14c89a5015dd29d8775e3a2536146e747e907');
    assert.ok(identity === encode({ planner: 'booking-rewind/1', definition, cut, result }), `identity ${i}`);
  }
  assert.equal(new Set(rows.map(r => r.identity)).size, tests.length);
  console.log(`Rewind: ${rows.length} synthetic cuts, identities and plans including uncertain admission`);
}
