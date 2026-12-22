import { expect, test } from 'bun:test';
import { bookingHistory, proofHistory } from '../examples/histories.ts';
import { createInspector } from '../src/inspector/model.ts';
import { mount } from '../src/inspector/view.ts';
import { createActor } from '../src/runtime.ts';
import { verificationExample } from '../examples/counterexamples.mjs';
import { searchProperties } from '../src/verification.ts';
import retry from './cases/booking-retry.case.json';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';

// Record what the renderer creates and invoke its actual handlers. Not a browser or AT emulator.
async function inspect(sources, check) {
  let focus;
  class Element {
    children = [];
    attributes = {};
    listeners = {};
    constructor(tag) { this.tag = tag; }
    set innerHTML(_) { throw new Error('Unexpected HTML sink'); }
    set textContent(text) { this.replaceChildren(text); }
    get textContent() { return this.children.map(c => typeof c === 'string' ? c : c.textContent).join(''); }
    get childElementCount() { return this.children.filter(c => c instanceof Element).length; }
    append(...parts) { this.children.push(...parts); }
    replaceChildren(...parts) { this.children = parts; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, handler) { this.listeners[name] = handler; }
    focus() { focus = this; }
    all(tag) {
      return [...(this.tag === tag ? [this] : []), ...this.children.flatMap(c => c instanceof Element ? c.all(tag) : [])];
    }
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  const main = new Element('main'), status = new Element('p');
  const click = title => main.all('button').find(b => b.textContent.startsWith(title)).listeners.click();
  const select = timeline => {
    const picker = main.all('select')[0];
    picker.value = timeline;
    picker.listeners.change();
  };
  const open = async file => {
    const input = main.all('input').find(i => i.type === 'file');
    expect(main.all('label').find(l => l.children.includes(input)).textContent).toBe('Open counterexample');
    input.files = [file];
    await input.listeners.change();
    expect(input.value).toBe('');
    expect(main.inert).toBe(false);
  };
  const submit = (name, values) => {
    const form = main.all('form').find(f => f.all('button')[0].textContent === name);
    for (const field of [...form.all('input'), ...form.all('select')]) {
      expect(form.all('label').some(label => label.children.includes(field) && label.textContent)).toBe(true);
      if (field.type === 'checkbox') {
        field.checked = values[field.name];
        field.listeners.change();
      } else field.value = values[field.name];
    }
    let prevented = false;
    form.listeners.submit({ preventDefault() { prevented = true; } });
    expect(prevented).toBe(true);
  };
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: tag => new Element(tag) } });
    const app = createInspector(sources);
    mount(app, main, status);
    await check({ app, main, status, click, submit, open, select, focused: () => focus });
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}

