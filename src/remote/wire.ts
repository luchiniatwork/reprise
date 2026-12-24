import schema from '../../specs/protocol/v1/wire.schema.json';

type Booking = `booking/${string}`;
type Order = `order/${string}`;
type Proof = `proof/${string}`;
export type Ref = Booking | Order | Proof;
export type Create = { commandId: string } & (
  | { ref: Booking; version: '1'; input: { showId: string; customerId: string } }
  | { ref: Order; version: '1' | '2'; input: { customerId: string } }
  | { ref: Proof; version: '1'; input: { issue: string } });
export type Send = { commandId: string; epoch: string; expectedRevision: string } & (
  | { ref: Booking; event: { type: 'RESERVE'; seatId: string } | { type: 'CONFIRM' | 'ADMIT' } }
  | { ref: Order; event: { type: 'PAYMENT_RECEIVED' | 'DISPATCHED' | 'CANCEL' } }
  | { ref: Proof; event: { type: 'REVIEW'; approved: boolean } });
export type Filter = { state?: string; tag?: string } & (
  | { machine: 'booking'; version?: '1'; showId?: string }
  | { machine: 'Order'; version?: '1' | '2'; customerId?: string }
  | { machine: 'Proof'; version?: '1' });
export type Head = { epoch: string; revision: string };
export type Item = Head & { status: 'active' | 'done'; value: string[]; paths: string[]; tags: string[] } & (
  | { ref: Booking; machine: 'booking'; version: '1'; view: { showId: string; seatId: string | null } }
  | { ref: Order; machine: 'Order'; version: '1' | '2'; view: { customerId: string } }
  | { ref: Proof; machine: 'Proof'; version: '1'; view: { issue: string } });
export type Receipt = Head & { v: 1; op: 'receipt'; commandId: string } & (
  | { outcome: 'committed' } | { outcome: 'rejected'; reason: 'unhandled' | 'denied' | 'failed' });
export type Target = { ref: Ref } | { filter: Filter; limit: number };
export type Applied = { cursor: string; items: Item[] };
export type Frame = { v: 1; sub: string } & (
  | { op: 'reset' | 'cancelled' }
  | { op: 'error'; code: 'notFound' | 'forbidden' }
  | { op: 'ready' } & Applied
  | { op: 'resumed'; cursor: string }
  | { prev: string; cursor: string } & (
    | { op: 'synced' }
    | { op: 'snapshot' | 'enter' | 'update'; item: Item }
    | { op: 'leave'; ref: Ref }
    | { op: 'window'; items: Item[] }));

type Code = 'invalid' | 'upgradeRequired' | 'invalidPage' | 'unauthenticated' | 'forbidden' | 'notFound'
  | 'exists' | 'idReused' | 'conflict' | 'tooLarge' | 'unsupportedMedia' | 'unavailable' | 'unknownCommit'
  | 'offline' | 'protocol' | 'storage';
export class RemoteError extends Error {
  constructor(readonly code: Code, readonly head?: Head) { super(code); }
}

// Interpret just the closed v1 schema vocabulary. No local machine definitions.
interface Rule {
  $ref?: string; oneOf?: Rule[]; const?: unknown; enum?: unknown[]; type?: string;
  minimum?: number; maximum?: number; pattern?: string; minLength?: number; maxLength?: number;
  minItems?: number; maxItems?: number; uniqueItems?: boolean; items?: Rule;
  required?: string[]; properties?: Record<string, Rule | undefined>; additionalProperties?: boolean;
}
const definitions: Record<string, Rule> = schema.$defs;
function matches(rule: Rule, x: unknown): boolean {
  if (rule.$ref) return matches(definitions[rule.$ref.slice('#/$defs/'.length)], x);
  if (rule.oneOf) return rule.oneOf.filter(r => matches(r, x)).length === 1;
  if ('const' in rule) return rule.const === x;
  if (rule.enum) return rule.enum.includes(x);
  switch (rule.type) {
    case 'null': return x === null;
    case 'boolean': return typeof x === 'boolean';
    case 'integer': return typeof x === 'number' && Number.isInteger(x) && x >= rule.minimum! && x <= rule.maximum!;
    case 'string': return typeof x === 'string' && !/[\uD800-\uDFFF]/u.test(x)
      && [...x].length >= (rule.minLength ?? 0) && [...x].length <= (rule.maxLength ?? Infinity)
      && (!rule.pattern || new RegExp(rule.pattern, 'u').test(x));
    case 'array': return Array.isArray(x) && x.length >= (rule.minItems ?? 0) && x.length <= (rule.maxItems ?? Infinity)
      && (!rule.uniqueItems || new Set(x).size === x.length) && x.every(i => matches(rule.items!, i));
    case 'object': return rule.additionalProperties === false && !!x && typeof x === 'object' && !Array.isArray(x)
      && rule.required!.every(k => Object.hasOwn(x, k)) && Object.entries(x).every(([k, value]) =>
        Object.hasOwn(rule.properties!, k) && matches(rule.properties![k]!, value));
    default: return false;
  }
}

