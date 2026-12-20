import type { PublicEvent } from '../contract.ts';
import { PROFILE, type Actor, type Edge } from '../extended-contract.ts';
import { within } from './chart.ts';
import { exact, readRecorded, record, type Delivery } from './ingress.ts';
import { Tree, type Scopes } from './tree.ts';

type Refusal = 'denied' | 'unhandled';

// One implementation of selection, microsteps and FIFO settlement for both profiles.
export class Turn extends Tree {
  private apply(actor: Actor, edges: Edge[], extra: Scopes = {}) {
    const id = actor.incarnation;
    const chart = this.chart(id);
    for (const edge of edges) {
      this.charge();
      this.trace.push({ actor: id, kind: 'take', transition: edge.id });
    }
    if (edges.length && edges.every(edge => !edge.target)) {
      for (const edge of edges) this.act(actor, edge, extra);
      return;
    }

    const before = chart.active(actor.value);
    const exiting = chart.exiting(edges, before);
    const exited = new Set(exiting);
    // Only completions whose entire finishing configuration survives are still valid.
    const retained = before.filter(path => !exited.has(path));
    const complete = new Set(chart.completed(retained));
    actor.queue = actor.queue.filter(item => item.kind === 'raise' || complete.has(item.node));
    for (const path of exiting) {
      const node = chart.nodes.get(path)!;
      if (chart.definition.profile === PROFILE && (node.initial || node.regions)) {
        actor.history[path] = actor.value.filter(leaf => within(path, leaf));
      }
      this.exit(actor, node);
    }
    for (const edge of edges) this.act(actor, edge, extra);
    actor.value = chart.leaves(actor, edges, exited);
    const active = chart.active(actor.value);
    const kept = new Set(retained);
    for (const path of active) {
      if (!kept.has(path)) this.enter(actor, chart.nodes.get(path)!);
    }
    if (chart.nodes.get(active[0])!.final) {
      actor.status = 'done';
      actor.queue = [];
      this.stopDescendants(id);
      if (actor.parent !== null) this.draft.mail.push({ kind: 'finish', actor: id });
      return;
    }
    for (const node of chart.completed(active)) {
      if (!complete.has(node)) actor.queue.push({ kind: 'complete', node });
    }
  }

  private dispatch(actor: Actor, event: PublicEvent): Refusal | undefined {
    const { edges, denied } = this.chart(actor.incarnation).select(actor, this.trace, event);
    if (!edges.length) return denied ? 'denied' : 'unhandled';
    this.apply(actor, edges, { event });
  }

  private settle(actor: Actor) {
    const id = actor.incarnation;
    const chart = this.chart(id);
    while (actor.status === 'active') {
      const { edges } = chart.select(actor, this.trace);
      if (edges.length) {
        this.apply(actor, edges);
        continue;
      }
      const item = actor.queue.shift();
      if (!item) break;
      this.charge();
      if (item.kind === 'raise') {
        this.trace.push({ actor: id, kind: 'dequeue', event: item.event });
        this.dispatch(actor, { type: item.event });
      } else {
        this.trace.push({ actor: id, ...item });
        const completion = chart.groups.get(`${item.node}:complete`);
        if (completion) this.apply(actor, completion);
      }
    }
  }

  private drain() {
    const { mail } = this.draft;
    while (mail.length) {
      this.charge();
      const item = mail.shift()!;
      const id = item.actor;
      const actor = this.find(id);
      if (!actor || (item.kind === 'message' && (!this.find(item.from) || actor.status === 'done'))) {
        this.trace.push({ actor: id, kind: 'drop' });
      } else if (item.kind === 'start') {
        this.trace.push({ actor: id, kind: 'start' });
        this.apply(actor, []);
        this.settle(actor);
      } else if (item.kind === 'message') {
        this.trace.push({ actor: id, kind: 'message', from: item.from, event: item.event.type });
        if (!this.dispatch(actor, item.event)) this.settle(actor);
      } else {
        this.trace.push({ actor: id, kind: 'finish' });
        this.remove(id);
        if (!actor.owner) continue;
        const parent = this.find(actor.parent!)!;
        const completion = this.chart(parent.incarnation).groups.get(`${actor.owner}:childDone`);
        if (completion) {
          this.apply(parent, completion);
          this.settle(parent);
        }
      }
    }
  }

  private advance(to: number) {
    const { draft } = this;
    while (draft.timers.length && draft.timers[0].deadline <= to) {
      this.charge();
      const { actor: id, occurrence, deadline, transition } = draft.timers.shift()!;
      draft.time = deadline;
      this.trace.push({ actor: id, kind: 'fire', occurrence, deadline, transition });
      const actor = this.find(id)!;
      const chart = this.chart(id);
      const edge = chart.definition.graph.transitions.find(item => item.id === transition)!;
      if (chart.enabled(edge, actor, this.trace)) {
        this.apply(actor, [edge]);
        this.settle(actor);
        this.drain();
      }
    }
    draft.time = to;
  }

  initialize() {
    const root = this.draft.actors[0];
    this.apply(root, []);
    this.settle(root);
    this.drain();
  }

  step(value: unknown): Refusal | Extract<Delivery, string> | undefined {
    let actor = this.draft.actors[0];
    if (this.chart(0).definition.profile === PROFILE) {
      const data = record(value);
      if (data?.kind === 'advance') {
        const { to } = data;
        if (!exact(data, ['kind', 'to']) || typeof to !== 'number' || !Number.isSafeInteger(to) || to < this.draft.time) {
          return 'invalid';
        }
        this.advance(to === 0 ? 0 : to);
        return;
      }
      if (data?.kind === 'deliver') {
        const id = data.actor;
        if (!exact(data, ['kind', 'actor', 'recorded']) || typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) {
          return 'invalid';
        }
        const target = this.find(id);
        if (!target) return 'stale';
        actor = target;
        value = data.recorded;
      }
    }
    const chart = this.chart(actor.incarnation);
    const delivery = readRecorded(value, chart.definition, actor.pending);
    if (typeof delivery === 'string') return delivery;
    if (delivery.kind === 'event') {
      const refusal = this.dispatch(actor, delivery.event);
      if (refusal) return refusal;
    } else {
      const { id, generation } = delivery;
      actor.pending = actor.pending.filter(item => item.generation !== generation);
      const owner = chart.definition.graph.nodes.find(node => node.invoke?.id === id)!;
      const trigger = delivery.kind === 'done' ? 'onDone' : 'onError';
      this.apply(actor, chart.groups.get(`${owner.id}:${trigger}`)!,
        delivery.kind === 'done' ? { result: delivery.result } : { error: delivery.error });
    }
    this.settle(actor);
    this.drain();
  }
}
