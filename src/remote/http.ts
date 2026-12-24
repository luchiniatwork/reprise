import { checkItems, decode, RemoteError, requireWire, type Filter, type Item, type Ref } from './wire.ts';

export function endpoint(origin: string, isolatedLoopback = false): string {
  try {
    const url = new URL(origin);
    if (url.origin !== origin || (url.protocol !== 'https:' && !(isolatedLoopback
      && url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port))) throw 0;
    if (typeof location !== 'undefined' && (location.protocol !== 'https:' || location.origin !== origin)) throw 0;
    return origin;
  } catch { throw new RemoteError('invalid'); }
}

async function readBody(response: Response) {
  if (!response.body || !/^application\/json(?:;\s*charset=utf-8)?$/i.test(response.headers.get('content-type') ?? '')
    || response.headers.has('content-encoding')) throw new RemoteError('protocol');
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let text = '', bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.length;
      if (bytes > 131072) throw new RemoteError('protocol');
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel().catch(() => {}); }
}

// One credential per lifetime. A late completion must never populate another session.
export function session(origin: string, credential: string, revoke: () => void, isolatedLoopback = false) {
  const url = `${endpoint(origin, isolatedLoopback)}/v1/actors`;
  let token = credential;
  if (!/^[a-f0-9]{64}$/.test(token)) throw new RemoteError('invalid');
  const stop = new AbortController();
  function close() { token = ''; stop.abort(); }
  function authorization() {
    if (!token) throw new RemoteError('offline');
    return `Bearer ${token}`;
  }
  async function post(body: string, command = false) {
    requireWire('Request', JSON.parse(body));
    if (new TextEncoder().encode(body).length > 16384) throw new RemoteError('tooLarge');
    const headers = { Authorization: authorization(), 'Content-Type': 'application/json', 'Cache-Control': 'no-store' };
    try {
      const response = await fetch(url, {
        method: 'POST', headers, body, mode: 'same-origin', credentials: 'omit', redirect: 'error',
        cache: 'no-store', referrerPolicy: 'strict-origin', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(10000)]),
      });
      if (!stop.signal.aborted && [401, 403, 404].includes(response.status)) {
        close();
        revoke();
        if (response.status === 401) throw new RemoteError('unauthenticated');
        throw new RemoteError(response.status === 403 ? 'forbidden' : 'notFound');
      }
      const result = decode('Response', await readBody(response));
      if (stop.signal.aborted) throw new RemoteError('offline');
      if (response.status === 200 && result.op !== 'error') return result;
      if (result.op !== 'error') throw new RemoteError('protocol');
      try { requireWire(`Error${response.status}`, result); } catch { throw new RemoteError('protocol'); }
      throw new RemoteError(result.code, result.code === 'conflict'
        ? { epoch: result.epoch!, revision: result.revision! } : undefined);
    } catch (error) {
      if (error instanceof RemoteError && (!command || !['offline', 'protocol'].includes(error.code))) throw error;
      throw new RemoteError(command ? 'unknownCommit' : 'offline');
    }
  }
  async function get(ref: Ref): Promise<Item> {
    const result = await post(JSON.stringify({ v: 1, op: 'get', ref }));
    if (result.op !== 'actor') throw new RemoteError('protocol');
    checkItems({ ref }, [result.item]);
    return result.item;
  }
  async function window(filter: Filter, limit: number, page?: string) {
    const result = await post(JSON.stringify({ v: 1, op: 'find', filter, limit, page }));
    if (result.op !== 'page') throw new RemoteError('protocol');
    checkItems({ filter, limit }, result.items);
    return result;
  }
  async function find(query: Filter, limit = 50): Promise<Item[]> {
    const filter = structuredClone(query);
    const rows: Item[] = [];
    const seen = new Set<string>();
    let page: string | undefined;
    for (;;) {
      const result = await window(filter, limit, page);
      if (rows.length && (!result.items.length || rows.at(-1)!.ref >= result.items[0].ref)) throw new RemoteError('protocol');
      rows.push(...result.items);
      if (result.next === null) return rows;
      if (!result.items.length || seen.has(result.next)) throw new RemoteError('protocol');
      seen.add(result.next);
      page = result.next;
    }
  }
  return { post, get, find, window, close, authorization };
}

export function browserReader(token: string) {
  const { get, find, close } = session(location.origin, token, () => {});
  return { get, find, close };
}
