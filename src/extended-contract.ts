// Opt-in JSON profile. No changes to v1 artifacts or envelope types.
import type {
  Definition as Single, Diagnostic, Expressions, Fields, Intent as WorkerIntent, Invocation,
  Node, Projection as Public, PublicEvent, Recorded as Envelope, TraceEntry, Transition,
} from './contract.ts';

export const PROFILE = 'reprise-core/2';
export const TREE_LIMIT = 32;

export type Child = { child: string; input: Expressions };
export type Actions = {
  assign: Expressions[];
  raise: string[];
  stop?: string;
  spawn?: Child;
  sendTo?: { to: string; event: string; payload: Expressions }[];
};
export type State = Node & { regions?: string[]; entry?: Actions; exit?: Actions; child?: Child };
export type Edge = Omit<Transition, 'trigger'> & Actions & {
  trigger: Transition['trigger'] | 'after' | 'complete' | 'childDone';
  history?: 'deep' | 'shallow';
  delay?: number;
};
export type Definition = Omit<Single, 'profile' | 'graph'> & {
  profile: typeof PROFILE;
  graph: { nodes: State[]; transitions: Edge[] };
  children: Record<string, Definition>;
};
export type CompileResult = { ok: true; definition: Definition } | { ok: false; diagnostics: Diagnostic[] };

export type Recorded = Envelope | { kind: 'advance'; to: number }
  | { kind: 'deliver'; actor: number; recorded: Envelope };
export type Timer = { actor: number; node: string; transition: string; occurrence: number; deadline: number };
export type Message =
  | { kind: 'start' | 'finish'; actor: number }
  | { kind: 'message'; actor: number; from: number; event: PublicEvent };
export type Actor = {
  incarnation: number;
  parent: number | null;
  slot: string | null;
  owner: string | null;
  fingerprint: string;
  status: 'active' | 'done';
  value: string[];
  input: Fields;
  context: Fields;
  history: Record<string, string[]>;
  pending: Invocation[];
  queue: ({ kind: 'raise'; event: string } | { kind: 'complete'; node: string })[];
};
export type Snapshot = {
  profile: typeof PROFILE;
  fingerprint: string;
  revision: number;
  time: number;
  generation: number;
  occurrence: number;
  incarnation: number;
  actors: Actor[];
  timers: Timer[];
  mail: Message[];
};
export type Projection = Omit<Public, 'value'> & { value: string[] };
export type Intent = WorkerIntent & { actor: number };
export type Trace = { actor: number } & (
  | TraceEntry
  | { kind: 'complete'; node: string }
  | { kind: 'schedule' | 'cancel' | 'fire'; transition: string; occurrence: number; deadline: number }
  | { kind: 'spawn' | 'invokeChild' | 'stopChild'; child: number; slot: string }
  | { kind: 'start' | 'finish' | 'drop' }
  | { kind: 'send'; to: number | null; event: string }
  | { kind: 'message'; from: number; event: string }
);
type Unchanged = { snapshot: Snapshot | null; projection: Projection | null; intents: []; trace: Trace[] };
export type Decision =
  | { outcome: 'accepted'; snapshot: Snapshot; projection: Projection; intents: Intent[]; trace: Trace[] }
  | (Unchanged & { outcome: 'invalid' | 'stale' | 'unknown' | 'unhandled' | 'denied' })
  | (Unchanged & { outcome: 'failed'; error: 'limit' | 'type' | 'overflow' });
