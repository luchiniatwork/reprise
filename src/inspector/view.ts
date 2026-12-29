import type { Schema } from '../contract.ts';
import { readInput } from '../payload.ts';
import type { Entry as LegacyEntry, Projection } from '../runtime.ts';
import type { LeanEntry } from '../lean/contract.ts';
import type { Condition } from '../verification.ts';
import { MAX_MIB } from './file.ts';
import { attemptLabel, describeError } from './presentation.ts';
import type { Inspector as LegacyInspector } from './model.ts';
import type { LeanInspector } from './lean.ts';

type Inspector = LegacyInspector | LeanInspector;
type View = ReturnType<Inspector['view']>;
type Entry = LegacyEntry | LeanEntry;

// Strings are text nodes. Never interpret a recorded cause, schema, error or receipt as markup.
function el<K extends keyof HTMLElementTagNameMap>(tag: K, ...children: (Node | string)[]) {
  const node = document.createElement(tag);
  node.append(...children);
  return node;
}

function group(style: string, ...children: Node[]) {
  const box = el('div', ...children);
  box.className = style;
  return box;
}

function button(title: string, run: () => void) {
  const control = el('button', title);
  control.type = 'button';
  control.addEventListener('click', run);
  return control;
}

function data(value: unknown) {
  return el('pre', JSON.stringify(value, null, 2));
}

function more(title: string, value: unknown) {
  return el('details', el('summary', title), data(value));
}

function projection(title: string, value: Projection | null) {
  if (!value) return el('article', el('h3', title), 'No accepted initialization');
  const panel = el('article', el('h3', title));
  const leaves = value.value.join(' + ');
  panel.append(el('strong', `r${value.revision} · ${leaves}`), el('code', JSON.stringify(value.view)),
    more('Public projection', value));
  return panel;
}

function graph({ definition, incarnation, lifetime, leaves }: View['charts'][number], { decision }: Entry) {
  const { nodes, transitions } = definition.graph;
  function tree(parent: string | null): HTMLUListElement {
    const list = el('ul');
    for (const node of nodes.filter(item => item.parent === parent)) {
      const active = leaves.some(path => path === node.id || path.startsWith(`${node.id}.`));
      let kind = '';
      if (node.final) kind = ' · final';
      else if ('regions' in node) kind = ' · parallel';
      const label = el('summary', `${node.id}${kind}${active ? ' · active' : ''}`);
      if (active) label.className = 'here';
      const item = el('li', el('details', label, data(node)));
      const nested = tree(node.id);
      if (nested.childElementCount) item.append(nested);
      list.append(item);
    }
    return list;
  }
  const states = tree(null);
  states.className = 'tree';
  const edges = el('ul');
  edges.className = 'edges';
  for (const edge of transitions) {
    const marks: string[] = [];
    for (const step of decision.trace) {
      if (step.actor !== incarnation || !('transition' in step) || step.transition !== edge.id) continue;
      if (step.kind === 'guard') marks.push(step.pass ? 'guard passed' : 'guard failed');
      if (step.kind === 'take') marks.push('selected');
      if (step.kind === 'deny') marks.push('denied');
    }
    const target = edge.deny ? 'deny' : edge.target ?? 'stay';
    const label = el('summary', [edge.source, `${edge.event ?? edge.trigger} → ${target}`, ...marks].join(' · '));
    if (marks.length) label.className = 'here';
    edges.append(el('li', el('details', label, data(edge))));
  }
  return el('article', el('h3', `#${incarnation} · ${definition.id}@${definition.version}`), el('small', lifetime),
    group('columns', group('stack', el('h4', 'State tree'), states),
      group('stack', el('h4', 'Transitions'), edges.childElementCount ? edges : el('small', 'None'))));
}

