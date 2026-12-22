import { resolve } from 'node:path';
import { verificationExample } from '../../examples/counterexamples.mjs';
import { requireData } from '../../src/runtime/decision.ts';

// Trusted local registration, not a member of the request or package.
export const notice = {
  id: 'notice-reservation-origin', directory: resolve(import.meta.dir, '../../examples/proofs/notice'),
  statement: 'examples/proofs/notice/Statement.lean', observer: 'scripts/custom/notice.mjs',
  supportModule: 'Reprise.Custom.V1.Booking', observe,
};

// Independent of the proof invariant. Never use context, a receipt, or the
// presence of a pending notice as a substitute for a published request.
export function observe({ definition, entries }) {
  let latest = null;
  let triggers = 0;
  let firstFailure = null;
  for (const { position, revision, cause, decision } of entries) {
    for (const [index, intent] of decision.intents.entries()) {
      if (intent.kind !== 'invoke' || intent.actor !== 0 || intent.id !== 'notice') continue;
      triggers++;
      if (typeof latest?.id !== 'string' || !latest.id.length || intent.request.reservationId !== latest.id) {
        const node = definition.graph.nodes.find(n => n.invoke?.id === intent.id);
        requireData(node, 'No source for notice');
        firstFailure ??= { position, revision, assertion: `${definition.sourceMap[node.id]}/invoke/input/reservationId`,
          request: `/entries/${position}/decision/intents/${index}/request/reservationId`,
          result: latest?.pointer ?? null };
      }
    }
    if (!position || decision.outcome !== 'accepted') continue;
    const raw = cause.recorded;
    const wrapped = raw.kind === 'deliver';
    if (wrapped && raw.actor !== 0) continue;
    const reply = wrapped ? raw.recorded : raw;
    if (reply.kind !== 'done' || reply.id !== 'reserve') continue;
    const root = entries[position - 1].decision.snapshot.actors.find(a => a.incarnation === 0);
    requireData(root.pending.some(p => p.id === reply.id && p.generation === reply.generation),
      'Accepted success without correlation');
    latest = { id: reply.result.reservationId,
      pointer: `/entries/${position}/cause/recorded${wrapped ? '/recorded' : ''}/result/reservationId` };
  }
  return { observations: entries.length, triggers, firstFailure };
}

export function demo(name) {
  requireData(['booking', 'mismatch'].includes(name), 'Unknown demo');
  const request = verificationExample('booking', { requests: true });
  const mismatch = name === 'mismatch';
  if (mismatch) request.start.machine.states.notifying.invoke.input.reservationId = '$input.customerId';
  const [reserve, , success, confirm] = structuredClone(request.search.samples);
  success.recorded.receipt.reservationId = 'RECEIPT';
  const stale = structuredClone(success);
  stale.recorded.result.reservationId = 'STALE';
  const worker = { src: 'mail.confirm@1', request: { customerId: 'C7', reservationId: mismatch ? 'C7' : 'R7' } };
  const failed = { recorded: { kind: 'error', id: 'notice', generation: 2, error: { code: 'REFUSED' } }, worker };
  const delivered = { recorded: { kind: 'done', id: 'notice', generation: 3,
    result: {}, receipt: { messageId: 'M8' } }, worker };
  return { ...request, attempts: [reserve, success, confirm, failed, stale, confirm, failed, delivered] };
}
