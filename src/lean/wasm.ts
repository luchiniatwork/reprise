// Private, in-page transport. One instance owns one session. No host handles,
// environment data, wall clock, disk, diagnostic output or JS selector hooks.
import type { LeanClient } from '../lean.ts';
import { connect, type Transport } from './client.ts';
import { verification } from './verification.ts';

type Reactor = {
  memory: WebAssembly.Memory;
  _initialize(): void;
  start(): void;
  malloc(length: number): number;
  free(address: number): void;
  exchange(address: number, length: number): number;
  reply_size(): number;
  release(): void;
};

async function reactor(bytes: ArrayBuffer) {
  function unavailable(): never { throw new Error('Unavailable Lean host operation'); }
  // libc startup asks for an environment. libc++ consults a monotonic clock
  // in atomic::wait even for uncontended Lean once cells. Neither gets host data.
  const imports = {
    env: { emscripten_notify_memory_growth() {} },
    wasi_snapshot_preview1: {
      environ_sizes_get(count: number, size: number) {
        const data = new DataView(wasm.memory.buffer);
        data.setUint32(count, 0, true);
        data.setUint32(size, 0, true);
        return 0;
      },
      environ_get() { return 0; },
      clock_time_get(_id: number, _precision: bigint, output: number) {
        new DataView(wasm.memory.buffer).setBigUint64(output, 0n, true);
        return 0;
      },
      proc_exit: unavailable, fd_close: unavailable, fd_write: unavailable,
      fd_seek: unavailable, fd_read: unavailable,
    },
  };
  const { instance } = await WebAssembly.instantiate(bytes, imports);
  // SAFETY: the build links and tests this exact ABI from browser/session.cpp;
  // WebAssembly's type declarations cannot encode its export signatures.
  const wasm = instance.exports as Reactor;
  wasm._initialize();
  wasm.start();
  return wasm;
}

/** Trusted artifact from the offline build only. Caller discards the entire instance on exit. */
export async function createWasmClient(bytes: ArrayBuffer): Promise<LeanClient> {
  const wasm = await reactor(bytes);
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let busy = false, failed = false;
  async function request<T>(data: Record<string, unknown>): Promise<T> {
    if (failed || busy) throw new Error('Client closed or busy; await each request');
    // connect() has already checked and detached all inputs before any yield.
    const input = encoder.encode(JSON.stringify({ v: 1, ...data }));
    busy = true;
    let reply;
    try {
      await Promise.resolve();
      const address = wasm.malloc(input.length);
      if (!address) throw new Error('Insufficient Lean memory');
      new Uint8Array(wasm.memory.buffer, address, input.length).set(input);
      const result = wasm.exchange(address, input.length);
      wasm.free(address);
      // Both allocation and exchange can detach earlier memory views.
      const output = decoder.decode(new Uint8Array(wasm.memory.buffer, result, wasm.reply_size()));
      wasm.release();
      reply = JSON.parse(output);
      if (reply?.v !== 1 || Object.keys(reply).length !== 2 ||
          !(typeof reply.error === 'string' || Object.hasOwn(reply, 'result'))) throw new Error('Bad Lean frame');
    } catch {
      failed = true;
      throw new Error('Lean session failed. Reload the inspector.');
    } finally {
      busy = false;
    }
    if (Object.hasOwn(reply, 'error')) throw new Error('Lean rejected the request');
    return reply.result;
  }
  const transport: Transport = {
    local: (method, args) => request({ op: 'local', method, args }),
    compile: (machine, bindings) => request({ op: 'compile', machine, bindings }),
    initialize: (definition, input) => request({ op: 'initialize', definition, input }),
    step: (definition, snapshot, recorded) => request({ op: 'step', definition, snapshot, recorded }),
  };
  const session = await connect(transport);
  return Object.freeze({ ...session, ...verification(session) });
}