// Each schema gets its own flat record. Correlation IDs and trusted wrappers are never form inputs.
function fields(form: HTMLFormElement, prefix: string, schema: Schema) {
  const readers = Object.entries(schema).map(([key, type]) => {
    const control = type.startsWith('boolean') ? el('select', el('option', 'true'), el('option', 'false')) : el('input');
    control.name = `${prefix}.${key}`;
    control.autocomplete = 'off';
    control.spellcheck = false;
    if (type.startsWith('integer')) control.inputMode = 'numeric';
    control.required = type.startsWith('id') || type.startsWith('integer');
    form.append(el('label', `${prefix} ${key} (${type})`, control));
    const nullable = type.endsWith('?') ? el('input') : null;
    if (nullable) {
      nullable.type = 'checkbox';
      nullable.name = `null.${control.name}`;
      nullable.addEventListener('change', () => { control.disabled = nullable.checked; });
      form.append(el('label', nullable, `Null ${prefix} ${key}`));
    }
    return () => {
      const { value } = control;
      if (nullable?.checked) return [key, null];
      if (type.startsWith('boolean')) return [key, value === 'true'];
      if (type.startsWith('integer') && /^-?\d+$/.test(value)) return [key, Number(value)];
      return [key, value];
    };
  });
  return () => {
    const input = readInput(Object.fromEntries(readers.map(read => read())), schema);
    if (!input) throw new Error(`Check ${prefix} fields against ${JSON.stringify(schema)}`);
    return input;
  };
}

type Feedback = string | undefined | Promise<void>;

function submit(form: HTMLFormElement, title: string, run: () => Feedback) {
  const action = el('button', title);
  action.type = 'submit';
  const error = el('small');
  error.setAttribute('role', 'alert');
  form.append(action, error);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const result = run();
    if (result instanceof Promise) return result;
    error.textContent = result ?? '';
  });
  return form;
}

type Focus = 'timeline' | 'history' | 'controls' | 'failure';
type Change = (run: () => void | Entry | Promise<void | LeanEntry>, focus?: Focus) => Feedback;

function controls(app: Inspector, state: View, change: Change) {
  const heading = el('h2', `Sandbox controls · ${state.timeline}`);
  heading.id = 'sandbox-controls-title';
  const panel = el('section', heading);
  panel.setAttribute('aria-labelledby', heading.id);
  panel.tabIndex = -1;
  panel.append(el('small', 'Simulated data only. Each submission targets this sandbox head.'));
  for (const work of state.point?.pending ?? []) {
    const worker = state.definition.bindings.workers[work.src];
    const done = el('form');
    const result = fields(done, 'Result', worker.result);
    const receipt = fields(done, 'Receipt', worker.receipt);
    const failed = el('form');
    const error = fields(failed, 'Error', worker.error);
    panel.append(el('article', el('h3', `#${work.actor} · ${work.id}/${work.generation} · ${work.src}`), data(work.request),
      submit(done, 'Simulate success', () => change(() => app.resolve(work, { kind: 'done', result: result(), receipt: receipt() }))),
      submit(failed, 'Simulate error (no change)', () => change(() => app.resolve(work, { kind: 'error', error: error() }))),
      button('Record unknown · keep pending', () => change(() => app.resolve(work, { kind: 'unknown' })))));
  }
  if (state.clock) {
    const form = el('form');
    const to = fields(form, 'Absolute', { tick: 'integer' });
    panel.append(el('h3', `Virtual clock · tick ${state.clock.time}`), el('small', 'Advance before sending events at that tick.'),
      submit(form, 'Advance clock', () => change(() => app.advance(Number(to().tick)))));
  }
  panel.append(el('h3', 'Events for this state'));
  if (Object.keys(state.events).length) {
    panel.append(el('small', 'Only events with matching transitions are shown. Conditions are checked against the fields you submit.'));
  } else {
    let message = 'No business events are available in this state.';
    if (state.point?.decision.projection.status === 'done') {
      message = 'This machine has finished. No events are available.';
    } else if (state.point?.pending.length) {
      message = 'Waiting for a worker result. Use the simulated response controls above.';
    }
    panel.append(el('p', message));
  }
  for (const [type, schema] of Object.entries(state.events)) {
    const form = el('form');
    const read = fields(form, type, schema);
    panel.append(submit(form, `Send ${type}`, () => change(() => app.send(type, read()))));
  }
  return panel;
}

function details(state: View) {
  const { entry, point, clock } = state;
  const { decision } = entry;
  const pending = point?.pending ?? [];
  const resources = el('article', el('h3', `Pending workers · ${pending.length}`));
  for (const work of pending) resources.append(data(work));
  if (clock) resources.append(el('h3', `Virtual tick ${clock.time} · ${clock.timers.length} timers`), data(clock.timers));
  resources.append(more('Private snapshot', decision.snapshot), more('Timeline lineage', state.lineage),
    more(`Pinned definition · ${state.definition.profile}`, state.definition));
  const cause = el('article', el('h3', `Cause · p${entry.position} issued by ${entry.timeline}`), data(entry.cause),
    more(`Ordered intents · ${decision.intents.length}`, decision.intents), more(`Trace · ${decision.trace.length}`, decision.trace));
  return el('section', el('h2', 'Private inspection'), group('columns', cause, resources),
    el('small', 'Active states show the settled checkpoint. Edge labels describe the selected attempt, even on rollback.'),
    ...state.charts.map(chart => graph(chart, entry)));
}