test('native journal, graph and schema controls operate on actual heads and restore focus', async () => {
  await inspect([await bookingHistory(), await proofHistory()], ({ app, main, status, click, submit, focused }) => {
    expect(main.all('nav')[0].attributes['aria-label']).toBe('Inspect journal attempts');
    expect(main.all('label')[0].all('select')[0].name).toBe('timeline');
    expect(main.all('form')).toHaveLength(0);
    expect(main.all('summary').filter(s => s.textContent === 'Public projection')).toHaveLength(2);
    expect(main.textContent).toContain('M8');
    click('p1 ·');
    expect(focused().attributes['aria-current']).toBe('true');
    expect(main.textContent).toContain('inventory.reserve@1');
    click('Verify from r1');
    expect(status.textContent).toContain('3 entries recomputed');
    click('p0 ·');
    click('Fork r0');
    expect(focused().textContent).toContain('Sandbox controls · sandbox/1');
    expect(focused().tag).toBe('section');
    const headingId = focused().attributes['aria-labelledby'];
    expect(headingId).toBeTruthy();
    const headings = main.all('h2').filter(heading => heading.id === headingId);
    expect(headings).toHaveLength(1);
    expect(headings[0].textContent).toBe('Sandbox controls · sandbox/1');
    expect(focused().all('h2')).toContain(headings[0]);
    expect(main.textContent).toContain('Advance clock');
    const events = () => main.all('button').filter(b => b.textContent.startsWith('Send ')).map(b => b.textContent);
    expect(events()).toEqual(['Send RESERVE']);
    submit('Send RESERVE', { 'RESERVE.seatId': 'A2' });
    expect(events()).toEqual([]);
    expect(main.textContent).toContain('Waiting for a worker result');
    click('Record unknown');
    expect(status.textContent).toContain('unknown · r1');
    submit('Simulate success', { 'Result.reservationId': 'fake-R', 'Receipt.reservationId': 'fake-R' });
    expect(app.view().head.value).toEqual(['reserved']);
    expect(status.textContent).toContain('State: reserved');
    expect(main.all('button').find(b => b.attributes['aria-current'] === 'true').textContent).toContain('State: reserved');
    expect(events()).toEqual(['Send CONFIRM']);
    submit('Send CONFIRM', {});
    expect(events()).toEqual([]);
    submit('Simulate success', { 'Receipt.messageId': 'fake-M' });
    expect(status.textContent).toContain('State: confirmed');
    expect(events()).toEqual(['Send ADMIT']);
    submit('Send ADMIT', {});
    expect(app.view().head.value).toEqual(['admitting']);
    expect(events()).toEqual([]);
    submit('Simulate success', { 'Receipt.admissionId': 'fake-A' });
    expect(status.textContent).toContain('State: admitted');
    expect(events()).toEqual([]);
    expect(main.textContent).toContain('This machine has finished');
    const picker = main.all('select')[0];
    picker.value = 'proof/p1';
    picker.listeners.change();
    expect(focused().name).toBe('timeline');
    const marked = () => main.all('summary').filter(s => s.className === 'here').map(s => s.textContent);
    expect(marked()).toContain('preparing.editorial.waiting · REVIEW → preparing.editorial.approved · guard passed · selected');
    expect(marked()).toContain('preparing.layout.rendering · active');
    expect(marked()).toContain('preparing.editorial.approved · final · active');
    click('p2 ·');
    expect(marked()).toContain('preparing.editorial.waiting · REVIEW → preparing.editorial.approved · guard failed');
    expect(marked()).toContain('preparing.editorial.waiting · REVIEW → deny · denied');
    expect(main.textContent).not.toContain('into sandbox');
    click('p3 ·');
    click('Fork r2');
    submit('Advance clock', { 'Absolute.tick': '1.5' });
    expect(status.textContent).toContain('Check Absolute');
    expect(app.view().clock.time).toBe(5);
    submit('Advance clock', { 'Absolute.tick': '10' });
    expect(main.textContent).toContain('Virtual tick 10');
    expect(main.textContent).toContain('#3 · Renderer');
    submit('Send REVIEW', { 'REVIEW.approved': 'true' });
    submit('Simulate success', { 'Receipt.proofId': 'fake-P' });
    expect(marked()).toContain('busy · onDone → finished · selected');
    expect(app.view().head.value).toEqual(['ready']);
    expect(events()).toEqual([]);
  });
});

test('definition text, malformed causes, payloads, receipts and errors never become markup', async () => {
  const text = '</pre><img src=x onerror=alert(1)><script>bad()</script>';
  const machine = structuredClone(booking);
  machine.recovery.policies.entry.reason = `Source ${text}`;
  const actor = await createActor({ timeline: text, machine, bindings, input: { showId: 'S', customerId: 'C' } });
  actor.send({ type: 'RESERVE', seatId: `Event ${text}` });
  actor.resolve(actor.at(1).pending[0], { kind: 'done', result: { reservationId: 'R' }, receipt: { reservationId: `Receipt ${text}` } });
  actor.send({ type: { toString: text } });
  actor.send(null);
  actor.send({ type: text });
  await inspect([actor], ({ main, status, click }) => {
    expect(status.textContent).toContain(`p5 · ${text} · invalid`);
    expect(main.textContent).toContain(`Source ${text}`);
    click('p3 ·');
    expect(main.textContent).toContain(`"toString": "${text}"`);
    click('p2 ·');
    expect(main.textContent).toContain(`Receipt ${text}`);
    expect(main.textContent).toContain(`Event ${text}`);
    expect(main.all('img')).toEqual([]);
    expect(main.all('script')).toEqual([]);
    const picker = main.all('select')[0];
    picker.value = 'missing';
    picker.listeners.change();
    expect(status.textContent).toBe('Unavailable timeline');
  });
});

async function witness({ start, companion, search }) {
  const { results } = await searchProperties(start, companion, search, 'test');
  expect(results[0].status).toBe('Violated');
  return results[0].counterexample;
}

const file = data => new File([JSON.stringify(data, null, 2)], 'private.json');

