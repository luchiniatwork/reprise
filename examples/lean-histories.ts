// The scripted inputs for the native CLI and inspector. No shared-subset interpreter imports.
import type { LeanActor } from '../src/lean.ts';
import type { Session } from '../src/lean/client.ts';
import seats from './booking.machine.json';
import bindings from './booking.bindings.json';
import orders from './order.machine.json';
import tree from './proof.machine.json';
import layouts from './proof.bindings.json';
import medals from './medals.machine.json';

export async function reserveSeat(actor: LeanActor, seatId: string, reservationId: string, messageId: string) {
  const pending = async (event: unknown) => {
    const entry = await actor.send(event);
    if (entry.decision.outcome !== 'accepted') throw new Error('Expected a worker request');
    return (await actor.at(entry.decision.snapshot.revision)).pending[0];
  };
  await actor.resolve(await pending({ type: 'RESERVE', seatId }),
    { kind: 'done', result: { reservationId }, receipt: { reservationId } });
  await actor.resolve(await pending({ type: 'CONFIRM' }), { kind: 'done', result: {}, receipt: { messageId } });
}

export async function sharedExamples({ createActor }: Session) {
  const booking = await createActor({ timeline: 'booking/b42', machine: seats, bindings,
    input: { showId: 'S9', customerId: 'C7' } });
  await reserveSeat(booking, 'A1', 'R7', 'M8');
  const order = await createActor({ timeline: 'order/o1', machine: orders, input: { customerId: 'C7' } });
  await order.send({ type: 'PAYMENT_RECEIVED' });
  await order.send({ type: 'DISPATCHED' });
  const proof = await createActor({ timeline: 'proof/p1', machine: tree, bindings: layouts, input: { issue: 'December' } });
  await proof.advance(5);
  await proof.send({ type: 'REVIEW', approved: false });
  await proof.send({ type: 'REVIEW', approved: true });
  return { booking, order, proof };
}

export async function examples(session: Session) {
  const shared = await sharedExamples(session);
  const awards = await session.createActor({ timeline: 'medals/m1', machine: medals, input: {} });
  await awards.send({ type: 'COUNT', minimum: 2 });
  return { ...shared, awards };
}
