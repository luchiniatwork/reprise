// Shared scripted inputs for the CLI and static inspector. All receipts are simulations.
import type { LocalActor } from '../src/runtime.ts';
import booking from './booking.machine.json';
import bindings from './booking.bindings.json';
import order from './order.machine.json';
import proof from './proof.machine.json';
import proofBindings from './proof.bindings.json';

export function reserve(actor: LocalActor, seatId: string, reservationId: string, messageId: string) {
  const requested = actor.send({ type: 'RESERVE', seatId });
  if (requested.decision.outcome !== 'accepted') throw new Error('Expected a seat request');
  const inventory = actor.at(requested.decision.snapshot.revision).pending[0];
  actor.resolve(inventory, { kind: 'done', result: { reservationId }, receipt: { reservationId } });
  const confirmation = actor.send({ type: 'CONFIRM' });
  if (confirmation.decision.outcome !== 'accepted') throw new Error('Expected a mail request');
  const notice = actor.at(confirmation.decision.snapshot.revision).pending[0];
  actor.resolve(notice, { kind: 'done', result: {}, receipt: { messageId } });
}

export async function bookingHistory() {
  const { createActor } = await import('../src/runtime.ts');
  const actor = await createActor({ timeline: 'booking/b42', machine: booking, bindings,
    input: { showId: 'S9', customerId: 'C7' } });
  reserve(actor, 'A1', 'R7', 'M8');
  return actor;
}

export async function orderHistory() {
  const { createActor } = await import('../src/runtime.ts');
  const actor = await createActor({ timeline: 'order/o1', machine: order, input: { customerId: 'C7' } });
  actor.send({ type: 'PAYMENT_RECEIVED' });
  actor.send({ type: 'DISPATCHED' });
  return actor;
}

export async function proofHistory() {
  const { createActor } = await import('../src/runtime.ts');
  const actor = await createActor({ timeline: 'proof/p1', machine: proof, bindings: proofBindings,
    input: { issue: 'December' } });
  actor.advance(5);
  actor.send({ type: 'REVIEW', approved: false });
  actor.send({ type: 'REVIEW', approved: true });
  return actor;
}
