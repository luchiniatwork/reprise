// Server-internal only. One process per callback, one exchange at a time.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const executable = fileURLToPath(new URL('./.lake/build/bin/reprise', import.meta.url));

function encode(request) {
  return JSON.stringify(request, (key, value) => {
    // Never turn a non-JSON value into an omitted field, null or a replacement character.
    if (!key.isWellFormed() || (typeof value === 'string' && !value.isWellFormed()) ||
        (typeof value === 'number' && !Number.isFinite(value)) ||
        ['function', 'symbol', 'undefined'].includes(typeof value)) {
      throw new TypeError('Expected Unicode scalar JSON data');
    }
    return value;
  }) + '\n';
}

async function receive(chunks) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  for (;;) {
    const { done, value } = await chunks.next();
    if (done) throw new Error('Missing or incomplete native response');
    const lf = value.indexOf(10);
    if (lf === -1) {
      line += decoder.decode(value, { stream: true });
      continue;
    }
    if (lf !== value.length - 1) throw new Error('Extra native output');
    const reply = JSON.parse(line + decoder.decode(value.subarray(0, lf)));
    if (reply?.v !== 1 || Object.keys(reply).length !== 2 ||
        !(typeof reply.error === 'string' || Object.hasOwn(reply, 'result'))) {
      throw new Error('Invalid native response');
    }
    return reply;
  }
}

export async function withReprise(run, { binary = executable, timeout = 30_000, quiet = false } = {}) {
  const child = spawn(binary, [], { stdio: ['pipe', 'pipe', quiet ? 'ignore' : 'inherit'] });
  const chunks = child.stdout[Symbol.asyncIterator]();
  const closed = new Promise(resolve => child.once('close', resolve));
  let failure;
  function abort(error) {
    failure ??= error;
    child.kill('SIGKILL');
  }
  child.on('error', abort);
  child.stdin.on('error', abort);
  child.stdout.on('error', abort);

  let busy = false;
  let finished = false;
  async function timed(operation) {
    if (failure) throw failure;
    let timer;
    try {
      return await Promise.race([operation(), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native exchange timed out')), timeout);
      })]);
    } catch (error) {
      // A framing or process failure makes the stream unusable. Never retry a turn.
      abort(error);
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  }

  async function request(data) {
    if (finished || busy) throw new Error('Client closed or busy; await each request');
    const line = encode({ v: 1, ...data });
    busy = true;
    try {
      const reply = await timed(() => {
        child.stdin.write(line);
        return receive(chunks);
      });
      if (Object.hasOwn(reply, 'error')) throw new Error(`Native error: ${reply.error}`);
      return reply.result;
    } finally {
      busy = false;
    }
  }

  try {
    const result = await run({
      local: (method, args) => request({ op: 'local', method, args }),
      compile: (machine, bindings) => request(bindings === undefined
        ? { op: 'compile', machine } : { op: 'compile', machine, bindings }),
      initialize: (definition, input) => request({ op: 'initialize', definition, input }),
      step: (definition, snapshot, recorded) => request({ op: 'step', definition, snapshot, recorded }),
    });
    if (busy) throw new Error('Unfinished native request');
    finished = true;
    await timed(async () => {
      child.stdin.end();
      if (!(await chunks.next()).done) throw new Error('Extra native output at EOF');
      const code = await closed;
      if (failure) throw failure;
      if (code !== 0) throw new Error(`Native exit: ${child.signalCode ?? code}`);
    });
    return result;
  } finally {
    finished = true;
    if (child.exitCode === null) child.kill('SIGKILL');
    await closed;
  }
}
