import { expect, test } from 'bun:test';
import { bookingHistory, proofHistory } from '../examples/histories.ts';
import { createInspector } from '../src/inspector/model.ts';
import { mount } from '../src/inspector/view.ts';
import { createActor } from '../src/runtime.ts';
import booking from '../examples/booking.machine.json';
import bindings from '../examples/booking.bindings.json';

// Record what the renderer creates and invoke its actual handlers. Not a browser or AT emulator.
function inspect(sources, check) {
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
  const submit = (name, values) => {
    const form = main.all('form').find(f => f.all('button')[0].textContent === name);
    for (const field of [...form.all('input'), ...form.all('select')]) {
      expect(form.all('label').some(label => label.children.includes(field) && label.textContent)).toBe(true);
      field.value = values[field.name];
    }
    let prevented = false;
    form.listeners.submit({ preventDefault() { prevented = true; } });
    expect(prevented).toBe(true);
  };
  try {
    Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement: tag => new Element(tag) } });
    const app = createInspector(sources);
    mount(app, main, status);
    check({ app, main, status, click, submit, focused: () => focus });
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else Reflect.deleteProperty(globalThis, 'document');
  }
}

test('native journal, graph and schema controls operate on actual heads and restore focus', async () => {
  inspect([await bookingHistory(), await proofHistory()], ({ app, main, status, click, submit, focused }) => {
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
  inspect([actor], ({ main, status, click }) => {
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
