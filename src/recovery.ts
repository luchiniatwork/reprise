// Private simulated Booking preview. No service capabilities. See specs/recovery.md.
import { PROFILE, type Definition, type Fields, type Intent, type Projection, type Snapshot } from './contract.ts';
import { canonical } from './compiler/data.ts';
import { evaluate } from './core/evaluate.ts';
import { readInput } from './core/ingress.ts';
import { copy, decide, keys, workerCause } from './runtime/decision.ts';
import type { Accepted, Effect, Entry, Outcome } from './runtime/contract.ts';

const BOOKING = 'sha256:a9fd018f03ebae7eeb85dafbec5b8c3226a143d930af2664d8113f988c29bf46';

type Claim = { attempt: number; claim: string; expiresMs: number; mode: string };
type Fact = {
  seq: number; providerEvent: string; cause: unknown; consumedPosition: number | null; reconciliation: string;
  evidence: { effect: string; adapter: string; request: Fields; event: string; outcome: Outcome };
};
type Work = {
  effect: string; timeline: string; adapter: string; intent: Intent;
  status: string; attempts: number; claim: string | null; expiresMs: number | null; claims: Claim[]; facts: Fact[];
};
export type Cut = {
  tenant: string; environment: string; ref: string; target: number;
  head: {
    stamp: { epoch: number; revision: number; position: number; profile: string; fingerprint: string };
    timeline: string; snapshot: Snapshot; projection: Projection; clock: { originMs: number; tickMs: number };
  };
  entries: Entry[]; effects: Work[]; conflicts: unknown[]; boundaries: unknown[];
};
export type Step = {
  policy: string; effect: string; src: string; request: Fields; after: string[]; residual: string | null;
};
type Block = {
  code: 'unsupported' | 'priorRecovery' | 'notLanding' | 'pending' | 'unknown' | 'review' | 'boundary';
  effect: string | null; reason: string | null;
};
export type Plan = {
  identity: string;
  result: { status: 'ready'; steps: Step[]; block: null } | { status: 'blocked'; steps: []; block: Block };
};

class Blocked {
  constructor(readonly block: Block) {}
}
function stop(code: Block['code'], effect: string | null = null, reason: string | null = null): never {
  throw new Blocked({ code, effect, reason });
}
function same(a: unknown, b: unknown) { return canonical(a) === canonical(b); }
function idle(s: Snapshot) {
  return !s.timers.length && !s.mail.length && s.actors.length === 1 &&
    s.actors.every(a => !a.queue.length && !a.pending.length && a.status === 'active');
}

function checkScope(d: Definition, c: Cut) {
  if (![c.boundaries, c.conflicts, c.entries, c.effects].every(Array.isArray)) stop('review');
  if (c.boundaries.length) stop('priorRecovery');
  const { stamp, timeline, clock } = c.head;
  if (typeof c.tenant !== 'string' || !c.tenant || typeof c.environment !== 'string' || !c.environment ||
      typeof c.ref !== 'string' || !/^booking\/[A-Za-z0-9_-]{1,64}$/.test(c.ref) || c.target !== 0 ||
      timeline !== c.ref || stamp.epoch !== 1 || stamp.profile !== d.profile || stamp.fingerprint !== d.fingerprint) {
    stop('unsupported');
  }
  if (c.conflicts.length || !keys(c.head, 'stamp', 'timeline', 'snapshot', 'projection', 'clock') ||
      !keys(clock, 'originMs', 'tickMs') || !Number.isSafeInteger(clock.originMs) || clock.originMs < 0 ||
      !Number.isSafeInteger(clock.tickMs) || clock.tickMs < 1) stop('review');
}