function outcome({ decision, revision }: Entry) {
  const result = decision.outcome === 'failed' ? `failed: ${decision.error}` : decision.outcome;
  const name = decision.projection?.value.join(' + ');
  const state = name === undefined ? '' : ` · State: ${name}`;
  return `${result} · ${revision === null ? 'no checkpoint' : `r${revision}`}${state}`;
}

function condition(test: Condition): string {
  if (typeof test === 'boolean') return String(test);
  if ('stateIn' in test) return `in ${test.stateIn}`;
  if ('previouslyIn' in test) return `previously in ${test.previouslyIn}`;
  if ('previouslyAccepted' in test) return `previously accepted ${test.previouslyAccepted}`;
  if ('not' in test) return `not (${condition(test.not)})`;
  if ('and' in test) return `(${test.and.map(condition).join(' and ')})`;
  if ('or' in test) return `(${test.or.map(condition).join(' or ')})`;
  const operands = 'eq' in test ? test.eq : test.gte;
  return operands.map(value => {
    if (typeof value !== 'string' || !value.startsWith('$')) return JSON.stringify(value);
    return value.startsWith('$$') ? JSON.stringify(value.slice(1)) : value;
  }).join('eq' in test ? ' = ' : ' ≥ ');
}

function failurePanel(app: Inspector, { entry, evidence, definition }: View, change: Change) {
  if (!evidence) return null;
  const { rule, previous, property } = evidence;
  const { position, revision, assertion, states, transitions, cause } = rule.firstFailure;
  const heading = el('h2', `Violated · ${rule.id} · first failure at p${position}/r${revision}`);
  heading.id = 'failure-title';
  const panel = el('section', heading);
  panel.setAttribute('aria-labelledby', heading.id);
  panel.tabIndex = -1;
  if (entry.position !== position) {
    panel.append(button(`Go to first failure · p${position}`, () => change(() => app.seek(position), 'failure')));
    return panel;
  }
  const trace = el('article', el('h3', `${attemptLabel(entry)} · ${definition.id}@${definition.version}`),
    el('small', `Cause: ${cause}`), el('code', `Settled root: ${states.join(' + ')}`));
  let take = 0;
  entry.decision.trace.forEach((step, index) => {
    if (step.actor !== 0 || step.kind !== 'take') return;
    trace.append(el('strong', `Trace[${index}] · take ${step.transition}`), el('code', transitions[take++]));
  });
  if (!take) trace.append(el('strong', 'No root transition was taken on this step.'));
  trace.className = 'here';
  const check = el('article', el('h3', 'Rule at the settled root'),
    el('p', 'Trigger matched: ', el('code', condition(property.when))),
    el('p', 'Assertion failed: ', el('code', condition(property.assert))),
    el('small', 'History counts earlier accepted turns only.'), more(`Companion · ${assertion}`, property));
  panel.append(group('columns', check, trace));
  if (previous) {
    const fork = button(`Fork before failure · p${previous.position}/r${previous.revision}`, () => change(app.forkPrevious, 'controls'));
    fork.className = 'strong';
    panel.append(group('row', fork, el('small', 'Try another input in a sandbox with the same definition.')));
  } else panel.append(el('small', 'Initialization failed the rule. There is no earlier checkpoint to fork.'));
  return panel;
}

