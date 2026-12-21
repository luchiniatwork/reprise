import { canonical, checkItems, decode, RemoteError, requireWire,
  type Applied, type Filter, type Frame, type Item, type Ref, type Target } from './wire.ts';

// A store belongs to one exclusive client. A write replaces the whole pair or throws.
export interface ResumeStore {
  bind(owner: string): void;
  load(key: string): Applied | undefined;
  save(key: string, value: Applied | undefined): void;
  clear(): void;
}
export type View = {
  status: 'connecting' | 'offline' | 'ready' | 'resumed' | 'synced' | 'change' | 'reset' | 'cancelled'
    | 'notFound' | 'forbidden' | 'revoked' | 'storage' | 'protocol';
  stale: boolean;
  items: Item[];
};
type Listener = (view: View) => void;
type Sub = { key: string; target: Target; listener: Listener; applied?: Applied; attached: boolean; barrier?: string };
const protocol = 'reprise.v1.view1';

function replace(target: Target, current: Applied, frame: Extract<Frame, { prev: string }>): Applied {
  const items = current.items.slice();
  if (frame.prev !== current.cursor || ('ref' in target) !== (frame.op === 'snapshot')) throw new RemoteError('protocol');
  if (frame.op === 'synced') return { items, cursor: frame.cursor };
  if (frame.op === 'window') return { items: frame.items, cursor: frame.cursor };
  const index = items.findIndex(i => i.ref === (frame.op === 'leave' ? frame.ref : frame.item.ref));
  if ((index < 0) !== (frame.op === 'enter')) throw new RemoteError('protocol');
  if (frame.op === 'leave') items.splice(index, 1);
  else if (frame.op === 'enter') {
    items.push(frame.item);
    items.sort((a, b) => a.ref < b.ref ? -1 : 1);
  } else {
    const prior = items[index];
    if (prior.epoch !== frame.item.epoch || Number(prior.revision) + 1 !== Number(frame.item.revision)) {
      throw new RemoteError('protocol');
    }
    items[index] = frame.item;
  }
  return { items, cursor: frame.cursor };
}

function deliver(sub: Sub, status: View['status']) {
  // Never publish an unverified disk read. Give consumers a detached view only.
  const items = sub.attached ? structuredClone(sub.applied!.items) : [];
  try { sub.listener({ status, stale: !sub.attached || sub.barrier !== undefined, items }); } catch { /* Isolate observers. */ }
}

