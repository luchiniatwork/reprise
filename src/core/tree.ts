import {
  WORK_LIMIT, TREE_LIMIT, type Context, type Definition, type Fields, type Invocation,
  type Actions, type Actor, type Child, type Edge, type Intent,
  type Snapshot, type State, type Trace,
} from '../contract.ts';
import { Chart } from './chart.ts';
import { evaluate, evaluatePatch, Failure, type RequestRead } from './evaluate.ts';

export type Draft = Omit<Snapshot, 'profile'>;
export type Scopes = Record<string, Context>;

export function increment(counter: number) {
  if (counter === Number.MAX_SAFE_INTEGER) throw new Failure('overflow');
  return counter + 1;
}

function actor(machine: Definition, input: Fields, incarnation: number): Actor {
  return {
    fingerprint: machine.fingerprint, parent: null, incarnation, slot: null, owner: null,
    input, status: 'active', value: [], context: Object.fromEntries(Object.entries(machine.context).map(([key, v]) =>
      [key, Array.isArray(v) ? [...v] : v])), pending: [], history: {}, queue: [],
  };
}

export function initial(machine: Definition, input: Fields): Draft {
  return {
    fingerprint: machine.fingerprint, revision: 0, time: 0, generation: 0, occurrence: 0, incarnation: 0,
    actors: [actor(machine, input, 0)], timers: [], mail: [],
  };
}

// A transaction owns this entire draft. No scheduler, workers or external registry.
export class Tree {
  readonly charts = new Map<number, Chart>();
  readonly intents: Intent[] = [];
  readonly trace: Trace[] = [];
  private spent = 0;

  constructor(machine: Definition, readonly draft: Draft, private readonly reads?: RequestRead[]) {
    this.charts.set(0, new Chart(machine));
    for (const actor of draft.actors.slice(1)) {
      const parent = this.chart(actor.parent!).definition;
      this.charts.set(actor.incarnation, new Chart(parent.children[actor.slot!]));
    }
  }

  charge() {
    if (this.spent === WORK_LIMIT) throw new Failure('limit');
    this.spent++;
  }

  chart(id: number) { return this.charts.get(id)!; }
  find(id: number) { return this.draft.actors.find(item => item.incarnation === id); }
  private child(parent: number, slot: string) {
    return this.draft.actors.find(item => item.parent === parent && item.slot === slot);
  }

  private start(parent: number, spec: Child, owner: string | null, scopes: Scopes) {
    const { draft } = this;
    const machine = this.chart(parent).definition;
    const slot = spec.child;
    if (this.child(parent, slot)) throw new Failure('type');
    if (draft.actors.length === TREE_LIMIT) throw new Failure('limit');
    const definition = machine.children[slot];
    const input = evaluate(spec.input, definition.input, scopes);
    const incarnation = increment(draft.incarnation);
    draft.incarnation = incarnation;
    draft.actors.push({ ...actor(definition, input, incarnation), parent, owner, slot });
    this.charts.set(incarnation, new Chart(definition));
    this.trace.push({ actor: parent, kind: owner ? 'invokeChild' : 'spawn', slot, child: incarnation });
    draft.mail.push({ kind: 'start', actor: incarnation });
  }

  private cancel(actor: number, node?: string) {
    this.draft.timers = this.draft.timers.filter(timer => {
      if (timer.actor !== actor || (node && timer.node !== node)) return true;
      const { transition, occurrence, deadline } = timer;
      this.trace.push({ kind: 'cancel', actor, transition, occurrence, deadline });
      return false;
    });
  }

  private stopWorker(actor: number, { id, generation }: Invocation) {
    this.intents.push({ kind: 'stop', actor, id, generation });
  }

  private stop(actor: Actor) {
    const { incarnation, slot, parent } = actor;
    this.stopDescendants(incarnation);
    this.cancel(incarnation);
    for (const pending of actor.pending) this.stopWorker(incarnation, pending);
    this.trace.push({ kind: 'stopChild', actor: parent!, slot: slot!, child: incarnation });
    this.remove(incarnation);
  }