export function requireWire(name: string, value: unknown) {
  if (!Object.hasOwn(definitions, name) || !matches(definitions[name], value)) throw new RemoteError('invalid');
}

// Check the parts JSON.parse would erase. JSON.parse still checks the full grammar.
type Reply = Receipt | { op: 'actor'; item: Item } | { op: 'page'; items: Item[]; next: string | null }
  | ({ op: 'error'; code: Code } & Partial<Head>);
export function decode(name: 'ServerFrame', text: string): Frame;
export function decode(name: 'Response', text: string): Reply;
export function decode(name: 'ServerFrame' | 'Response', text: string): Frame | Reply {
  try {
    if (typeof text !== 'string' || new TextEncoder().encode(text).length > 131072) throw 0;
    const levels: Set<string>[] = [];
    for (const [token] of text.matchAll(/"(?:[^"\\]|\\[\s\S])*"[ \t\r\n]*:?|[{}[\]]|[-+\d.eE]+/g)) {
      if (token === '{' || token === '[') {
        if (levels.push(new Set()) > 8) throw 0;
      } else if (token === '}' || token === ']') levels.pop();
      else if (token.endsWith(':')) {
        const key = JSON.parse(token.slice(0, -1));
        const keys = levels.at(-1)!;
        if (keys.has(key)) throw 0;
        keys.add(key);
      } else if (/^[-+\d.]/.test(token) && (!/^\d+$/.test(token) || !Number.isSafeInteger(Number(token)))) throw 0;
    }
    const value = JSON.parse(text);
    requireWire(name, value);
    return value;
  } catch { throw new RemoteError('protocol'); }
}

export function activeLeaf(item: Item, name: string, tag?: string) {
  return item.status === 'active' && item.value.length === 1 && item.value[0] === name
    && item.paths.length === 1 && item.paths[0] === name
    && (tag === undefined ? !item.tags.length : item.tags.length === 1 && item.tags[0] === tag);
}

// These labels belong to the host, not the chart. Check standalone baselines
// too: the next edit may use a ready, enter or restored row as its predecessor.
export function bookingProgress(item: Item) {
  if (item.machine !== 'booking' || ![...item.value, ...item.paths].some(x => x === 'recovering' || x === 'needsReview')) return;
  const tag = item.tags[0];
  if (item.epoch === '1' && item.view.seatId !== null) {
    if (activeLeaf(item, 'recovering', tag) && (tag === 'fenced' || tag === 'released' || tag === 'corrected')) return tag;
    if (activeLeaf(item, 'needsReview', tag) && (!tag || tag === 'released' || tag === 'corrected')) return 'needsReview';
  }
  throw new RemoteError('protocol');
}

export function checkItems(target: Target, items: Item[]) {
  items.forEach(bookingProgress);
  if ('ref' in target) {
    if (items.length !== 1 || items[0].ref !== target.ref) throw new RemoteError('protocol');
    return;
  }
  const { filter: f, limit } = target;
  if (items.length > limit || items.some((row, i) => (i > 0 && items[i - 1].ref >= row.ref)
    || row.machine !== f.machine || (f.version && row.version !== f.version)
    || (f.state && !row.paths.includes(f.state)) || (f.tag && !row.tags.includes(f.tag))
    || (f.machine === 'booking' && f.showId && row.machine === 'booking' && row.view.showId !== f.showId)
    || (f.machine === 'Order' && f.customerId && row.machine === 'Order' && row.view.customerId !== f.customerId))) {
    throw new RemoteError('protocol');
  }
}

export function canonical(value: unknown): string {
  return JSON.stringify(value, (_, x) => x && typeof x === 'object' && !Array.isArray(x)
    ? Object.fromEntries(Object.keys(x).sort().map(k => [k, x[k]])) : x);
}