test('both demo files open at the failure, stay read-only and support isolated alternatives', async () => {
  const order = await witness(verificationExample('broken-order'));
  const booking = await witness(verificationExample('broken-booking'));
  await inspect([await bookingHistory()], async ({ app, main, open, select, focused, click, submit }) => {
    await open(file(order));
    const { timeline, evidence } = app.view();
    expect(focused().attributes['aria-labelledby']).toBe('failure-title');
    expect(focused().textContent).toContain('Violated · paid-before-shipping · first failure at p1/r1');
    expect(focused().textContent).toContain('previously accepted PAYMENT_RECEIVED');
    expect(focused().textContent).toContain('Trace[0] · take open:on:DISPATCHED:0');
    expect(focused().textContent).toContain('/machine/states/open/on/DISPATCHED');
    expect(main.all('summary').some(s => s.className === 'here' && s.textContent.includes('DISPATCHED → shipped · selected'))).toBe(true);
    expect(main.all('form')).toHaveLength(0);
    expect(app.view()).toMatchObject({ sandbox: false, writable: false, last: 1, entry: { position: 1 } });
    expect(() => app.send('CANCEL', {})).toThrow('sandbox');
    expect(() => app.advance(1)).toThrow('sandbox');
    expect(() => app.fork()).toThrow();
    evidence.previous.revision = 1; // mutating the DOM's copy cannot retarget the fork
    click('Fork before failure · p0/r0');
    expect(focused().textContent).toContain('Sandbox controls · sandbox/1');
    expect(main.textContent).not.toContain('first failure');
    submit('Send PAYMENT_RECEIVED', {});
    submit('Send DISPATCHED', {});
    expect(app.view().head).toMatchObject({ revision: 2, value: ['shipped'] });
    select(timeline);
    expect(app.verify('genesis').entries).toEqual(order.archive.entries);

    await open(file(booking));
    const original = app.view();
    expect(focused().textContent).toContain('Assertion failed: not ($context.reservationId = null)');
    expect(focused().textContent).toContain('/machine/states/reserving/invoke/onError');
    expect(original.entry.decision.snapshot.actors[0].context.reservationId).toBeNull();
    expect(() => app.resolve({}, { kind: 'unknown' })).toThrow('sandbox');
    click('Fork before failure · p1/r1');
    expect(app.view().point.pending[0]).toMatchObject({ timeline: 'sandbox/2', generation: 1 });
    submit('Simulate success', { 'Result.reservationId': 'R8', 'Receipt.reservationId': 'R8' });
    expect(app.view().entry.decision.snapshot.actors[0].context.reservationId).toBe('R8');
    select(original.timeline);
    expect(app.verify('genesis').entries).toEqual(booking.archive.entries);
    select('sandbox/1');
    expect(app.view().head.value).toEqual(['shipped']);
    select('booking/b42');
    expect(app.view().head.revision).toBe(4);
  });
});

test('a retained failure before the head skips stale p4/r3 and forks at accepted p3/r3', async () => {
  const request = verificationExample('booking');
  const actor = await createActor({ ...request.start, timeline: 'sandbox/1' });
  const refs = new Map();
  for (const { input } of retry.turns.slice(1, 7)) {
    const entry = input.kind === 'event' ? actor.send(input.event)
      : actor.record({ timeline: actor.timeline, recorded: input, worker: refs.get(input.generation) });
    for (const { src, request, generation } of actor.at(entry.revision).pending) refs.set(generation, { src, request });
  }
  request.start = { archive: await actor.export(), revision: 5, timeline: 'retained' };
  request.companion.properties = [{ id: 'test', when: { stateIn: 'reserved' }, assert: false }];
  const data = await witness(request);
  await inspect([await bookingHistory()], async ({ app, open, click, main, select, submit }) => {
    await open(file(data));
    const { timeline } = app.view();
    expect(app.view()).toMatchObject({ entry: { position: 5, revision: 4 }, last: 6, head: { revision: 5 } });
    expect(main.all('button').find(b => b.attributes['aria-current']).textContent).toContain('p5 · Simulated done · first failure');
    click('p4 ·');
    expect(app.view().entry).toMatchObject({ revision: 3, decision: { outcome: 'stale' } });
    expect(app.verify('checkpoint').entries.map(e => e.position)).toEqual([4, 5, 6]);
    expect(() => app.forkPrevious()).toThrow();
    click('p6 ·');
    expect(main.all('form')).toHaveLength(0);
    expect(() => app.advance(5)).toThrow('sandbox');
    click('Go to first failure');
    click('Fork before failure · p3/r3');
    expect(app.view()).toMatchObject({ timeline: 'sandbox/2', last: 3, point: { pending: [{ generation: 2 }] } });
    submit('Simulate error (no change)', { 'Error.code': 'REFUSED' });
    expect(app.view().head.value).toEqual(['draft']);
    select(timeline);
    expect(app.view().entry.position).toBe(5);
    expect(app.verify('genesis').entries).toEqual(data.archive.entries);
  });
});

