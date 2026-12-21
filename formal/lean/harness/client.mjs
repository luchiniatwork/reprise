// One outstanding request. A response must end in LF; there is no greeting or trailer.
async function readResponse(reader) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let line = '';
  while (true) {
    const { value, done } = await reader.read();
    if (done) throw new Error('Missing or unterminated response');
    const end = value.indexOf(10);
    if (end === -1) {
      line += decoder.decode(value, { stream: true });
      continue;
    }
    if (end !== value.length - 1) throw new Error('Extra output after response');
    line += decoder.decode(value.subarray(0, end));
    const reply = JSON.parse(line);
    if (reply?.v !== 1 || Object.keys(reply).length !== 2) throw new Error('Invalid response envelope');
    if (typeof reply.error === 'string') throw new Error(`Native error: ${reply.error}`);
    if (!Object.hasOwn(reply, 'result')) throw new Error('Missing response result');
    return reply.result;
  }
}

async function timed(operation, timeout, label) {
  let timer;
  try {
    return await Promise.race([operation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out`)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function withClient(command, run, timeout = 30_000) {
  const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'inherit' });
  const reader = child.stdout.getReader();

  async function exchange(request) {
    child.stdin.write(JSON.stringify(request) + '\n');
    await child.stdin.flush();
    return readResponse(reader);
  }

  async function finish() {
    await child.stdin.end();
    if (!(await reader.read()).done) throw new Error('Extra output after last response');
    const code = await child.exited;
    if (code !== 0) throw new Error(`Native process exited with ${child.signalCode ?? code}`);
  }

  try {
    const result = await run(request => timed(exchange(request), timeout, request.op));
    await timed(finish(), timeout, 'Shutdown');
    return result;
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await child.exited;
  }
}