export function feed(origin: string, authorization: () => string, store: ResumeStore | undefined,
  end: (reason: View['status']) => void, probe: (target: Target) => Promise<Item[]>) {
  const subs = new Map<string, Sub>();
  // An opening name occupies a slot, but is not yet safe to cancel on wire.
  const cancelling = new Map<string, 'opening' | 'sent'>();
  let socket: WebSocket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let counter = 0, delay = 250;

  function detach() {
    clearTimeout(timer);
    timer = undefined;
    const old = socket;
    socket = undefined;
    cancelling.clear();
    old?.close();
  }
  function stop(reason: View['status']) {
    detach();
    const active = [...subs.values()];
    subs.clear();
    for (const sub of active) {
      sub.applied = undefined;
      sub.attached = false;
      deliver(sub, reason);
    }
  }
  function checkHealth() {
    // A responsive peer must not mask another target stuck in replay or
    // failing its HTTP probe on every connection.
    if (socket && [...subs.values()].every(s => s.attached && s.barrier === undefined)) delay = 250;
  }
  function retry() {
    detach();
    if (!subs.size) return;
    timer = setTimeout(() => { timer = undefined; connect(); }, delay);
    delay = Math.min(15000, delay * 2);
    for (const sub of subs.values()) {
      sub.attached = false;
      deliver(sub, 'offline');
    }
  }
  function save(sub: Sub, value?: Applied) {
    try { store?.save(sub.key, value); }
    catch { end('storage'); return false; }
    sub.applied = value;
    return true;
  }
  function reset(sub: Sub) {
    if (!save(sub)) return;
    sub.attached = false;
    deliver(sub, 'reset');
    // A gap may still have queued messages. Fence the old socket, resume its peers.
    retry();
  }
  // Only direct roots have monotone revisions. Probe those over HTTP but
  // advance only via the feed. A watch must wait for its ordered synced frame.
  let checks = Promise.resolve();
  function synchronize(sub: Sub, ws = socket) {
    checks = checks.then(async () => {
      if (ws !== socket || !sub.attached) return;
      const before = sub.applied;
      const cut = canonical(await probe(sub.target));
      if (ws !== socket || !sub.attached) return;
      if (canonical(sub.applied!.items) === cut) {
        sub.barrier = undefined;
        checkHealth();
        deliver(sub, 'synced');
      } else if (sub.applied === before) sub.barrier = cut;
      else {
        // A change raced the read; it may already have passed the sampled cut.
        synchronize(sub, ws);
      }
    }).catch(() => { if (ws === socket && sub.attached) retry(); });
  }
  function cancelRemote(name: string) {
    cancelling.set(name, 'sent');
    try { socket!.send(JSON.stringify({ v: 1, op: 'cancel', sub: name })); } catch { retry(); }
  }
  function accept(frame: Frame) {
    const pending = cancelling.get(frame.sub);
    if (pending) {
      // The server retired this name before our cancel arrived. Fence the
      // socket before its unknown-cancel close can revoke unrelated peers.
      if (pending === 'sent' && (frame.op === 'reset' || frame.op === 'error')) return retry();
      if (frame.op === 'cancelled' || frame.op === 'error' || frame.op === 'reset') cancelling.delete(frame.sub);
      else if (pending === 'opening' && (frame.op === 'ready' || frame.op === 'resumed')) cancelRemote(frame.sub);
      return;
    }
    const sub = subs.get(frame.sub);
    if (!sub || frame.op === 'cancelled') return end('protocol');
    if (frame.op === 'error') {
      if (!save(sub)) return;
      subs.delete(frame.sub);
      if (subs.size) checkHealth();
      else detach();
      sub.attached = false;
      return deliver(sub, frame.code);
    }
    if (frame.op === 'reset') return reset(sub);
    let next: Applied;
    try {
      if (frame.op === 'resumed') {
        if (sub.attached || frame.cursor !== sub.applied?.cursor) return reset(sub);
        next = sub.applied;
      } else if (frame.op === 'ready') {
        if (sub.attached && sub.applied?.cursor === frame.cursor) return;
        if (sub.applied) return reset(sub);
        next = { cursor: frame.cursor, items: frame.items };
      } else if ('prev' in frame && sub.attached && sub.applied) {
        if (frame.cursor === sub.applied.cursor) return;
        if (frame.op === 'synced' && sub.barrier === undefined) return reset(sub);
        next = replace(sub.target, sub.applied, frame);
      } else return reset(sub);
      checkItems(sub.target, next.items);
    } catch { return reset(sub); }
    if (next !== sub.applied && !save(sub, next)) return;
    sub.attached = true;
    if (frame.op === 'resumed') {
      sub.barrier = '';
      if ('ref' in sub.target) synchronize(sub);
    } else if (frame.op === 'ready' || frame.op === 'synced' || (sub.barrier && canonical(next.items) === sub.barrier)) {
      sub.barrier = undefined;
    }
    checkHealth();
    deliver(sub, frame.op === 'ready' || frame.op === 'resumed' || frame.op === 'synced' ? frame.op : 'change');
  }
  function open(name: string, sub: Sub) {
    const control = { v: 1, op: 'ref' in sub.target ? 'subscribe' : 'watch', sub: name,
      ...sub.target, after: sub.applied?.cursor, sync: sub.applied && 'filter' in sub.target ? true : undefined };
    try { socket!.send(JSON.stringify(control)); } catch { retry(); }
  }
  function connect() {
    if (timer || socket || !subs.size) return;
    // SAFETY: the client requires Bun 1.4.4. Its constructor supports options absent from lib.dom.
    const Native = WebSocket as unknown as new (url: string, options: {
      protocols: string[]; headers: { Authorization: string }; perMessageDeflate: false;
    }) => WebSocket;
    let ws: WebSocket;
    try {
      ws = new Native(`${origin.replace(/^http/, 'ws')}/v1/feed`, {
        protocols: [protocol], headers: { Authorization: authorization() }, perMessageDeflate: false,
      });
    } catch { return retry(); }
    socket = ws;
    let opened = false;
    timer = setTimeout(() => { if (socket === ws) retry(); }, 10000);
    ws.onopen = () => {
      if (socket !== ws) return;
      if (ws.protocol !== protocol || ws.extensions) return end('protocol');
      opened = true;
      clearTimeout(timer);
      timer = undefined;
      for (const [name, sub] of subs) open(name, sub);
    };
    ws.onmessage = event => {
      if (socket !== ws) return;
      try { accept(decode('ServerFrame', event.data)); } catch { end('protocol'); }
    };
    ws.onclose = event => {
      if (socket !== ws) return;
      if (event.code === 1008) return end('revoked');
      // Upgrade failures hide HTTP status. Check access over authenticated POST.
      const first = subs.values().next().value;
      if (!opened && first) void probe(first.target).catch(() => {});
      retry();
    };
  }
  function attach(query: Target, listener: Listener) {
    authorization();
    const target = structuredClone(query);
    const name = `s${++counter}`;
    const control = { v: 1, op: 'ref' in target ? 'subscribe' : 'watch', sub: name, ...target };
    requireWire('ClientFrame', control);
    const key = canonical(target);
    if (subs.size + cancelling.size >= 16 || [...subs.values()].some(s => s.key === key)) throw new RemoteError('invalid');
    let applied: Applied | undefined;
    try { applied = store?.load(key); } catch { throw new RemoteError('storage'); }
    if (applied) {
      requireWire('FeedToken', applied.cursor);
      requireWire('Items', applied.items);
      checkItems(target, applied.items);
    }
    const sub = { key, target, listener, applied, attached: false };
    subs.set(name, sub);
    if (socket?.readyState === 1) open(name, sub);
    else connect();
    deliver(sub, 'connecting');
    return () => {
      if (!subs.delete(name)) return;
      if (!subs.size) detach();
      else if (socket?.readyState === 1) {
        if (sub.attached) cancelRemote(name);
        else cancelling.set(name, 'opening');
        checkHealth();
      }
      sub.attached = false;
      sub.applied = undefined;
      deliver(sub, 'cancelled');
    };
  }
  return {
    stop,
    subscribe: (ref: Ref, listener: Listener) => attach({ ref }, listener),
    watch: (filter: Filter, listener: Listener, limit = 50) => attach({ filter, limit }, listener),
  };
}