function replay(d: Definition, c: Cut): Snapshot {
  checkScope(d, c);
  const { timeline, stamp } = c.head;
  let head: Accepted | null = null;
  for (const [i, expected] of c.entries.entries()) {
    const { cause } = expected;
    const entry: Entry = decide(d, head, timeline, i, cause);
    if (!same(entry, expected)) stop('review');
    const { decision } = entry;
    if (!i) {
      if (!decision.snapshot) stop('review');
      if (!idle(decision.snapshot) || !same(decision.snapshot.actors[0].value, ['draft'])) stop('unsupported');
    } else {
      if (!('recorded' in cause) || cause.timeline !== timeline ||
          !['event', 'done', 'error', 'unknown'].includes(cause.recorded.kind)) stop('unsupported');
      if (!['accepted', 'unhandled', 'unknown'].includes(decision.outcome)) stop('review');
    }
    if (decision.outcome === 'accepted') head = decision;
  }
  if (!head || !same(stamp, { epoch: 1, revision: head.snapshot.revision, position: c.entries.length - 1,
    profile: d.profile, fingerprint: d.fingerprint }) || !same(c.head.snapshot, head.snapshot) ||
    !same(c.head.projection, head.projection)) stop('review');
  return head.snapshot;
}

function claimsValid(w: Work) {
  return w.attempts === w.claims.length && w.claims.every((lease, i) =>
    lease.attempt === i + 1 && lease.claim === `worker/${i + 1}` &&
    Number.isSafeInteger(lease.expiresMs) && lease.expiresMs > 0 &&
    ((lease.mode === 'dispatch' && (!i || w.claims[i - 1].mode === 'lookup')) || (lease.mode === 'lookup' && i > 0)));
}

type Success = { effect: string; request: Fields; receipt: Fields };
type Ledger = { seq: number; position: number; consumed: number; successes: Map<string, Success> };

// Only this Booking pin: one root, one outstanding invocation. Positions and inbox
// sequences increase across effects. Every consumed worker turn must be covered once.
function consumeFact(entries: Entry[], effect: string, capture: Effect, f: Fact, ledger: Ledger) {
  const { consumedPosition: pos, providerEvent: event, evidence: { outcome } } = f;
  const { src: adapter, request } = capture;
  if (pos === null || !Number.isSafeInteger(pos) || !entries[pos] || !Number.isSafeInteger(f.seq) ||
      f.seq <= ledger.seq || pos <= ledger.position || !same(f.evidence, { effect, adapter, request, event, outcome }) ||
      !same(f.cause, workerCause(capture, outcome)) || !same(f.cause, entries[pos].cause)) stop('review', effect);
  ledger.seq = f.seq;
  ledger.position = pos;
  ledger.consumed++;
  return entries[pos].decision.outcome;
}

function inspectWork(d: Definition, entries: Entry[], w: Work, capture: Effect, ledger: Ledger) {
  const { effect } = w;
  const { id, request } = capture;
  if (!claimsValid(w) || (w.claim === null) !== (w.expiresMs === null) ||
      (w.status === 'claimed') !== (w.claim !== null)) stop('review', effect);
  let attempt = 0, terminal = false;
  for (const f of w.facts) {
    if (terminal) stop('review', effect);
    const { providerEvent: event, evidence: { outcome } } = f;
    const disposition = consumeFact(entries, effect, capture, f, ledger);
    if (disposition === 'unknown') {
      const n = Number(event.slice(8));
      if (!Number.isSafeInteger(n) || event !== `unknown/${n}` || n <= attempt || n > w.attempts) stop('review', effect);
      if (f.reconciliation === 'review' && w.status !== 'complete') stop('unknown', effect);
      if (f.reconciliation !== 'resolved') stop('review', effect);
      attempt = n;
      continue;
    }
    if (disposition !== 'accepted' || event !== 'result/1' || f.reconciliation !== 'applied') {
      stop('review', effect);
    }
    terminal = true;
    if (outcome.kind === 'error') continue;
    if (outcome.kind !== 'done' || (id === 'reserve' && !same(outcome.result, outcome.receipt))) stop('review', effect);
    const policy = d.recovery.policies[id];
    if (policy.mode === 'boundary') stop('boundary', effect, policy.reason);
    if (ledger.successes.has(id)) stop('review', effect);
    ledger.successes.set(id, { effect, request, receipt: outcome.receipt });
  }
  if (!terminal) {
    if (w.status === 'pending') stop('pending', effect);
    if (['claimed', 'paused', 'lookup'].includes(w.status)) stop('unknown', effect);
    stop('review', effect);
  }
  if (w.status !== 'complete' || w.attempts < 1) stop('review', effect);
}

