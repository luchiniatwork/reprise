import type { PublicEvent } from '../contract.ts';
import { canonical, Invalid } from '../compiler/data.ts';
import type { Effect, Ingress, Outcome, Projection, Search } from '../runtime/contract.ts';
import type { Options } from '../runtime.ts';
import { Divergence } from '../runtime/divergence.ts';
import type { Compilation, LeanArchive, LeanCheckpoint, LeanDecision, LeanDefinition, LeanEntry,
  LeanJournal, LeanRequestRead, LeanSnapshot, RequestScan, Scan } from './contract.ts';

// No process, file or network imports here. The caller owns the trusted transport.
export interface Transport {
  local(method: string, args: unknown[]): Promise<unknown>;
  compile(machine: unknown, bindings?: unknown): Promise<Compilation>;
  initialize(definition: LeanDefinition, input: unknown): Promise<LeanDecision>;
  step(definition: LeanDefinition, snapshot: LeanSnapshot, recorded: unknown): Promise<LeanDecision>;
}

export const sessionFeatures = Object.freeze([
  'model', 'cedar', 'mutate', 'batch', 'replay', 'fork', 'explore', 'eventTypes', 'check', 'search', 'requests',
] as const);

const required = {
  kernel: 'lean', format: 'statechart/1', profile: 'reprise-core/1', journal: 'reprise-local/1',
  properties: 'reprise-properties/1',
  features: sessionFeatures,
} as const;

// This is the expected private wire contract, not a fallback for an old binary.
const expectedDescription = {
  capabilities: required,
  execution: { writer: 'session-local', durable: false, statelessStep: true, dispatch: false },
  discovery: { eventTypes: 'structural', payloadCheck: 'explore', generatesPayloads: false },
  exploration: { strategy: 'breadth-first', requiresSamples: true,
    bounds: ['maxDepth', 'maxStates', 'maxSteps'], earlyExitOnMatch: false },
  history: { replay: 'recompute', workerOutcomes: 'recorded', fork: 'sandbox' },
  limits: { actors: 32, settlement: 100, collection: 256, selectorStages: 8, selectorUnits: 16384 },
} as const;

type Handle = { handle: number; timeline: string; sandbox: boolean };
type Interval = { from?: LeanCheckpoint; to?: number };
type Replay = { entries: LeanEntry[]; checkpoint: LeanCheckpoint | null };
type Exploration = {
  samples: Search['samples']; limits: string[];
  nodes: { path: number[]; decision: LeanDecision }[];
  edges: { from: number; sample: number; to: number | null; decision: LeanDecision }[];
};
export type Run = { input: unknown; recorded: unknown[] };
type Call = <T>(method: string, ...args: unknown[]) => Promise<T>;

export function copy<T>(data: T): T {
  return JSON.parse(canonical(data));
}

