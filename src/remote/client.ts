import { feed, type ResumeStore, type View } from './feed.ts';
import { session } from './http.ts';
import { canonical, RemoteError, requireWire, type Create, type Receipt, type Send } from './wire.ts';

export { RemoteError };
export type { Create, Send, Receipt, Ref, Item, Filter } from './wire.ts';
export type { ResumeStore, View };

type Options = {
  origin: string; token: string; expiresMs: number; isolatedLoopback?: boolean;
  resume?: { store: ResumeStore; authority: string; tenant: string; environment: string; principal: string; generation: string };
};

export function client({ origin, token, expiresMs, isolatedLoopback, resume }: Options) {
  if (!('Bun' in globalThis) || typeof location !== 'undefined' || !Number.isSafeInteger(expiresMs)) {
    throw new RemoteError('invalid');
  }
  const actors = session(origin, token, () => end('revoked'), isolatedLoopback);
  const store = resume?.store;
  if (resume) {
    const owner = [resume.authority, resume.tenant, resume.environment, resume.principal, resume.generation];
    if (owner.some(x => typeof x !== 'string' || !x)) throw new RemoteError('invalid');
    try { resume.store.bind(canonical(owner)); } catch { throw new RemoteError('storage'); }
  }
  const streams = feed(origin, actors.authorization, store, end, async target => {
    if ('ref' in target) return [await actors.get(target.ref)];
    return (await actors.window(target.filter, target.limit)).items;
  });
  const commands = new Map<string, string>();
  let expiry: ReturnType<typeof setTimeout>;
  let closed = false;
  function end(reason: View['status']) {
    if (closed) return;
    closed = true;
    clearTimeout(expiry);
    commands.clear();
    actors.close();
    try { if (reason !== 'offline' && reason !== 'storage') store?.clear(); }
    catch { return streams.stop('storage'); }
    streams.stop(reason);
  }
  function expire() {
    const remaining = expiresMs - Date.now();
    if (remaining <= 0) end('revoked');
    else expiry = setTimeout(expire, Math.min(remaining, 2147483647));
  }
  expire();
  async function command(op: 'create' | 'send', request: Create | Send): Promise<Receipt> {
    if (closed) throw new RemoteError('offline');
    const snapshot = structuredClone(request);
    const envelope = { ...snapshot, v: 1, op };
    requireWire(op === 'create' ? 'Create' : 'Send', envelope);
    const body = canonical(envelope);
    const key = `${snapshot.ref}:${snapshot.commandId}`;
    const previous = commands.get(key);
    if (previous && previous !== body) throw new RemoteError('idReused');
    commands.set(key, body);
    const reply = await actors.post(body, true);
    if (reply.op !== 'receipt' || reply.commandId !== snapshot.commandId) throw new RemoteError('unknownCommit');
    if ('expectedRevision' in snapshot) {
      const revision = Number(snapshot.expectedRevision) + (reply.outcome === 'committed' ? 1 : 0);
      if (reply.epoch !== snapshot.epoch || reply.revision !== String(revision)) throw new RemoteError('unknownCommit');
    } else if (reply.outcome !== 'committed' || reply.revision !== '0') throw new RemoteError('unknownCommit');
    return reply;
  }
  return {
    create: (request: Create) => command('create', request),
    send: (request: Send) => command('send', request),
    get: actors.get, find: actors.find, subscribe: streams.subscribe, watch: streams.watch,
    disconnect: () => end('offline'), logout: () => end('revoked'),
  };
}