test('p0 has no preceding checkpoint or invented transition; verified markup remains text', async () => {
  const request = verificationExample('order');
  const text = '</pre><img src=x onerror=alert(1)><script>bad()</script>';
  request.start.timeline = text;
  request.companion.properties = [{ id: 'initial', when: true, assert: { eq: ['$input.customerId', text] } }];
  const data = await witness(request);
  await inspect([await bookingHistory()], async ({ app, main, open, focused }) => {
    await open(file(data));
    expect(focused().textContent).toContain('first failure at p0/r0');
    expect(focused().textContent).toContain('No root transition');
    expect(focused().textContent).toContain(text);
    expect(main.all('img')).toEqual([]);
    expect(main.all('script')).toEqual([]);
    expect(main.all('button').some(b => b.textContent.startsWith('Fork'))).toBe(false);
    expect(() => app.forkPrevious()).toThrow();
  });
});

test('custom definitions supply the fork and typed, nullable event fields', async () => {
  const request = verificationExample('broken-order');
  request.start.machine.events.PAYMENT_RECEIVED = { ok: 'boolean', count: 'integer', note: 'string?', ref: 'id' };
  const data = await witness(request);
  await inspect([await bookingHistory()], async ({ app, click, open, submit }) => {
    await open(file(data));
    click('Fork before failure');
    submit('Send PAYMENT_RECEIVED', { 'PAYMENT_RECEIVED.ok': 'false', 'PAYMENT_RECEIVED.count': '-1',
      'null.PAYMENT_RECEIVED.note': true, 'PAYMENT_RECEIVED.ref': 'payment' });
    expect(app.view().entry.cause.recorded.event).toEqual({ type: 'PAYMENT_RECEIVED', ok: false, count: -1, note: null, ref: 'payment' });
    expect(app.view().head.value).toEqual(['open.readyToShip']);
  });
});

test('reject oversized, malformed, tampered and duplicate files without exposing data or replacing the session', async () => {
  const data = await witness(verificationExample('broken-order'));
  const json = JSON.stringify(data);
  const forged = structuredClone(data);
  forged.rule.firstFailure.transitions = ['/private-claim'];
  const divergent = structuredClone(data);
  divergent.archive.entries[1].cause.recorded.event.type = 'private-data';
  await inspect([await bookingHistory()], async ({ app, main, click, open, status, focused }) => {
    click('p1 ·');
    const before = app.view();
    let read = false;
    await open({ size: 2 * 1024 * 1024 + 1, arrayBuffer() { read = true; } });
    expect(read).toBe(false);
    expect(status.textContent).toContain('2 MiB');
    for (const invalid of [file(forged), file(divergent), file(data.archive), new Blob(['private-input']),
      new Blob([new Uint8Array([255])]), new Blob([json.replace('{', '{"\\u0066ormat":"private-value",')]),
      new Blob([json.replace('"revision":1', '"revision":1.00000000000000000001')])]) {
      await open(invalid);
      expect(focused().type).toBe('file');
      expect(status.textContent).toContain('Could not verify');
      expect(status.textContent + main.textContent).not.toContain('private-');
      expect(app.view()).toEqual(before);
    }
    await open(file(data));
    click('p0 ·');
    await open(file(data));
    expect(status.textContent).toContain('already open');
    expect(app.view().entry.position).toBe(0);
  });
});

test('static browser entry bundles locally with no module loads, services or executable data sinks', async () => {
  const html = await Bun.file('examples/inspector.html').text();
  for (const fragment of ['<script defer src="inspector.js">', 'aria-live="polite"', 'role="status"',
    'prefers-reduced-motion', ':focus-visible', '@media (max-width:', 'live recovery are unavailable']) {
    expect(html).toContain(fragment);
  }
  const { outputs } = await Bun.build({ entrypoints: ['examples/inspector.ts'], format: 'iife', target: 'browser' });
  expect(outputs).toHaveLength(1);
  const js = await outputs[0].text();
  expect(new Bun.Transpiler({ loader: 'js' }).scan(js).imports).toEqual([]);
  expect(js).not.toMatch(/\b(fetch|eval|WebSocket|innerHTML|localStorage|XMLHttpRequest|indexedDB|xstate5|xstate6)\b/);
  for (const text of ['booking/b42', 'order/o1', 'proof/p1', 'layout.render@1', 'Cannot start inspector']) {
    expect(js).toContain(text);
  }
});
