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
