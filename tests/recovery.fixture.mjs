// Build private store cuts, not expected planner results. Use real turns, captures
// and worker envelopes. No provider, native library or database in the Bun suite.
import { canonical } from '../src/compiler/data.ts';
import { decide, eventCause, workerCause } from '../src/runtime/decision.ts';
import admission from './cases/booking-admission.case.json';
import retry from './cases/booking-retry.case.json';
import correlation from './cases/booking-correlation.case.json';
import example from '../examples/booking.rewind.json';

const { tenant, environment, ref, target } = example;
const inputs = admission.turns.map(t => t.input);
const through = n => inputs.slice(0, n + 1);
const claim = attempt => ({ attempt, claim: `worker/${attempt}`, expiresMs: 1234 + attempt,
  mode: attempt === 1 ? 'dispatch' : 'lookup' });

function history(d, turns, scope = tenant) {
  const entries = [], effects = [];
  let accepted = null, seq = 0;
  for (const [i, input] of turns.entries()) {
    let cause, w, fact;
    if (i === 0) cause = { kind: 'initialize', input };
    else if (input.kind === 'event') cause = eventCause(ref, input.event);
    else {
      const { id, generation, ...outcome } = input;
      w = effects.find(x => x.intent.id === id && x.intent.generation === generation);
      const { actor, src, request } = w.intent;
      cause = workerCause({ actor, timeline: ref, id, generation, src, request }, outcome);
      if (w.status !== 'complete') w.claims.push(claim(++w.attempts));
      const event = w.status === 'complete' ? 'late' : input.kind === 'unknown' ? `unknown/${w.attempts}` : 'result/1';
      fact = { seq: ++seq, providerEvent: event, cause,
        evidence: { effect: w.effect, adapter: src, request, event, outcome }, consumedPosition: i, reconciliation: 'review' };
      w.facts.push(fact);
    }
    const e = decide(d, accepted, ref, i, cause);
    entries.push(e);
    if (e.decision.outcome === 'accepted') {
      accepted = e.decision;
      if (fact) {
        w.status = 'complete';
        for (const f of w.facts) f.reconciliation = f === fact ? 'applied' : 'resolved';
      }
      for (const [ordinal, intent] of accepted.intents.entries()) {
        effects.push({ effect: canonical([scope, environment, ref, 1, e.revision, intent.actor, ordinal]),
          timeline: ref, adapter: intent.src, intent, status: 'pending', attempts: 0, claim: null,
          expiresMs: null, claims: [], facts: [] });
      }
    } else if (e.decision.outcome === 'unknown') w.status = 'paused';
  }
  const { snapshot, projection } = accepted;
  const stamp = { epoch: 1, revision: snapshot.revision, position: entries.length - 1,
    profile: d.profile, fingerprint: d.fingerprint };
  const head = { stamp, timeline: ref, snapshot, projection, clock: { originMs: 0, tickMs: 1 } };
  // Independent fields: modifying a fact must not also change the journal or intent.
  return JSON.parse(JSON.stringify({ tenant: scope, environment, ref, target, head, entries, effects,
    conflicts: [], boundaries: [] }));
}

export function confirmedCut(definition) { return history(definition, through(4)); }