  stopDescendants(id: number) {
    // Depth bounded by TREE_LIMIT, siblings in allocation order.
    for (const child of this.draft.actors.filter(item => item.parent === id)) this.stop(child);
  }

  remove(id: number) {
    this.draft.actors = this.draft.actors.filter(item => item.incarnation !== id);
    this.charts.delete(id);
  }

  act(actor: Actor, actions: Actions, extra: Scopes = {}) {
    const { incarnation: id, input, context, parent } = actor;
    const { definition } = this.chart(id);
    const scopes = { input, context, ...extra };
    for (const map of actions.assign) Object.assign(context, evaluatePatch(map, definition.contextSchema, scopes));
    for (const event of actions.raise) actor.queue.push({ kind: 'raise', event });
    if (actions.stop) {
      const current = this.child(id, actions.stop);
      if (current) this.stop(current);
    }
    if (actions.spawn) this.start(id, actions.spawn, null, scopes);
    for (const { to, event, payload } of actions.sendTo ?? []) {
      const target = to === '$parent' ? parent : this.child(id, to)?.incarnation ?? null;
      this.trace.push({ actor: id, kind: 'send', event, to: target });
      if (target === null) {
        this.trace.push({ actor: id, kind: 'drop' });
        continue;
      }
      const schema = this.chart(target).definition.public.events[event];
      const fields = evaluate(payload, schema, scopes);
      this.draft.mail.push({ kind: 'message', actor: target, from: id, event: { type: event, ...fields } });
    }
  }

  exit(actor: Actor, node: State) {
    const id = actor.incarnation;
    this.trace.push({ actor: id, kind: 'exit', node: node.id });
    if (node.exit) this.act(actor, node.exit);
    if (node.invoke) {
      const pending = actor.pending.find(item => item.id === node.invoke!.id);
      if (pending) {
        this.stopWorker(id, pending);
        actor.pending = actor.pending.filter(item => item !== pending);
      }
    }
    if (node.child) {
      const current = this.child(id, node.child.child);
      if (current) this.stop(current);
    }
    if (this.draft.timers.length) this.cancel(id, node.id);
  }

  enter(actor: Actor, node: State) {
    const { incarnation, input, context } = actor;
    const chart = this.chart(incarnation);
    this.trace.push({ actor: incarnation, kind: 'enter', node: node.id });
    if (node.entry) this.act(actor, node.entry);
    if (node.invoke) {
      const { id, src, input: expressions } = node.invoke;
      const schema = chart.definition.bindings.workers[src].request;
      const observe = incarnation === 0 && this.reads ? { state: node.id, reads: this.reads } : undefined;
      const request = Object.freeze(evaluate(expressions, schema, { input, context }, observe));
      const generation = increment(this.draft.generation);
      this.draft.generation = generation;
      const pending = { id, src, generation, request };
      actor.pending.push(pending);
      this.intents.push({ actor: incarnation, kind: 'invoke', ...pending });
    }
    if (node.child) this.start(incarnation, node.child, node.id, { input, context });
    for (const edge of chart.groups.get(`${node.id}:after`) ?? []) this.schedule(incarnation, edge);
  }

  private schedule(actor: number, edge: Edge) {
    const { draft } = this;
    const deadline = draft.time + edge.delay!;
    if (!Number.isSafeInteger(deadline)) throw new Failure('overflow');
    const occurrence = increment(draft.occurrence);
    draft.occurrence = occurrence;
    const timer = { actor, transition: edge.id, occurrence, deadline };
    this.trace.push({ kind: 'schedule', ...timer });
    draft.timers.push({ ...timer, node: edge.source });
    draft.timers.sort((a, b) => a.deadline - b.deadline || a.occurrence - b.occurrence);
  }
}
