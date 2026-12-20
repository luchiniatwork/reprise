import type { Schema } from '../contract.ts';
import type { Actions, Child, Definition } from '../extended-contract.ts';
import { checked, fail, list, members, name, record, type Raw } from './data.ts';
import { fields, type Scopes } from './expressions.ts';

export type Relations = {
  children: Definition['children'];
  parent?: Record<string, Schema>;
};
export type Slots = Relations & { invoked: Set<string> };

export function alternatives<T>(value: unknown, path: string, read: (item: unknown, at: string, index: number) => T): T[] {
  if (!Array.isArray(value)) return [read(value, path, 0)];
  return checked(list(value, path, true), (item, i) => read(item, `${path}/${i}`, i));
}

export const actionKeys = ['assign', 'raise', 'stop', 'spawn', 'sendTo'];

function slot(value: unknown, path: string, slots: Slots, dynamic: boolean) {
  const id = name(value, path);
  if (!Object.hasOwn(slots.children, id)) fail('reference', path, 'Unknown child slot');
  if (dynamic && slots.invoked.has(id)) fail('reference', path, 'Cannot spawn or stop a state-owned child');
  return id;
}

export function child(raw: Raw, path: string, scopes: Scopes, slots: Slots, dynamic: boolean): Child {
  members(raw, path, dynamic ? ['child', 'input'] : ['child', 'input', 'onDone'], ['child', 'input']);
  const id = slot(raw.child, `${path}/child`, slots, dynamic);
  if (!dynamic) {
    if (slots.invoked.has(id)) fail('duplicate', `${path}/child`, 'Duplicate invoked child slot');
    slots.invoked.add(id);
  }
  return { child: id, input: fields(raw.input, `${path}/input`, slots.children[id].input, 'request', scopes) };
}

export function actions(raw: Raw, path: string, scopes: Scopes, events: Record<string, Schema>, slots?: Slots): Actions {
  const assign = raw.assign === undefined ? [] : alternatives(raw.assign, `${path}/assign`, (item, at) =>
    fields(item, at, scopes.context, 'assign', scopes));
  const raise = raw.raise === undefined ? [] : checked(list(raw.raise, `${path}/raise`, true), (item, i) => {
    const at = `${path}/raise/${i}`;
    if (typeof item !== 'string' || !Object.hasOwn(events, item)) fail('reference', at, 'Unknown event');
    if (Object.keys(events[item]).length) fail('type', at, 'Raised events require an empty schema');
    return item;
  });
  const result: Actions = { assign, raise };
  if (!slots) return result;
  if (raw.stop !== undefined) result.stop = slot(raw.stop, `${path}/stop`, slots, true);
  if (raw.spawn !== undefined) {
    const at = `${path}/spawn`;
    result.spawn = child(record(raw.spawn, at), at, scopes, slots, true);
  }
  if (raw.sendTo !== undefined) {
    result.sendTo = checked(list(raw.sendTo, `${path}/sendTo`, true), (value, i) => {
      const at = `${path}/sendTo/${i}`;
      const item = record(value, at);
      const keys = ['to', 'event', 'payload'];
      members(item, at, keys, keys);
      const to = item.to === '$parent' ? item.to : slot(item.to, `${at}/to`, slots, false);
      const recipient = to === '$parent' ? slots.parent : slots.children[to].public.events;
      if (!recipient) fail('reference', `${at}/to`, 'Root has no parent');
      const event = item.event;
      if (typeof event !== 'string' || !Object.hasOwn(recipient, event)) fail('reference', `${at}/event`, 'Unknown recipient event');
      return { to, event, payload: fields(item.payload, `${at}/payload`, recipient[event], 'request', scopes) };
    });
  }
  return result;
}