export type LeanActor = ReturnType<typeof writer>;
function writer(call: Call, { handle, timeline, sandbox }: Handle) {
  const listeners = new Set<(projection: Projection) => void>();
  let writing = false;
  const append = async (method: string, ...args: unknown[]) => {
    if (writing) throw new Error('Reentrant writes are not allowed');
    writing = true;
    try {
      const entry = await call<LeanEntry>(method, handle, ...args);
      if (entry.decision.outcome === 'accepted') {
        for (const listener of [...listeners]) {
          try { listener(copy(entry.decision.projection)); } catch { /* Already committed. */ }
        }
      }
      return entry;
    } finally {
      writing = false;
    }
  };
  const explore = (options: Search) => call<Exploration>('explore', handle, options);
  return Object.freeze({
    timeline, sandbox,
    send: (event: unknown) => append('send', event),
    record: (cause: Ingress) => append('record', cause),
    resolve: (effect: Effect, outcome: Outcome) => append('resolve', effect, outcome),
    advance: (tick: number) => append('advance', tick),
    subscribe(listener: (projection: Projection) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    getSnapshot: () => call<Projection | null>('getSnapshot', handle),
    inspect: () => call<LeanJournal>('inspect', handle),
    at: (revision: number) => call<LeanCheckpoint>('at', handle, revision),
    eventTypes: (revision: number) => call<string[]>('eventTypes', handle, revision),
    replay: (interval: Interval = {}) => call<Replay>('replay', handle, interval),
    export: () => call<LeanArchive>('export', handle),
    explore,
    async checkEvents<T extends PublicEvent>(events: readonly T[]) {
      if (!Array.isArray(events) || events.length > 256) throw new Error('Expected at most 256 command candidates');
      const commands: readonly T[] = copy(events);
      const samples = commands.map(event => ({ recorded: { kind: 'event' as const, event } }));
      // One edge per candidate, even if two lead to the same state. A depth
      // cutoff at the next layer is expected; dropping a root edge is not.
      const { nodes, edges, limits } = await explore({
        samples, maxDepth: 1, maxSteps: commands.length, maxStates: commands.length + 1,
      });
      const revision = nodes[0]?.decision.snapshot?.revision;
      if (revision === undefined || edges.length !== commands.length ||
          limits.some(limit => limit !== 'maxDepth') ||
          edges.some((edge, i) => edge.from !== 0 || edge.sample !== i)) {
        throw new Error('Incomplete command exploration');
      }
      const outcomes = edges.map(edge => edge.decision.outcome);
      return { revision, outcomes, accepted: commands.filter((_, i) => outcomes[i] === 'accepted') };
    },
    async fork(revision: number, fresh: string): Promise<LeanActor> {
      return writer(call, await call<Handle>('fork', handle, revision, fresh));
    },
    reads: () => call<LeanRequestRead[][]>('reads', handle),
    scanRequests: (search: Search) => call<RequestScan>('requests', handle, search),
    scan: (rules: unknown, search?: Search) => search === undefined
      ? call<Scan>('check', handle, rules) : call<Scan>('search', handle, rules, search),
    async close() {
      await call<null>('close', handle);
      listeners.clear();
    },
  });
}

export type Session = Awaited<ReturnType<typeof connect>>;
export async function connect(transport: Transport) {
  async function call<T>(method: string, ...args: unknown[]): Promise<T> {
    const reply = await transport.local(method, copy(args));
    if (reply && typeof reply === 'object' && Object.keys(reply).length === 1) {
      if ('invalid' in reply && typeof reply.invalid === 'string') throw new Error(reply.invalid);
      if ('divergence' in reply) {
        const d = reply.divergence as Divergence;
        throw new Divergence(d.position, d.cause, d.path, d.recorded, d.computed);
      }
      if ('value' in reply) return reply.value as T;
    }
    throw new Error('Invalid local response');
  }
  const capabilities = await call<typeof required>('capabilities');
  if (canonical(capabilities) !== canonical(required)) throw new Error('Incompatible Lean capabilities');
  return Object.freeze({
    capabilities,
    async describe() {
      const result = await call<typeof expectedDescription>('describe');
      if (canonical(result) !== canonical(expectedDescription)) throw new Error('Incompatible Lean description');
      return result;
    },
    async compile(machine: unknown, bindings?: unknown): Promise<Compilation> {
      try {
        const source = copy(bindings === undefined ? { machine } : { machine, bindings });
        return transport.compile(source.machine, source.bindings);
      } catch (error) {
        if (error instanceof Invalid) return { ok: false, diagnostics: error.diagnostics };
        throw error;
      }
    },
    async initialize(definition: LeanDefinition, input: unknown) {
      return transport.initialize(copy(definition), copy(input));
    },
    async step(definition: LeanDefinition, snapshot: LeanSnapshot, recorded: unknown) {
      return transport.step(copy(definition), copy(snapshot), copy(recorded));
    },
    async batch(definition: LeanDefinition, runs: Run[]) {
      const histories = copy(runs);
      const lengths = histories.map(run => run.recorded.length + 1);
      const results = await call<LeanDecision[][]>('batch', definition, histories);
      if (results.length !== lengths.length || results.some((ds, i) => ds.length !== lengths[i])) {
        throw new Error('Incomplete native batch');
      }
      return results;
    },
    async createActor(options: Options) { return writer(call, await call<Handle>('create', options)); },
    async importJournal(archive: unknown) { return writer(call, await call<Handle>('import', archive)); },
  });
}
