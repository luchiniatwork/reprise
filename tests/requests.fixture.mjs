import { verificationExample } from '../examples/counterexamples.mjs';

// A worker on initial entry, with no event, reservation or companion.
export function printing() {
  const machine = { format: 'statechart/1', id: 'Printer', version: '3', initial: 'printing', input: { code: 'id' },
    states: {
      printing: { invoke: { id: 'print', src: 'printer.job@1', input: { key: '$input.code' },
        onDone: { target: 'done' }, onError: { target: 'done' } } },
      done: { type: 'final' },
    },
    recovery: { policies: { print: { mode: 'boundary', reason: 'Paper used' } } } };
  const bindings = { format: 'bindings/1', workers: { 'printer.job@1': {
    request: { key: 'id' }, result: {}, error: {}, receipt: {},
  } } };
  return { start: { machine, bindings, input: { code: 'private-job' }, timeline: 'private-print' },
    search: { samples: [], maxSteps: 0, maxStates: 1, maxDepth: 0 } };
}

// Expected authored pointers are independent of the compiled source map.
export function* diagnostics(native = false) {
  const printer = printing();
  const m = printer.start.machine;
  m.context = { job: 'private-original' };
  m.contextSchema = { job: 'id?' };
  m.states.printing.invoke.input.key = '$context.job';
  m.states.printing.entry = { assign: [{ job: null }] };
  yield [printer, 0, '/machine/states/printing/entry/assign/0/job', 'clear'];

  const booking = () => verificationExample('booking', { requests: true });
  for (const [state, phase] of [['notifying', 'entry'], ['reserved', 'exit']]) {
    const request = booking();
    request.start.machine.states[state][phase] = { assign: { reservationId: null } };
    yield [request, 3, `/machine/states/${state}/${phase}/assign/reservationId`, 'clear'];
  }
  const array = booking();
  array.start.machine.states.reserved.on.CONFIRM = [{ target: 'notifying',
    assign: [{ reservationId: 'private-first' }, { reservationId: null }] }];
  yield [array, 3, '/machine/states/reserved/on/CONFIRM/0/assign/1/reservationId', 'clear'];

  if (!native) return;
  const initial = printing();
  const source = initial.start.machine;
  source.contextSchema = { job: 'id?' };
  source.context = { job: 'private-original' };
  source.states.printing.invoke.input.key = '$context.job';
  source.states.printing.entry = { mutate: [
    { op: 'set', at: { root: 'job' }, value: { literal: '$selectors.private-opaque' } },
    { op: 'set', at: { root: 'job' }, value: { literal: null } },
  ] };
  yield [initial, 0, '/machine/states/printing/entry/mutate/1', 'clear'];

  const mutation = booking();
  mutation.start.machine.states.reserved.on.CONFIRM.mutate = [
    { op: 'set', at: { root: 'reservationId' }, value: { literal: null } },
  ];
  yield [mutation, 3, '/machine/states/reserved/on/CONFIRM/mutate/0', 'clear'];
  for (const useMutation of [false, true]) {
    const request = booking();
    const machine = request.start.machine;
    machine.selectors = { readId: { op: 'read', from: '$context.seatId', path: [] } };
    const confirm = machine.states.reserved.on.CONFIRM;
    confirm.assign = [{ seatId: null }];
    if (useMutation) {
      confirm.mutate = [{ op: 'set', at: { root: 'reservationId' }, value: '$selectors.readId' }];
    } else {
      confirm.assign.push({ reservationId: { selector: 'readId' } });
    }
    const path = useMutation ? 'mutate/0' : 'assign/1/reservationId';
    yield [request, 3, '/machine/states/reserved/on/CONFIRM/' + path, 'selector'];
  }
}