function evidence(d: Definition, c: Cut) {
  const ledger: Ledger = { seq: 0, position: 0, consumed: 0, successes: new Map() };
  let effects = 0, deliveries = 0;
  for (const e of c.entries) {
    if (Object.hasOwn(e.cause, 'worker')) deliveries++;
    for (const [ordinal, intent] of e.decision.intents.entries()) {
      if (intent.kind !== 'invoke') stop('unsupported');
      const { actor, id, generation, src, request } = intent;
      const key = canonical([c.tenant, c.environment, c.ref, 1, e.revision, actor, ordinal]);
      const w = c.effects[effects++];
      if (!w || w.effect !== key || w.timeline !== c.ref || w.adapter !== src || !same(w.intent, intent)) stop('review');
      ledger.position = Math.max(e.position, ledger.position);
      inspectWork(d, c.entries, w, { actor, id, generation, src, request, timeline: c.ref }, ledger);
    }
  }
  if (effects !== c.effects.length || deliveries !== ledger.consumed) stop('review');
  return ledger.successes;
}

// Each gate needs positive clearance, independent of landing and policy order.
function gateClear(w: Work) {
  return w.adapter !== 'gate.admit@1' || (w.status === 'complete' &&
    w.facts.some(f => f.reconciliation === 'applied') && w.facts.every(f =>
      (f.evidence.outcome.kind === 'error' && f.reconciliation === 'applied') ||
      (f.evidence.outcome.kind === 'unknown' && f.reconciliation === 'resolved')));
}

function preview(d: Definition, c: Cut): Step[] {
  const snapshot = replay(d, c);
  const successes = evidence(d, c);
  const landing = d.recovery.landing.draft;
  const leaves = snapshot.actors[0].value;
  if (!idle(snapshot) || leaves.length !== 1 || landing.restore !== 'checkpoint' || !landing.from.includes(leaves[0])) {
    stop('notLanding');
  }
  const steps: Step[] = [];
  for (const id of d.recovery.order) {
    const s = successes.get(id);
    if (!s) continue;
    const policy = d.recovery.policies[id];
    if (policy.mode === 'boundary') stop('unsupported');
    const schema = d.bindings.workers[policy.with].request;
    const request = evaluate(policy.input, schema, { request: s.request, receipt: s.receipt });
    if (!readInput(request, schema)) stop('review');
    const after = (policy.after ?? []).map(dep => steps.find(step => step.policy === dep)?.effect ?? stop('review'));
    steps.push({ policy: id, effect: s.effect, src: policy.with, request, after,
      residual: policy.mode === 'remedy' ? policy.residual : null });
  }
  if (!steps.length || steps.length !== successes.size || !c.effects.every(gateClear)) stop('review');
  return steps;
}

/** Trusted compiler output only. The canonical identity contains private history. */
export function planRewind(definition: Definition, input: Cut): Plan {
  if (definition.profile !== PROFILE || definition.id !== 'booking' || definition.version !== '1' ||
      definition.fingerprint !== BOOKING) throw new Error('Expected the pinned Booking definition');
  const cut = copy(input);
  let result: Plan['result'];
  try {
    result = { status: 'ready', steps: preview(definition, cut), block: null };
  } catch (e) {
    const block: Block = e instanceof Blocked ? e.block : { code: 'review', effect: null, reason: null };
    result = { status: 'blocked', block, steps: [] };
  }
  return { identity: canonical({ planner: 'booking-rewind/1', definition, cut, result }), result };
}