export function cuts(d) {
  const variants = {};
  const add = (name, turns, expected, mutate = () => {}, scope = tenant) => {
    const cut = history(d, turns, scope);
    mutate(cut);
    variants[name] = { cut, expected };
  };
  const atFour = (name, mutate, expected = 'review') => add(name, through(4), expected, mutate);
  add('draft', through(0), 'notLanding');
  add('pending', through(1), 'pending');
  add('reserved', through(2), example.reserved);
  add('notifying', through(3), 'pending');
  add('confirmed', through(4), example.confirmed);
  add('admitting', through(5), example.admitting);
  add('admitted', through(6), example.admitted);
  const waiting = [...through(5), { kind: 'unknown', id: 'entry', generation: 3 }];
  add('unknownGate', waiting, 'unknown');
  add('lateAdmission', [...waiting, inputs[6]], example.admitted);
  add('gateCleared', [...waiting, { ...retry.turns[11].input, generation: 3 }], example.confirmed);
  add('claimedGate', through(5), 'unknown', c => {
    const lease = claim(1);
    Object.assign(c.effects[2], { status: 'claimed', claim: lease.claim, expiresMs: lease.expiresMs,
      attempts: 1, claims: [lease] });
  });
  add('bufferedAdmission', through(5), 'review', c => {
    const fact = history(d, through(6)).effects[2].facts[0];
    Object.assign(c.effects[2], { status: 'paused', attempts: 1, claims: [claim(1)],
      facts: [{ ...fact, consumedPosition: null, reconciliation: 'pending' }] });
  });
  add('unknownMail', [...through(3), { kind: 'unknown', id: 'notice', generation: 2 }], 'unknown');
  add('refusedMail', [...through(3), { ...retry.turns[7].input, generation: 2 }], example.reserved);
  const retried = retry.turns.filter(t => t.expect['/outcome'] !== 'stale').map(t => t.input);
  add('retry', retried.slice(0, 11), 'ready'); // reserve, notice and gate each refused once
  add('retryPending', retried.slice(0, -1), 'pending');
  add('retryAdmitted', retried, 'boundary');
  add('staleRefusal', retry.turns.slice(0, 6).map(t => t.input), 'review');
  const delayed = [0, 3, 4, 11, 15].map(i => correlation.turns[i].input);
  add('unknown', delayed.slice(0, -1), 'unknown');
  add('lookupPending', through(1), 'unknown', c => {
    Object.assign(c.effects[0], { status: 'lookup', attempts: 1, claims: [claim(1)] });
  });
  add('awaitingDelivery', through(1), 'review', c => {
    const fact = history(d, through(2)).effects[0].facts[0];
    Object.assign(c.effects[0], { status: 'paused', attempts: 1, claims: [claim(1)],
      facts: [{ ...fact, consumedPosition: null, reconciliation: 'pending' }] });
  });
  add('delayed', delayed, example.reserved);
  add('unresolved', delayed, 'review', c => { c.effects[0].facts[0].reconciliation = 'review'; });
  add('stale', [...delayed, correlation.turns[16].input], 'review');
  add('refusedTurn', [...through(4), inputs[3]], example.confirmed);
  add('m9', [...through(3), { ...inputs[4], receipt: { messageId: 'M9' } }], 'ready');
  add('differentCustomer', [{ ...inputs[0], customerId: '$receipt.messageId' }, ...through(4).slice(1)], 'ready');
  add('otherTenant', through(4), 'ready', undefined, 'another');
  add('mismatchedInventory', [...through(1), { ...inputs[2], receipt: { reservationId: 'R8' } }, inputs[3], inputs[4]], 'review');
  add('lateInventory', [...through(4), { ...inputs[2], receipt: { reservationId: 'late' } }], 'review');
  atFour('newFact', c => {
    const facts = c.effects[1].facts;
    facts.push({ ...facts[0], seq: 3, providerEvent: 'late', consumedPosition: null, reconciliation: 'pending',
      evidence: { ...facts[0].evidence, event: 'late' } });
  });
  atFour('missingFact', c => { c.effects[1].facts = []; });
  atFour('newConflict', c => {
    const fact = structuredClone(c.effects[1].facts[0].evidence);
    fact.outcome.receipt.messageId = 'M9';
    c.conflicts.push(fact);
  });
  atFour('openClaim', c => {
    const w = c.effects[0], next = claim(2);
    Object.assign(w, { attempts: 2, status: 'claimed', claim: next.claim, expiresMs: next.expiresMs });
    w.claims.push(next);
  });
  atFour('claimEvidence', c => { c.effects[1].claims[0].expiresMs++; }, example.confirmed);
  atFour('incompleteClaims', c => { c.effects[0].claims = []; });
  atFour('missingIntent', c => { c.effects.pop(); });
  atFour('capture', c => { c.effects[1].intent.request.customerId = 'X'; });
  atFour('foreignEffect', c => { c.effects[1].effect = c.effects[0].effect; });
  atFour('wrongAdapter', c => { c.effects[1].adapter = 'mail.confirm@2'; });
  atFour('foreignTimeline', c => { c.effects[1].timeline = 'sandbox'; });
  atFour('mixedEffect', c => { c.effects[1].facts[0].evidence.effect = c.effects[0].effect; });
  atFour('outOfOrderFacts', c => { c.effects[1].facts[0].seq = 1; });
  atFour('foreignActor', c => { c.effects[0].intent.actor = 2; });
  atFour('wrongGeneration', c => { c.effects[1].facts[0].cause.recorded.generation++; });
  atFour('wrongInboxReceipt', c => { c.effects[1].facts[0].evidence.outcome.receipt.messageId = 'M9'; });
  atFour('wrongJournalReceipt', c => { c.entries[4].cause.recorded.receipt.messageId = 'M9'; });
  atFour('wrongEvidenceRequest', c => { c.effects[1].facts[0].evidence.request.customerId = 'X'; });
  atFour('wrongPosition', c => { c.effects[0].facts[0].consumedPosition = 4; });
  atFour('unrecordedDelivery', c => { c.effects[0].facts[0].consumedPosition = null; });
  atFour('missingEntry', c => { c.entries.splice(1, 1); });
  atFour('forgedDecision', c => { c.entries[1].decision.trace = []; });
  atFour('wrongHead', c => { c.head.snapshot.actors[0].value = ['reserved']; });
  atFour('wrongStamp', c => { c.head.stamp.position++; });
  atFour('prior', c => { c.boundaries.push({ kind: 'booking-recovery' }); }, 'priorRecovery');
  atFour('pin', c => { c.head.stamp.fingerprint = 'other'; }, 'unsupported');
  atFour('epoch', c => { c.head.stamp.epoch = 2; }, 'unsupported');
  atFour('fork', c => { c.head.timeline = 'sandbox'; }, 'unsupported');
  atFour('target', c => { c.target = 2; }, 'unsupported');
  return variants;
}
