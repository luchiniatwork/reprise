// Inputs for bun scripts/verify.mjs --demo <name>. Change only disposable copies.
import order from './order.machine.json';
import orderRules from './order.properties.json';
import booking from './booking.machine.json';
import bookingRules from './booking.properties.json';
import bindings from './booking.bindings.json';

export function verificationExample(name) {
  const timeline = `demo/${name}`;
  const search = { maxDepth: 2, maxStates: 16, maxSteps: 48 };
  if (name === 'order' || name === 'broken-order') {
    const machine = structuredClone(order);
    if (name === 'broken-order') {
      const { open } = machine.states;
      open.on.DISPATCHED = open.states.readyToShip.on.DISPATCHED;
      delete open.states.readyToShip.on;
    }
    const samples = ['DISPATCHED', 'PAYMENT_RECEIVED', 'CANCEL']
      .map(type => ({ recorded: { kind: 'event', event: { type } } }));
    return { start: { machine, timeline, input: { customerId: 'C7' } },
      companion: structuredClone(orderRules), search: { ...search, samples } };
  }
  if (name === 'booking' || name === 'broken-booking') {
    const machine = structuredClone(booking);
    if (name === 'broken-booking') machine.states.reserving.invoke.onError.target = 'reserved';
    const worker = { src: 'inventory.reserve@1', request: { showId: 'S9', seatId: 'A1' } };
    const samples = [
      { recorded: { kind: 'event', event: { type: 'RESERVE', seatId: 'A1' } } },
      { recorded: { kind: 'error', id: 'reserve', generation: 1, error: { code: 'REFUSED' } }, worker },
      { recorded: { kind: 'done', id: 'reserve', generation: 1,
        result: { reservationId: 'R7' }, receipt: { reservationId: 'R7' } }, worker },
    ];
    return structuredClone({
      start: { machine, bindings, timeline, input: { showId: 'S9', customerId: 'C7' } },
      companion: bookingRules, search: { ...search, samples },
    });
  }
  throw new Error('Unknown demo');
}