export function mount(app: Inspector, main: HTMLElement, status: HTMLElement) {
  // Leave synchronous shared-subset controls synchronous. Never issue overlapping
  // native commands, or let a delayed response replace a newly selected timeline.
  async function pending<T>(result: Promise<T>, done: (result: T) => void) {
    const previous = document.activeElement;
    main.inert = true;
    status.textContent = 'Checking locally…';
    try {
      const value = await result;
      main.inert = false;
      done(value);
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    } catch (error) {
      main.inert = false;
      status.textContent = describeError(error);
      if (previous instanceof HTMLElement) previous.focus();
    }
  }

  const change: Change = (run, focus = 'history') => {
    try {
      const result = run();
      if (result instanceof Promise) return pending(result, () => render(focus));
      render(focus);
    } catch (error) {
      const message = describeError(error);
      status.textContent = message;
      return message;
    }
  };

  function filePicker() {
    const input = el('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    const help = el('small', `Trusted private JSON only · ${MAX_MIB} MiB max · verified locally, not authenticated`);
    help.id = 'file-help';
    input.setAttribute('aria-describedby', help.id);
    input.addEventListener('change', async () => {
      const file = input.files?.[0];
      input.value = '';
      if (!file) return;
      // Keep the current session intact until the full recording has replayed.
      main.inert = true;
      status.textContent = 'Verifying counterexample from genesis…';
      try {
        await app.open(file);
      } catch (error) {
        main.inert = false;
        status.textContent = describeError(error);
        input.focus();
        return;
      }
      main.inert = false;
      render('failure');
    });
    return group('row', el('label', 'Open counterexample', input), help);
  }

  function render(focus?: Focus) {
    const state = app.view();
    const { entry, last, point, sandbox, timeline, evidence } = state;
    const kind = evidence ? 'Read-only evidence' : sandbox ? 'Sandbox' : 'Read-only example';
    const identity = `${kind} · ${timeline}`;
    const picker = el('select');
    picker.name = 'timeline';
    for (const item of state.timelines) {
      const label = item.rule ? `Evidence · ${item.rule}` : item.sandbox ? 'Sandbox' : 'Example';
      const option = el('option', `${label} · ${item.timeline}`);
      option.value = item.timeline;
      option.selected = item.timeline === timeline;
      picker.append(option);
    }
    picker.addEventListener('change', () => change(() => app.select(picker.value), 'timeline'));
    const history = el('ol');
    history.className = 'history';
    let selected: HTMLButtonElement | undefined;
    for (const item of state.entries) {
      const marker = item.position === evidence?.rule.firstFailure.position ? ' · first failure' : '';
      const label = `p${item.position} · ${attemptLabel(item)}${marker}\n${outcome(item)}`;
      const choice = button(label, () => change(() => app.seek(item.position)));
      if (item.position === entry.position) {
        choice.setAttribute('aria-current', 'true');
        selected = choice;
      }
      history.append(el('li', choice));
    }
    function verify(start: 'genesis' | 'checkpoint') {
      try {
        const result = app.verify(start);
        const from = start === 'genesis' ? 'genesis' : `r${point?.revision} at p${point?.position}`;
        const done = (value: { entries: Entry[] }) => {
          status.textContent = `${identity} · verified from ${from} through p${last} · ${value.entries.length} entries recomputed`;
        };
        if (result instanceof Promise) return pending(result, done);
        done(result);
      } catch (error) {
        status.textContent = describeError(error);
      }
    }
    const actions = group('row', button('Verify from genesis', () => verify('genesis')));
    if (point) actions.append(button(`Verify from r${point.revision} (p${point.position})`, () => verify('checkpoint')));
    if (!evidence && point?.position === entry.position) {
      const fork = button(`Fork r${point.revision} into sandbox`, () => change(app.fork, 'controls'));
      fork.className = 'strong';
      actions.append(fork);
    }
    const hint = evidence ? 'Return to the first failure to inspect the rule.' : 'Select an accepted position to fork.';
    const journal = el('nav', el('small', `p = journal position · r = accepted revision. ${hint}`), history);
    journal.setAttribute('aria-label', 'Inspect journal attempts');
    const banner = group('row', el('label', 'Timeline', picker), el('h2', identity));
    const accepted = state.entries.findLast(item => item.decision.outcome === 'accepted');
    const summary = group('columns', projection(accepted ? `Head · accepted p${accepted.position}` : 'Head', state.head),
      projection(`Cursor · p${entry.position} · ${outcome(entry)}`, entry.decision.projection));
    const failure = failurePanel(app, state, change);
    const body: HTMLElement[] = [banner, filePicker()];
    if (failure) body.push(failure);
    body.push(summary, journal, actions);
    const inputs = state.writable ? controls(app, state, change) : null;
    if (inputs) body.push(inputs);
    else body.push(el('small', 'Read only. Send events and simulate work only at the latest position of a sandbox.'));
    main.replaceChildren(...body, details(state));
    status.textContent = `${identity} · p${entry.position} · ${attemptLabel(entry)} · ${outcome(entry)}`;
    if (focus === 'failure') failure?.focus();
    if (focus === 'timeline') picker.focus();
    if (focus === 'history') selected?.focus();
    if (focus === 'controls') inputs?.focus();
  }
  render();
}
